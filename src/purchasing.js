'use strict';
// Proveedores, compras, recepciones parciales, devoluciones, pagos a proveedor y bienes (RF05–RF07).
const U = require('./util');
const { toM, fromM, money, mul, div, BizError, uuid, nowIso } = U;
const inv = require('./inventory');
const { nextCode } = require('./db');

const CLASSES = ['materia_prima', 'empaque', 'producto', 'bien_reutilizable', 'servicio'];
const STOCK_CLASSES = ['materia_prima', 'empaque', 'producto'];

function listSuppliers(db) {
  return db.prepare('SELECT id,name,contact,notes,created_at, CASE WHEN tax_id IS NULL THEN NULL ELSE 1 END has_tax_id FROM suppliers ORDER BY name').all();
}
function createSupplier(db, ctx, input) {
  U.required(input, ['name']);
  return U.idempotent(db, ctx, 'supplier.create', input, () => {
    if (input.tax_id && db.prepare('SELECT 1 FROM suppliers WHERE tax_id=?').get(String(input.tax_id))) {
      throw new BizError('CONFLICT', 'Ya existe un proveedor con esa identificación');
    }
    const id = uuid();
    db.prepare('INSERT INTO suppliers(id,name,tax_id,contact,notes,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, input.name.trim(), input.tax_id ? String(input.tax_id) : null, input.contact || null, input.notes || null, nowIso());
    return { id, audit_id: U.audit(db, ctx, 'supplier.create', 'supplier', id, input) };
  });
}

function purchaseTotals(lines, shipping) {
  let subtotal = 0, tax = 0;
  for (const l of lines) { subtotal += l.line_total; tax += l.tax; }
  return { subtotal, tax, total: subtotal + tax + shipping };
}

function createPurchase(db, ctx, input) {
  U.required(input, ['supplier_id', 'date', 'lines']);
  if (!input.lines.length) throw new BizError('VALIDATION', 'La compra necesita al menos una línea');
  return U.idempotent(db, ctx, 'purchase.create', input, () => {
    U.get(db, 'suppliers', input.supplier_id, 'Proveedor');
    const lines = input.lines.map((l, i) => {
      if (!CLASSES.includes(l.classification)) throw new BizError('VALIDATION', `Línea ${i + 1}: clasificación inválida`);
      if (STOCK_CLASSES.includes(l.classification) && !l.item_id) throw new BizError('VALIDATION', `Línea ${i + 1}: un artículo inventariable necesita artículo del catálogo`);
      const qty = toM(l.qty), price = toM(l.unit_price), disc = toM(l.discount) || 0;
      if (!(qty > 0)) throw new BizError('VALIDATION', `Línea ${i + 1}: cantidad debe ser > 0`);
      if (price === null || price < 0) throw new BizError('VALIDATION', `Línea ${i + 1}: precio inválido`);
      let factor = toM(l.conversion_factor);
      let item = null;
      if (l.item_id) {
        item = U.get(db, 'items', l.item_id, 'Artículo');
        if ((l.unit || item.unit) === item.unit && factor === null) factor = 1_000_000;
      }
      if (factor !== null && !(factor > 0)) throw new BizError('VALIDATION', `Línea ${i + 1}: factor de conversión debe ser > 0`);
      return { id: uuid(), item_id: l.item_id || null, classification: l.classification, description: l.description || item?.name || 'Sin descripción',
        qty, unit: l.unit || item?.unit || 'unidad', conversion_factor: factor, unit_price: price, discount: disc,
        tax: toM(l.tax) || 0, line_total: mul(qty, price) - disc };
    });
    const shipping = toM(input.shipping) || 0;
    const tot = purchaseTotals(lines, shipping);
    const warnings = [];
    if (input.doc_total !== undefined && input.doc_total !== '' && U.roundCents(toM(input.doc_total)) !== U.roundCents(tot.total)) {
      warnings.push(`El total calculado ${money(tot.total)} no cuadra con el total del documento ${input.doc_total}.`);
    }
    const id = uuid();
    const code = nextCode(db, 'COM');
    try {
      db.prepare(`INSERT INTO purchases(id,code,supplier_id,doc_type,doc_number,date,status,subtotal,tax,shipping,total,is_historical,notes,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, code, input.supplier_id, input.doc_type || 'factura', input.doc_number || null,
        input.date, input.confirm ? 'confirmada' : 'borrador', tot.subtotal, tot.tax, shipping, tot.total, input.is_historical ? 1 : 0,
        input.notes || null, nowIso());
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new BizError('CONFLICT', 'Ya existe una compra con ese proveedor, tipo y número de documento.');
      throw e;
    }
    const ins = db.prepare(`INSERT INTO purchase_lines(id,purchase_id,item_id,classification,description,qty,unit,conversion_factor,unit_price,discount,tax,line_total)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const l of lines) ins.run(l.id, id, l.item_id, l.classification, l.description, l.qty, l.unit, l.conversion_factor, l.unit_price, l.discount, l.tax, l.line_total);
    const audit_id = U.audit(db, ctx, 'purchase.create', 'purchase', id, { code, total: money(tot.total) });
    return { id, code, status: input.confirm ? 'confirmada' : 'borrador', total: money(tot.total), warnings, audit_id };
  });
}

function getPurchase(db, id) {
  const p = U.get(db, 'purchases', id, 'Compra');
  const sup = db.prepare('SELECT id,name FROM suppliers WHERE id=?').get(p.supplier_id);
  const lines = db.prepare('SELECT pl.*, i.name item_name, i.unit item_unit FROM purchase_lines pl LEFT JOIN items i ON i.id=pl.item_id WHERE purchase_id=?').all(id);
  const paid = -db.prepare("SELECT COALESCE(SUM(amount),0) s FROM money_movements WHERE origin_type='purchase' AND origin_id=?").get(id).s;
  const receipts = db.prepare('SELECT r.*, l.name location FROM receipts r JOIN locations l ON l.id=r.location_id WHERE purchase_id=? ORDER BY date').all(id);
  const stockLines = lines.filter((l) => STOCK_CLASSES.includes(l.classification) || l.classification === 'bien_reutilizable');
  const fully = stockLines.every((l) => l.qty_received_base >= mul(l.qty, l.conversion_factor ?? 1_000_000));
  const any = stockLines.some((l) => l.qty_received_base > 0);
  return {
    ...p, supplier: sup, subtotal: money(p.subtotal), tax: money(p.tax), shipping: money(p.shipping), total: money(p.total),
    paid: money(paid), balance: money(p.total - paid),
    payment_status: paid <= 0 ? 'sin pago' : paid >= p.total ? 'pagada' : 'pago parcial',
    receipt_status: !stockLines.length ? 'no aplica' : fully ? 'recibida' : any ? 'recepción parcial' : 'por recibir',
    lines: lines.map((l) => {
      const factor = l.conversion_factor;
      const orderedBase = factor === null ? null : mul(l.qty, factor);
      return { ...l, qty: fromM(l.qty), unit_price: fromM(l.unit_price), discount: money(l.discount), tax: money(l.tax), line_total: money(l.line_total),
        conversion_factor: fromM(factor), ordered_base: fromM(orderedBase), received_base: fromM(l.qty_received_base),
        pending_base: orderedBase === null ? null : fromM(orderedBase - l.qty_received_base), returned_base: fromM(l.qty_returned_base) };
    }),
    receipts,
  };
}
function listPurchases(db) {
  return db.prepare('SELECT p.id FROM purchases p ORDER BY date DESC, created_at DESC LIMIT 300').all().map((r) => {
    const p = getPurchase(db, r.id);
    delete p.lines; return p;
  });
}
function confirmPurchase(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'purchase.confirm', { id }, () => {
    const p = U.get(db, 'purchases', id, 'Compra');
    U.checkVersion(p, input.expected_version);
    if (p.status !== 'borrador') throw new BizError('RULE', 'Solo un borrador se confirma');
    db.prepare("UPDATE purchases SET status='confirmada', version=version+1 WHERE id=?").run(id);
    return { id, status: 'confirmada', audit_id: U.audit(db, ctx, 'purchase.confirm', 'purchase', id) };
  });
}
function cancelPurchase(db, ctx, id, input = {}) {
  return U.tx(db, () => {
    const p = U.get(db, 'purchases', id, 'Compra');
    if (db.prepare('SELECT 1 FROM receipts WHERE purchase_id=?').get(id)) throw new BizError('RULE', 'La compra tiene recepciones; usa devolución a proveedor.');
    if (!input.reason) throw new BizError('VALIDATION', 'Motivo obligatorio');
    db.prepare("UPDATE purchases SET status='cancelada', version=version+1 WHERE id=?").run(id);
    return { id, status: 'cancelada', audit_id: U.audit(db, ctx, 'purchase.cancel', 'purchase', id, null, input.reason) };
  });
}

/**
 * Recepción parcial: cada línea con qty en unidad de compra. Crea movimientos de entrada con costo neto
 * (incluye prorrateo de envío). Bienes reutilizables se registran como bienes, no como stock.
 */
function receivePurchase(db, ctx, id, input) {
  U.required(input, ['lines']);
  return U.idempotent(db, ctx, 'purchase.receive', { id, input }, () => {
    const p = U.get(db, 'purchases', id, 'Compra');
    if (p.status !== 'confirmada') throw new BizError('RULE', 'Solo una compra confirmada se recibe');
    if (p.is_historical) throw new BizError('RULE', 'Compra histórica: no se convierte en stock actual. Registra un conteo/apertura.');
    const loc = input.location_id || inv.defaultLocation(db).id;
    const allLines = db.prepare('SELECT * FROM purchase_lines WHERE purchase_id=?').all(id);
    const valuedTotal = allLines.filter((l) => STOCK_CLASSES.includes(l.classification)).reduce((s, l) => s + l.line_total, 0);
    const rid = uuid();
    const date = input.date || nowIso();
    db.prepare('INSERT INTO receipts(id,purchase_id,date,location_id,notes,created_at) VALUES (?,?,?,?,?,?)').run(rid, id, date, loc, input.notes || null, nowIso());
    const effects = [];
    for (const rl of input.lines) {
      const l = allLines.find((x) => x.id === rl.purchase_line_id);
      if (!l) throw new BizError('VALIDATION', 'Línea de compra inexistente');
      const qtyPU = toM(rl.qty);
      if (!(qtyPU > 0)) continue;
      if (l.classification === 'servicio') throw new BizError('RULE', `${l.description}: un servicio no genera unidades`);
      if (l.conversion_factor === null) {
        throw new BizError('RULE', `${l.description}: falta el factor de conversión validado de ${l.unit} a la unidad base. No se convierte sin evidencia (QA03).`);
      }
      const qtyBase = mul(qtyPU, l.conversion_factor);
      const orderedBase = mul(l.qty, l.conversion_factor);
      if (l.qty_received_base + qtyBase > orderedBase) {
        throw new BizError('RULE', `${l.description}: lo recibido superaría lo comprado (${fromM(orderedBase, 2)}).`);
      }
      // Costo unitario base = (neto de línea + envío prorrateado) / cantidad base comprada
      const shipShare = valuedTotal > 0 && STOCK_CLASSES.includes(l.classification) ? div(mul(p.shipping, l.line_total), valuedTotal) : 0;
      const unitCost = div(l.line_total + shipShare, orderedBase);
      db.prepare('INSERT INTO receipt_lines(id,receipt_id,purchase_line_id,qty_base,unit_cost) VALUES (?,?,?,?,?)').run(uuid(), rid, l.id, qtyBase, unitCost);
      db.prepare('UPDATE purchase_lines SET qty_received_base = qty_received_base + ? WHERE id=?').run(qtyBase, l.id);
      if (l.classification === 'bien_reutilizable') {
        const n = Math.round(qtyBase / 1_000_000);
        for (let k = 0; k < Math.max(1, n); k++) {
          const aid = uuid();
          db.prepare('INSERT INTO assets(id,name,purchase_line_id,acquired_at,cost,location_id,created_at) VALUES (?,?,?,?,?,?,?)')
            .run(aid, l.description, l.id, date, unitCost, loc, nowIso());
          effects.push({ asset_id: aid, name: l.description });
        }
      } else {
        const mv = inv.postMovement(db, ctx, { item_id: l.item_id, location_id: loc, qty: qtyBase, unit_cost: unitCost, type: 'recepcion',
          origin_type: 'receipt', origin_id: rid, posting_key: `receipt:${rid}:${l.id}`, effective_at: date });
        effects.push({ item_id: l.item_id, qty: fromM(qtyBase), unit_cost: fromM(unitCost), movement_id: mv.id });
      }
    }
    const audit_id = U.audit(db, ctx, 'purchase.receive', 'purchase', id, { receipt: rid, effects });
    return { id: rid, purchase_id: id, effects, audit_id };
  });
}

/** Devolución a proveedor: no excede lo recibido no consumido; no implica reembolso. */
function returnToSupplier(db, ctx, purchaseLineId, input) {
  U.required(input, ['qty_base', 'reason']);
  return U.idempotent(db, ctx, 'purchase.return', { purchaseLineId, input }, () => {
    const l = U.get(db, 'purchase_lines', purchaseLineId, 'Línea');
    const qty = toM(input.qty_base);
    if (!(qty > 0)) throw new BizError('VALIDATION', 'Cantidad debe ser > 0');
    if (l.qty_returned_base + qty > l.qty_received_base) throw new BizError('RULE', 'No se devuelve más de lo recibido');
    const loc = input.location_id || inv.defaultLocation(db).id;
    const id = uuid();
    inv.postMovement(db, ctx, { item_id: l.item_id, location_id: loc, qty: -qty, type: 'devolucion_proveedor', origin_type: 'supplier_return',
      origin_id: id, posting_key: `sret:${id}`, note: input.reason });
    db.prepare('UPDATE purchase_lines SET qty_returned_base = qty_returned_base + ? WHERE id=?').run(qty, purchaseLineId);
    return { id, audit_id: U.audit(db, ctx, 'purchase.return', 'purchase_line', purchaseLineId, input, input.reason) };
  });
}

function listAssets(db) {
  return db.prepare('SELECT a.*, l.name location FROM assets a LEFT JOIN locations l ON l.id=a.location_id ORDER BY a.created_at DESC').all()
    .map((a) => ({ ...a, cost: money(a.cost) }));
}
function createAsset(db, ctx, input) {
  U.required(input, ['name']);
  return U.tx(db, () => {
    const id = uuid();
    db.prepare('INSERT INTO assets(id,name,acquired_at,cost,location_id,state,notes,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, input.name, input.acquired_at || null, toM(input.cost), input.location_id || null, input.state || 'en_uso', input.notes || null, nowIso());
    return { id, audit_id: U.audit(db, ctx, 'asset.create', 'asset', id, input) };
  });
}
function updateAsset(db, ctx, id, input) {
  return U.tx(db, () => {
    U.get(db, 'assets', id, 'Bien');
    if (input.state === 'baja' && !input.reason) throw new BizError('VALIDATION', 'La baja requiere motivo');
    db.prepare('UPDATE assets SET state=COALESCE(?,state), location_id=COALESCE(?,location_id), notes=COALESCE(?,notes), disposed_at=CASE WHEN ?=\'baja\' THEN ? ELSE disposed_at END WHERE id=?')
      .run(input.state || null, input.location_id || null, input.notes || null, input.state || '', nowIso(), id);
    return { id, audit_id: U.audit(db, ctx, 'asset.update', 'asset', id, input, input.reason) };
  });
}

module.exports = { CLASSES, listSuppliers, createSupplier, createPurchase, getPurchase, listPurchases, confirmPurchase, cancelPurchase,
  receivePurchase, returnToSupplier, listAssets, createAsset, updateAsset };
