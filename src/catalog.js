'use strict';
// Catálogo, alias, sets, recetas, parámetros, costos y precios (RF02–RF04, RF11, RF30).
const U = require('./util');
const { toM, fromM, money, mul, div, BizError, uuid, nowIso } = U;

const ITEM_TYPES = ['material', 'terminado', 'empaque', 'set_virtual'];
const QUALITY = ['confirmed', 'estimated', 'historical', 'pending'];
const APPROVAL = ['draft', 'proposed', 'approved', 'withdrawn'];
const PRESENTATIONS = ['sin_bolsa', 'con_bolsa'];

// ---------- Parámetros ----------
function currentParam(db, type, at = nowIso()) {
  return db.prepare(`SELECT * FROM parameters WHERE type = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
    ORDER BY valid_from DESC LIMIT 1`).get(type, at, at) || null;
}
function paramValue(db, type, at) {
  const p = currentParam(db, type, at);
  return p ? p.value : null;
}
function listParameters(db) {
  return db.prepare('SELECT * FROM parameters ORDER BY type, valid_from DESC').all().map(fmtParam);
}
function fmtParam(p) {
  return { ...p, value: p.value === null ? null : fromM(p.value) };
}
/** Nueva versión de parámetro: cierra la vigente del mismo tipo (sin solapamiento). */
function setParameter(db, ctx, input) {
  U.required(input, ['type', 'valid_from', 'evidence']);
  return U.idempotent(db, ctx, 'param.set', input, () => {
    const from = new Date(input.valid_from).toISOString();
    const value = input.value === null || input.value === '' || input.value === undefined ? null : toM(input.value);
    const later = db.prepare('SELECT id FROM parameters WHERE type=? AND valid_from >= ?').get(input.type, from);
    if (later) throw new BizError('RULE', 'Ya existe una versión con vigencia igual o posterior; no se reescribe el histórico.');
    db.prepare('UPDATE parameters SET valid_to = ? WHERE type = ? AND (valid_to IS NULL OR valid_to > ?) AND valid_from < ?')
      .run(from, input.type, from, from);
    const id = uuid();
    db.prepare(`INSERT INTO parameters(id,type,value,unit,valid_from,basis,evidence,approved_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, input.type, value, input.unit || null, from, input.basis || null,
      input.evidence, ctx.actor, nowIso());
    const audit_id = U.audit(db, ctx, 'parameter.set', 'parameter', id, { type: input.type, value: input.value }, input.evidence);
    return { id, audit_id };
  });
}

// ---------- Artículos ----------
function fmtItem(db, it) {
  if (!it) return it;
  const cost = db.prepare('SELECT avg_cost FROM item_costs WHERE item_id=?').get(it.id);
  return {
    ...it, ref_cost: fromM(it.ref_cost), min_level: fromM(it.min_level),
    avg_cost: cost && cost.avg_cost !== null ? fromM(cost.avg_cost) : null,
    aliases: db.prepare('SELECT * FROM item_aliases WHERE item_id=?').all(it.id),
  };
}
function listItems(db, f = {}) {
  let sql = 'SELECT i.*, c.name AS collection_name FROM items i LEFT JOIN collections c ON c.id=i.collection_id WHERE 1=1';
  const args = [];
  if (f.type) { sql += ' AND i.type = ?'; args.push(f.type); }
  if (f.status) { sql += ' AND i.status = ?'; args.push(f.status); } else sql += " AND i.status = 'activo'";
  if (f.q) {
    sql += ' AND (i.name LIKE ? OR i.sku LIKE ? OR i.id IN (SELECT item_id FROM item_aliases WHERE alias LIKE ?))';
    const q = `%${f.q}%`; args.push(q, q, q);
  }
  sql += ' ORDER BY i.type, i.name LIMIT 500';
  return db.prepare(sql).all(...args).map((it) => fmtItem(db, it));
}
function createItem(db, ctx, input) {
  U.required(input, ['sku', 'name', 'type']);
  if (!ITEM_TYPES.includes(input.type)) throw new BizError('VALIDATION', 'Tipo de artículo inválido', { fieldErrors: { type: 'Inválido' } });
  return U.idempotent(db, ctx, 'item.create', input, () => {
    if (db.prepare('SELECT 1 FROM items WHERE sku = ?').get(input.sku.trim())) {
      throw new BizError('CONFLICT', `El SKU ${input.sku} ya existe (activo o histórico).`, { fieldErrors: { sku: 'Duplicado' } });
    }
    let collectionId = input.collection_id || null;
    if (!collectionId && input.collection) collectionId = ensureCollection(db, input.collection);
    const id = uuid(), t = nowIso();
    db.prepare(`INSERT INTO items(id,sku,name,type,category,unit,collection_id,quality,approval,ref_cost,ref_cost_source,
      min_level,color,size,provider_code,image_ownership,source,notes,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, input.sku.trim(), input.name.trim(), input.type, input.category || null, input.unit || 'unidad', collectionId,
      QUALITY.includes(input.quality) ? input.quality : 'pending', APPROVAL.includes(input.approval) ? input.approval : 'draft',
      toM(input.ref_cost), input.ref_cost_source || null, toM(input.min_level), input.color || null, input.size || null,
      input.provider_code || null, input.image_ownership || null, input.source || null, input.notes || null, t, t);
    for (const a of input.aliases || []) addAliasRaw(db, id, a);
    const audit_id = U.audit(db, ctx, 'item.create', 'item', id, { sku: input.sku, name: input.name, type: input.type });
    return { id, version: 1, audit_id };
  });
}
function ensureCollection(db, name) {
  const c = db.prepare('SELECT id FROM collections WHERE name = ?').get(name.trim());
  if (c) return c.id;
  const id = uuid();
  db.prepare('INSERT INTO collections(id,name) VALUES (?,?)').run(id, name.trim());
  return id;
}
function updateItem(db, ctx, id, input) {
  return U.tx(db, () => {
    const it = U.get(db, 'items', id, 'Artículo');
    U.checkVersion(it, input.expected_version);
    const fields = ['name', 'category', 'unit', 'quality', 'approval', 'color', 'size', 'provider_code', 'image_ownership', 'source', 'notes', 'ref_cost_source'];
    const sets = [], args = [];
    for (const f of fields) if (input[f] !== undefined) { sets.push(`${f} = ?`); args.push(input[f] === '' ? null : input[f]); }
    if (input.ref_cost !== undefined) { sets.push('ref_cost = ?'); args.push(toM(input.ref_cost)); }
    if (input.min_level !== undefined) { sets.push('min_level = ?'); args.push(toM(input.min_level)); }
    if (input.collection !== undefined) { sets.push('collection_id = ?'); args.push(input.collection ? ensureCollection(db, input.collection) : null); }
    if (input.unit !== undefined && input.unit !== it.unit) {
      const hasMov = db.prepare('SELECT 1 FROM stock_movements WHERE item_id=? LIMIT 1').get(id);
      if (hasMov) throw new BizError('RULE', 'No se cambia la unidad de un artículo con movimientos; crea uno nuevo.');
    }
    if (input.status === 'archivado' || input.status === 'activo') { sets.push('status = ?'); args.push(input.status); }
    if (!sets.length) return { id, version: it.version };
    sets.push('version = version + 1', 'updated_at = ?'); args.push(nowIso(), id);
    db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    const audit_id = U.audit(db, ctx, 'item.update', 'item', id, input, input.reason);
    return { id, version: it.version + 1, audit_id };
  });
}
function addAliasRaw(db, itemId, a) {
  const alias = typeof a === 'string' ? { alias: a } : a;
  if (!alias.alias) return;
  db.prepare('INSERT INTO item_aliases(id,item_id,alias,context,source) VALUES (?,?,?,?,?)')
    .run(uuid(), itemId, alias.alias.trim(), alias.context || null, alias.source || null);
}
function addAlias(db, ctx, itemId, input) {
  U.required(input, ['alias']);
  return U.tx(db, () => {
    U.get(db, 'items', itemId, 'Artículo');
    addAliasRaw(db, itemId, input);
    return { audit_id: U.audit(db, ctx, 'item.alias', 'item', itemId, input) };
  });
}

// ---------- Sets ----------
function currentBundle(db, setItemId) {
  const bv = db.prepare("SELECT * FROM bundle_versions WHERE set_item_id=? AND status='vigente' ORDER BY version DESC LIMIT 1").get(setItemId);
  if (!bv) return null;
  const comps = db.prepare(`SELECT bc.*, i.name, i.sku, i.type FROM bundle_components bc JOIN items i ON i.id=bc.component_item_id
    WHERE bundle_version_id = ?`).all(bv.id);
  return { ...bv, components: comps };
}
function setBundle(db, ctx, setItemId, input) {
  const comps = input.components || [];
  if (!comps.length) throw new BizError('VALIDATION', 'El set necesita componentes');
  return U.idempotent(db, ctx, 'bundle.set', { setItemId, comps }, () => {
    const set = U.get(db, 'items', setItemId, 'Set');
    if (set.type !== 'set_virtual') throw new BizError('RULE', 'Solo un artículo tipo set_virtual tiene composición');
    const seen = new Set();
    for (const c of comps) {
      const comp = U.get(db, 'items', c.item_id, 'Componente');
      if (comp.id === set.id) throw new BizError('RULE', 'Un set no puede contenerse a sí mismo (ciclo)');
      if (comp.type === 'set_virtual') throw new BizError('RULE', 'Un set no puede contener otro set (evita ciclos y doble stock virtual)');
      if (comp.type !== 'terminado') throw new BizError('RULE', `${comp.name}: los componentes de un set son piezas terminadas; la bolsa se define por presentación`);
      if (seen.has(comp.id)) throw new BizError('RULE', `Componente repetido: ${comp.name}`);
      seen.add(comp.id);
      if (!(toM(c.qty) > 0)) throw new BizError('VALIDATION', 'Cantidad de componente debe ser > 0');
    }
    const prev = db.prepare('SELECT MAX(version) v FROM bundle_versions WHERE set_item_id=?').get(setItemId).v || 0;
    db.prepare("UPDATE bundle_versions SET status='reemplazada' WHERE set_item_id=? AND status='vigente'").run(setItemId);
    const id = uuid();
    db.prepare('INSERT INTO bundle_versions(id,set_item_id,version,created_at) VALUES (?,?,?,?)').run(id, setItemId, prev + 1, nowIso());
    const ins = db.prepare('INSERT INTO bundle_components(bundle_version_id,component_item_id,qty) VALUES (?,?,?)');
    for (const c of comps) ins.run(id, c.item_id, toM(c.qty));
    const audit_id = U.audit(db, ctx, 'bundle.version', 'item', setItemId, { version: prev + 1, comps });
    return { id, version: prev + 1, audit_id };
  });
}

/** Expande un artículo vendible en unidades físicas: set → componentes; pieza → sí misma. */
function expandItem(db, itemId, qty) {
  const it = U.get(db, 'items', itemId, 'Artículo');
  if (it.type !== 'set_virtual') return [{ item_id: it.id, name: it.name, qty }];
  const b = currentBundle(db, itemId);
  if (!b) throw new BizError('RULE', `El set ${it.name} no tiene composición definida`);
  return b.components.map((c) => ({ item_id: c.component_item_id, name: c.name, qty: mul(c.qty, qty), per_unit: c.qty }));
}

// ---------- Recetas ----------
function currentRecipe(db, outputItemId) {
  const rv = db.prepare("SELECT * FROM recipe_versions WHERE output_item_id=? AND status='vigente' ORDER BY version DESC LIMIT 1").get(outputItemId);
  if (!rv) return null;
  return recipeDetail(db, rv);
}
function recipeDetail(db, rv) {
  const lines = db.prepare(`SELECT rl.*, i.name, i.sku, i.unit FROM recipe_lines rl JOIN items i ON i.id=rl.material_item_id
    WHERE recipe_version_id=?`).all(rv.id);
  const missing = [];
  if (rv.minutes === null) missing.push('minutos de trabajo');
  for (const l of lines) if (l.qty === null) missing.push(`cantidad de ${l.name}`);
  if (!lines.length) missing.push('materiales');
  return { ...rv, lines, complete: missing.length === 0, missing };
}
function createRecipe(db, ctx, outputItemId, input) {
  return U.idempotent(db, ctx, 'recipe.create', { outputItemId, input }, () => {
    const out = U.get(db, 'items', outputItemId, 'Artículo');
    if (!['terminado', 'empaque'].includes(out.type)) throw new BizError('RULE', 'Solo piezas terminadas o empaques fabricados tienen receta');
    const yieldQty = toM(input.yield_qty ?? 1);
    if (!(yieldQty > 0)) throw new BizError('VALIDATION', 'Rendimiento debe ser > 0');
    for (const l of input.lines || []) {
      const m = U.get(db, 'items', l.material_item_id, 'Material');
      if (m.id === out.id) throw new BizError('RULE', 'Una receta no puede consumir su propio producto (ciclo)');
      if (m.type === 'set_virtual') throw new BizError('RULE', 'Un set no es material de receta');
      if (producesCycle(db, m.id, out.id)) throw new BizError('RULE', `Ciclo productivo detectado con ${m.name}`);
    }
    const prev = db.prepare('SELECT MAX(version) v FROM recipe_versions WHERE output_item_id=?').get(outputItemId).v || 0;
    db.prepare("UPDATE recipe_versions SET status='reemplazada' WHERE output_item_id=? AND status='vigente'").run(outputItemId);
    const id = uuid();
    const minutes = input.minutes === null || input.minutes === '' || input.minutes === undefined ? null : toM(input.minutes);
    db.prepare('INSERT INTO recipe_versions(id,output_item_id,version,yield_qty,minutes,quality,notes,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, outputItemId, prev + 1, yieldQty, minutes, input.quality || 'pending', input.notes || null, nowIso());
    const ins = db.prepare('INSERT INTO recipe_lines(id,recipe_version_id,material_item_id,qty,waste_rate,notes) VALUES (?,?,?,?,?,?)');
    for (const l of input.lines || []) {
      ins.run(uuid(), id, l.material_item_id, l.qty === null || l.qty === '' || l.qty === undefined ? null : toM(l.qty),
        toM(l.waste_rate || 0), l.notes || null);
    }
    const audit_id = U.audit(db, ctx, 'recipe.version', 'item', outputItemId, { version: prev + 1 });
    return { id, version: prev + 1, audit_id };
  });
}
/** ¿La receta vigente de `materialId` (directa o indirectamente) consume `targetId`? */
function producesCycle(db, materialId, targetId, depth = 0) {
  if (depth > 20) return true;
  const r = currentRecipe(db, materialId);
  if (!r) return false;
  return r.lines.some((l) => l.material_item_id === targetId || producesCycle(db, l.material_item_id, targetId, depth + 1));
}

// ---------- Costos ----------
function unitCostOf(db, itemId) {
  const c = db.prepare('SELECT avg_cost FROM item_costs WHERE item_id=?').get(itemId);
  if (c && c.avg_cost !== null) return { value: c.avg_cost, basis: 'promedio ponderado' };
  const it = db.prepare('SELECT ref_cost, ref_cost_source FROM items WHERE id=?').get(itemId);
  if (it && it.ref_cost !== null) return { value: it.ref_cost, basis: it.ref_cost_source || 'costo de referencia' };
  return { value: null, basis: 'desconocido' };
}
function bagItemId(db) {
  const r = db.prepare("SELECT v FROM meta WHERE k='bag_item_id'").get();
  return r ? r.v : null;
}

/**
 * Costo estándar de una unidad vendible (millonésimas) con desglose y faltantes.
 * Nunca convierte desconocido en cero: lo lista en `missing`.
 */
function computeCost(db, itemId, presentation = 'sin_bolsa', at = nowIso(), depth = 0) {
  const it = U.get(db, 'items', itemId, 'Artículo');
  const res = { item_id: itemId, materials: 0, labor: 0, packaging: 0, overhead: 0, components: [], missing: [], lines: [] };
  const rate = paramValue(db, 'labor_rate_hour', at);
  if (it.type === 'set_virtual') {
    const b = currentBundle(db, itemId);
    if (!b) res.missing.push('composición del set');
    for (const c of b ? b.components : []) {
      const cc = computeCost(db, c.component_item_id, 'sin_bolsa', at, depth + 1);
      const part = cc.total === null ? null : mul(cc.total, c.qty);
      res.components.push({ item_id: c.component_item_id, name: c.name, qty: fromM(c.qty), cost: fromM(part), complete: cc.complete });
      if (cc.total !== null) { res.materials += mul(cc.materials, c.qty); res.labor += mul(cc.labor, c.qty); res.overhead += mul(cc.overhead, c.qty); }
      for (const m of cc.missing) res.missing.push(`${c.name}: ${m}`);
    }
  } else {
    const r = currentRecipe(db, itemId);
    if (!r) {
      const uc = unitCostOf(db, itemId);
      if (it.type === 'terminado' || it.type === 'empaque') {
        if (uc.value === null) res.missing.push('receta o costo de referencia');
        else res.materials = uc.value;
      } else if (uc.value === null) res.missing.push('costo del material');
      else res.materials = uc.value;
    } else {
      for (const l of r.lines) {
        const uc = unitCostOf(db, l.material_item_id);
        const qtyWithWaste = l.qty === null ? null : l.qty + mul(l.qty, l.waste_rate);
        let cost = null;
        if (qtyWithWaste !== null && uc.value !== null) cost = div(mul(qtyWithWaste, uc.value), r.yield_qty);
        if (l.qty === null) res.missing.push(`cantidad de ${l.name}`);
        if (uc.value === null) res.missing.push(`costo de ${l.name}`);
        if (cost !== null) res.materials += cost;
        res.lines.push({ name: l.name, qty: fromM(l.qty), unit: l.unit, unit_cost: fromM(uc.value), cost: fromM(cost), basis: uc.basis });
      }
      if (r.minutes === null) res.missing.push('minutos de trabajo');
      else if (rate === null) res.missing.push('tarifa de mano de obra');
      else res.labor = div(div(mul(r.minutes, rate), 60_000_000), r.yield_qty);
      res.minutes = fromM(r.minutes);
      res.recipe_version = r.version;
    }
    if (depth === 0 || it.type !== 'material') {
      const oh = currentParam(db, 'overhead_per_unit', at);
      if (oh && oh.value !== null) res.overhead = oh.value;
      else if (depth === 0) res.missing.push('indirectos asignados (parámetro overhead_per_unit)');
    }
  }
  if (presentation === 'con_bolsa' && depth === 0) {
    const bag = bagItemId(db);
    if (!bag) res.missing.push('artículo Bolsa Rumi no configurado');
    else {
      const bc = computeCost(db, bag, 'sin_bolsa', at, depth + 1);
      if (bc.total === null) res.missing.push('costo de Bolsa Rumi');
      else res.packaging = bc.total;
    }
  }
  const blocking = res.missing.filter((m) => !m.startsWith('indirectos'));
  res.total = blocking.length ? null : res.materials + res.labor + res.packaging + res.overhead;
  res.partial_total = res.materials + res.labor + res.packaging + res.overhead;
  res.complete = res.missing.length === 0;
  return res;
}

/** Simulación de precio (RB: PVP = C / ((1−m)/(1+t) − f)). No aprueba nada. */
function simulatePrice(db, itemId, presentation = 'sin_bolsa', opts = {}) {
  const at = opts.at || nowIso();
  const cost = computeCost(db, itemId, presentation, at);
  const m = opts.margin !== undefined && opts.margin !== '' ? toM(opts.margin) : paramValue(db, 'target_margin', at);
  const tParam = currentParam(db, 'vat_rate', at);
  const t = opts.tax_rate !== undefined && opts.tax_rate !== '' ? toM(opts.tax_rate) : (tParam ? tParam.value : null);
  const fParam = paramValue(db, 'payment_fee_rate', at);
  const f = opts.fee_rate !== undefined && opts.fee_rate !== '' ? toM(opts.fee_rate) : fParam;
  const warnings = [];
  if (!cost.complete) warnings.push('Costo incompleto: ' + cost.missing.join('; '));
  if (t === null) warnings.push('IVA no configurado: no se puede calcular PVP final ni aprobar precio (RF30).');
  if (f === null) warnings.push('Comisión proporcional sin verificar: se calcula sin provisión de comisión.');
  const C = cost.total !== null ? cost.total : (opts.allow_partial ? cost.partial_total : null);
  let pvp = null, neto = null;
  if (C !== null && m !== null && t !== null) {
    const denom = div(1_000_000 - m, 1_000_000 + t) - (f || 0);
    if (denom <= 0) warnings.push('Denominador ≤ 0: cálculo bloqueado.');
    else { pvp = div(C, denom); neto = div(pvp, 1_000_000 + t); }
  }
  return {
    item_id: itemId, presentation,
    cost: {
      materials: money(cost.materials), labor: money(cost.labor), packaging: money(cost.packaging), overhead: money(cost.overhead),
      total: cost.total === null ? null : fromM(cost.total), partial_total: fromM(cost.partial_total), complete: cost.complete,
      missing: cost.missing, lines: cost.lines, components: cost.components, minutes: cost.minutes,
    },
    margin: fromM(m), tax_rate: fromM(t), fee_rate: fromM(f),
    suggested_net: neto === null ? null : money(neto),
    suggested_pvp: pvp === null ? null : money(pvp),
    warnings,
    note: 'Simulación: no crea tarifa vigente. Redondeo comercial requiere aprobación.',
  };
}

function fmtPrice(p) {
  if (!p) return p;
  return { ...p, pvp_final: money(p.pvp_final), cost_total: fromM(p.cost_total), tax_rate: fromM(p.tax_rate), margin: fromM(p.margin),
    breakdown: p.breakdown ? JSON.parse(p.breakdown) : null };
}
function listPrices(db, itemId) {
  return db.prepare('SELECT * FROM price_versions WHERE item_id=? ORDER BY created_at DESC').all(itemId).map(fmtPrice);
}
/** Crea versión de precio (borrador o propuesta). Puede venir de simulación o ser histórica/propuesta importada. */
function createPrice(db, ctx, itemId, input) {
  return U.idempotent(db, ctx, 'price.create', { itemId, input }, () => {
    U.get(db, 'items', itemId, 'Artículo');
    const pres = PRESENTATIONS.includes(input.presentation) ? input.presentation : 'sin_bolsa';
    const sim = simulatePrice(db, itemId, pres, { allow_partial: true });
    const status = input.status === 'proposed' ? 'proposed' : 'draft';
    const id = uuid();
    const pvp = toM(input.pvp_final ?? sim.suggested_pvp);
    db.prepare(`INSERT INTO price_versions(id,item_id,presentation,scenario,status,pvp_final,cost_total,cost_complete,tax_rate,margin,
      breakdown,reason,source,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, itemId, pres, input.scenario || null, status, pvp, toM(sim.cost.total ?? sim.cost.partial_total), sim.cost.complete ? 1 : 0,
      toM(sim.tax_rate), toM(sim.margin), JSON.stringify(sim), input.reason || null, input.source || null, nowIso());
    const audit_id = U.audit(db, ctx, 'price.create', 'price_version', id, { itemId, pres, pvp: input.pvp_final, status });
    return { id, status, audit_id };
  });
}
function transitionPrice(db, ctx, priceId, action, input = {}) {
  return U.idempotent(db, ctx, 'price.' + action, { priceId, input }, () => {
    const p = U.get(db, 'price_versions', priceId, 'Precio');
    U.checkVersion(p, input.expected_version);
    const t = nowIso();
    if (action === 'propose') {
      if (p.status !== 'draft') throw new BizError('RULE', 'Solo un borrador pasa a propuesto');
      db.prepare("UPDATE price_versions SET status='proposed', version=version+1 WHERE id=?").run(priceId);
    } else if (action === 'approve') {
      if (!['draft', 'proposed'].includes(p.status)) throw new BizError('RULE', 'Este precio no puede aprobarse en su estado actual');
      if (!input.reason) throw new BizError('VALIDATION', 'Indica el motivo o evidencia de la aprobación', { fieldErrors: { reason: 'Obligatorio' } });
      const pvp = input.pvp_final !== undefined && input.pvp_final !== '' ? U.roundCents(toM(input.pvp_final)) : p.pvp_final;
      if (!(pvp > 0)) throw new BizError('RULE', 'El PVP final debe ser mayor que cero');
      const from = input.valid_from ? new Date(input.valid_from).toISOString() : t;
      const vat = currentParam(db, 'vat_rate', from);
      if (!vat || vat.value === null) throw new BizError('RULE', 'Falta el IVA vigente: no se aprueba un precio fiscal nuevo (RF30/QA19).');
      // Sin solapamiento: cierra el aprobado vigente de la misma presentación.
      const later = db.prepare(`SELECT 1 FROM price_versions WHERE item_id=? AND presentation=? AND status='approved' AND valid_from >= ?`)
        .get(p.item_id, p.presentation, from);
      if (later) throw new BizError('RULE', 'Existe un precio aprobado con vigencia igual o posterior');
      db.prepare(`UPDATE price_versions SET valid_to=? WHERE item_id=? AND presentation=? AND status='approved' AND (valid_to IS NULL OR valid_to > ?)`)
        .run(from, p.item_id, p.presentation, from);
      db.prepare(`UPDATE price_versions SET status='approved', pvp_final=?, tax_rate=?, valid_from=?, approved_by=?, approved_at=?,
        reason=COALESCE(?, reason), version=version+1 WHERE id=?`).run(pvp, vat.value, from, ctx.actor, t, input.reason, priceId);
    } else if (action === 'withdraw') {
      if (p.status === 'withdrawn') throw new BizError('RULE', 'Ya está retirado');
      db.prepare("UPDATE price_versions SET status='withdrawn', valid_to=COALESCE(valid_to, ?), version=version+1 WHERE id=?").run(t, priceId);
    } else throw new BizError('VALIDATION', 'Acción desconocida');
    const audit_id = U.audit(db, ctx, 'price.' + action, 'price_version', priceId, input, input.reason);
    return { id: priceId, status: db.prepare('SELECT status FROM price_versions WHERE id=?').get(priceId).status, audit_id };
  });
}
function approvedPrice(db, itemId, presentation, at = nowIso()) {
  return db.prepare(`SELECT * FROM price_versions WHERE item_id=? AND presentation=? AND status='approved'
    AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?) ORDER BY valid_from DESC LIMIT 1`).get(itemId, presentation, at, at) || null;
}

module.exports = {
  ITEM_TYPES, PRESENTATIONS, currentParam, paramValue, listParameters, setParameter,
  listItems, fmtItem, createItem, updateItem, addAlias, ensureCollection,
  currentBundle, setBundle, expandItem, currentRecipe, recipeDetail, createRecipe,
  unitCostOf, computeCost, simulatePrice, listPrices, createPrice, transitionPrice, approvedPrice, fmtPrice, bagItemId,
};
