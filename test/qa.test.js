'use strict';
// Casos de aceptación de 10_CALIDAD_Y_ACEPTACION.md con datos sintéticos.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const cat = require('../src/catalog');
const inv = require('../src/inventory');
const pur = require('../src/purchasing');
const prod = require('../src/production');
const sales = require('../src/sales');
const money = require('../src/money');
const rep = require('../src/reports');
const U = require('../src/util');

let n = 0;
const ctx = (key) => ({ actor: 'Paulina', requestId: 'test-' + (++n), idempotencyKey: key });
const C = () => ctx();

function setup({ vat = '0.15' } = {}) {
  const db = openDb(':memory:');
  // Tasa sintética de prueba: no es una tasa verificada para producción.
  if (vat !== null) cat.setParameter(db, C(), { type: 'vat_rate', value: vat, valid_from: '2026-01-02T00:00:00Z', evidence: 'Valor sintético de prueba' });
  cat.setParameter(db, C(), { type: 'overhead_per_unit', value: '0', valid_from: '2026-01-02T00:00:00Z', evidence: 'Prueba' });
  const loc = inv.defaultLocation(db).id;
  return { db, loc };
}
function item(db, sku, type, extra = {}) { return cat.createItem(db, C(), { sku, name: extra.name || sku, type, ...extra }).id; }
function approve(db, itemId, pvp, presentation = 'sin_bolsa') {
  const p = cat.createPrice(db, C(), itemId, { presentation, pvp_final: pvp });
  cat.transitionPrice(db, C(), p.id, 'approve', { reason: 'Aprobado en prueba', pvp_final: pvp, valid_from: '2026-02-01T00:00:00Z' });
  return p.id;
}
function stock(db, itemId, qty, cost = '1') {
  return inv.openingBalance(db, C(), { item_id: itemId, qty, unit_cost: cost, evidence: 'Conteo de prueba', cutoff_at: '2026-03-01T00:00:00Z' });
}
const phys = (db, itemId, loc) => U.fromM(inv.physical(db, itemId, loc), 2);
const acc = (db, name) => db.prepare('SELECT id FROM accounts WHERE name=?').get(name).id;

test('util: decimales exactos, coma decimal y redondeo', () => {
  assert.equal(U.toM('35,50'), 35_500_000);
  assert.equal(U.money(U.toM('1.234,56')), '1234.56');
  // MO Brisa Pastel 170 min × 4/h = 11,333333…
  const mo = U.div(U.mul(U.toM(170), U.toM(4)), 60_000_000);
  assert.equal(U.fromM(mo), '11.333333');
  assert.equal(U.money(mo), '11.33');
});

test('precio: fórmula sintética C=70, m=0.30, t=0, f=0 → neto 100', () => {
  const { db } = setup({ vat: '0' });
  const id = item(db, 'T-1', 'terminado', { ref_cost: '70' });
  const s = cat.simulatePrice(db, id, 'sin_bolsa', { fee_rate: '0' });
  assert.equal(s.suggested_net, '100.00');
  assert.equal(s.suggested_pvp, '100.00');
});

test('QA01 compra parcial: stock +40, restante 60, pago parcial', () => {
  const { db, loc } = setup();
  const sup = pur.createSupplier(db, C(), { name: 'Imprenta' }).id;
  const tarjeta = item(db, 'EMP-TARJ', 'empaque', { unit: 'unidad' });
  const p = pur.createPurchase(db, C(), { supplier_id: sup, date: '2026-10-01', doc_number: '001-1', confirm: true,
    lines: [{ item_id: tarjeta, classification: 'empaque', qty: '100', unit_price: '0.10' }] });
  const pl = pur.getPurchase(db, p.id).lines[0];
  pur.receivePurchase(db, C(), p.id, { lines: [{ purchase_line_id: pl.id, qty: '40' }] });
  money.createMoneyMovement(db, C(), { type: 'pago_proveedor', amount: '4', account_id: acc(db, 'Banco'), purchase_id: p.id });
  const g = pur.getPurchase(db, p.id);
  assert.equal(phys(db, tarjeta, loc), '40.00');
  assert.equal(g.lines[0].pending_base, '60.000000');
  assert.equal(g.receipt_status, 'recepción parcial');
  assert.equal(g.payment_status, 'pago parcial');
  assert.equal(g.balance, '6.00');
});

