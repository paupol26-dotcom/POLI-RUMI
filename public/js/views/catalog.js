// Catálogo, ficha de producto, sets, recetas, costos y precios (RF02–RF04, RF11).
import { add, api, h, form, modal, table, chip, usd, qty, date, toast, label, opts, warnings, dl, errorText, tabs, ecToIso } from '../core.js';
import { state, rerender } from '../main.js';

const TYPE_LABEL = { material: 'Material', terminado: 'Pieza terminada', empaque: 'Empaque', set_virtual: 'Set' };

export async function list(filter = {}) {
  const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
  const items = await api('GET', '/items' + (qs ? '?' + qs : ''));
  const root = h('div');
  const typeSel = h('select', { 'aria-label': 'Tipo', onchange: async () => root.replaceWith(await list({ ...filter, type: typeSel.value })) },
    [['', 'Todos los tipos'], ...Object.entries(TYPE_LABEL)].map(([v, t]) => h('option', { value: v, selected: filter.type === v }, t)));
  const statusSel = h('select', { 'aria-label': 'Estado', onchange: async () => root.replaceWith(await list({ ...filter, status: statusSel.value })) },
    [['', 'Activos'], ['archivado', 'Archivados']].map(([v, t]) => h('option', { value: v, selected: filter.status === v }, t)));
  add(root, 
    h('div', { class: 'row between' }, h('h1', {}, 'Catálogo y precios'), h('button', { class: 'btn', onclick: () => newItem() }, '+ Nuevo artículo')),
    h('div', { class: 'row', style: 'margin-bottom:1rem' }, typeSel, statusSel),
    h('div', { class: 'card' }, table([
      { label: 'Artículo', render: (i) => h('div', {}, h('strong', {}, i.name), h('div', { class: 'small muted' }, `${i.sku} · ${i.collection_name || 'sin colección'}`)) },
      { label: 'Tipo', render: (i) => TYPE_LABEL[i.type] },
      { label: 'Unidad', key: 'unit' },
      { label: 'Estado', render: (i) => h('span', {}, chip(i.approval), ' ', chip(i.quality)) },
      { label: 'Costo prom.', render: (i) => i.avg_cost ? usd(i.avg_cost) : (i.ref_cost ? `${usd(i.ref_cost)} ref.` : '—'), num: true },
    ], items, { onRow: (i) => { location.hash = '#/item/' + i.id; }, empty: 'Aún no hay artículos. Crea uno o importa el catálogo candidato.' })));
  return root;
}

export function newItem(defaults = {}) {
  const dlg = modal('Nuevo artículo', form([
    { name: 'type', label: 'Tipo', type: 'select', required: true, value: defaults.type || 'terminado', options: Object.entries(TYPE_LABEL) },
    { name: 'sku', label: 'SKU', required: true, help: 'Único; no se reutiliza aunque se archive. Ej.: PR-COL-001' },
    { name: 'name', label: 'Nombre comercial', required: true },
    { name: 'unit', label: 'Unidad base', value: 'unidad', help: 'Aretes: la unidad vendible es el par. Materiales: cm, g, unidad…' },
    { name: 'collection', label: 'Colección', options: [], help: 'Se crea si no existe' },
    { name: 'category', label: 'Categoría' },
    { name: 'ref_cost', label: 'Costo de referencia (USD por unidad base)', type: 'money', help: 'Opcional. Se usa solo mientras no exista costo promedio por recepciones.' },
    { name: 'ref_cost_source', label: 'Fuente del costo de referencia' },
    { name: 'quality', label: 'Calidad del dato', type: 'select', value: 'pending', options: [['confirmed', 'Confirmado'], ['estimated', 'Estimado'], ['historical', 'Histórico'], ['pending', 'Pendiente']] },
    { name: 'source', label: 'Fuente / evidencia' },
    { name: 'aliases', label: 'Alias (separados por |)', help: 'Ej.: Racimo Pastel|Set Brisa' },
  ], async (v, key) => {
    const r = await api('POST', '/items', { ...v, aliases: v.aliases ? v.aliases.split('|').map((a) => ({ alias: a.trim(), source: v.source })) : [] }, { key });
    dlg.close(); toast('Artículo creado'); location.hash = '#/item/' + r.id;
  }));
}

