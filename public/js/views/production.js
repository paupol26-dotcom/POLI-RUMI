// Producción: órdenes, reserva de materiales, avances parciales y costo (RF11–RF13).
import { add, api, h, form, modal, table, chip, usd, qty, date, toast, label, opts, dl, errorText, warnings, ecToIso } from '../core.js';

export async function list() {
  const pos = await api('GET', '/production-orders');
  return h('div', {},
    h('div', { class: 'row between' }, h('h1', {}, 'Producción'), h('button', { class: 'btn', onclick: () => newOrder() }, '+ Orden de fabricación')),
    h('p', { class: 'small muted' }, 'Planificar no descuenta materiales. Cada avance consume lo real una sola vez y da entrada al terminado con su costo.'),
    h('div', { class: 'card' }, table([
      { label: 'Orden', render: (p) => h('div', {}, h('strong', {}, p.code), h('div', { class: 'small muted' }, p.output.name)) },
      { label: 'Estado', render: (p) => chip(p.status) },
      { label: 'Plan / buenas / defectos', render: (p) => `${qty(p.planned_qty)} / ${qty(p.done_good)} / ${qty(p.done_defect)}` },
      { label: 'Minutos pend.', render: (p) => p.minutes_remaining ?? '—', num: true },
      { label: 'Faltantes', render: (p) => { const f = p.requirements.filter((r) => Number(r.shortfall) > 0); return f.length ? chip('pendiente', f.map((r) => r.name).join(', ')) : '—'; } },
      { label: 'Fecha', render: (p) => p.planned_date ? `${date(p.planned_date)} (tentativa)` : '—' },
    ], pos, { onRow: (p) => { location.hash = '#/fab/' + p.id; } })));
}

export async function newOrder(defaults = {}) {
  const items = (await api('GET', '/items')).filter((i) => ['terminado', 'empaque'].includes(i.type));
  const dlg = modal('Nueva orden de fabricación', form([
    { name: 'output_item_id', label: 'Qué fabricar', type: 'select', required: true, value: defaults.output_item_id, options: opts(items, 'id', (i) => `${i.name} · ${i.sku}`, 'Elige') },
    { name: 'planned_qty', label: 'Cantidad', type: 'decimal', value: defaults.planned_qty || '1', required: true },
    { name: 'planned_date', label: 'Fecha objetivo (tentativa)', type: 'date' },
    defaults.order_line_id ? { name: 'deposit_exception', label: 'Excepción de anticipo (solo si el personalizado no tiene anticipo verificado)', help: 'Motivo de Paulina para iniciar sin anticipo cotejado' } : null,
    { name: 'notes', label: 'Notas' },
  ].filter(Boolean), async (v, key) => {
    const r = await api('POST', '/production-orders', { ...v, order_line_id: defaults.order_line_id }, { key });
    dlg.close(); (r.warnings || []).forEach((w) => toast(w)); location.hash = '#/fab/' + r.id;
  }, { submitText: 'Planificar' }));
}

export async function detail(id) {
  const po = await api('GET', '/production-orders/' + id);
  const root = h('div');
  const reload = async () => root.replaceWith(await detail(id));
  const open = ['planificada', 'en_proceso'].includes(po.status);
  add(root, 
    h('div', { class: 'small muted' }, h('a', { href: '#/produccion' }, 'Producción'), ' › ', po.code),
    h('h1', {}, `${po.code} · ${po.output.name}`),
    h('div', { class: 'row' }, chip(po.status), po.deposit_exception ? chip('pendiente', 'iniciada con excepción de anticipo') : null),
    !po.recipe ? h('div', { class: 'banner warn' }, 'Sin receta: registra los consumos reales en cada avance.')
      : !po.recipe.complete ? h('div', { class: 'banner warn' }, 'Receta incompleta: ', po.recipe.missing.join(', '), '. Indica consumos reales; no se asumen cantidades.') : null,
    h('div', { class: 'grid two', style: 'margin-top:1rem' },
      h('div', { class: 'card' }, dl([['Planificado', qty(po.planned_qty)], ['Buenas', qty(po.done_good)], ['Defectuosas (cuarentena)', qty(po.done_defect)],
        ['Pendiente', h('strong', {}, qty(po.remaining))], ['Minutos pendientes', po.minutes_remaining ?? 'no determinable'], ['Tarifa MO', po.labor_rate ? `${usd(po.labor_rate)}/h` : '—'],
        ['Receta', po.recipe ? `v${po.recipe.version}` : '—'], ['Fecha objetivo', po.planned_date ? `${date(po.planned_date)} (tentativa)` : '—'], ['Notas', po.notes]])),
      h('div', { class: 'card' }, h('h3', {}, 'Acciones'), open ? h('div', { class: 'sheet-menu' },
        h('button', { class: 'btn', onclick: () => progress(po, reload) }, 'Registrar avance'),
        po.recipe?.complete ? h('button', { class: 'btn secondary', onclick: async () => {
          try { const r = await api('POST', `/production-orders/${id}/reserve`); r.result.forEach((x) => toast(`${x.name}: reservado ${qty(x.reserved)}${Number(x.shortfall) ? ', falta ' + qty(x.shortfall) : ''}`)); reload(); } catch (e) { toast(errorText(e), 'err'); }
        } }, 'Reservar materiales') : null,
        h('button', { class: 'btn danger', onclick: async () => {
          const reason = prompt('Motivo para cancelar lo pendiente (lo ya fabricado no se deshace)'); if (!reason) return;
          try { await api('POST', `/production-orders/${id}/cancel`, { reason }); reload(); } catch (e) { toast(errorText(e), 'err'); }
        } }, 'Cancelar remanente')) : h('p', { class: 'muted' }, 'Orden cerrada.'))),
    h('div', { class: 'card' }, h('h3', {}, 'Materiales para lo pendiente'), table([
      { label: 'Material', render: (r) => h('a', { href: '#/item/' + r.material_item_id }, r.name) },
      { label: 'Necesario', render: (r) => r.need === null ? 'desconocido' : `${qty(r.need)} ${r.unit}`, num: true },
      { label: 'Disponible', render: (r) => qty(r.available), num: true },
      { label: 'Faltante', render: (r) => r.shortfall === null ? '—' : Number(r.shortfall) > 0 ? chip('pendiente', qty(r.shortfall)) : chip('ok', 'cubierto') },
    ], po.requirements, { empty: 'Sin receta.' })),
    h('div', { class: 'card' }, h('h3', {}, 'Avances'), table([
      { label: 'Fecha', render: (p) => date(p.effective_at, true) }, { label: 'Buenas', render: (p) => qty(p.qty_good), num: true },
      { label: 'Defectos', render: (p) => qty(p.qty_defect), num: true }, { label: 'Minutos', key: 'minutes', num: true },
      { label: 'Materiales', render: (p) => usd(p.material_cost), num: true }, { label: 'Trabajo', render: (p) => usd(p.labor_cost), num: true },
      { label: 'Costo unit.', render: (p) => p.unit_cost === null ? 'incompleto' : usd(p.unit_cost), num: true },
    ], po.progress, { empty: 'Sin avances.' })));
  return root;
}