test('QA02 bien reutilizable: exhibidor no se consume por pedidos', () => {
  const { db } = setup();
  const sup = pur.createSupplier(db, C(), { name: 'Carpintero' }).id;
  const p = pur.createPurchase(db, C(), { supplier_id: sup, date: '2026-10-01', confirm: true,
    lines: [{ classification: 'bien_reutilizable', description: 'Exhibidor madera', qty: '1', unit: 'unidad', conversion_factor: '1', unit_price: '25' }] });
  const pl = pur.getPurchase(db, p.id).lines[0];
  pur.receivePurchase(db, C(), p.id, { lines: [{ purchase_line_id: pl.id, qty: '1' }] });
  assert.equal(pur.listAssets(db).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n, 0);
});

test('QA03 conversión: sarta sin factor validado bloquea recepción', () => {
  const { db } = setup();
  const sup = pur.createSupplier(db, C(), { name: 'Mayorista' }).id;
  const cuenta = item(db, 'MAT-CUENTA', 'material', { unit: 'cuenta' });
  const p = pur.createPurchase(db, C(), { supplier_id: sup, date: '2026-10-01', confirm: true,
    lines: [{ item_id: cuenta, classification: 'materia_prima', qty: '2', unit: 'sarta', unit_price: '3' }] });
  const pl = pur.getPurchase(db, p.id).lines[0];
  assert.throws(() => pur.receivePurchase(db, C(), p.id, { lines: [{ purchase_line_id: pl.id, qty: '2' }] }), /factor de conversión/);
});

function joyaSetup(db) {
  const hilo = item(db, 'MAT-HILO', 'material', { unit: 'cm' });
  const piedra = item(db, 'MAT-PIEDRA', 'material', { unit: 'unidad' });
  const collar = item(db, 'PR-COL-T', 'terminado', { name: 'Collar prueba' });
  cat.createRecipe(db, C(), collar, { yield_qty: 1, minutes: 90, lines: [{ material_item_id: hilo, qty: 50 }, { material_item_id: piedra, qty: 3 }] });
  stock(db, hilo, '500', '0.02');
  stock(db, piedra, '30', '0.50');
  return { hilo, piedra, collar };
}

test('QA04 fabricación y entrega: materiales salen al fabricar; terminado entra y sale una vez', () => {
  const { db, loc } = setup();
  const { hilo, piedra, collar } = joyaSetup(db);
  const po = prod.createOrder(db, C(), { output_item_id: collar, planned_qty: 1 });
  prod.recordProgress(db, C(), po.id, { qty_good: 1 });
  assert.equal(phys(db, hilo, loc), '450.00');
  assert.equal(phys(db, piedra, loc), '27.00');
  assert.equal(phys(db, collar, loc), '1.00');
  // costo: 50×0.02 + 3×0.5 = 2.5 materiales + 6.00 MO
  assert.equal(cat.fmtItem(db, db.prepare('SELECT * FROM items WHERE id=?').get(collar)).avg_cost, '8.500000');
  approve(db, collar, '20');
  const o = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: collar, qty: 1 }] });
  sales.confirmOrder(db, C(), o.id);
  const ol = sales.getOrder(db, o.id).lines[0];
  sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: ol.id, qty: 1 }], balance_exception: 'Prueba sin cobro' });
  assert.equal(phys(db, collar, loc), '0.00');
  assert.equal(phys(db, hilo, loc), '450.00');
  const outs = db.prepare("SELECT COUNT(*) n FROM stock_movements WHERE item_id=? AND type='venta'").get(collar).n;
  assert.equal(outs, 1);
});

