'use strict';
// Kardex, saldos, reservas, traslados y conteos (RF08–RF10, RB02, RB06).
const U = require('./util');
const { toM, fromM, mul, div, BizError, uuid, nowIso } = U;

function defaultLocation(db) {
  const l = db.prepare("SELECT * FROM locations WHERE type='almacen' AND active=1 ORDER BY rowid LIMIT 1").get();
  if (!l) throw new BizError('RULE', 'No hay ubicación de almacén configurada');
  return l;
}
function quarantineLocation(db) {
  return db.prepare("SELECT * FROM locations WHERE type='cuarentena' AND active=1 ORDER BY rowid LIMIT 1").get() || defaultLocation(db);
}
function physical(db, itemId, locationId) {
  return db.prepare('SELECT COALESCE(SUM(qty),0) q FROM stock_movements WHERE item_id=? AND location_id=?').get(itemId, locationId).q;
}
function reserved(db, itemId, locationId) {
  return db.prepare("SELECT COALESCE(SUM(qty_open),0) q FROM reservations WHERE item_id=? AND location_id=? AND status='activa'").get(itemId, locationId).q;
}
function available(db, itemId, locationId) {
  return physical(db, itemId, locationId) - reserved(db, itemId, locationId);
}

/** Saldos por artículo/ubicación: físico, reservado, disponible (vendible). */
function balances(db, f = {}) {
  let sql = `SELECT i.id item_id, i.sku, i.name, i.type, i.unit, i.min_level, l.id location_id, l.name location, l.sellable,
      COALESCE((SELECT SUM(qty) FROM stock_movements m WHERE m.item_id=i.id AND m.location_id=l.id),0) phys,
      COALESCE((SELECT SUM(qty_open) FROM reservations r WHERE r.item_id=i.id AND r.location_id=l.id AND r.status='activa'),0) res,
      (SELECT avg_cost FROM item_costs c WHERE c.item_id=i.id) avg_cost,
      (SELECT COUNT(*) FROM stock_movements m WHERE m.item_id=i.id AND m.location_id=l.id) nmov
    FROM items i CROSS JOIN locations l WHERE i.type <> 'set_virtual' AND i.status='activo'`;
  const args = [];
  if (f.type) { sql += ' AND i.type=?'; args.push(f.type); }
  if (f.item_id) { sql += ' AND i.id=?'; args.push(f.item_id); }
  if (f.location_id) { sql += ' AND l.id=?'; args.push(f.location_id); }
  if (f.q) { sql += ' AND (i.name LIKE ? OR i.sku LIKE ?)'; args.push(`%${f.q}%`, `%${f.q}%`); }
  sql += ' ORDER BY i.type, i.name, l.name';
  const rows = db.prepare(sql).all(...args).filter((r) => r.nmov > 0 || r.res > 0 || f.item_id);
  return {
    as_of: nowIso(),
    rows: rows.map((r) => ({
      item_id: r.item_id, sku: r.sku, name: r.name, type: r.type, unit: r.unit, location_id: r.location_id, location: r.location,
      sellable: !!r.sellable, physical: fromM(r.phys), reserved: fromM(r.res), available: fromM(r.sellable ? r.phys - r.res : 0),
      avg_cost: fromM(r.avg_cost), valued: r.avg_cost !== null, below_min: r.min_level !== null && r.phys - r.res < r.min_level,
    })),
  };
}

/** Disponibilidad fechada de un artículo vendible (sets se calculan por componentes; nunca tienen saldo propio). */
function availability(db, itemId) {
  const cat = require('./catalog');
  const it = U.get(db, 'items', itemId, 'Artículo');
  const loc = defaultLocation(db);
  if (it.type === 'set_virtual') {
    const b = cat.currentBundle(db, itemId);
    if (!b) return { as_of: nowIso(), item_id: itemId, available: null, note: 'Set sin composición: no determinable' };
    let min = null;
    const comps = b.components.map((c) => {
      const a = available(db, c.component_item_id, loc.id);
      const sets = Math.floor(a / c.qty);
      min = min === null ? sets : Math.min(min, sets);
      return { item_id: c.component_item_id, name: c.name, available: fromM(a), per_set: fromM(c.qty) };
    });
    return { as_of: nowIso(), item_id: itemId, location: loc.name, available: String(Math.max(0, min ?? 0)), components: comps, virtual: true };
  }
  return { as_of: nowIso(), item_id: itemId, location: loc.name, physical: fromM(physical(db, itemId, loc.id)),
    reserved: fromM(reserved(db, itemId, loc.id)), available: fromM(available(db, itemId, loc.id)) };
}