export async function detail(id) {
  const it = await api('GET', '/items/' + id);
  const root = h('div');
  const reload = async () => root.replaceWith(await detail(id));
  const isSellable = ['terminado', 'set_virtual', 'empaque'].includes(it.type);
  const avail = it.availability;
  add(root, 
    h('div', { class: 'row between' },
      h('div', {}, h('div', { class: 'small muted' }, h('a', { href: '#/catalogo' }, 'Catálogo'), ' › ', TYPE_LABEL[it.type]),
        h('h1', {}, it.name), h('div', { class: 'row' }, h('span', { class: 'muted' }, it.sku), chip(it.approval), chip(it.quality), it.status === 'archivado' ? chip('archivado') : null)),
      h('div', { class: 'row' },
        h('button', { class: 'btn secondary', onclick: () => editItem(it, reload) }, 'Editar'),
        h('button', { class: 'btn secondary', onclick: () => addAlias(it, reload) }, '+ Alias'),
        h('button', { class: 'btn danger', onclick: async () => {
          if (!confirm(it.status === 'archivado' ? '¿Reactivar artículo?' : '¿Archivar? Se conserva toda su historia.')) return;
          try { await api('PATCH', '/items/' + id, { status: it.status === 'archivado' ? 'activo' : 'archivado', expected_version: it.version, reason: 'Archivo manual' }); reload(); } catch (e) { toast(errorText(e), 'err'); }
        } }, it.status === 'archivado' ? 'Reactivar' : 'Archivar'))),
    h('div', { class: 'grid two', style: 'margin-top:1rem' },
      h('div', { class: 'card' }, h('h3', {}, 'Identidad'), dl([
        ['Tipo', TYPE_LABEL[it.type]], ['Unidad', it.unit], ['Colección', it.collection_id ? (state.meta.collections.find((c) => c.id === it.collection_id)?.name) : '—'],
        ['Categoría', it.category], ['Alias', it.aliases.length ? it.aliases.map((a) => a.alias + (a.source ? ` (${a.source})` : '')).join(', ') : '—'],
        ['Fuente', it.source], ['Costo promedio', it.avg_cost ? usd(it.avg_cost) : '—'], ['Costo de referencia', it.ref_cost ? `${usd(it.ref_cost)} · ${it.ref_cost_source || 'sin fuente'}` : '—'],
        ['Nivel mínimo', it.min_level ? qty(it.min_level) : '—'], ['Notas', it.notes],
      ])),
      h('div', { class: 'card' }, h('h3', {}, 'Disponibilidad'), h('div', { class: 'small muted' }, `al ${date(avail.as_of, true)} · ${avail.location || ''}`),
        avail.virtual ? h('div', {}, h('p', {}, h('strong', {}, `${avail.available} set(s) armables`), ' — el set no tiene saldo propio; se calcula por componentes.'),
          table([{ label: 'Componente', key: 'name' }, { label: 'Disponible', render: (c) => qty(c.available), num: true }, { label: 'Por set', render: (c) => qty(c.per_set), num: true }], avail.components || []))
          : avail.available === null ? h('p', {}, avail.note) : dl([['Físico', qty(avail.physical)], ['Reservado', qty(avail.reserved)], ['Disponible', h('strong', {}, qty(avail.available))]]),
        it.capacity ? h('div', { class: 'small', style: 'margin-top:.5rem' }, 'Capacidad de fabricación: ',
          it.capacity.capacity === null ? h('span', { class: 'muted' }, it.capacity.reason) : h('strong', {}, `${it.capacity.capacity} unidad(es) con materiales disponibles · ${it.capacity.minutes_per_unit} min c/u`)) : null)),
    tabs([
      isSellable ? { label: 'Precios', render: () => pricesTab(it, reload) } : null,
      it.type === 'set_virtual' ? { label: 'Composición', render: () => bundleTab(it, reload) } : null,
      ['terminado', 'empaque'].includes(it.type) ? { label: 'Receta', render: () => recipeTab(it, reload) } : null,
      it.type !== 'set_virtual' ? { label: 'Kardex', render: () => kardexTab(it) } : null,
      { label: 'Historial', render: async () => auditTab(id) },
    ].filter(Boolean)),
  );
  return root;
}