function setSetup(db) {
  const col = item(db, 'PR-COL-001', 'terminado', { name: 'Collar Brisa', ref_cost: '10' });
  const pul = item(db, 'PR-PUL-001', 'terminado', { name: 'Pulsera Brisa', ref_cost: '5' });
  const are = item(db, 'PR-ARE-001', 'terminado', { name: 'Aretes Brisa (par)', ref_cost: '4' });
  const set = item(db, 'PR-SET-001', 'set_virtual', { name: 'Set Brisa Pastel' });
  cat.setBundle(db, C(), set, { components: [{ item_id: col, qty: 1 }, { item_id: pul, qty: 1 }, { item_id: are, qty: 1 }] });
  return { col, pul, are, set };
}

test('QA05 set virtual: descuenta componentes; el set no tiene saldo', () => {
  const { db, loc } = setup();
  const { col, pul, are, set } = setSetup(db);
  for (const i of [col, pul, are]) stock(db, i, '1', '5');
  approve(db, set, '60');
  assert.equal(inv.availability(db, set).available, '1');
  const o = sales.createOrder(db, C(), { channel: 'instagram', lines: [{ item_id: set, qty: 1 }] });
  const c = sales.confirmOrder(db, C(), o.id);
  assert.equal(c.shortfall.length, 0);
  const ol = sales.getOrder(db, o.id).lines[0];
  sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: ol.id, qty: 1 }], balance_exception: 'Prueba' });
  for (const i of [col, pul, are]) assert.equal(phys(db, i, loc), '0.00');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements WHERE item_id=?').get(set).n, 0);
  assert.throws(() => cat.setBundle(db, C(), set, { components: [{ item_id: set, qty: 1 }] }), /ciclo/);
});

test('QA06 bolsa: algodón sale al fabricar bolsa; bolsa sale una vez al despacho; MO no se duplica', () => {
  const { db, loc } = setup();
  const algodon = item(db, 'MAT-ALG', 'material', { unit: 'g' });
  const compl = item(db, 'MAT-COMPL', 'material', { unit: 'unidad' });
  const bolsa = item(db, 'EMP-BOLSA', 'empaque', { name: 'Bolsa Rumi' });
  db.prepare("INSERT INTO meta(k,v) VALUES ('bag_item_id', ?)").run(bolsa);
  // 8 g a 2.50/50 g = 0.40; complementos 0.20; 30 min × 4/h = 2.00 → 2.60
  cat.createRecipe(db, C(), bolsa, { yield_qty: 1, minutes: 30, lines: [{ material_item_id: algodon, qty: 8 }, { material_item_id: compl, qty: 1 }] });
  stock(db, algodon, '50', '0.05');
  stock(db, compl, '5', '0.20');
  assert.equal(cat.computeCost(db, bolsa).total, U.toM('2.60'));
  const po = prod.createOrder(db, C(), { output_item_id: bolsa, planned_qty: 1 });
  prod.recordProgress(db, C(), po.id, { qty_good: 1 });
  assert.equal(phys(db, algodon, loc), '42.00');
  const { col, pul, are, set } = setSetup(db);
  for (const i of [col, pul, are]) stock(db, i, '1', '5');
  approve(db, set, '65', 'con_bolsa');
  const o = sales.createOrder(db, C(), { channel: 'feria', lines: [{ item_id: set, qty: 1, presentation: 'con_bolsa' }] });
  sales.confirmOrder(db, C(), o.id);
  const ol = sales.getOrder(db, o.id).lines[0];
  const sh = sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: ol.id, qty: 1 }], packaging: [{ item_id: bolsa, qty: 1 }], balance_exception: 'Prueba' });
  assert.equal(phys(db, bolsa, loc), '0.00');
  assert.equal(phys(db, algodon, loc), '42.00');
  // Costo despacho = 15 piezas + 2.60 bolsa (sin volver a sumar algodón ni MO)
  assert.equal(sh.cost_total, '17.60');
});

