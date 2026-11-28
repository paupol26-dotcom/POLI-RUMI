'use strict';
// Servidor HTTP: autenticación de propietaria, API /api/v1 y archivos estáticos.
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const { openDb } = require('./db');
const cat = require('./catalog');
const inv = require('./inventory');
const pur = require('./purchasing');
const prod = require('./production');
const sales = require('./sales');
const money = require('./money');
const rep = require('./reports');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SESSION_DAYS = 14;
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, salt, hex] = stored.split('$');
  const h = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(h, Buffer.from(hex, 'hex'));
}

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '30mb' }));
  app.use((req, res, next) => {
    req.requestId = req.get('X-Request-Id') || U.uuid();
    res.set('X-Request-Id', req.requestId);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src https://fonts.gstatic.com; img-src 'self' data: blob:");
    next();
  });

  // ---------- Sesión ----------
  const cookieName = 'pr_sess';
  function readCookie(req) {
    const c = req.headers.cookie || '';
    const m = c.split(';').map((s) => s.trim()).find((s) => s.startsWith(cookieName + '='));
    return m ? decodeURIComponent(m.slice(cookieName.length + 1)) : null;
  }
  function sessionUser(req) {
    const tok = readCookie(req);
    if (!tok) return null;
    const s = db.prepare('SELECT * FROM sessions WHERE token_hash=? AND revoked=0').get(U.sha256(tok));
    if (!s || s.expires_at < U.nowIso()) return null;
    return db.prepare('SELECT id,email,name,role FROM users WHERE id=? AND active=1').get(s.user_id) || null;
  }
  function startSession(res, req, user) {
    const tok = crypto.randomBytes(32).toString('base64url');
    const exp = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at,user_agent) VALUES (?,?,?,?,?)')
      .run(U.sha256(tok), user.id, U.nowIso(), exp, (req.get('user-agent') || '').slice(0, 200));
    db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(U.nowIso(), user.id);
    const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
    res.set('Set-Cookie', `${cookieName}=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
  }

  const attempts = new Map();
  function rateLimit(key) {
    const now = Date.now();
    const a = (attempts.get(key) || []).filter((t) => now - t < 60_000);
    a.push(now);
    attempts.set(key, a);
    if (a.length > 8) throw new U.BizError('RATE', 'Demasiados intentos. Espera un minuto.');
  }

  const wrap = (fn) => (req, res) => {
    try {
      const out = fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) { sendError(res, req, e); }
  };
  function sendError(res, req, e) {
    const status = U.httpStatus[e.code] || 500;
    if (status === 500) console.error('[error]', req.requestId, e);
    res.status(status).json({
      code: e.code || 'INTERNAL', message: status === 500 ? 'Error interno. Intenta de nuevo; si persiste, revisa el registro con el identificador.' : e.message,
      field_errors: e.fieldErrors || null, retryable: status === 503 || status === 500 || (e.code === 'CONFLICT' && e.code2 === 'STOCK'),
      correlation_id: req.requestId, ...(e.code2 ? { detail: e.code2 } : {}),
    });
  }

  app.get('/api/v1/auth/state', wrap((req) => {
    const hasUser = !!db.prepare('SELECT 1 FROM users LIMIT 1').get();
    return { setup_required: !hasUser, user: sessionUser(req), business: JSON.parse(db.prepare("SELECT v FROM meta WHERE k='business'").get().v) };
  }));
  app.post('/api/v1/auth/setup', wrap((req, res) => {
    rateLimit('setup:' + req.ip);
    if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw new U.BizError('FORBIDDEN', 'La cuenta de propietaria ya existe.');
    if (process.env.SETUP_TOKEN && req.body.setup_token !== process.env.SETUP_TOKEN) throw new U.BizError('FORBIDDEN', 'Código de instalación inválido');
    const { name, email, password } = req.body || {};
    U.required({ name, email, password }, ['name', 'email', 'password']);
    if (String(password).length < 10) throw new U.BizError('VALIDATION', 'La contraseña debe tener al menos 10 caracteres', { fieldErrors: { password: 'Mínimo 10' } });
    const user = { id: U.uuid(), email: String(email).toLowerCase().trim(), name };
    db.prepare('INSERT INTO users(id,email,name,role,pw_hash,created_at) VALUES (?,?,?,?,?,?)').run(user.id, user.email, name, 'propietaria', hashPassword(password), U.nowIso());
    U.audit(db, { actor: name, requestId: req.requestId }, 'auth.setup', 'user', user.id);
    startSession(res, req, user);
    return { ok: true, user: { name, email: user.email } };
  }));
  app.post('/api/v1/auth/login', wrap((req, res) => {
    rateLimit('login:' + req.ip);
    const { email, password } = req.body || {};
    const u = db.prepare('SELECT * FROM users WHERE email=? AND active=1').get(String(email || '').toLowerCase().trim());
    // Mismo mensaje exista o no la cuenta
    if (!u || !checkPassword(String(password || ''), u.pw_hash)) throw new U.BizError('AUTH', 'Correo o contraseña incorrectos');
    startSession(res, req, u);
    U.audit(db, { actor: u.name, requestId: req.requestId }, 'auth.login', 'user', u.id);
    return { ok: true, user: { name: u.name, email: u.email } };
  }));
  app.post('/api/v1/auth/logout', wrap((req, res) => {
    const tok = readCookie(req);
    if (tok) db.prepare('UPDATE sessions SET revoked=1 WHERE token_hash=?').run(U.sha256(tok));
    res.set('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    return { ok: true };
  }));

  // Todo lo demás requiere sesión; mutaciones requieren cabecera anti-CSRF.
  app.use('/api/v1', (req, res, next) => {
    const user = sessionUser(req);
    if (!user) return sendError(res, req, new U.BizError('AUTH', 'Inicia sesión para continuar'));
    if (req.method !== 'GET' && req.get('X-Requested-With') !== 'poli-rumi') {
      return sendError(res, req, new U.BizError('FORBIDDEN', 'Solicitud no permitida'));
    }
    req.user = user;
    req.ctx = { actor: user.name, userId: user.id, requestId: req.requestId, idempotencyKey: req.get('Idempotency-Key') || null };
    next();
  });
  app.post('/api/v1/auth/revoke-all', wrap((req, res) => {
    db.prepare('UPDATE sessions SET revoked=1 WHERE user_id=?').run(req.user.id);
    res.set('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    return { ok: true };
  }));
  app.post('/api/v1/auth/password', wrap((req) => {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!checkPassword(String(req.body.current || ''), u.pw_hash)) throw new U.BizError('AUTH', 'Contraseña actual incorrecta');
    if (String(req.body.password || '').length < 10) throw new U.BizError('VALIDATION', 'Mínimo 10 caracteres');
    db.prepare('UPDATE users SET pw_hash=? WHERE id=?').run(hashPassword(req.body.password), u.id);
    U.audit(db, req.ctx, 'auth.password', 'user', u.id);
    return { ok: true };
  }));

  const r = express.Router();
  const q = (req) => req.query;
  // Configuración
  r.get('/meta', () => ({
    business: JSON.parse(db.prepare("SELECT v FROM meta WHERE k='business'").get().v),
    bag_item_id: cat.bagItemId(db),
    locations: db.prepare('SELECT * FROM locations WHERE active=1 ORDER BY rowid').all(),
    accounts: money.listAccounts(db), channels: sales.CHANNELS, methods: Object.keys(money.METHODS), purchase_classes: pur.CLASSES,
    item_types: cat.ITEM_TYPES, collections: db.prepare('SELECT * FROM collections ORDER BY name').all(),
  }));
  r.get('/parameters', () => cat.listParameters(db));
  r.post('/parameters', (req) => cat.setParameter(db, req.ctx, req.body));
  r.post('/settings/bag-item', (req) => U.tx(db, () => {
    const it = U.get(db, 'items', req.body.item_id, 'Artículo');
    if (it.type !== 'empaque') throw new U.BizError('RULE', 'La Bolsa Rumi debe ser un artículo de tipo empaque');
    db.prepare("INSERT INTO meta(k,v) VALUES ('bag_item_id',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(it.id);
    return { ok: true, audit_id: U.audit(db, req.ctx, 'settings.bag', 'item', it.id) };
  }));
  r.post('/locations', (req) => U.tx(db, () => {
    U.required(req.body, ['name', 'type']);
    const id = U.uuid();
    db.prepare('INSERT INTO locations(id,name,type,sellable) VALUES (?,?,?,?)').run(id, req.body.name, req.body.type, req.body.sellable ? 1 : 0);
    return { id, audit_id: U.audit(db, req.ctx, 'location.create', 'location', id, req.body) };
  }));
  r.post('/accounts', (req) => money.createAccount(db, req.ctx, req.body));
  // Catálogo
  r.get('/items', (req) => cat.listItems(db, q(req)));
  r.get('/items/:id', (req) => {
    const it = cat.fmtItem(db, U.get(db, 'items', req.params.id, 'Artículo'));
    const recipe = cat.currentRecipe(db, it.id);
    return {
      ...it, bundle: cat.currentBundle(db, it.id), recipe: recipe ? { ...recipe, yield_qty: U.fromM(recipe.yield_qty), minutes: U.fromM(recipe.minutes, 0),
        lines: recipe.lines.map((l) => ({ ...l, qty: U.fromM(l.qty), waste_rate: U.fromM(l.waste_rate) })) } : null,
      prices: cat.listPrices(db, it.id), availability: inv.availability(db, it.id),
      capacity: ['terminado', 'empaque'].includes(it.type) ? prod.capacity(db, it.id) : null,
      kardex: it.type !== 'set_virtual' ? inv.kardex(db, it.id).slice(-50) : [],
    };
  });
  r.post('/items', (req) => cat.createItem(db, req.ctx, req.body));
  r.patch('/items/:id', (req) => cat.updateItem(db, req.ctx, req.params.id, req.body));
  r.post('/items/:id/aliases', (req) => cat.addAlias(db, req.ctx, req.params.id, req.body));
  r.post('/items/:id/bundle', (req) => cat.setBundle(db, req.ctx, req.params.id, req.body));
  r.post('/items/:id/recipes', (req) => cat.createRecipe(db, req.ctx, req.params.id, req.body));
  r.post('/prices/simulate', (req) => cat.simulatePrice(db, req.body.item_id, req.body.presentation, req.body));
  r.post('/items/:id/prices', (req) => cat.createPrice(db, req.ctx, req.params.id, req.body));
  r.post('/prices/:id/:action', (req) => cat.transitionPrice(db, req.ctx, req.params.id, req.params.action, req.body));
  // Compras
  r.get('/suppliers', () => pur.listSuppliers(db));
  r.post('/suppliers', (req) => pur.createSupplier(db, req.ctx, req.body));
  r.get('/purchases', () => pur.listPurchases(db));
  r.get('/purchases/:id', (req) => pur.getPurchase(db, req.params.id));
  r.post('/purchases', (req) => pur.createPurchase(db, req.ctx, req.body));
  r.post('/purchases/:id/confirm', (req) => pur.confirmPurchase(db, req.ctx, req.params.id, req.body));
  r.post('/purchases/:id/cancel', (req) => pur.cancelPurchase(db, req.ctx, req.params.id, req.body));
  r.post('/purchases/:id/receive', (req) => pur.receivePurchase(db, req.ctx, req.params.id, req.body));
  r.post('/purchase-lines/:id/return', (req) => pur.returnToSupplier(db, req.ctx, req.params.id, req.body));
  r.get('/assets', () => pur.listAssets(db));
  r.post('/assets', (req) => pur.createAsset(db, req.ctx, req.body));
  r.patch('/assets/:id', (req) => pur.updateAsset(db, req.ctx, req.params.id, req.body));
  // Inventario
  r.get('/stock', (req) => inv.balances(db, q(req)));
  r.get('/stock/availability/:id', (req) => inv.availability(db, req.params.id));
  r.get('/stock/kardex/:id', (req) => inv.kardex(db, req.params.id, q(req)));
  r.post('/stock/transfers', (req) => inv.transfer(db, req.ctx, req.body));
  r.post('/stock/opening', (req) => inv.openingBalance(db, req.ctx, req.body));
  r.get('/stock-counts', () => db.prepare('SELECT c.*, l.name location FROM stock_counts c JOIN locations l ON l.id=c.location_id ORDER BY c.created_at DESC').all());
  r.get('/stock-counts/:id', (req) => inv.getCount(db, req.params.id));
  r.post('/stock-counts', (req) => inv.createCount(db, req.ctx, req.body));
  r.post('/stock-counts/:id/post', (req) => inv.postCount(db, req.ctx, req.params.id, req.body));
  // Producción
  r.get('/production-orders', (req) => prod.listOrders(db, q(req)));
  r.get('/production-orders/:id', (req) => prod.getOrder(db, req.params.id));
  r.post('/production-orders', (req) => prod.createOrder(db, req.ctx, req.body));
  r.post('/production-orders/:id/reserve', (req) => prod.reserveMaterials(db, req.ctx, req.params.id));
  r.post('/production-orders/:id/progress', (req) => prod.recordProgress(db, req.ctx, req.params.id, req.body));
  r.post('/production-orders/:id/cancel', (req) => prod.cancelRemaining(db, req.ctx, req.params.id, req.body));
  // Ventas
  r.get('/customers', (req) => sales.listCustomers(db, q(req)));
  r.get('/customers/:id', (req) => {
    const reveal = req.query.reveal === '1';
    if (reveal) U.audit(db, req.ctx, 'customer.reveal', 'customer', req.params.id);
    return sales.getCustomer(db, req.params.id, { reveal });
  });
  r.post('/customers', (req) => sales.createCustomer(db, req.ctx, req.body));
  r.patch('/customers/:id', (req) => sales.updateCustomer(db, req.ctx, req.params.id, req.body));
  r.get('/orders', (req) => sales.listOrders(db, q(req)));
  r.get('/orders/:id', (req) => sales.getOrder(db, req.params.id));
  r.post('/orders', (req) => sales.createOrder(db, req.ctx, req.body));
  r.put('/orders/:id', (req) => sales.updateDraft(db, req.ctx, req.params.id, req.body));
  r.post('/orders/:id/confirm', (req) => sales.confirmOrder(db, req.ctx, req.params.id, req.body));
  r.post('/orders/:id/reserve', (req) => sales.retryReservations(db, req.ctx, req.params.id));
  r.post('/orders/:id/cancel', (req) => sales.cancelOrder(db, req.ctx, req.params.id, req.body));
  r.post('/orders/:id/dispatch', (req) => sales.dispatch(db, req.ctx, req.params.id, req.body));
  r.post('/orders/:id/invoices', (req) => sales.addInvoiceRef(db, req.ctx, req.params.id, req.body));
  r.patch('/invoices/:id', (req) => sales.updateInvoiceRef(db, req.ctx, req.params.id, req.body));
  // Dinero
  r.get('/accounts', () => money.listAccounts(db));
  r.get('/money-movements', (req) => money.listMovements(db, q(req)));
  r.post('/money-movements', (req) => money.createMoneyMovement(db, req.ctx, req.body));
  r.get('/payments', (req) => money.listPayments(db, q(req)));
  r.post('/payments', (req) => money.createPayment(db, req.ctx, req.body));
  r.post('/payments/:id/allocate', (req) => money.allocatePayment(db, req.ctx, req.params.id, req.body));
  r.post('/payments/:id/verify', (req) => money.verifyPayment(db, req.ctx, req.params.id, req.body));
  r.post('/payments/:id/reject', (req) => money.rejectPayment(db, req.ctx, req.params.id, req.body));
  r.post('/payments/:id/reverse', (req) => money.reversePayment(db, req.ctx, req.params.id, req.body));
  r.get('/settlements', () => money.listSettlements(db));
  r.post('/settlements', (req) => money.createSettlement(db, req.ctx, req.body));
  r.post('/settlements/:id/reconcile', (req) => money.reconcileSettlement(db, req.ctx, req.params.id, req.body));
  r.get('/expenses', () => money.listExpenses(db));
  r.post('/expenses', (req) => money.createExpense(db, req.ctx, req.body));
  r.post('/expenses/:id/pay', (req) => money.payExpense(db, req.ctx, req.params.id, req.body));
  // Reportes, auditoría, importación, exportación
  r.get('/dashboard', (req) => rep.dashboard(db, q(req)));
  r.get('/reports/sales', (req) => rep.salesReport(db, q(req)));
  r.get('/audit', (req) => rep.auditLog(db, q(req)));
  r.post('/imports/catalog/preview', (req) => rep.previewCatalog(db, String(req.body.csv || '')));
  r.post('/imports/catalog/commit', (req) => rep.commitCatalog(db, req.ctx, String(req.body.csv || '')));
  r.get('/search', (req) => {
    const s = `%${req.query.q || ''}%`;
    return {
      items: db.prepare(`SELECT id, sku, name, type FROM items WHERE name LIKE ? OR sku LIKE ? OR id IN (SELECT item_id FROM item_aliases WHERE alias LIKE ?) LIMIT 10`).all(s, s, s),
      orders: db.prepare('SELECT id, code, status FROM sales_orders WHERE code LIKE ? LIMIT 10').all(s),
      purchases: db.prepare('SELECT id, code, doc_number FROM purchases WHERE code LIKE ? OR doc_number LIKE ? LIMIT 10').all(s, s),
      customers: db.prepare('SELECT id, name FROM customers WHERE name LIKE ? OR contact LIKE ? LIMIT 10').all(s, s),
    };
  });

  // Cada manejador devuelve datos; el envoltorio responde JSON o error estructurado.
  for (const layer of r.stack) layer.route.stack[0].handle = wrap(layer.route.stack[0].handle);
  app.use('/api/v1', r);

  // Exportación (fuera del router JSON para responder archivos)
  app.get('/api/v1/export/json', (req, res) => {
    try {
      const personal = req.query.personal === '1';
      U.audit(db, req.ctx, 'export.json', 'export', null, { personal });
      res.set('Content-Disposition', `attachment; filename="poli-rumi-export-${U.ecDate(U.nowIso())}.json"`);
      res.json(rep.exportAll(db, { includePersonal: personal }));
    } catch (e) { sendError(res, req, e); }
  });
  app.get('/api/v1/export/csv/:table', (req, res) => {
    try {
      if (!rep.EXPORT_TABLES.includes(req.params.table)) throw new U.BizError('NOT_FOUND', 'Tabla no exportable');
      const data = rep.exportAll(db, { includePersonal: false })[req.params.table];
      U.audit(db, req.ctx, 'export.csv', 'export', req.params.table);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${req.params.table}.csv"`);
      res.send('﻿' + rep.toCsv(data));
    } catch (e) { sendError(res, req, e); }
  });

  // Adjuntos privados (RF29)
  app.post('/api/v1/attachments', wrap((req) => {
    const { owner_type, owner_id, filename, mime, data_base64 } = req.body || {};
    U.required({ owner_type, owner_id, filename, mime, data_base64 }, ['owner_type', 'owner_id', 'filename', 'mime', 'data_base64']);
    if (!ALLOWED_MIME.includes(mime)) throw new U.BizError('VALIDATION', 'Tipo de archivo no permitido (PDF, JPEG, PNG, XLSX, CSV)');
    const buf = Buffer.from(data_base64, 'base64');
    if (buf.length > 20 * 1024 * 1024) throw new U.BizError('VALIDATION', 'Máximo 20 MB por adjunto');
    const magic = { 'application/pdf': '25504446', 'image/png': '89504e47', 'image/jpeg': 'ffd8ff' }[mime];
    if (magic && !buf.subarray(0, 4).toString('hex').startsWith(magic)) throw new U.BizError('VALIDATION', 'El contenido no coincide con el tipo de archivo');
    const id = U.uuid();
    const dir = path.join(DATA_DIR, 'files');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id), buf);
    db.prepare('INSERT INTO attachments(id,owner_type,owner_id,filename,mime,size,sha256,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, owner_type, owner_id, path.basename(filename).slice(0, 200), mime, buf.length, crypto.createHash('sha256').update(buf).digest('hex'), U.nowIso());
    return { id, audit_id: U.audit(db, req.ctx, 'attachment.add', owner_type, owner_id, { filename, size: buf.length }) };
  }));
  app.get('/api/v1/attachments', wrap((req) => db.prepare('SELECT * FROM attachments WHERE owner_type=? AND owner_id=?').all(req.query.owner_type, req.query.owner_id)));
  app.get('/api/v1/attachments/:id', (req, res) => {
    try {
      const a = U.get(db, 'attachments', req.params.id, 'Adjunto');
      res.set('Content-Type', a.mime);
      res.set('Content-Disposition', `inline; filename="${encodeURIComponent(a.filename)}"`);
      res.set('Cache-Control', 'private, no-store');
      res.send(fs.readFileSync(path.join(DATA_DIR, 'files', a.id)));
    } catch (e) { sendError(res, req, e); }
  });

  app.use('/api', (req, res) => sendError(res, req, new U.BizError('NOT_FOUND', 'Ruta no encontrada')));
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: 0 }));
  app.get(/.*/, (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
  return app;
}

if (require.main === module) {
  const db = openDb(process.env.DB_FILE || path.join(DATA_DIR, 'poli-rumi.db'));
  const port = Number(process.env.PORT || 3000);
  createApp(db).listen(port, () => console.log(`POLI RUMI gestor en http://localhost:${port}`));
}

module.exports = { createApp };