function editItem(it, reload) {
  const dlg = modal('Editar artículo', form([
    { name: 'name', label: 'Nombre comercial', value: it.name, required: true },
    { name: 'unit', label: 'Unidad base', value: it.unit, help: 'No se puede cambiar si ya tiene movimientos' },
    { name: 'collection', label: 'Colección', value: state.meta.collections.find((c) => c.id === it.collection_id)?.name || '' },
    { name: 'category', label: 'Categoría', value: it.category || '' },
    { name: 'ref_cost', label: 'Costo de referencia', type: 'money', value: it.ref_cost || '' },
    { name: 'ref_cost_source', label: 'Fuente del costo de referencia', value: it.ref_cost_source || '' },
    { name: 'min_level', label: 'Nivel mínimo (alerta)', type: 'decimal', value: it.min_level || '' },
    { name: 'quality', label: 'Calidad del dato', type: 'select', value: it.quality, options: [['confirmed', 'Confirmado'], ['estimated', 'Estimado'], ['historical', 'Histórico'], ['pending', 'Pendiente']] },
    { name: 'approval', label: 'Aprobación de la ficha', type: 'select', value: it.approval, options: [['draft', 'Borrador'], ['proposed', 'Propuesto'], ['approved', 'Aprobado'], ['withdrawn', 'Retirado']], help: 'Aprobar la ficha no aprueba su precio ni su costo.' },
    { name: 'image_ownership', label: 'Imagen', type: 'select', value: it.image_ownership || '', options: [['', 'Sin imagen'], ['propia', 'Foto propia fiel'], ['inspiracion', 'Inspiración (no usar en catálogo)']] },
    { name: 'source', label: 'Fuente / evidencia', value: it.source || '' },
    { name: 'notes', label: 'Notas', type: 'textarea', value: it.notes || '' },
  ], async (v, key) => {
    await api('PATCH', '/items/' + it.id, { ...v, expected_version: it.version }, { key });
    dlg.close(); toast('Guardado'); reload();
  }));
}
function addAlias(it, reload) {
  const dlg = modal('Agregar alias', form([
    { name: 'alias', label: 'Alias', required: true }, { name: 'context', label: 'Contexto' }, { name: 'source', label: 'Fuente' },
  ], async (v, key) => { await api('POST', `/items/${it.id}/aliases`, v, { key }); dlg.close(); reload(); }));
}

