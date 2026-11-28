'use strict';
// Datos de DEMOSTRACIÓN sintéticos (no son precios, costos ni stock reales aprobados).
// Uso: DB_FILE=data/demo.db npm run seed:demo
const path = require('node:path');
const { openDb } = require('../src/db');
const cat = require('../src/catalog');
const inv = require('../src/inventory');
const pur = require('../src/purchasing');
const prod = require('../src/production');
const sales = require('../src/sales');
const money = require('../src/money');

const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'demo.db');
const db = openDb(file);
if (db.prepare('SELECT 1 FROM items LIMIT 1').get()) { console.log('La base ya tiene datos; no se siembra de nuevo:', file); process.exit(0); }
const C = { actor: 'Demo (sintético)' };
const ev = 'DEMO sintético: no usar en producción';
cat.setParameter(db, C, { type: 'vat_rate', value: '0.15', valid_from: '2026-01-02T05:00:00Z', evidence: ev });
cat.setParameter(db, C, { type: 'overhead_per_unit', value: '0.50', valid_from: '2026-01-02T05:00:00Z', evidence: ev });
const it = (sku, name, type, extra = {}) => cat.createItem(db, C, { sku, name, type, source: ev, ...extra }).id;
const hilo = it('MAT-HILO-ORO', 'Hilo dorado', 'material', { unit: 'cm' });
const cuarzo = it('MAT-18.01.36', 'Piedra cuarzo rosa', 'material', { unit: 'unidad' });
const broche = it('MAT-03.01.08', 'Broche langosta', 'material', { unit: 'unidad', min_level: '3' });
const algodon = it('MAT-ALGODON', 'Algodón para bolsa', 'material', { unit: 'g' });
const compl = it('MAT-COMPL-BOLSA', 'Complementos de bolsa', 'material', { unit: 'unidad' });
const tarjeta = it('EMP-TARJETA', 'Tarjeta de cuidados', 'empaque');
const bolsa = it('EMP-BOLSA-RUMI', 'Bolsa Rumi', 'empaque');
db.prepare("INSERT INTO meta(k,v) VALUES ('bag_item_id', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(bolsa);
const col = it('PR-COL-001', 'Collar Brisa Pastel', 'terminado', { collection: 'Brisa Pastel', aliases: [{ alias: 'Racimo Pastel', source: 'S03' }] });
const pul = it('PR-PUL-001', 'Pulsera Brisa Pastel', 'terminado', { collection: 'Brisa Pastel' });
const are = it('PR-ARE-001', 'Aretes Brisa Pastel (par)', 'terminado', { collection: 'Brisa Pastel' });
const set = it('PR-SET-001', 'Set Brisa Pastel', 'set_virtual', { collection: 'Brisa Pastel', aliases: [{ alias: 'Set Brisa', source: 'S03' }] });
it('PR-COL-LUZ', 'Collar Luz de Miel', 'terminado', { collection: 'Luz de Miel', quality: 'pending' });
cat.createRecipe(db, C, col, { minutes: 90, lines: [{ material_item_id: hilo, qty: 45 }, { material_item_id: cuarzo, qty: 5 }, { material_item_id: broche, qty: 1 }] });
cat.createRecipe(db, C, pul, { minutes: 45, lines: [{ material_item_id: hilo, qty: 20 }, { material_item_id: cuarzo, qty: 3 }, { material_item_id: broche, qty: 1 }] });
cat.createRecipe(db, C, are, { minutes: 35, lines: [{ material_item_id: hilo, qty: 10 }, { material_item_id: cuarzo, qty: 2 }] });
cat.createRecipe(db, C, bolsa, { minutes: 30, lines: [{ material_item_id: algodon, qty: 8 }, { material_item_id: compl, qty: 1 }] });
cat.setBundle(db, C, set, { components: [{ item_id: col, qty: 1 }, { item_id: pul, qty: 1 }, { item_id: are, qty: 1 }] });
const sup = pur.createSupplier(db, C, { name: 'Proveedor demo de bisutería' }).id;
const p = pur.createPurchase(db, C, { supplier_id: sup, date: '2026-11-02', doc_number: 'DEMO-001', confirm: true, shipping: '2',
  lines: [
    { item_id: hilo, classification: 'materia_prima', qty: '5', unit: 'rollo', conversion_factor: '500', unit_price: '3' },
    { item_id: cuarzo, classification: 'materia_prima', qty: '2', unit: 'sarta', conversion_factor: '40', unit_price: '6' },
    { item_id: broche, classification: 'materia_prima', qty: '20', unit_price: '0.25' },
    { item_id: algodon, classification: 'materia_prima', qty: '100', unit: 'g', unit_price: '0.05' },
    { item_id: compl, classification: 'materia_prima', qty: '10', unit_price: '0.20' },
    { item_id: tarjeta, classification: 'empaque', qty: '100', unit_price: '0.10' },
    { classification: 'bien_reutilizable', description: 'Exhibidor de madera', qty: '1', unit: 'unidad', conversion_factor: '1', unit_price: '25' },
  ] });
const g = pur.getPurchase(db, p.id);
pur.receivePurchase(db, C, p.id, { lines: g.lines.map((l) => ({ purchase_line_id: l.id, qty: l.classification === 'empaque' ? '40' : l.qty })) });
money.createMoneyMovement(db, C, { type: 'pago_proveedor', amount: '20', account_id: db.prepare("SELECT id FROM accounts WHERE name='Banco'").get().id, purchase_id: p.id });
for (const [item, q] of [[col, 2], [pul, 2], [are, 2], [bolsa, 2]]) {
  const po = prod.createOrder(db, C, { output_item_id: item, planned_qty: q });
  prod.recordProgress(db, C, po.id, { qty_good: q });
}
prod.createOrder(db, C, { output_item_id: col, planned_qty: 1, planned_date: '2026-12-05' });
for (const [item, pres, pvp] of [[col, 'sin_bolsa', '35.50'], [pul, 'sin_bolsa', '18.00'], [are, 'sin_bolsa', '15.00'], [set, 'sin_bolsa', '62.00'], [set, 'con_bolsa', '66.00']]) {
  const pv = cat.createPrice(db, C, item, { presentation: pres, pvp_final: pvp, scenario: 'ideal', source: ev });
  cat.transitionPrice(db, C, pv.id, 'approve', { reason: ev, valid_from: '2026-11-01T05:00:00Z' });
}
cat.createPrice(db, C, col, { pvp_final: '41.00', status: 'proposed', scenario: 'competitivo', source: 'Tabla propuesta (demo)' });
const o1 = sales.createOrder(db, C, { channel: 'instagram', customer: { name: 'Clienta Demo A', contact: '+593 000 000 001' }, lines: [{ item_id: set, qty: 1, presentation: 'con_bolsa' }] });
sales.confirmOrder(db, C, o1.id);
const pay = money.createPayment(db, C, { method: 'payphone', gross: '66', reference: 'DEMO-PP-1', allocations: [{ order_id: o1.id, amount: '66' }] });
money.verifyPayment(db, C, pay.id, { verify_evidence: 'Reporte PayPhone (demo)' });
const ol = sales.getOrder(db, o1.id).lines[0];
sales.dispatch(db, C, o1.id, { lines: [{ order_line_id: ol.id, qty: 1 }], packaging: [{ item_id: bolsa, qty: 1 }, { item_id: tarjeta, qty: 1 }] });
money.createSettlement(db, C, { payments: [{ payment_id: pay.id }], received: '62.70', evidence: 'Acreditación (demo)' });
const o2 = sales.createOrder(db, C, { channel: 'whatsapp', customer: { name: 'Clienta Demo B' }, lines: [{ item_id: col, qty: 1 }, { item_id: pul, qty: 1 }], promised_date: '2026-12-01' });
sales.confirmOrder(db, C, o2.id);
money.createPayment(db, C, { method: 'transferencia', gross: '20', reference: 'Captura enviada', evidence: 'Captura WhatsApp', allocations: [{ order_id: o2.id, amount: '20' }] });
const a = it('HIS-COL-ANT', 'Collar (venta histórica)', 'terminado', { quality: 'historical' });
const b = it('HIS-ARE-ANT', 'Aretes (venta histórica)', 'terminado', { quality: 'historical' });
const hord = sales.createOrder(db, C, { channel: 'whatsapp', is_historical: true, order_date: '2026-10-26T17:00:00Z', notes: 'Caso de control S08 (anonimizado)',
  lines: [{ item_id: a, qty: 1, unit_price: '35.50' }, { item_id: b, qty: 1, unit_price: '16.00' }] });
const hp = money.createPayment(db, C, { method: 'payphone', gross: '51.50', effective_date: '2026-10-26T17:00:00Z', allocations: [{ order_id: hord.id, amount: '51.50' }] });
money.createSettlement(db, C, { payments: [{ payment_id: hp.id }], received: '48.54', effective_date: '2026-10-28T17:00:00Z', notes: 'Diferencia 2,96 sin clasificar' });
money.createExpense(db, C, { category: 'feria', description: 'Stand feria navideña (demo)', amount: '30', status: 'pendiente', campaign: 'Feria Navidad' });
money.createMoneyMovement(db, C, { type: 'aporte', amount: '100', account_id: db.prepare("SELECT id FROM accounts WHERE name='Banco'").get().id, note: 'Aporte inicial (demo)' });
console.log('Datos de demostración creados en', file);