test('QA07 precio histórico: venta conserva 35,50; propuesta 41,00 no se activa', () => {
  const { db } = setup();
  const col = item(db, 'PR-COL-H', 'terminado', { name: 'Collar histórico' });
  const pv = cat.createPrice(db, C(), col, { pvp_final: '41.00', status: 'proposed', source: 'Tabla posterior' });
  const h = sales.createOrder(db, C(), { channel: 'whatsapp', is_historical: true, order_date: '2026-10-26T15:00:00Z',
    lines: [{ item_id: col, qty: 1, unit_price: '35.50' }, ] });
  assert.equal(sales.getOrder(db, h.id).lines[0].unit_price, '35.50');
  assert.equal(cat.approvedPrice(db, col, 'sin_bolsa'), null);
  assert.throws(() => sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: col, qty: 1 }] }), /no tiene precio aprobado/);
  assert.equal(db.prepare('SELECT status FROM price_versions WHERE id=?').get(pv.id).status, 'proposed');
});

test('QA08 liquidación real S08: bruto 51,50, recibido 48,54 → diferencia 2,96 pendiente', () => {
  const { db } = setup();
  const a = item(db, 'H-A', 'terminado'), b = item(db, 'H-B', 'terminado');
  const h = sales.createOrder(db, C(), { channel: 'whatsapp', is_historical: true,
    lines: [{ item_id: a, qty: 1, unit_price: '35.50' }, { item_id: b, qty: 1, unit_price: '16.00' }] });
  assert.equal(sales.getOrder(db, h.id).total, '51.50');
  const p = money.createPayment(db, C(), { method: 'payphone', gross: '51.50', allocations: [{ order_id: h.id, amount: '51.50' }] });
  const s = money.createSettlement(db, C(), { payments: [{ payment_id: p.id }], received: '48.54' });
  assert.equal(s.difference, '2.96');
  assert.equal(s.status, 'observada');
  const row = db.prepare('SELECT * FROM settlements WHERE id=?').get(s.id);
  assert.equal(row.commission, null);
  assert.equal(db.prepare('SELECT status FROM payments WHERE id=?').get(p.id).status, 'reportado');
  assert.throws(() => money.reconcileSettlement(db, C(), s.id, { reconcile: true, evidence: 'x' }), /No cuadra/);
});

test('QA09 doble reserva de la última unidad: una sola exitosa', () => {
  const { db, loc } = setup();
  const p = item(db, 'T-ULT', 'terminado');
  stock(db, p, '1');
  approve(db, p, '10');
  const o1 = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 1 }] });
  const o2 = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 1 }] });
  const r1 = sales.confirmOrder(db, C(), o1.id);
  const r2 = sales.confirmOrder(db, C(), o2.id);
  assert.equal(r1.shortfall.length, 0);
  assert.equal(r2.shortfall.length, 1);
  assert.equal(U.fromM(inv.available(db, p, loc), 0), '0');
  // Segundo intento de entrega sin reserva falla sin stock negativo
  const ol2 = sales.getOrder(db, o2.id).lines[0];
  assert.throws(() => sales.dispatch(db, C(), o2.id, { lines: [{ order_line_id: ol2.id, qty: 1 }], balance_exception: 'x' }), /insuficiente/);
  assert.equal(phys(db, p, loc), '1.00');
});

test('QA10 doble toque: misma clave → mismo resultado, un solo efecto', () => {
  const { db } = setup();
  const p = item(db, 'T-DT', 'terminado');
  approve(db, p, '10');
  const o = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 1 }] });
  const input = { method: 'efectivo', gross: '10', allocations: [{ order_id: o.id, amount: '10' }] };
  const a = money.createPayment(db, ctx('k-cobro'), input);
  const b = money.createPayment(db, ctx('k-cobro'), input);
  assert.equal(a.id, b.id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM payments').get().n, 1);
  assert.throws(() => money.createPayment(db, ctx('k-cobro'), { ...input, gross: '11' }), /otros datos/);
});

