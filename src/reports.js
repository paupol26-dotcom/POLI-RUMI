'use strict';
// Inicio, indicadores con definiciones, exportación e importación con vista previa (RF01, RF24, RF26, RF29).
const U = require('./util');
const { toM, fromM, money, mul, div, BizError, uuid, nowIso } = U;
const cat = require('./catalog');
const sales = require('./sales');

const DEFINITIONS = {
  vendido: 'Venta operativa: valor de líneas entregadas en el período (con impuestos, descuentos asignados, sin envío). No es ingreso fiscal declarado.',
  venta_neta: 'Venta neta: venta operativa sin impuestos. Líneas sin tasa de impuesto registrada se excluyen y se informan aparte.',
  cobrado: 'Cobrado verificado: cobros verificados en el período menos reversos y reembolsos. Los reportados se muestran aparte.',
  por_cobrar: 'Saldo por cobrar: obligación vigente de pedidos confirmados menos cobros verificados aplicados. Un anticipo no es utilidad.',
  por_liquidar: 'Por liquidar: bruto verificado en cuentas de procesador aún no cubierto por liquidaciones conciliadas.',
  margen: 'Margen de contribución operativo: venta neta menos costo congelado de lo entregado y empaques. No es utilidad neta. Solo cubre líneas con costo conocido.',
};

function periodBounds(from, to) {
  const today = U.ecDate(nowIso());
  const f = from || today.slice(0, 8) + '01';
  const t = to || today;
  const startIso = U.ecDayStartIso(f);
  const endIso = new Date(new Date(U.ecDayStartIso(t)).getTime() + 86400000).toISOString();
  return { from: f, to: t, startIso, endIso };
}

