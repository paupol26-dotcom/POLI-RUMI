'use strict';
// Clientes, cotizaciones, pedidos, personalizados, reservas, entregas y cancelaciones (RF14–RF17, RB02, RB04, RB05).
const U = require('./util');
const { toM, fromM, money, mul, div, BizError, uuid, nowIso } = U;
const inv = require('./inventory');
const cat = require('./catalog');
const { nextCode } = require('./db');

const CHANNELS = ['whatsapp', 'instagram', 'feria', 'presencial', 'referido', 'otro'];

// ---------- Clientes ----------
function listCustomers(db, f = {}) {
  const q = f.q ? `%${f.q}%` : '%';
  return db.prepare(`SELECT id,name,contact,city,notes,created_at, CASE WHEN tax_id IS NULL THEN 0 ELSE 1 END has_tax_id,
      (SELECT COUNT(*) FROM sales_orders o WHERE o.customer_id=c.id) orders
    FROM customers c WHERE COALESCE(name,'') LIKE ? OR COALESCE(contact,'') LIKE ? ORDER BY name LIMIT 300`).all(q, q);
}
function getCustomer(db, id, { reveal = false } = {}) {
  const c = U.get(db, 'customers', id, 'Cliente');
  const out = { ...c };
  if (!reveal) { out.tax_id = c.tax_id ? U.mask(c.tax_id) : null; out.email = c.email ? U.mask(c.email) : null; }
  out.orders = db.prepare('SELECT id,code,status,total,order_date FROM sales_orders WHERE customer_id=? ORDER BY order_date DESC').all(id)
    .map((o) => ({ ...o, total: money(o.total) }));
  return out;
}
function createCustomer(db, ctx, input) {
  return U.idempotent(db, ctx, 'customer.create', input, () => createCustomerRaw(db, ctx, input));
}
function createCustomerRaw(db, ctx, input) {
  if (!input.name && !input.contact) throw new BizError('VALIDATION', 'Indica al menos nombre o contacto');
  const id = uuid();
  db.prepare('INSERT INTO customers(id,name,contact,city,tax_id,email,notes,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, input.name || null, input.contact || null, input.city || null, input.tax_id ? String(input.tax_id) : null,
      input.email || null, input.notes || null, nowIso());
  const dup = input.contact ? db.prepare('SELECT id FROM customers WHERE contact=? AND id<>?').get(input.contact, id) : null;
  U.audit(db, ctx, 'customer.create', 'customer', id, input);
  return { id, possible_duplicate: dup ? dup.id : null };
}
function updateCustomer(db, ctx, id, input) {
  return U.tx(db, () => {
    U.get(db, 'customers', id, 'Cliente');
    const f = ['name', 'contact', 'city', 'tax_id', 'email', 'notes'];
    for (const k of f) if (input[k] !== undefined) db.prepare(`UPDATE customers SET ${k}=? WHERE id=?`).run(input[k] === '' ? null : input[k], id);
    return { id, audit_id: U.audit(db, ctx, 'customer.update', 'customer', id, input) };
  });
}