/**
 * Asienta un movimiento inmutable. Salidas validan disponibilidad (sin negativos).
 * Debe llamarse dentro de una transacción.
 */
function postMovement(db, ctx, m) {
  if (!m.qty) throw new BizError('VALIDATION', 'Cantidad de movimiento no puede ser cero');
  if (m.posting_key) {
    const prev = db.prepare('SELECT * FROM stock_movements WHERE posting_key=?').get(m.posting_key);
    if (prev) return prev; // efecto ya asentado (reintento)
  }
  const it = U.get(db, 'items', m.item_id, 'Artículo');
  if (it.type === 'set_virtual') throw new BizError('RULE', 'Un set virtual no tiene saldo propio');
  const costRow = db.prepare('SELECT * FROM item_costs WHERE item_id=?').get(m.item_id);
  let unitCost = m.unit_cost ?? null;
  if (m.qty < 0) {
    const avail = m.ignoreReservations ? physical(db, m.item_id, m.location_id) : available(db, m.item_id, m.location_id);
    if (avail + m.qty < 0) {
      throw new BizError('CONFLICT', `Stock insuficiente de ${it.name}: disponible ${fromM(avail, 2)}, requerido ${fromM(-m.qty, 2)}.`, { code2: 'STOCK' });
    }
    if (unitCost === null && costRow) unitCost = costRow.avg_cost;
    if (costRow && !m.keepValuation) {
      const qv = Math.max(0, costRow.qty_valued + m.qty);
      db.prepare('UPDATE item_costs SET qty_valued=?, updated_at=? WHERE item_id=?').run(qv, nowIso(), m.item_id);
    }
  } else if (!m.keepValuation) {
    // Promedio ponderado móvil; una entrada sin costo no altera el promedio (queda no valorizada).
    if (unitCost !== null) {
      if (!costRow) {
        db.prepare('INSERT INTO item_costs(item_id,avg_cost,qty_valued,updated_at) VALUES (?,?,?,?)').run(m.item_id, unitCost, m.qty, nowIso());
      } else {
        const qv = costRow.qty_valued, avg = costRow.avg_cost ?? 0;
        const newQ = qv + m.qty;
        const newAvg = div(mul(qv, avg) + mul(m.qty, unitCost), newQ);
        db.prepare('UPDATE item_costs SET avg_cost=?, qty_valued=?, updated_at=? WHERE item_id=?').run(newAvg, newQ, nowIso(), m.item_id);
      }
    }
  }
  const id = uuid();
  const t = nowIso();
  db.prepare(`INSERT INTO stock_movements(id,item_id,location_id,qty,unit_cost,type,origin_type,origin_id,posting_key,reversed_movement_id,
    effective_at,created_at,actor,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, m.item_id, m.location_id, m.qty, unitCost, m.type, m.origin_type, m.origin_id, m.posting_key || null,
    m.reversed_movement_id || null, m.effective_at || t, t, ctx.actor || 'sistema', m.note || null);
  return db.prepare('SELECT * FROM stock_movements WHERE id=?').get(id);
}

function kardex(db, itemId, f = {}) {
  const rows = db.prepare(`SELECT m.*, l.name location FROM stock_movements m JOIN locations l ON l.id=m.location_id
    WHERE m.item_id=? ${f.location_id ? 'AND m.location_id=?' : ''} ORDER BY m.effective_at, m.created_at`).all(...[itemId, f.location_id].filter(Boolean));
  let run = 0;
  return rows.map((r) => { run += r.qty; return { ...r, qty: fromM(r.qty), unit_cost: fromM(r.unit_cost), balance: fromM(run) }; });
}

// ---------- Reservas ----------
/** Reserva hasta qty disponible; devuelve {reserved, shortfall}. Dentro de transacción. */
function reserveUpTo(db, ctx, { item_id, location_id, qty, owner_type, owner_id }) {
  const avail = Math.max(0, available(db, item_id, location_id));
  const r = Math.min(avail, qty);
  if (r > 0) {
    db.prepare(`INSERT INTO reservations(id,item_id,location_id,qty,qty_open,owner_type,owner_id,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(uuid(), item_id, location_id, r, r, owner_type, owner_id, nowIso());
  }
  return { reserved: r, shortfall: qty - r };
}
function reservedFor(db, ownerType, ownerId, itemId) {
  return db.prepare(`SELECT COALESCE(SUM(qty_open),0) q FROM reservations WHERE owner_type=? AND owner_id=? AND item_id=? AND status='activa'`)
    .get(ownerType, ownerId, itemId).q;
}
/** Consume o libera reservas de un dueño por qty (FIFO). Devuelve la cantidad efectivamente cubierta por reserva. */
function drawReservation(db, ownerType, ownerId, itemId, qty, newStatus = 'consumida') {
  let left = qty;
  const rows = db.prepare(`SELECT * FROM reservations WHERE owner_type=? AND owner_id=? AND item_id=? AND status='activa' ORDER BY created_at`)
    .all(ownerType, ownerId, itemId);
  for (const r of rows) {
    if (left <= 0) break;
    const take = Math.min(r.qty_open, left);
    const open = r.qty_open - take;
    db.prepare('UPDATE reservations SET qty_open=?, status=? WHERE id=?').run(open, open === 0 ? newStatus : 'activa', r.id);
    left -= take;
  }
  return qty - left;
}
function releaseAll(db, ownerType, ownerId) {
  const n = db.prepare(`UPDATE reservations SET status='liberada', qty_open=0 WHERE owner_type=? AND owner_id=? AND status='activa'`).run(ownerType, ownerId);
  return n.changes;
}
function reservationsOf(db, ownerType, ownerId) {
  return db.prepare(`SELECT r.*, i.name, i.sku FROM reservations r JOIN items i ON i.id=r.item_id WHERE owner_type=? AND owner_id=? ORDER BY r.created_at`)
    .all(ownerType, ownerId).map((r) => ({ ...r, qty: fromM(r.qty), qty_open: fromM(r.qty_open) }));
}

// ---------- Traslados ----------
function transfer(db, ctx, input) {
  U.required(input, ['item_id', 'from_location_id', 'to_location_id', 'qty']);
  if (input.from_location_id === input.to_location_id) throw new BizError('VALIDATION', 'Origen y destino deben ser distintos');
  return U.idempotent(db, ctx, 'stock.transfer', input, () => {
    const qty = toM(input.qty);
    if (!(qty > 0)) throw new BizError('VALIDATION', 'Cantidad debe ser > 0');
    const id = uuid();
    const cost = db.prepare('SELECT avg_cost FROM item_costs WHERE item_id=?').get(input.item_id);
    const uc = cost ? cost.avg_cost : null;
    const base = { item_id: input.item_id, unit_cost: uc, type: 'traslado', origin_type: 'transfer', origin_id: id, keepValuation: true,
      effective_at: input.effective_at, note: input.reason };
    postMovement(db, ctx, { ...base, location_id: input.from_location_id, qty: -qty, posting_key: `transfer:${id}:out` });
    postMovement(db, ctx, { ...base, location_id: input.to_location_id, qty, posting_key: `transfer:${id}:in` });
    const audit_id = U.audit(db, ctx, 'stock.transfer', 'item', input.item_id, input, input.reason);
    return { id, audit_id };
  });
}

// ---------- Conteos físicos (RF09) ----------
function createCount(db, ctx, input) {
  U.required(input, ['location_id', 'lines']);
  return U.idempotent(db, ctx, 'count.create', input, () => {
    const id = uuid();
    const cutoff = input.cutoff_at ? new Date(input.cutoff_at).toISOString() : nowIso();
    db.prepare('INSERT INTO stock_counts(id,location_id,cutoff_at,reason,evidence,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, input.location_id, cutoff, input.reason || null, input.evidence || null, nowIso());
    for (const l of input.lines) {
      if (l.counted_qty === undefined || l.counted_qty === null || l.counted_qty === '') {
        throw new BizError('VALIDATION', 'Cada línea de conteo necesita una cantidad numérica; «hay suficiente» no es un saldo.');
      }
      const sys = db.prepare('SELECT COALESCE(SUM(qty),0) q FROM stock_movements WHERE item_id=? AND location_id=? AND effective_at <= ?')
        .get(l.item_id, input.location_id, cutoff).q;
      const counted = toM(l.counted_qty);
      if (counted < 0) throw new BizError('VALIDATION', 'Conteo no puede ser negativo');
      db.prepare('INSERT INTO stock_count_lines(id,count_id,item_id,system_qty,counted_qty,diff,unit_cost) VALUES (?,?,?,?,?,?,?)')
        .run(uuid(), id, l.item_id, sys, counted, counted - sys, l.unit_cost !== undefined && l.unit_cost !== '' ? toM(l.unit_cost) : null);
    }
    const audit_id = U.audit(db, ctx, 'count.create', 'stock_count', id, { location_id: input.location_id, n: input.lines.length });
    return { id, audit_id };
  });
}
function getCount(db, id) {
  const c = U.get(db, 'stock_counts', id, 'Conteo');
  const lines = db.prepare(`SELECT cl.*, i.name, i.sku, i.unit FROM stock_count_lines cl JOIN items i ON i.id=cl.item_id WHERE count_id=?`).all(id);
  return {
    ...c, lines: lines.map((l) => {
      const after = db.prepare('SELECT COALESCE(SUM(qty),0) q FROM stock_movements WHERE item_id=? AND location_id=? AND effective_at > ? AND origin_id <> ?')
        .get(l.item_id, c.location_id, c.cutoff_at, id).q;
      return { ...l, system_qty: fromM(l.system_qty), counted_qty: fromM(l.counted_qty), diff: fromM(l.diff), unit_cost: fromM(l.unit_cost),
        movements_after_cutoff: fromM(after) };
    }),
  };
}
/** Asienta ajustes por diferencia (motivo obligatorio). Movimientos posteriores al corte no se pisan. */
function postCount(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'count.post', { id }, () => {
    const c = U.get(db, 'stock_counts', id, 'Conteo');
    if (c.status === 'asentado') throw new BizError('RULE', 'Conteo ya asentado');
    const reason = input.reason || c.reason;
    if (!reason) throw new BizError('VALIDATION', 'El ajuste requiere motivo', { fieldErrors: { reason: 'Obligatorio' } });
    const lines = db.prepare('SELECT * FROM stock_count_lines WHERE count_id=?').all(id);
    const effects = [];
    for (const l of lines) {
      if (l.diff === 0) continue;
      const mv = postMovement(db, ctx, {
        item_id: l.item_id, location_id: c.location_id, qty: l.diff, unit_cost: l.diff > 0 ? l.unit_cost : null,
        type: 'ajuste_conteo', origin_type: 'stock_count', origin_id: id, posting_key: `count:${id}:${l.id}`,
        effective_at: c.cutoff_at, note: reason, ignoreReservations: true,
      });
      effects.push({ item_id: l.item_id, qty: fromM(l.diff), movement_id: mv.id });
    }
    db.prepare("UPDATE stock_counts SET status='asentado', posted_at=?, reason=? WHERE id=?").run(nowIso(), reason, id);
    const audit_id = U.audit(db, ctx, 'count.post', 'stock_count', id, { effects }, reason);
    return { id, effects, audit_id };
  });
}

/** Apertura de saldo conciliado (carga inicial con corte y evidencia). */
function openingBalance(db, ctx, input) {
  U.required(input, ['item_id', 'qty', 'evidence', 'cutoff_at']);
  return U.idempotent(db, ctx, 'stock.opening', input, () => {
    const loc = input.location_id || defaultLocation(db).id;
    const prev = db.prepare("SELECT 1 FROM stock_movements WHERE item_id=? AND location_id=? AND type='apertura'").get(input.item_id, loc);
    if (prev) throw new BizError('RULE', 'Ya existe apertura para este artículo y ubicación; corrige con conteo, no con otra apertura.');
    const id = uuid();
    const qty = toM(input.qty);
    if (!(qty > 0)) throw new BizError('VALIDATION', 'Cantidad debe ser > 0');
    postMovement(db, ctx, { item_id: input.item_id, location_id: loc, qty, unit_cost: toM(input.unit_cost), type: 'apertura',
      origin_type: 'opening', origin_id: id, posting_key: `opening:${id}`, effective_at: new Date(input.cutoff_at).toISOString(), note: input.evidence });
    const audit_id = U.audit(db, ctx, 'stock.opening', 'item', input.item_id, input, input.evidence);
    return { id, audit_id };
  });
}

module.exports = {
  defaultLocation, quarantineLocation, physical, reserved, available, balances, availability, postMovement, kardex,
  reserveUpTo, reservedFor, drawReservation, releaseAll, reservationsOf, transfer, createCount, getCount, postCount, openingBalance,
};