async function pricesTab(it, reload) {
  const root = h('div');
  const simBox = h('div');
  const presSel = h('select', { 'aria-label': 'Presentación' }, [['sin_bolsa', 'Sin bolsa'], ['con_bolsa', 'Con Bolsa Rumi']].map(([v, t]) => h('option', { value: v }, t)));
  const runSim = async () => {
    const s = await api('POST', '/prices/simulate', { item_id: it.id, presentation: presSel.value });
    simBox.replaceChildren(h('div', { class: 'card' }, h('h3', {}, 'Simulación de costo y precio'),
      warnings(s.warnings),
      h('div', { class: 'grid two' },
        dl([['Materiales', usd(s.cost.materials)], ['Mano de obra', usd(s.cost.labor) + (s.cost.minutes ? ` (${s.cost.minutes} min)` : '')],
          ['Empaque', usd(s.cost.packaging)], ['Indirectos', usd(s.cost.overhead)],
          ['Costo completo', s.cost.total === null ? h('span', { class: 'chip warn' }, `incompleto · parcial ${usd(s.cost.partial_total)}`) : h('strong', {}, usd(s.cost.total))]]),
        dl([['Margen objetivo', s.margin === null ? '—' : `${(Number(s.margin) * 100).toFixed(0)}% sobre venta sin impuestos`],
          ['IVA', s.tax_rate === null ? 'sin configurar' : `${(Number(s.tax_rate) * 100).toFixed(2)}%`],
          ['Comisión absorbida', s.fee_rate === null ? 'sin verificar' : `${(Number(s.fee_rate) * 100).toFixed(2)}%`],
          ['Neto objetivo', usd(s.suggested_net)], ['PVP sugerido', s.suggested_pvp ? h('strong', {}, usd(s.suggested_pvp)) : 'no determinable']])),
      s.cost.lines?.length ? table([{ label: 'Material', key: 'name' }, { label: 'Cantidad', render: (l) => `${qty(l.qty)} ${l.unit}` },
        { label: 'Costo unit.', render: (l) => l.unit_cost === null ? 'desconocido' : usd(l.unit_cost), num: true }, { label: 'Costo', render: (l) => usd(l.cost), num: true }, { label: 'Base', key: 'basis' }], s.cost.lines) : null,
      s.cost.components?.length ? table([{ label: 'Componente', key: 'name' }, { label: 'Cant.', render: (c) => qty(c.qty) }, { label: 'Costo', render: (c) => usd(c.cost), num: true }], s.cost.components) : null,
      h('p', { class: 'small muted' }, s.note),
      h('button', { class: 'btn secondary', onclick: () => newPrice(it, presSel.value, s.suggested_pvp, reload) }, 'Crear versión de precio con este cálculo')));
  };
  presSel.addEventListener('change', runSim);
  add(root, h('div', { class: 'row' }, h('label', {}, 'Presentación '), presSel, h('button', { class: 'btn secondary small', onclick: runSim }, 'Recalcular')), simBox);
  await runSim();
  add(root, h('h3', {}, 'Versiones de precio'),
    h('p', { class: 'small muted' }, 'Un único PVP aprobado vigente por presentación, igual para efectivo, transferencia, Deuna y PayPhone. Cambiarlo no altera ventas confirmadas.'),
    table([
      { label: 'Presentación', render: (p) => label(p.presentation) },
      { label: 'PVP final', render: (p) => usd(p.pvp_final), num: true },
      { label: 'Estado', render: (p) => chip(p.status) },
      { label: 'Vigencia', render: (p) => p.valid_from ? `${date(p.valid_from)} → ${p.valid_to ? date(p.valid_to) : 'vigente'}` : '—' },
      { label: 'Escenario / fuente', render: (p) => [p.scenario, p.source].filter(Boolean).join(' · ') || '—' },
      { label: '', render: (p) => h('div', { class: 'row' },
        p.status === 'draft' ? h('button', { class: 'btn small secondary', onclick: (e) => { e.stopPropagation(); act(p, 'propose'); } }, 'Proponer') : null,
        ['draft', 'proposed'].includes(p.status) ? h('button', { class: 'btn small gold', onclick: (e) => { e.stopPropagation(); approve(p); } }, 'Aprobar') : null,
        p.status !== 'withdrawn' ? h('button', { class: 'btn small danger', onclick: (e) => { e.stopPropagation(); act(p, 'withdraw'); } }, 'Retirar') : null) },
    ], it.prices, { empty: 'Sin versiones de precio. Un precio propuesto o histórico no sirve para vender hasta aprobarse.' }));
  const act = async (p, action) => {
    try { await api('POST', `/prices/${p.id}/${action}`, { expected_version: p.version, reason: action === 'withdraw' ? 'Retiro manual' : undefined }); reload(); } catch (e) { toast(errorText(e), 'err'); }
  };
  const approve = (p) => {
    const dlg = modal('Aprobar precio', form([
      { type: 'note', label: 'La aprobación crea el PVP vigente de esta presentación y cierra el anterior. Requiere IVA vigente configurado.' },
      { name: 'pvp_final', label: 'PVP final (con impuestos)', type: 'money', value: p.pvp_final, required: true, help: 'Redondeo comercial: decídelo aquí; no se impone automáticamente.' },
      { name: 'valid_from', label: 'Vigente desde', type: 'datetime-local' },
      { name: 'reason', label: 'Motivo / evidencia de la aprobación', required: true },
    ], async (v, key) => {
      await api('POST', `/prices/${p.id}/approve`, { ...v, valid_from: ecToIso(v.valid_from), expected_version: p.version }, { key });
      dlg.close(); toast('Precio aprobado'); reload();
    }, { submitText: 'Aprobar' }));
  };
  return root;
}
function newPrice(it, presentation, suggested, reload) {
  const dlg = modal('Nueva versión de precio', form([
    { name: 'presentation', label: 'Presentación', type: 'select', value: presentation, options: [['sin_bolsa', 'Sin bolsa'], ['con_bolsa', 'Con Bolsa Rumi']] },
    { name: 'pvp_final', label: 'PVP final propuesto', type: 'money', value: suggested || '', required: true },
    { name: 'scenario', label: 'Escenario', type: 'select', options: [['', '—'], ['ideal', 'Ideal'], ['competitivo', 'Competitivo'], ['historico', 'Histórico']] },
    { name: 'status', label: 'Estado inicial', type: 'select', value: 'draft', options: [['draft', 'Borrador'], ['proposed', 'Propuesto']] },
    { name: 'source', label: 'Fuente' }, { name: 'reason', label: 'Notas' },
  ], async (v, key) => { await api('POST', `/items/${it.id}/prices`, v, { key }); dlg.close(); toast('Versión creada (no vigente hasta aprobar)'); reload(); }));
}