// ---------- Construcción de líneas con snapshot ----------
function buildLines(db, input) {
  const at = nowIso();
  const vat = cat.currentParam(db, 'vat_rate', at);
  const lines = (input.lines || []).map((l, i) => {
    const it = U.get(db, 'items', l.item_id, 'Artículo');
    if (!['terminado', 'set_virtual', 'empaque'].includes(it.type)) throw new BizError('RULE', `${it.name}: no es un artículo vendible`);
    if (it.status !== 'activo' && !input.is_historical) throw new BizError('RULE', `${it.name} está archivado`);
    const qty = toM(l.qty);
    if (!(qty > 0)) throw new BizError('VALIDATION', `Línea ${i + 1}: cantidad debe ser > 0`);
    const pres = cat.PRESENTATIONS.includes(l.presentation) ? l.presentation : 'sin_bolsa';
    let unitPrice, taxRate, priceVersionId = null;
    if (input.is_historical) {
      if (l.unit_price === undefined || l.unit_price === '') throw new BizError('VALIDATION', `Línea ${i + 1}: la venta histórica conserva el precio vendido; indícalo`);
      unitPrice = toM(l.unit_price);
      taxRate = l.tax_rate !== undefined && l.tax_rate !== '' ? toM(l.tax_rate) : null;
    } else if (l.is_custom && l.unit_price !== undefined && l.unit_price !== '') {
      if (!vat || vat.value === null) throw new BizError('RULE', 'Falta el IVA vigente: no se cotiza un precio fiscal nuevo (RF30).');
      unitPrice = U.roundCents(toM(l.unit_price));
      taxRate = vat.value;
    } else {
      const pv = cat.approvedPrice(db, it.id, pres, at);
      if (!pv) throw new BizError('RULE', `${it.name} (${pres.replace('_', ' ')}) no tiene precio aprobado vigente. Un precio propuesto o histórico no sirve para una operación vigente.`);
      unitPrice = pv.pvp_final; taxRate = pv.tax_rate; priceVersionId = pv.id;
    }
    if (!(unitPrice >= 0)) throw new BizError('VALIDATION', `Línea ${i + 1}: precio inválido`);
    let comps = null;
    if (it.type === 'set_virtual') comps = cat.expandItem(db, it.id, 1_000_000).map((c) => ({ item_id: c.item_id, name: c.name, per_unit: c.qty }));
    const gross = U.roundCents(mul(qty, unitPrice));
    return { id: uuid(), item_id: it.id, name_snapshot: it.name, presentation: pres, qty, unit_price: unitPrice, tax_rate: taxRate,
      line_gross: gross, discount_alloc: 0, line_total: gross, price_version_id: priceVersionId,
      components_snapshot: comps ? JSON.stringify(comps) : null, is_custom: l.is_custom ? 1 : 0, custom_spec: l.custom_spec || null,
      design_approved_evidence: l.design_approved_evidence || null };
  });
  if (!lines.length) throw new BizError('VALIDATION', 'Agrega al menos una línea');
  // Descuento motivado: prorrateo proporcional, residuo de centavos en la última línea.
  const discount = U.roundCents(toM(input.discount) || 0);
  if (discount < 0) throw new BizError('VALIDATION', 'Descuento no puede ser negativo');
  const grossSum = lines.reduce((s, l) => s + l.line_gross, 0);
  if (discount > 0) {
    if (!input.discount_reason) throw new BizError('VALIDATION', 'El descuento requiere motivo', { fieldErrors: { discount_reason: 'Obligatorio' } });
    if (discount > grossSum) throw new BizError('RULE', 'El descuento supera el valor de las líneas');
    let assigned = 0;
    lines.forEach((l, i) => {
      const a = i === lines.length - 1 ? discount - assigned : U.roundCents(div(mul(discount, l.line_gross), grossSum));
      l.discount_alloc = a; l.line_total = l.line_gross - a; assigned += a;
    });
  }
  const shipping = U.roundCents(toM(input.shipping) || 0);
  const subtotal = lines.reduce((s, l) => s + l.line_total, 0);
  return { lines, discount, shipping, subtotal, total: subtotal + shipping };
}

function insertLines(db, orderId, lines) {
  const ins = db.prepare(`INSERT INTO order_lines(id,order_id,item_id,name_snapshot,presentation,qty,unit_price,tax_rate,line_gross,discount_alloc,line_total,
    price_version_id,components_snapshot,is_custom,custom_spec,design_approved_evidence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const l of lines) ins.run(l.id, orderId, l.item_id, l.name_snapshot, l.presentation, l.qty, l.unit_price, l.tax_rate, l.line_gross,
    l.discount_alloc, l.line_total, l.price_version_id, l.components_snapshot, l.is_custom, l.custom_spec, l.design_approved_evidence);
}

function createOrder(db, ctx, input) {
  U.required(input, ['channel']);
  return U.idempotent(db, ctx, 'order.create', input, () => {
    let customerId = input.customer_id || null;
    if (!customerId && input.customer && (input.customer.name || input.customer.contact)) customerId = createCustomerRaw(db, ctx, input.customer).id;
    const b = buildLines(db, input);
    const id = uuid();
    const status = input.is_historical ? 'confirmado' : (input.status === 'cotizacion' ? 'cotizacion' : 'borrador');
    const code = nextCode(db, input.is_historical ? 'HIS' : 'PED');
    db.prepare(`INSERT INTO sales_orders(id,code,customer_id,channel,status,is_historical,order_date,discount,discount_reason,shipping,subtotal,total,
      quote_valid_until,promised_date,notes,confirmed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, code, customerId, CHANNELS.includes(input.channel) ? input.channel : 'otro', status, input.is_historical ? 1 : 0,
      input.order_date || nowIso(), b.discount, input.discount_reason || null, b.shipping, b.subtotal, b.total,
      input.quote_valid_until || null, input.promised_date || null, input.notes || null, input.is_historical ? (input.order_date || nowIso()) : null, nowIso());
    insertLines(db, id, b.lines);
    const audit_id = U.audit(db, ctx, 'order.create', 'sales_order', id, { code, status, total: money(b.total) });
    return { id, code, status, total: money(b.total), warnings: marginWarnings(db, id), audit_id };
  });
}