function kpis(db, from, to) {
  const p = periodBounds(from, to);
  const sl = db.prepare(`SELECT sl.*, ol.tax_rate, s.effective_at FROM shipment_lines sl JOIN shipments s ON s.id=sl.shipment_id
    JOIN order_lines ol ON ol.id=sl.order_line_id WHERE s.effective_at >= ? AND s.effective_at < ?`).all(p.startIso, p.endIso);
  let vendido = 0, neta = 0, sinTasa = 0, netKnown = 0, costKnown = 0, valueCostKnown = 0;
  for (const l of sl) {
    vendido += l.value;
    if (l.tax_rate === null) { sinTasa += l.value; continue; }
    const net = div(l.value, 1_000_000 + l.tax_rate);
    neta += net;
    if (l.cost_known && l.cost !== null) { netKnown += net; costKnown += l.cost; valueCostKnown += l.value; }
  }
  const pack = db.prepare(`SELECT COALESCE(SUM(sp.cost),0) c FROM shipment_packaging sp JOIN shipments s ON s.id=sp.shipment_id
    WHERE s.effective_at >= ? AND s.effective_at < ?`).get(p.startIso, p.endIso).c;
  const cobrado = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM money_movements WHERE type IN ('cobro','reembolso') AND effective_date >= ? AND effective_date < ?`)
    .get(p.startIso, p.endIso).s;
  const reportado = db.prepare("SELECT COALESCE(SUM(gross),0) s FROM payments WHERE status='reportado'").get().s;
  let porCobrar = 0, creditos = 0;
  for (const o of db.prepare("SELECT id FROM sales_orders WHERE status IN ('confirmado','en_preparacion','cancelado','cerrado')").all()) {
    const m = sales.orderMoney(db, o.id);
    if (m.balance > 0) porCobrar += m.balance; else if (m.balance < 0) creditos += -m.balance;
  }
  const porLiquidar = db.prepare(`SELECT COALESCE(SUM(p.gross - COALESCE((SELECT SUM(sl.gross) FROM settlement_lines sl JOIN settlements s ON s.id=sl.settlement_id
      WHERE sl.payment_id=p.id AND s.status='conciliada'),0)),0) s
    FROM payments p JOIN accounts a ON a.id=p.account_id WHERE p.status='verificado' AND a.type='procesador'`).get().s;
  const gastos = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM expenses WHERE effective_date >= ? AND effective_date < ?').get(p.startIso, p.endIso).s;
  const margen = netKnown - costKnown - pack;
  return {
    period: { from: p.from, to: p.to, timezone: 'America/Guayaquil' }, as_of: nowIso(),
    vendido: money(vendido), venta_neta: money(neta), venta_sin_tasa: money(sinTasa),
    cobrado_verificado: money(cobrado), reportado_sin_verificar: money(reportado),
    por_cobrar: money(porCobrar), creditos_a_favor: money(creditos), por_liquidar: money(porLiquidar),
    margen_contribucion: netKnown > 0 ? money(margen) : null,
    margen_pct: netKnown > 0 ? (div(margen, netKnown) / 10000).toFixed(1) : null,
    cobertura_costo: vendido > 0 ? (div(valueCostKnown, vendido) / 10000).toFixed(0) : null,
    gastos_periodo: money(gastos),
    definitions: DEFINITIONS,
  };
}

function pendings(db) {
  const out = { entregar: [], fabricar: [], verificar_cobros: [], liquidaciones: [], creditos: [], revisar: [] };
  for (const o of sales.listOrders(db, { open: true })) {
    if (['confirmado', 'en_preparacion'].includes(o.status) && o.delivery_status !== 'entregado') {
      out.entregar.push({ id: o.id, code: o.code, customer: o.customer?.name || 'Sin cliente', items: o.items, promised_date: o.promised_date,
        balance: o.money.balance, delivery_status: o.delivery_status });
    }
  }
  for (const po of require('./production').listOrders(db, { open: true })) {
    out.fabricar.push({ id: po.id, code: po.code, item: po.output.name, remaining: po.remaining, minutes: po.minutes_remaining,
      shortfall: po.requirements.filter((r) => r.shortfall && Number(r.shortfall) > 0).map((r) => `${r.name} (${r.shortfall})`) });
  }
  for (const p of db.prepare("SELECT id, code, gross, method, effective_date FROM payments WHERE status='reportado' ORDER BY effective_date").all()) {
    out.verificar_cobros.push({ ...p, gross: money(p.gross) });
  }
  for (const s of db.prepare("SELECT id, code, difference, gross, received FROM settlements WHERE status IN ('observada','reportada')").all()) {
    out.liquidaciones.push({ ...s, difference: money(s.difference), gross: money(s.gross), received: money(s.received) });
  }
  for (const o of db.prepare("SELECT id, code FROM sales_orders WHERE status IN ('cancelado','cerrado','en_preparacion','confirmado')").all()) {
    const m = sales.orderMoney(db, o.id);
    if (m.balance < 0) out.creditos.push({ id: o.id, code: o.code, credit: money(-m.balance) });
  }
  const vat = cat.currentParam(db, 'vat_rate');
  if (!vat || vat.value === null) out.revisar.push({ kind: 'parametro', text: 'IVA vigente sin configurar: bloquea aprobar precios y cotizaciones fiscales nuevas.', link: '#/config' });
  const fee = cat.currentParam(db, 'payment_fee_rate');
  if (!fee || fee.value === null) out.revisar.push({ kind: 'parametro', text: 'Comisión de cobro sin verificar (D07).', link: '#/config' });
  for (const p of db.prepare("SELECT pv.id, pv.item_id, i.name, pv.presentation FROM price_versions pv JOIN items i ON i.id=pv.item_id WHERE pv.status='proposed'").all()) {
    out.revisar.push({ kind: 'precio', text: `Precio propuesto por revisar: ${p.name} (${p.presentation.replace('_', ' ')})`, link: `#/item/${p.item_id}` });
  }
  for (const it of db.prepare("SELECT id, name FROM items WHERE type='terminado' AND status='activo'").all()) {
    const r = cat.currentRecipe(db, it.id);
    if (!r) out.revisar.push({ kind: 'receta', text: `Sin receta: ${it.name}`, link: `#/item/${it.id}` });
    else if (!r.complete) out.revisar.push({ kind: 'receta', text: `Receta incompleta: ${it.name} (${r.missing.join(', ')})`, link: `#/item/${it.id}` });
  }
  const inv = require('./inventory');
  for (const b of inv.balances(db).rows.filter((r) => r.below_min)) {
    out.revisar.push({ kind: 'stock', text: `Bajo mínimo: ${b.name} en ${b.location} (disponible ${b.available})`, link: `#/item/${b.item_id}` });
  }
  return out;
}