async function progress(po, reload) {
  const useRecipe = po.recipe?.complete;
  const mats = (await api('GET', '/items')).filter((i) => i.type !== 'set_virtual' && i.id !== po.output_item_id);
  const rows = h('div', { class: 'lines' });
  const addRow = (u = {}) => {
    const sel = h('select', { 'aria-label': 'Material' }, opts(mats, 'id', (m) => `${m.name} (${m.unit})`, 'Material').map(([v, t]) => h('option', { value: v, selected: u.item_id === v }, t)));
    const q = h('input', { inputmode: 'decimal', value: u.qty || '', placeholder: 'Consumo real', 'aria-label': 'Consumo real' });
    const row = h('div', { class: 'line-row' }, sel, q, h('span'), h('button', { type: 'button', class: 'btn small danger', onclick: () => row.remove() }, '×'));
    rows.append(row);
  };
  const manual = h('input', { type: 'checkbox', id: 'man-usage', checked: !useRecipe });
  const box = h('div', { hidden: useRecipe }, h('p', { class: 'small muted' }, 'Consumos reales de este avance (incluye merma real).'), rows, h('button', { type: 'button', class: 'btn small secondary', onclick: () => addRow() }, '+ Material'));
  manual.addEventListener('change', () => { box.hidden = !manual.checked; if (manual.checked && !rows.children.length) (po.requirements.length ? po.requirements : [{}]).forEach((r) => addRow({ item_id: r.material_item_id })); });
  if (!useRecipe) (po.requirements.length ? po.requirements : [{}]).forEach((r) => addRow({ item_id: r.material_item_id }));
  const dlg = modal('Registrar avance', form([
    { name: 'qty_good', label: 'Unidades buenas', type: 'decimal', value: po.remaining },
    { name: 'qty_defect', label: 'Unidades defectuosas', type: 'decimal', value: '0', help: 'Entran a cuarentena, no vendibles' },
    { name: 'minutes', label: 'Minutos reales', type: 'decimal', help: useRecipe ? 'Vacío = minutos de la receta' : 'Vacío = desconocido (costo incompleto)' },
    { name: 'effective_at', label: 'Fecha y hora', type: 'datetime-local' },
    { name: 'defect_note', label: 'Nota sobre defectos' },
  ], async (v, key) => {
    const body = { ...v, effective_at: ecToIso(v.effective_at), expected_version: po.version };
    if (manual.checked) body.usages = [...rows.children].map((r) => ({ item_id: r.children[0].value, qty: r.children[1].value || '0' })).filter((u) => u.item_id);
    const r = await api('POST', `/production-orders/${po.id}/progress`, body, { key });
    dlg.close(); toast(`Avance asentado · costo unitario ${r.unit_cost === null ? 'incompleto' : usd(r.unit_cost)}`); reload();
  }, { submitText: 'Asentar avance', extra: h('div', {}, useRecipe ? h('label', { class: 'check', for: 'man-usage' }, manual, 'Indicar consumos reales distintos a la receta') : null, box) }));
}