async function bundleTab(it, reload) {
  const b = it.bundle;
  const root = h('div', {},
    h('p', { class: 'small muted' }, 'Set virtual: al vender se descuentan sus piezas. La bolsa se define por presentación («con bolsa»), una sola vez por set.'),
    b ? h('div', {}, h('div', { class: 'small muted' }, `Versión ${b.version} · ${date(b.created_at)}`),
      table([{ label: 'Componente', render: (c) => h('a', { href: '#/item/' + c.component_item_id }, c.name) }, { label: 'SKU', key: 'sku' }, { label: 'Cantidad', render: (c) => qty(Number(c.qty) / 1e6), num: true }], b.components))
      : h('div', { class: 'banner warn' }, 'Sin composición: no se puede vender ni calcular disponibilidad.'),
    h('button', { class: 'btn secondary', style: 'margin-top:.75rem', onclick: () => editBundle(it, reload) }, b ? 'Nueva versión de composición' : 'Definir composición'));
  return root;
}
async function editBundle(it, reload) {
  const pieces = await api('GET', '/items?type=terminado');
  const rows = h('div', { class: 'lines' });
  const addRow = (c = {}) => {
    const sel = h('select', { 'aria-label': 'Pieza' }, opts(pieces, 'id', (p) => `${p.name} · ${p.sku}`, 'Elige pieza').map(([v, t]) => h('option', { value: v, selected: c.component_item_id === v }, t)));
    const q = h('input', { value: c.qty ? Number(c.qty) / 1e6 : 1, inputmode: 'decimal', 'aria-label': 'Cantidad' });
    const row = h('div', { class: 'line-row' }, sel, q, h('span'), h('button', { type: 'button', class: 'btn small danger', onclick: () => row.remove(), 'aria-label': 'Quitar' }, '×'));
    rows.append(row);
  };
  (it.bundle?.components || [{}]).forEach(addRow);
  const dlg = modal('Composición del set', form([], async (v, key) => {
    const components = [...rows.children].map((r) => ({ item_id: r.children[0].value, qty: r.children[1].value })).filter((c) => c.item_id);
    await api('POST', `/items/${it.id}/bundle`, { components }, { key });
    dlg.close(); toast('Nueva versión de set guardada'); reload();
  }, { extra: h('div', {}, rows, h('button', { type: 'button', class: 'btn small secondary', onclick: () => addRow() }, '+ Componente')) }));
}