function dashboard(db, q = {}) {
  return { kpis: kpis(db, q.from, q.to), pendings: pendings(db) };
}

/** Reporte de ventas entregadas por producto/canal con cobertura de costo. */
function salesReport(db, q = {}) {
  const p = periodBounds(q.from, q.to);
  const rows = db.prepare(`SELECT ol.item_id, ol.name_snapshot name, o.channel, ol.tax_rate, sl.qty, sl.value, sl.cost, sl.cost_known
    FROM shipment_lines sl JOIN shipments s ON s.id=sl.shipment_id JOIN order_lines ol ON ol.id=sl.order_line_id JOIN sales_orders o ON o.id=ol.order_id
    WHERE s.effective_at >= ? AND s.effective_at < ?`).all(p.startIso, p.endIso);
  const by = new Map();
  for (const r of rows) {
    const k = q.group === 'channel' ? r.channel : r.item_id;
    const g = by.get(k) || { key: q.group === 'channel' ? r.channel : r.name, qty: 0, value: 0, net: 0, net_known: 0, cost: 0, no_tax: 0 };
    g.qty += r.qty; g.value += r.value;
    if (r.tax_rate === null) g.no_tax += r.value;
    else {
      const net = div(r.value, 1_000_000 + r.tax_rate);
      g.net += net;
      if (r.cost_known && r.cost !== null) { g.net_known += net; g.cost += r.cost; }
    }
    by.set(k, g);
  }
  return {
    period: { from: p.from, to: p.to, timezone: 'America/Guayaquil' }, as_of: nowIso(), definitions: DEFINITIONS,
    rows: [...by.values()].map((g) => ({
      key: g.key, qty: fromM(g.qty, 2), vendido: money(g.value), venta_neta: money(g.net), sin_tasa: money(g.no_tax),
      costo: g.net_known ? money(g.cost) : null, margen: g.net_known ? money(g.net_known - g.cost) : null,
      margen_pct: g.net_known ? (div(g.net_known - g.cost, g.net_known) / 10000).toFixed(1) : 'no determinable',
      cobertura_pct: g.net ? (div(g.net_known, g.net) / 10000).toFixed(0) : '0',
    })),
  };
}

// ---------- Exportación (NFR09) ----------
const EXPORT_TABLES = ['parameters', 'locations', 'collections', 'items', 'item_aliases', 'bundle_versions', 'bundle_components', 'recipe_versions',
  'recipe_lines', 'price_versions', 'suppliers', 'purchases', 'purchase_lines', 'receipts', 'receipt_lines', 'assets', 'stock_movements', 'item_costs',
  'reservations', 'stock_counts', 'stock_count_lines', 'production_orders', 'production_progress', 'customers', 'sales_orders', 'order_lines',
  'shipments', 'shipment_lines', 'shipment_packaging', 'accounts', 'money_movements', 'payments', 'payment_allocations', 'settlements',
  'settlement_lines', 'invoice_refs', 'expenses', 'attachments', 'import_batches', 'audit_events'];
const PERSONAL = { customers: ['tax_id', 'email', 'contact'], suppliers: ['tax_id'] };

function exportAll(db, { includePersonal = false } = {}) {
  const out = { manifest: { app: 'POLI RUMI gestor', exported_at: nowIso(), units: 'importes y cantidades en millonésimas (entero / 1e6)', include_personal: includePersonal, tables: {} } };
  for (const t of EXPORT_TABLES) {
    let rows = db.prepare(`SELECT * FROM ${t}`).all();
    if (!includePersonal && PERSONAL[t]) rows = rows.map((r) => { const c = { ...r }; for (const f of PERSONAL[t]) if (c[f]) c[f] = U.mask(String(c[f])); return c; });
    out[t] = rows;
    out.manifest.tables[t] = rows.length;
  }
  return out;
}
function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // protección contra inyección de fórmulas
    return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}