test('QA11 fabricación parcial: plan 3, 1 buena, 1 defecto, 1 pendiente', () => {
  const { db, loc } = setup();
  const { collar, hilo } = joyaSetup(db);
  const po = prod.createOrder(db, C(), { output_item_id: collar, planned_qty: 3 });
  prod.recordProgress(db, C(), po.id, { qty_good: 1, qty_defect: 1 });
  const g = prod.getOrder(db, po.id);
  assert.equal(g.status, 'en_proceso');
  assert.equal(g.remaining, '1.000000');
  assert.equal(phys(db, collar, loc), '1.00');
  assert.equal(phys(db, collar, inv.quarantineLocation(db).id), '1.00');
  assert.equal(phys(db, hilo, loc), '400.00');
  assert.equal(g.progress.length, 1);
});

test('QA12 personalizado: anticipo 50% requerido; producción espera verificación o excepción', () => {
  const { db } = setup();
  const pieza = item(db, 'T-PERS', 'terminado', { ref_cost: '30' });
  const o = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: pieza, qty: 1, is_custom: true, unit_price: '100', custom_spec: 'Diseño acordado' }] });
  const c = sales.confirmOrder(db, C(), o.id);
  assert.equal(c.required_deposit, '50.00');
  const ol = sales.getOrder(db, o.id).lines[0];
  money.createPayment(db, C(), { method: 'transferencia', gross: '50', allocations: [{ order_id: o.id, amount: '50' }] });
  assert.throws(() => prod.createOrder(db, C(), { output_item_id: pieza, planned_qty: 1, order_line_id: ol.id }), /anticipo verificado/);
  const withExc = prod.createOrder(db, C(), { output_item_id: pieza, planned_qty: 1, order_line_id: ol.id, deposit_exception: 'Clienta recurrente, Paulina autoriza' });
  assert.ok(withExc.id);
});

test('QA13 conteo: saldo 1 broche, conteo 4 → ajuste +3 sin recepción', () => {
  const { db, loc } = setup();
  const broche = item(db, 'MAT-03.01.08', 'material');
  stock(db, broche, '1', '0.30');
  const cnt = inv.createCount(db, C(), { location_id: loc, cutoff_at: '2026-10-27T12:00:00Z', lines: [{ item_id: broche, counted_qty: '4' }], reason: 'Conteo físico' });
  inv.postCount(db, C(), cnt.id);
  assert.equal(phys(db, broche, loc), '4.00');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM stock_movements WHERE type='recepcion'").get().n, 0);
});

test('QA14 «suficiente material» no crea cantidad', () => {
  const { db, loc } = setup();
  const m = item(db, 'MAT-X', 'material');
  assert.throws(() => inv.createCount(db, C(), { location_id: loc, lines: [{ item_id: m, counted_qty: '' }] }), /no es un saldo/);
  assert.throws(() => inv.createCount(db, C(), { location_id: loc, lines: [{ item_id: m, counted_qty: 'suficiente' }] }), /inválido/);
});

test('QA15 pago mixto 40+60 verificados → saldo 0, sin recargo', () => {
  const { db } = setup();
  const p = item(db, 'T-MIX', 'terminado');
  approve(db, p, '100');
  const o = sales.createOrder(db, C(), { channel: 'presencial', lines: [{ item_id: p, qty: 1 }] });
  const a = money.createPayment(db, C(), { method: 'efectivo', gross: '40', allocations: [{ order_id: o.id, amount: '40' }] });
  const b = money.createPayment(db, C(), { method: 'payphone', gross: '60', allocations: [{ order_id: o.id, amount: '60' }] });
  money.verifyPayment(db, C(), a.id, { verify_evidence: 'Cierre de caja' });
  money.verifyPayment(db, C(), b.id, { verify_evidence: 'Reporte PayPhone' });
  const g = sales.getOrder(db, o.id);
  assert.equal(g.money.balance, '0.00');
  assert.equal(g.total, '100.00');
});