/** Reemplaza líneas de un borrador/cotización (con control de versión). */
function updateDraft(db, ctx, id, input) {
  return U.idempotent(db, ctx, 'order.update', { id, input }, () => {
    const o = U.get(db, 'sales_orders', id, 'Pedido');
    U.checkVersion(o, input.expected_version);
    if (!['borrador', 'cotizacion'].includes(o.status)) throw new BizError('RULE', 'Un pedido confirmado se cambia con revisión, no editando sus líneas');
    const b = buildLines(db, { ...input, is_historical: false });
    db.prepare('DELETE FROM order_lines WHERE order_id=?').run(id);
    insertLines(db, id, b.lines);
    db.prepare(`UPDATE sales_orders SET channel=COALESCE(?,channel), customer_id=COALESCE(?,customer_id), discount=?, discount_reason=?, shipping=?,
      subtotal=?, total=?, notes=COALESCE(?,notes), promised_date=COALESCE(?,promised_date), quote_valid_until=COALESCE(?,quote_valid_until), version=version+1 WHERE id=?`)
      .run(input.channel || null, input.customer_id || null, b.discount, input.discount_reason || null, b.shipping, b.subtotal, b.total,
        input.notes || null, input.promised_date || null, input.quote_valid_until || null, id);
    return { id, version: o.version + 1, total: money(b.total), audit_id: U.audit(db, ctx, 'order.update', 'sales_order', id, { total: money(b.total) }) };
  });
}

/** Unidades físicas pendientes por componente de una línea. */
function lineNeeds(db, ol) {
  const pendingQty = ol.qty - ol.qty_delivered - ol.qty_cancelled;
  if (pendingQty <= 0) return [];
  if (ol.components_snapshot) {
    return JSON.parse(ol.components_snapshot).map((c) => ({ item_id: c.item_id, name: c.name, qty: mul(c.per_unit, pendingQty) }));
  }
  const it = db.prepare('SELECT name FROM items WHERE id=?').get(ol.item_id);
  return [{ item_id: ol.item_id, name: it.name, qty: pendingQty }];
}

/** Reserva lo disponible para una línea y actualiza su estado de preparación. */
function reserveLine(db, ctx, lineId) {
  const ol = U.get(db, 'order_lines', lineId, 'Línea');
  const o = U.get(db, 'sales_orders', ol.order_id, 'Pedido');
  if (o.is_historical || !['confirmado', 'en_preparacion'].includes(o.status)) return { shortfall: [] };
  const loc = inv.defaultLocation(db);
  const shortfall = [];
  for (const n of lineNeeds(db, ol)) {
    const have = inv.reservedFor(db, 'order_line', lineId, n.item_id);
    const missing = n.qty - have;
    if (missing > 0) {
      const r = inv.reserveUpTo(db, ctx, { item_id: n.item_id, location_id: loc.id, qty: missing, owner_type: 'order_line', owner_id: lineId });
      if (r.shortfall > 0) shortfall.push({ item_id: n.item_id, name: n.name, qty: fromM(r.shortfall) });
    }
  }
  const pending = ol.qty - ol.qty_delivered - ol.qty_cancelled;
  const prep = pending <= 0 ? 'entregado' : shortfall.length ? 'por_fabricar' : 'reservado';
  db.prepare('UPDATE order_lines SET prep_status=? WHERE id=?').run(prep, lineId);
  return { shortfall, prep_status: prep };
}