// ---------- Importación con vista previa (RF26) ----------
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  const sep = text.split('\n')[0].includes(';') && !text.split('\n')[0].includes(',') ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}
const CATALOG_MAPPING = 'catalogo-v1';
function previewCatalog(db, csvText) {
  const hash = U.sha256(csvText);
  const prior = db.prepare('SELECT * FROM import_batches WHERE kind=? AND file_hash=? AND mapping_version=?').get('catalogo', hash, CATALOG_MAPPING);
  const rows = parseCsv(csvText);
  const seen = new Set();
  const result = rows.map((r, i) => {
    const errors = [];
    const sku = r.sku;
    if (!sku) errors.push('SKU vacío');
    if (!r.nombre && !r.name) errors.push('Nombre vacío');
    const type = r.tipo || r.type;
    if (!cat.ITEM_TYPES.includes(type)) errors.push(`Tipo inválido (${type || 'vacío'}); usa ${cat.ITEM_TYPES.join(', ')}`);
    if (sku && seen.has(sku)) errors.push('SKU repetido dentro del archivo');
    seen.add(sku);
    let existing = null;
    if (sku) existing = db.prepare('SELECT id,name FROM items WHERE sku=?').get(sku);
    if (r.costo_ref) { try { toM(r.costo_ref); } catch { errors.push('Costo de referencia inválido'); } }
    return { row: i + 2, sku, name: r.nombre || r.name, type, errors, decision: errors.length ? 'rechazar' : existing ? 'coincide (no se duplica)' : 'crear', existing_id: existing?.id || null, raw: r };
  });
  return { file_hash: hash, mapping_version: CATALOG_MAPPING, already_committed: prior ? prior.id : null, rows: result,
    summary: { total: result.length, crear: result.filter((r) => r.decision === 'crear').length, coincide: result.filter((r) => r.decision.startsWith('coincide')).length,
      rechazar: result.filter((r) => r.decision === 'rechazar').length } };
}
function commitCatalog(db, ctx, csvText) {
  return U.tx(db, () => {
    const pv = previewCatalog(db, csvText);
    if (pv.already_committed) {
      const b = db.prepare('SELECT * FROM import_batches WHERE id=?').get(pv.already_committed);
      return { id: b.id, replayed: true, result: JSON.parse(b.result) };
    }
    const id = uuid();
    const created = [];
    for (const r of pv.rows) {
      if (r.decision !== 'crear') continue;
      const res = cat.createItem(db, { ...ctx, idempotencyKey: `import:${pv.file_hash}:${CATALOG_MAPPING}:${r.row}` }, {
        sku: r.sku, name: r.name, type: r.type, unit: r.raw.unidad || r.raw.unit || 'unidad', collection: r.raw.coleccion || null,
        category: r.raw.categoria || null, quality: r.raw.calidad || 'pending', approval: r.raw.aprobacion || 'draft',
        ref_cost: r.raw.costo_ref || null, ref_cost_source: r.raw.costo_ref ? `Importación ${CATALOG_MAPPING} fila ${r.row}` : null,
        source: r.raw.fuente || `Importación fila ${r.row}`, aliases: r.raw.alias ? r.raw.alias.split('|').map((a) => ({ alias: a, source: 'importación' })) : [],
      });
      created.push({ row: r.row, sku: r.sku, id: res.id });
    }
    const result = { created, summary: pv.summary, rejected: pv.rows.filter((r) => r.decision === 'rechazar').map((r) => ({ row: r.row, errors: r.errors })) };
    db.prepare(`INSERT INTO import_batches(id,kind,file_hash,mapping_version,status,rows_total,rows_ok,rows_error,result,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, 'catalogo', pv.file_hash, CATALOG_MAPPING, 'asentado', pv.summary.total, created.length, pv.summary.rechazar, JSON.stringify(result), nowIso());
    U.audit(db, ctx, 'import.commit', 'import_batch', id, { created: created.length });
    return { id, result };
  });
}

function auditLog(db, f = {}) {
  return db.prepare(`SELECT * FROM audit_events ${f.entity_id ? 'WHERE entity_id=?' : ''} ORDER BY at DESC LIMIT 300`).all(...(f.entity_id ? [f.entity_id] : []));
}

module.exports = { DEFINITIONS, dashboard, kpis, pendings, salesReport, exportAll, toCsv, EXPORT_TABLES, parseCsv, previewCatalog, commitCatalog, auditLog };