test('QA16 liquidación parcial: un cobro en dos lotes, bruto no se repite', () => {
  const { db } = setup();
  const p = money.createPayment(db, C(), { method: 'payphone', gross: '100' });
  money.verifyPayment(db, C(), p.id, { verify_evidence: 'Reporte' });
  const s1 = money.createSettlement(db, C(), { payments: [{ payment_id: p.id, gross: '60' }], received: '57', commission: '3' });
  assert.equal(s1.difference, '0.00');
  assert.throws(() => money.createSettlement(db, C(), { payments: [{ payment_id: p.id, gross: '50' }], received: '48' }), /superaría/);
  const s2 = money.createSettlement(db, C(), { payments: [{ payment_id: p.id }], received: '38', commission: '2' });
  assert.equal(s2.gross, '40.00');
  money.reconcileSettlement(db, C(), s1.id, { reconcile: true, evidence: 'Estado de cuenta' });
  const k = rep.kpis(db);
  assert.equal(k.por_liquidar, '40.00');
});

test('QA17 anulación con anticipo: libera reserva, crédito por resolver, no borra pago', () => {
  const { db, loc } = setup();
  const p = item(db, 'T-ANU', 'terminado');
  stock(db, p, '1');
  approve(db, p, '30');
  const o = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 1 }] });
  sales.confirmOrder(db, C(), o.id);
  const pay = money.createPayment(db, C(), { method: 'transferencia', gross: '15', allocations: [{ order_id: o.id, amount: '15' }] });
  money.verifyPayment(db, C(), pay.id, { verify_evidence: 'Banco' });
  assert.equal(U.fromM(inv.available(db, p, loc), 0), '0');
  const c = sales.cancelOrder(db, C(), o.id, { reason: 'Clienta desiste' });
  assert.equal(c.status, 'cancelado');
  assert.match(c.warnings[0], /crédito\/reembolso por resolver/);
  assert.equal(U.fromM(inv.available(db, p, loc), 0), '1');
  assert.equal(db.prepare('SELECT status FROM payments WHERE id=?').get(pay.id).status, 'verificado');
  assert.equal(sales.getOrder(db, o.id).money.collection_status, 'crédito a favor');
});

test('QA19 IVA desconocido: no usa 15% ni 0%; bloquea aprobación y cotización fiscal', () => {
  const { db } = setup({ vat: null });
  const p = item(db, 'T-IVA', 'terminado', { ref_cost: '10' });
  const sim = cat.simulatePrice(db, p);
  assert.equal(sim.suggested_pvp, null);
  const pv = cat.createPrice(db, C(), p, { pvp_final: '20' });
  assert.throws(() => cat.transitionPrice(db, C(), pv.id, 'approve', { reason: 'x' }), /IVA/);
  assert.throws(() => sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 1, is_custom: true, unit_price: '20' }] }), /IVA/);
});

test('QA21 importación duplicada: segunda ejecución no duplica', () => {
  const { db } = setup();
  const csv = 'sku,nombre,tipo,unidad,coleccion,alias\nPR-COL-009,Collar Luz,terminado,unidad,Navidad,Racimo|Luz\nPR-X,Sin tipo,,unidad,,\n';
  const pv = rep.previewCatalog(db, csv);
  assert.equal(pv.summary.crear, 1);
  assert.equal(pv.summary.rechazar, 1);
  rep.commitCatalog(db, C(), csv);
  const again = rep.commitCatalog(db, C(), csv);
  assert.equal(again.replayed, true);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM items WHERE sku='PR-COL-009'").get().n, 1);
});

test('QA22 versión antigua: conflicto al editar borrador', () => {
  const { db } = setup();
  const p = item(db, 'T-VER', 'terminado');
  cat.updateItem(db, C(), p, { name: 'Nuevo', expected_version: 1 });
  assert.throws(() => cat.updateItem(db, C(), p, { name: 'Otro', expected_version: 1 }), /cambió/);
});