function confirmOrder(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'order.confirm', { id }, () => {
    const o = U.get(db, 'sales_orders', id, 'Pedido');
    U.checkVersion(o, input.expected_version);
    if (!['borrador', 'cotizacion'].includes(o.status)) throw new BizError('RULE', `El pedido está ${o.status}; no se confirma de nuevo`);
    const lines = db.prepare('SELECT * FROM order_lines WHERE order_id=?').all(id);
    const at = nowIso();
    for (const l of lines) {
      if (l.price_version_id) {
        const pv = db.prepare('SELECT * FROM price_versions WHERE id=?').get(l.price_version_id);
        const cur = cat.approvedPrice(db, l.item_id, l.presentation, at);
        if (!cur || cur.id !== pv.id) {
          throw new BizError('CONFLICT', `El precio de ${l.name_snapshot} cambió o dejó de estar vigente. Revisa la cotización antes de confirmar.`);
        }
      }
      if (l.is_custom && !l.custom_spec) throw new BizError('RULE', `${l.name_snapshot}: un personalizado requiere especificación o diseño vinculado`);
    }
    db.prepare("UPDATE sales_orders SET status='confirmado', confirmed_at=?, version=version+1 WHERE id=?").run(at, id);
    const shortfall = [];
    for (const l of lines) {
      const r = reserveLine(db, ctx, l.id);
      for (const s of r.shortfall) shortfall.push({ line: l.name_snapshot, ...s });
    }
    const money_ = orderMoney(db, id);
    const audit_id = U.audit(db, ctx, 'order.confirm', 'sales_order', id, { shortfall });
    return { id, status: 'confirmado', shortfall, required_deposit: money(money_.required_deposit),
      warnings: shortfall.length ? ['Faltan unidades: se marcaron líneas «por fabricar». La fecha es tentativa, no entrega inmediata.'] : [], audit_id };
  });
}

function retryReservations(db, ctx, id) {
  return U.tx(db, () => {
    const lines = db.prepare('SELECT id, name_snapshot FROM order_lines WHERE order_id=?').all(id);
    const shortfall = [];
    for (const l of lines) for (const s of reserveLine(db, ctx, l.id).shortfall) shortfall.push({ line: l.name_snapshot, ...s });
    return { id, shortfall };
  });
}

/** Cobranza derivada (no se elige manualmente). */
function orderMoney(db, orderId) {
  const o = db.prepare('SELECT total, shipping FROM sales_orders WHERE id=?').get(orderId);
  // Obligación vigente: líneas no canceladas (+ envío si queda alguna línea).
  let obligation = 0, anyActive = false;
  for (const l of db.prepare('SELECT qty, qty_cancelled, line_total FROM order_lines WHERE order_id=?').all(orderId)) {
    if (l.qty_cancelled === 0) { obligation += l.line_total; anyActive = true; } else if (l.qty_cancelled < l.qty) {
      obligation += U.roundCents(div(mul(l.line_total, l.qty - l.qty_cancelled), l.qty)); anyActive = true;
    }
  }
  if (anyActive && o) obligation += o.shipping;
  const alloc = db.prepare(`SELECT p.status, SUM(a.amount) s FROM payment_allocations a JOIN payments p ON p.id=a.payment_id
    WHERE a.order_id=? AND a.status='activa' GROUP BY p.status`).all(orderId);
  const by = Object.fromEntries(alloc.map((r) => [r.status, r.s]));
  const refunds = -db.prepare("SELECT COALESCE(SUM(amount),0) s FROM money_movements WHERE type='reembolso' AND origin_type='sales_order' AND origin_id=?").get(orderId).s;
  const verified = (by.verificado || 0) - refunds;
  const reported = by.reportado || 0;
  const customTotal = db.prepare('SELECT COALESCE(SUM(line_total),0) s FROM order_lines WHERE order_id=? AND is_custom=1').get(orderId).s;
  const rate = cat.paramValue(db, 'custom_deposit_rate') ?? 500_000;
  const required = U.roundCents(mul(customTotal, rate));
  const total = o ? obligation : 0;
  const status = verified <= 0 ? 'sin cobro' : verified < total ? 'parcial' : verified === total ? 'cubierto' : 'crédito a favor';
  return { total, verified, reported, refunds, balance: total - verified, required_deposit: required, collection_status: status };
}

