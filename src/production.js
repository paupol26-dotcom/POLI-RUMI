'use strict';
// Órdenes de producción, avances parciales, consumo real, merma y costo (RF11–RF13, RB03).
const U = require('./util');
const { toM, fromM, money, mul, div, BizError, uuid, nowIso } = U;
const inv = require('./inventory');
const cat = require('./catalog');
const { nextCode } = require('./db');

function createOrder(db, ctx, input) {
  U.required(input, ['output_item_id', 'planned_qty']);
  return U.idempotent(db, ctx, 'production.create', input, () => {
    const out = U.get(db, 'items', input.output_item_id, 'Artículo');
    if (!['terminado', 'empaque'].includes(out.type)) throw new BizError('RULE', 'Solo se fabrican piezas terminadas o empaques');
    const planned = toM(input.planned_qty);
    if (!(planned > 0)) throw new BizError('VALIDATION', 'Cantidad planificada debe ser > 0');
    const recipe = cat.currentRecipe(db, out.id);
    const rate = cat.paramValue(db, 'labor_rate_hour');
    const warnings = [];
    if (!recipe) warnings.push('Sin receta: los consumos se registrarán manualmente y no hay promesa automática de fecha.');
    else if (!recipe.complete) warnings.push('Receta incompleta (' + recipe.missing.join(', ') + '): no se promete fecha automáticamente.');
    let depositException = null;
    if (input.order_line_id) {
      const ol = U.get(db, 'order_lines', input.order_line_id, 'Línea de pedido');
      if (ol.is_custom) {
        const sales = require('./sales');
        const st = sales.orderMoney(db, ol.order_id);
        if (st.verified < st.required_deposit) {
          if (!input.deposit_exception) {
            throw new BizError('RULE', `Personalizado sin anticipo verificado (requerido ${money(st.required_deposit)}, verificado ${money(st.verified)}). Registra excepción motivada para iniciar.`);
          }
          depositException = input.deposit_exception;
        }
      }
    }
    const id = uuid(), code = nextCode(db, 'FAB');
    db.prepare(`INSERT INTO production_orders(id,code,output_item_id,recipe_version_id,recipe_snapshot,labor_rate,planned_qty,order_line_id,planned_date,
      deposit_exception,location_id,notes,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, code, out.id, recipe?.id || null, recipe ? JSON.stringify(recipe) : null, rate, planned, input.order_line_id || null,
      input.planned_date || null, depositException, input.location_id || inv.defaultLocation(db).id, input.notes || null, nowIso());
    const audit_id = U.audit(db, ctx, 'production.create', 'production_order', id, { code, planned: input.planned_qty }, depositException);
    return { id, code, status: 'planificada', warnings, audit_id };
  });
}

/** Necesidades de materiales previstas para la cantidad pendiente. */
function requirements(db, po, qty) {
  const r = po.recipe_snapshot ? JSON.parse(po.recipe_snapshot) : null;
  if (!r) return [];
  return r.lines.map((l) => {
    const need = l.qty === null ? null : div(mul(l.qty + mul(l.qty, l.waste_rate), qty), r.yield_qty);
    const avail = inv.available(db, l.material_item_id, po.location_id) + inv.reservedFor(db, 'production', po.id, l.material_item_id);
    return { material_item_id: l.material_item_id, name: l.name, unit: l.unit, need, available: avail,
      shortfall: need === null ? null : Math.max(0, need - avail) };
  });
}

function getOrder(db, id) {
  const po = U.get(db, 'production_orders', id, 'Orden de producción');
  const out = db.prepare('SELECT id,name,sku,unit,type FROM items WHERE id=?').get(po.output_item_id);
  const remaining = po.planned_qty - po.done_good - po.done_defect;
  const recipe = po.recipe_snapshot ? JSON.parse(po.recipe_snapshot) : null;
  const progress = db.prepare('SELECT * FROM production_progress WHERE production_order_id=? ORDER BY effective_at').all(id);
  return {
    ...po, output: out, recipe, recipe_snapshot: undefined,
    planned_qty: fromM(po.planned_qty), done_good: fromM(po.done_good), done_defect: fromM(po.done_defect), remaining: fromM(remaining),
    labor_rate: fromM(po.labor_rate),
    minutes_remaining: recipe && recipe.minutes !== null ? fromM(div(mul(recipe.minutes, remaining), recipe.yield_qty), 0) : null,
    requirements: requirements(db, po, Math.max(0, remaining)).map((r) => ({ ...r, need: fromM(r.need), available: fromM(r.available), shortfall: fromM(r.shortfall) })),
    reservations: inv.reservationsOf(db, 'production', id),
    progress: progress.map((p) => ({ ...p, qty_good: fromM(p.qty_good), qty_defect: fromM(p.qty_defect), minutes: fromM(p.minutes, 0),
      material_cost: money(p.material_cost), labor_cost: money(p.labor_cost), unit_cost: fromM(p.unit_cost), usages: JSON.parse(p.usages || '[]') })),
  };
}
function listOrders(db, f = {}) {
  const rows = db.prepare(`SELECT id FROM production_orders ${f.open ? "WHERE status IN ('planificada','en_proceso')" : ''} ORDER BY created_at DESC LIMIT 300`).all();
  return rows.map((r) => getOrder(db, r.id));
}

/** Reserva explícita de materiales para lo pendiente (no descuenta). */
function reserveMaterials(db, ctx, id) {
  return U.idempotent(db, ctx, 'production.reserve', { id }, () => {
    const po = U.get(db, 'production_orders', id, 'Orden');
    if (!['planificada', 'en_proceso'].includes(po.status)) throw new BizError('RULE', 'Orden cerrada');
    const recipe = po.recipe_snapshot ? JSON.parse(po.recipe_snapshot) : null;
    if (!recipe || !recipe.complete) throw new BizError('RULE', 'Receta incompleta: no se reservan materiales automáticamente');
    inv.releaseAll(db, 'production', id);
    const remaining = po.planned_qty - po.done_good - po.done_defect;
    const result = [];
    for (const r of requirements(db, po, remaining)) {
      const x = inv.reserveUpTo(db, ctx, { item_id: r.material_item_id, location_id: po.location_id, qty: r.need, owner_type: 'production', owner_id: id });
      result.push({ name: r.name, reserved: fromM(x.reserved), shortfall: fromM(x.shortfall) });
    }
    return { id, result, audit_id: U.audit(db, ctx, 'production.reserve', 'production_order', id, { result }) };
  });
}

/**
 * Avance: registra consumo real (por defecto el de receta), unidades buenas/defectuosas y minutos.
 * Materiales salen una vez; terminado entra con costo = (materiales + trabajo) / unidades producidas.
 * Defectuosas entran a cuarentena (no vendibles).
 */
function recordProgress(db, ctx, id, input) {
  return U.idempotent(db, ctx, 'production.progress', { id, input }, () => {
    const po = U.get(db, 'production_orders', id, 'Orden');
    U.checkVersion(po, input.expected_version);
    if (!['planificada', 'en_proceso'].includes(po.status)) throw new BizError('RULE', 'La orden no admite avances');
    const good = toM(input.qty_good) || 0, defect = toM(input.qty_defect) || 0;
    if (good < 0 || defect < 0 || good + defect <= 0) throw new BizError('VALIDATION', 'Indica unidades buenas y/o defectuosas (> 0)');
    const remaining = po.planned_qty - po.done_good - po.done_defect;
    if (good + defect > remaining && !input.allow_over) throw new BizError('RULE', `El avance supera lo pendiente (${fromM(remaining, 2)}).`);
    const recipe = po.recipe_snapshot ? JSON.parse(po.recipe_snapshot) : null;
    // Consumos: los indicados o los de receta. Desconocido no equivale a 0.
    let usages = input.usages;
    if (!usages) {
      if (!recipe) throw new BizError('VALIDATION', 'Sin receta: indica los consumos reales');
      if (!recipe.complete) throw new BizError('RULE', 'Receta incompleta: indica los consumos reales en vez de asumir cantidades');
      usages = requirements(db, po, good + defect).map((r) => ({ item_id: r.material_item_id, qty: fromM(r.need) }));
    }
    const pid = uuid();
    const at = input.effective_at || nowIso();
    let materialCost = 0, costKnown = true;
    const used = [];
    for (const u of usages) {
      const qty = toM(u.qty);
      if (qty === null || qty < 0) throw new BizError('VALIDATION', 'Consumo inválido');
      if (qty === 0) continue;
      inv.drawReservation(db, 'production', id, u.item_id, qty);
      const mv = inv.postMovement(db, ctx, { item_id: u.item_id, location_id: po.location_id, qty: -qty, type: 'consumo_produccion',
        origin_type: 'production_progress', origin_id: pid, posting_key: `prod:${pid}:${u.item_id}`, effective_at: at });
      if (mv.unit_cost === null) costKnown = false; else materialCost += mul(qty, mv.unit_cost);
      used.push({ item_id: u.item_id, qty: fromM(qty), unit_cost: fromM(mv.unit_cost) });
    }
    const minutes = input.minutes !== undefined && input.minutes !== '' ? toM(input.minutes)
      : (recipe && recipe.minutes !== null ? div(mul(recipe.minutes, good + defect), recipe.yield_qty) : null);
    let laborCost = 0;
    if (minutes === null || po.labor_rate === null) costKnown = false;
    else laborCost = div(mul(minutes, po.labor_rate), 60_000_000);
    const units = good + defect;
    const unitCost = costKnown ? div(materialCost + laborCost, units) : null;
    if (good > 0) {
      inv.postMovement(db, ctx, { item_id: po.output_item_id, location_id: po.location_id, qty: good, unit_cost: unitCost, type: 'produccion',
        origin_type: 'production_progress', origin_id: pid, posting_key: `prod:${pid}:out`, effective_at: at });
    }
    if (defect > 0) {
      inv.postMovement(db, ctx, { item_id: po.output_item_id, location_id: inv.quarantineLocation(db).id, qty: defect, unit_cost: unitCost,
        type: 'produccion_defectuosa', origin_type: 'production_progress', origin_id: pid, posting_key: `prod:${pid}:defect`, effective_at: at,
        keepValuation: true, note: input.defect_note || 'Unidad defectuosa: cuarentena/retrabajo' });
    }
    db.prepare(`INSERT INTO production_progress(id,production_order_id,qty_good,qty_defect,minutes,material_cost,labor_cost,unit_cost,usages,effective_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(pid, id, good, defect, minutes, materialCost, laborCost, unitCost, JSON.stringify(used), at, nowIso());
    const doneG = po.done_good + good, doneD = po.done_defect + defect;
    const finished = doneG + doneD >= po.planned_qty;
    db.prepare('UPDATE production_orders SET done_good=?, done_defect=?, status=?, version=version+1 WHERE id=?')
      .run(doneG, doneD, finished ? 'terminada' : 'en_proceso', id);
    if (finished) inv.releaseAll(db, 'production', id);
    // Producción ligada a pedido: intenta reservar lo producido para esa línea.
    if (po.order_line_id && good > 0) {
      const sales = require('./sales');
      sales.reserveLine(db, ctx, po.order_line_id);
    }
    const audit_id = U.audit(db, ctx, 'production.progress', 'production_order', id, { pid, good: input.qty_good, defect: input.qty_defect });
    return { id: pid, production_order_id: id, status: finished ? 'terminada' : 'en_proceso', unit_cost: fromM(unitCost), cost_known: costKnown, audit_id };
  });
}

/** Cancela lo pendiente: libera reservas; lo ya transformado no se restituye. */
function cancelRemaining(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'production.cancel', { id }, () => {
    const po = U.get(db, 'production_orders', id, 'Orden');
    if (!input.reason) throw new BizError('VALIDATION', 'Motivo obligatorio');
    if (!['planificada', 'en_proceso'].includes(po.status)) throw new BizError('RULE', 'La orden ya está cerrada');
    inv.releaseAll(db, 'production', id);
    const status = po.done_good + po.done_defect > 0 ? 'terminada' : 'cancelada';
    db.prepare('UPDATE production_orders SET status=?, notes=COALESCE(notes||\' · \',\'\')||?, version=version+1 WHERE id=?').run(status, 'Cancelado remanente: ' + input.reason, id);
    return { id, status, audit_id: U.audit(db, ctx, 'production.cancel', 'production_order', id, null, input.reason) };
  });
}

/** Capacidad: mínimo de cocientes material disponible/consumo; con datos incompletos «no determinable». */
function capacity(db, itemId) {
  const r = cat.currentRecipe(db, itemId);
  if (!r) return { item_id: itemId, capacity: null, reason: 'Sin receta: no determinable' };
  if (!r.complete) return { item_id: itemId, capacity: null, reason: 'Receta incompleta (' + r.missing.join(', ') + '): no determinable' };
  const loc = inv.defaultLocation(db);
  let min = null;
  const detail = r.lines.map((l) => {
    const per = div(l.qty + mul(l.qty, l.waste_rate), r.yield_qty);
    const a = inv.available(db, l.material_item_id, loc.id);
    const n = per > 0 ? Math.floor(a / per) : Infinity;
    min = min === null ? n : Math.min(min, n);
    return { name: l.name, available: fromM(a), per_unit: fromM(per), units: n === Infinity ? null : n };
  });
  return { item_id: itemId, capacity: min, minutes_per_unit: fromM(div(r.minutes, r.yield_qty), 0), detail };
}

module.exports = { createOrder, getOrder, listOrders, reserveMaterials, recordProgress, cancelRemaining, capacity };