test('QA23 transferencia y aporte: caja consolidada cambia solo por aporte', () => {
  const { db } = setup();
  money.createMoneyMovement(db, C(), { type: 'aporte', amount: '100', account_id: acc(db, 'Caja efectivo') });
  money.createMoneyMovement(db, C(), { type: 'transferencia', amount: '40', account_id: acc(db, 'Caja efectivo'), to_account_id: acc(db, 'Banco') });
  const total = db.prepare('SELECT SUM(amount) s FROM money_movements').get().s;
  assert.equal(U.money(total), '100.00');
  assert.equal(rep.kpis(db).vendido, '0.00');
});

test('QA24 fecha local: movimiento a las 23:30 de Ecuador cuenta en ese día', () => {
  assert.equal(U.ecDate('2026-10-31T04:30:00Z'), '2026-10-30');
});

test('QA26 margen incompleto: venta visible, margen no determinable', () => {
  const { db } = setup();
  const p = item(db, 'T-SINC', 'terminado');
  inv.openingBalance(db, C(), { item_id: p, qty: '1', evidence: 'Conteo sin costo', cutoff_at: '2026-03-01T00:00:00Z' });
  approve(db, p, '23');
  const o = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 1 }] });
  sales.confirmOrder(db, C(), o.id);
  const ol = sales.getOrder(db, o.id).lines[0];
  sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: ol.id, qty: 1 }], balance_exception: 'Prueba' });
  const k = rep.kpis(db, '2020-01-01', '2030-12-31');
  assert.equal(k.vendido, '23.00');
  assert.equal(k.margen_contribucion, null);
  assert.equal(k.cobertura_costo, '0');
});

test('Descuento: prorrateo con residuo de centavos en última línea; entrega con saldo bloqueada (D04)', () => {
  const { db } = setup();
  const a = item(db, 'T-DA', 'terminado'), b = item(db, 'T-DB', 'terminado'), c = item(db, 'T-DC', 'terminado');
  for (const x of [a, b, c]) { approve(db, x, '10'); stock(db, x, '1'); }
  const o = sales.createOrder(db, C(), { channel: 'feria', discount: '1', discount_reason: 'Feria',
    lines: [{ item_id: a, qty: 1 }, { item_id: b, qty: 1 }, { item_id: c, qty: 1 }] });
  const g = sales.getOrder(db, o.id);
  assert.deepEqual(g.lines.map((l) => l.discount_alloc), ['0.33', '0.33', '0.34']);
  assert.equal(g.total, '29.00');
  sales.confirmOrder(db, C(), o.id);
  assert.throws(() => sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: g.lines[0].id, qty: 1 }] }), /saldo/);
});

test('Entrega parcial y cierre automático al quedar entregado y cubierto', () => {
  const { db } = setup();
  const p = item(db, 'T-PAR', 'terminado');
  stock(db, p, '2'); approve(db, p, '10');
  const o = sales.createOrder(db, C(), { channel: 'whatsapp', lines: [{ item_id: p, qty: 2 }] });
  sales.confirmOrder(db, C(), o.id);
  const pay = money.createPayment(db, C(), { method: 'efectivo', gross: '20', allocations: [{ order_id: o.id, amount: '20' }] });
  money.verifyPayment(db, C(), pay.id, { verify_evidence: 'Caja' });
  const ol = sales.getOrder(db, o.id).lines[0];
  sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: ol.id, qty: 1 }] });
  assert.equal(sales.getOrder(db, o.id).delivery_status, 'parcial');
  sales.dispatch(db, C(), o.id, { lines: [{ order_line_id: ol.id, qty: 1 }] });
  const g = sales.getOrder(db, o.id);
  assert.equal(g.status, 'cerrado');
  assert.equal(rep.kpis(db, '2020-01-01', '2030-12-31').vendido, '20.00');
});