function deliveryStatus(lines) {
  const pend = lines.reduce((s, l) => s + (l.qty - l.qty_delivered - l.qty_cancelled), 0);
  const deliv = lines.reduce((s, l) => s + l.qty_delivered, 0);
  return pend <= 0 ? (deliv > 0 ? 'entregado' : 'sin pendientes') : deliv > 0 ? 'parcial' : 'pendiente';
}

function getOrder(db, id) {
  const o = U.get(db, 'sales_orders', id, 'Pedido');
  const lines = db.prepare('SELECT * FROM order_lines WHERE order_id=?').all(id);
  const m = orderMoney(db, id);
  const customer = o.customer_id ? db.prepare('SELECT id,name,contact,city FROM customers WHERE id=?').get(o.customer_id) : null;
  const payments = db.prepare(`SELECT a.id alloc_id, a.amount, a.status alloc_status, p.* FROM payment_allocations a JOIN payments p ON p.id=a.payment_id
    WHERE a.order_id=? ORDER BY p.effective_date`).all(id).map((p) => ({ ...p, amount: money(p.amount), gross: money(p.gross) }));
  const shipments = db.prepare('SELECT * FROM shipments WHERE order_id=? ORDER BY effective_at').all(id).map((s) => ({
    ...s, cost_total: money(s.cost_total), logistics_cost: money(s.logistics_cost),
    lines: db.prepare('SELECT sl.*, ol.name_snapshot FROM shipment_lines sl JOIN order_lines ol ON ol.id=sl.order_line_id WHERE shipment_id=?').all(s.id)
      .map((x) => ({ ...x, qty: fromM(x.qty), value: money(x.value), cost: money(x.cost) })),
    packaging: db.prepare('SELECT sp.*, i.name FROM shipment_packaging sp JOIN items i ON i.id=sp.item_id WHERE shipment_id=?').all(s.id)
      .map((x) => ({ ...x, qty: fromM(x.qty), cost: money(x.cost) })),
  }));
  const invoices = db.prepare('SELECT * FROM invoice_refs WHERE order_id=? ORDER BY created_at').all(id).map((i) => ({ ...i, total: money(i.total) }));
  return {
    ...o, customer, discount: money(o.discount), shipping: money(o.shipping), subtotal: money(o.subtotal), total: money(o.total),
    delivery_status: deliveryStatus(lines),
    money: { total: money(m.total), verified: money(m.verified), reported: money(m.reported), refunds: money(m.refunds), balance: money(m.balance),
      required_deposit: money(m.required_deposit), deposit_ok: m.verified >= m.required_deposit, collection_status: m.collection_status },
    invoice_status: invoices.some((i) => i.status === 'emitida') ? 'emitida' : invoices.length ? 'pendiente' : 'sin registrar',
    lines: lines.map((l) => ({
      ...l, qty: fromM(l.qty), unit_price: money(l.unit_price), tax_rate: fromM(l.tax_rate), line_gross: money(l.line_gross),
      discount_alloc: money(l.discount_alloc), line_total: money(l.line_total),
      net_before_tax: l.tax_rate === null ? null : money(div(l.line_total, 1_000_000 + l.tax_rate)),
      qty_delivered: fromM(l.qty_delivered), qty_cancelled: fromM(l.qty_cancelled), pending: fromM(l.qty - l.qty_delivered - l.qty_cancelled),
      components: l.components_snapshot ? JSON.parse(l.components_snapshot).map((c) => ({ ...c, per_unit: fromM(c.per_unit) })) : null,
      reservations: inv.reservationsOf(db, 'order_line', l.id).filter((r) => r.status === 'activa'),
    })),
    payments, shipments, invoices,
    warnings: marginWarnings(db, id),
    production: db.prepare(`SELECT id,code,status FROM production_orders WHERE order_line_id IN (SELECT id FROM order_lines WHERE order_id=?)`).all(id),
  };
}

function marginWarnings(db, orderId) {
  const o = db.prepare('SELECT * FROM sales_orders WHERE id=?').get(orderId);
  if (!o || o.is_historical) return [];
  const target = cat.paramValue(db, 'target_margin');
  const out = [];
  for (const l of db.prepare('SELECT * FROM order_lines WHERE order_id=?').all(orderId)) {
    if (l.tax_rate === null || target === null) continue;
    const c = cat.computeCost(db, l.item_id, l.presentation);
    if (c.total === null) { out.push(`${l.name_snapshot}: margen no determinable (costo incompleto).`); continue; }
    const net = div(l.line_total, 1_000_000 + l.tax_rate);
    const cost = mul(c.total, l.qty);
    if (net <= 0) continue;
    const margin = div(net - cost, net);
    if (margin < target) out.push(`${l.name_snapshot}: margen estimado ${(margin / 10000).toFixed(1)}% bajo el objetivo ${(target / 10000).toFixed(0)}%.`);
  }
  return out;
}