async function recipeTab(it, reload) {
  const r = it.recipe;
  return h('div', {},
    h('p', { class: 'small muted' }, 'La receta de aretes corresponde a un par. Una cantidad desconocida queda vacía (no es cero) y bloquea la promesa automática de fabricación.'),
    r ? h('div', {},
      h('div', { class: 'row' }, h('span', {}, `Versión ${r.version} · rinde ${qty(r.yield_qty)} · ${r.minutes ?? '¿?'} min`), r.complete ? chip('ok', 'completa') : chip('pendiente', 'incompleta')),
      !r.complete ? h('div', { class: 'banner warn' }, 'Falta: ', r.missing.join(', ')) : null,
      table([{ label: 'Material', render: (l) => h('a', { href: '#/item/' + l.material_item_id }, l.name) }, { label: 'Cantidad', render: (l) => l.qty === null ? h('span', { class: 'chip warn' }, 'desconocida') : `${qty(l.qty)} ${l.unit}` },
        { label: 'Merma prevista', render: (l) => `${(Number(l.waste_rate) * 100).toFixed(1)}%` }, { label: 'Notas', key: 'notes' }], r.lines))
      : h('div', { class: 'banner warn' }, 'Sin receta.'),
    h('button', { class: 'btn secondary', style: 'margin-top:.75rem', onclick: () => editRecipe(it, reload) }, r ? 'Nueva versión de receta' : 'Crear receta'));
}
async function editRecipe(it, reload) {
  const mats = [...await api('GET', '/items?type=material'), ...await api('GET', '/items?type=empaque'), ...await api('GET', '/items?type=terminado')].filter((m) => m.id !== it.id);
  const rows = h('div', { class: 'lines' });
  const addRow = (l = {}) => {
    const sel = h('select', { 'aria-label': 'Material' }, opts(mats, 'id', (m) => `${m.name} (${m.unit})`, 'Elige material').map(([v, t]) => h('option', { value: v, selected: l.material_item_id === v }, t)));
    const q = h('input', { value: l.qty ?? '', inputmode: 'decimal', placeholder: 'cantidad (vacío = desconocida)', 'aria-label': 'Cantidad' });
    const w = h('input', { value: l.waste_rate ? Number(l.waste_rate) * 100 : '', inputmode: 'decimal', placeholder: 'merma %', 'aria-label': 'Merma %' });
    const row = h('div', { class: 'line-row' }, sel, q, w, h('button', { type: 'button', class: 'btn small danger', onclick: () => row.remove(), 'aria-label': 'Quitar' }, '×'));
    rows.append(row);
  };
  (it.recipe?.lines || [{}]).forEach(addRow);
  const dlg = modal('Receta de ' + it.name, form([
    { name: 'yield_qty', label: 'Rendimiento (unidades por receta)', type: 'decimal', value: it.recipe?.yield_qty || '1', required: true },
    { name: 'minutes', label: 'Minutos de trabajo (total de la receta)', type: 'decimal', value: it.recipe?.minutes ?? '', help: 'Vacío = desconocido' },
    { name: 'quality', label: 'Calidad', type: 'select', value: it.recipe?.quality || 'pending', options: [['confirmed', 'Confirmado'], ['estimated', 'Estimado'], ['pending', 'Pendiente']] },
    { name: 'notes', label: 'Notas', value: it.recipe?.notes || '' },
  ], async (v, key) => {
    const lines = [...rows.children].map((r) => ({ material_item_id: r.children[0].value, qty: r.children[1].value.trim() || null,
      waste_rate: r.children[2].value.trim() ? String(Number(r.children[2].value.replace(',', '.')) / 100) : '0' })).filter((l) => l.material_item_id);
    await api('POST', `/items/${it.id}/recipes`, { ...v, lines }, { key });
    dlg.close(); toast('Receta guardada como nueva versión'); reload();
  }, { extra: h('div', {}, h('h3', {}, 'Materiales'), rows, h('button', { type: 'button', class: 'btn small secondary', onclick: () => addRow() }, '+ Material')) }));
}

async function kardexTab(it) {
  return h('div', {}, h('p', { class: 'small muted' }, 'Movimientos inmutables. El saldo nunca se edita: se corrige con conteo o reverso.'),
    table([{ label: 'Fecha', render: (m) => date(m.effective_at, true) }, { label: 'Tipo', render: (m) => label(m.type) }, { label: 'Ubicación', key: 'location' },
      { label: 'Cantidad', render: (m) => qty(m.qty), num: true }, { label: 'Costo unit.', render: (m) => m.unit_cost === null ? 'sin costo' : usd(m.unit_cost), num: true },
      { label: 'Saldo', render: (m) => qty(m.balance), num: true }, { label: 'Nota', render: (m) => m.note || '' }], it.kardex.slice().reverse(), { empty: 'Sin movimientos.' }));
}
export async function auditTab(id) {
  const ev = await api('GET', '/audit?entity_id=' + id);
  return table([{ label: 'Fecha', render: (e) => date(e.at, true) }, { label: 'Operación', key: 'op' }, { label: 'Quién', key: 'actor' }, { label: 'Motivo', render: (e) => e.reason || '' }], ev, { empty: 'Sin eventos.' });
}