function listOrders(db, f = {}) {
  let sql = 'SELECT o.id FROM sales_orders o WHERE 1=1';
  const args = [];
  if (f.status) { sql += ' AND o.status = ?'; args.push(f.status); }
  if (f.open) sql += " AND o.status IN ('borrador','cotizacion','confirmado','en_preparacion')";
  if (f.customer_id) { sql += ' AND o.customer_id=?'; args.push(f.customer_id); }
  if (f.q) { sql += ' AND (o.code LIKE ? OR o.customer_id IN (SELECT id FROM customers WHERE name LIKE ? OR contact LIKE ?))'; args.push(`%${f.q}%`, `%${f.q}%`, `%${f.q}%`); }
  sql += ' ORDER BY o.order_date DESC, o.created_at DESC LIMIT 300';
  return db.prepare(sql).all(...args).map((r) => {
    const o = getOrder(db, r.id);
    return { id: o.id, code: o.code, status: o.status, is_historical: o.is_historical, channel: o.channel, order_date: o.order_date,
      customer: o.customer, total: o.total, delivery_status: o.delivery_status, money: o.money, invoice_status: o.invoice_status,
      items: o.lines.map((l) => `${l.qty.replace(/\.0+$/, '')}× ${l.name_snapshot}`).join(', '), promised_date: o.promised_date };
  });
}

/**
 * Despacho/entrega: salida física solo por la cantidad entregada; consume reservas; empaques reales una vez.
 * Política D04: bloquea entrega con saldo salvo excepción motivada.
 */
function dispatch(db, ctx, orderId, input) {
  U.required(input, ['lines']);
  return U.idempotent(db, ctx, 'order.dispatch', { orderId, input }, () => {
    const o = U.get(db, 'sales_orders', orderId, 'Pedido');
    U.checkVersion(o, input.expected_version);
    if (!['confirmado', 'en_preparacion'].includes(o.status)) throw new BizError('RULE', `No se entrega un pedido ${o.status}`);
    const m = orderMoney(db, orderId);
    const policy = cat.paramValue(db, 'balance_policy');
    if (!o.is_historical && policy && m.balance > 0 && !input.balance_exception) {
      throw new BizError('RULE', `El pedido tiene saldo verificado pendiente de ${money(m.balance)}. Registra la excepción con motivo para entregar (D04).`, { code2: 'BALANCE' });
    }
    const sid = uuid();
    const at = input.effective_at || nowIso();
    const loc = inv.defaultLocation(db);
    let costTotal = 0;
    const shipLines = [];
    db.prepare(`INSERT INTO shipments(id,order_id,mode,address,tracking,status,effective_at,logistics_cost,balance_exception,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(sid, orderId, input.mode || 'retiro', input.mode === 'envio' ? (input.address || null) : null,
      input.tracking || null, input.mode === 'envio' ? 'despachada' : 'entregada', at, toM(input.logistics_cost), input.balance_exception || null, nowIso());
    for (const sl of input.lines) {
      const ol = U.get(db, 'order_lines', sl.order_line_id, 'Línea');
      if (ol.order_id !== orderId) throw new BizError('VALIDATION', 'La línea no pertenece al pedido');
      const qty = toM(sl.qty);
      if (!(qty > 0)) continue;
      const pending = ol.qty - ol.qty_delivered - ol.qty_cancelled;
      if (qty > pending) throw new BizError('RULE', `${ol.name_snapshot}: se entregaría más de lo pendiente (${fromM(pending, 2)})`);
      let lineCost = 0, known = true;
      if (!o.is_historical) {
        const comps = ol.components_snapshot ? JSON.parse(ol.components_snapshot) : [{ item_id: ol.item_id, per_unit: 1_000_000 }];
        for (const c of comps) {
          const q = mul(c.per_unit, qty);
          inv.drawReservation(db, 'order_line', ol.id, c.item_id, q);
          const mv = inv.postMovement(db, ctx, { item_id: c.item_id, location_id: loc.id, qty: -q, type: 'venta', origin_type: 'shipment',
            origin_id: sid, posting_key: `ship:${sid}:${ol.id}:${c.item_id}`, effective_at: at });
          if (mv.unit_cost === null) known = false; else lineCost += mul(q, mv.unit_cost);
        }
      } else known = false;
      const soFar = db.prepare('SELECT COALESCE(SUM(value),0) s FROM shipment_lines WHERE order_line_id=?').get(ol.id).s;
      const completes = qty === pending && ol.qty_cancelled === 0;
      const value = completes ? ol.line_total - soFar : U.roundCents(div(mul(ol.line_total, qty), ol.qty));
      db.prepare('INSERT INTO shipment_lines(id,shipment_id,order_line_id,qty,value,cost,cost_known) VALUES (?,?,?,?,?,?,?)')
        .run(uuid(), sid, ol.id, qty, value, known ? lineCost : null, known ? 1 : 0);
      db.prepare('UPDATE order_lines SET qty_delivered=qty_delivered+?, cost_delivered=cost_delivered+?, cost_known=CASE WHEN ?=0 THEN 0 ELSE cost_known END WHERE id=?')
        .run(qty, lineCost, known ? 1 : 0, ol.id);
      costTotal += lineCost;
      shipLines.push({ line: ol.name_snapshot, qty: fromM(qty), cost: known ? money(lineCost) : null });
    }
    if (!shipLines.length) throw new BizError('VALIDATION', 'Indica al menos una cantidad a entregar');
    for (const p of input.packaging || []) {
      const q = toM(p.qty);
      if (!(q > 0)) continue;
      if (o.is_historical) continue;
      const mv = inv.postMovement(db, ctx, { item_id: p.item_id, location_id: loc.id, qty: -q, type: 'empaque_despacho', origin_type: 'shipment',
        origin_id: sid, posting_key: `ship:${sid}:pack:${p.item_id}`, effective_at: at });
      const c = mv.unit_cost === null ? null : mul(q, mv.unit_cost);
      if (c !== null) costTotal += c;
      db.prepare('INSERT INTO shipment_packaging(shipment_id,item_id,qty,cost) VALUES (?,?,?,?)').run(sid, p.item_id, q, c);
    }
    db.prepare('UPDATE shipments SET cost_total=? WHERE id=?').run(costTotal, sid);
    for (const l of db.prepare('SELECT id FROM order_lines WHERE order_id=?').all(orderId)) {
      const ol = db.prepare('SELECT * FROM order_lines WHERE id=?').get(l.id);
      if (ol.qty - ol.qty_delivered - ol.qty_cancelled <= 0) {
        inv.releaseAll(db, 'order_line', ol.id);
        db.prepare("UPDATE order_lines SET prep_status='entregado' WHERE id=?").run(ol.id);
      }
    }
    db.prepare("UPDATE sales_orders SET status='en_preparacion', version=version+1 WHERE id=?").run(orderId);
    maybeClose(db, orderId);
    const audit_id = U.audit(db, ctx, 'order.dispatch', 'sales_order', orderId, { shipment: sid, lines: shipLines }, input.balance_exception);
    return { id: sid, order_id: orderId, lines: shipLines, cost_total: money(costTotal), audit_id };
  });
}

/** Cierra el pedido si todo está entregado/cancelado y no queda saldo ni crédito por resolver. */
function maybeClose(db, orderId) {
  const o = db.prepare('SELECT * FROM sales_orders WHERE id=?').get(orderId);
  if (!['confirmado', 'en_preparacion'].includes(o.status)) return false;
  const lines = db.prepare('SELECT * FROM order_lines WHERE order_id=?').all(orderId);
  const pending = lines.some((l) => l.qty - l.qty_delivered - l.qty_cancelled > 0);
  const m = orderMoney(db, orderId);
  if (!pending && m.balance === 0 && !o.is_historical) {
    db.prepare("UPDATE sales_orders SET status='cerrado', version=version+1 WHERE id=?").run(orderId);
    return true;
  }
  return false;
}

/** Cancela cantidades pendientes: libera reservas; no borra cobros ni deshace producción. */
function cancelOrder(db, ctx, orderId, input = {}) {
  return U.idempotent(db, ctx, 'order.cancel', { orderId, input }, () => {
    const o = U.get(db, 'sales_orders', orderId, 'Pedido');
    U.checkVersion(o, input.expected_version);
    if (!input.reason) throw new BizError('VALIDATION', 'La cancelación requiere motivo', { fieldErrors: { reason: 'Obligatorio' } });
    if (['cerrado', 'cancelado'].includes(o.status)) throw new BizError('RULE', `El pedido ya está ${o.status}`);
    let released = 0;
    for (const ol of db.prepare('SELECT * FROM order_lines WHERE order_id=?').all(orderId)) {
      released += inv.releaseAll(db, 'order_line', ol.id);
      const pending = ol.qty - ol.qty_delivered - ol.qty_cancelled;
      if (pending > 0) db.prepare("UPDATE order_lines SET qty_cancelled=qty_cancelled+?, prep_status='cancelado' WHERE id=?").run(pending, ol.id);
    }
    const anyDelivered = db.prepare('SELECT COALESCE(SUM(qty_delivered),0) s FROM order_lines WHERE order_id=?').get(orderId).s > 0;
    db.prepare("UPDATE sales_orders SET status=?, cancel_reason=?, version=version+1 WHERE id=?").run(anyDelivered ? 'en_preparacion' : 'cancelado', input.reason, orderId);
    // Reajusta total a lo entregado para determinar crédito a favor
    const m = orderMoney(db, orderId);
    const warnings = [];
    if (m.verified > 0 || m.reported > 0) {
      warnings.push(`Hay cobros vinculados (verificado ${money(m.verified)}, reportado ${money(m.reported)}). Queda crédito/reembolso por resolver; no se reembolsa automáticamente.`);
    }
    const openProd = db.prepare(`SELECT code FROM production_orders WHERE status IN ('planificada','en_proceso') AND order_line_id IN (SELECT id FROM order_lines WHERE order_id=?)`).all(orderId);
    if (openProd.length) warnings.push('Revisa órdenes de producción vinculadas: ' + openProd.map((p) => p.code).join(', '));
    const audit_id = U.audit(db, ctx, 'order.cancel', 'sales_order', orderId, { released }, input.reason);
    return { id: orderId, status: anyDelivered ? 'en_preparacion' : 'cancelado', warnings, audit_id };
  });
}

// ---------- Facturas externas (RF20) ----------
function addInvoiceRef(db, ctx, orderId, input) {
  U.required(input, ['type']);
  return U.tx(db, () => {
    U.get(db, 'sales_orders', orderId, 'Pedido');
    const id = uuid();
    const status = ['borrador', 'emitida', 'anulada', 'pendiente'].includes(input.status) ? input.status : 'pendiente';
    if (status === 'emitida' && !input.number) throw new BizError('VALIDATION', 'Una factura emitida necesita número');
    db.prepare('INSERT INTO invoice_refs(id,order_id,type,number,date,total,status,file_note,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, orderId, input.type, input.number || null, input.date || null, toM(input.total), status, input.file_note || null, nowIso());
    return { id, status, audit_id: U.audit(db, ctx, 'invoice.add', 'sales_order', orderId, input) };
  });
}
function updateInvoiceRef(db, ctx, id, input) {
  return U.tx(db, () => {
    const inv_ = U.get(db, 'invoice_refs', id, 'Factura');
    const status = input.status || inv_.status;
    const number = input.number ?? inv_.number;
    if (status === 'emitida' && !number) throw new BizError('VALIDATION', 'Una factura emitida necesita número');
    db.prepare('UPDATE invoice_refs SET status=?, number=?, date=COALESCE(?,date), total=COALESCE(?,total), file_note=COALESCE(?,file_note) WHERE id=?')
      .run(status, number, input.date || null, input.total !== undefined ? toM(input.total) : null, input.file_note || null, id);
    return { id, status, audit_id: U.audit(db, ctx, 'invoice.update', 'invoice_ref', id, input) };
  });
}

module.exports = { CHANNELS, listCustomers, getCustomer, createCustomer, updateCustomer, createOrder, updateDraft, confirmOrder, retryReservations,
  reserveLine, orderMoney, getOrder, listOrders, dispatch, cancelOrder, maybeClose, addInvoiceRef, updateInvoiceRef };
