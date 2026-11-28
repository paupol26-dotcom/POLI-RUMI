// Inventario: saldos, aperturas, traslados y conteos físicos (RF08–RF10).
import { api, h, form, modal, table, chip, usd, qty, date, toast, label, opts, dl, errorText, tabs, ecToIso } from '../core.js';
import { state } from '../main.js';

export async function render() {
  return h('div', {},
    h('div', { class: 'row between' }, h('h1', {}, 'Inventario'), h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: newCount }, '+ Conteo físico'),
      h('button', { class: 'btn secondary', onclick: transfer }, 'Trasladar'),
      h('button', { class: 'btn secondary', onclick: opening }, 'Apertura conciliada'))),
    h('p', { class: 'small muted' }, 'Disponible = físico vendible − reservas activas. Cuarentena y tránsito no son disponibilidad. Los saldos solo cambian por documentos (recepción, fabricación, entrega, conteo).'),
    tabs(['material', 'terminado', 'empaque'].map((type) => ({ label: { material: 'Materiales', terminado: 'Terminados', empaque: 'Empaques' }[type], render: () => balances(type) }))
      .concat([{ label: 'Conteos', render: counts }])));
}

async function balances(type) {
  const b = await api('GET', '/stock?type=' + type);
  return h('div', { class: 'card' }, h('div', { class: 'small muted' }, `Saldos al ${date(b.as_of, true)}`),
    table([
      { label: 'Artículo', render: (r) => h('div', {}, h('a', { href: '#/item/' + r.item_id }, r.name), h('div', { class: 'small muted' }, r.sku)) },
      { label: 'Ubicación', render: (r) => h('span', {}, r.location, r.sellable ? '' : ' (no vendible)') },
      { label: 'Físico', render: (r) => `${qty(r.physical)} ${r.unit}`, num: true },
      { label: 'Reservado', render: (r) => qty(r.reserved), num: true },
      { label: 'Disponible', render: (r) => h('strong', {}, qty(r.available)), num: true },
      { label: 'Costo prom.', render: (r) => r.valued ? usd(r.avg_cost) : chip('pendiente', 'no valorizado'), num: true },
      { label: 'Alerta', render: (r) => (r.below_min ? chip('pendiente', 'bajo mínimo') : '') },
    ], b.rows, { empty: 'Sin saldos. Registra una apertura conciliada (conteo con fecha de corte) o recibe una compra.' }));
}

async function itemsForStock() { return (await api('GET', '/items')).filter((i) => i.type !== 'set_virtual'); }

async function transfer() {
  const items = await itemsForStock();
  const dlg = modal('Traslado entre ubicaciones', form([
    { name: 'item_id', label: 'Artículo', type: 'select', required: true, options: opts(items, 'id', (i) => `${i.name} (${i.unit})`, 'Elige') },
    { name: 'from_location_id', label: 'Desde', type: 'select', options: opts(state.meta.locations) },
    { name: 'to_location_id', label: 'Hacia', type: 'select', options: opts(state.meta.locations) },
    { name: 'qty', label: 'Cantidad', type: 'decimal', required: true },
    { name: 'reason', label: 'Motivo', help: 'Ej.: llevar a feria. Mover a feria no es venta.' },
  ], async (v, key) => { await api('POST', '/stock/transfers', v, { key }); dlg.close(); toast('Traslado asentado (dos movimientos balanceados)'); location.reload(); }));
}
async function opening() {
  const items = await itemsForStock();
  const dlg = modal('Apertura conciliada', form([
    { type: 'note', label: 'Carga inicial con fecha de corte y evidencia de conteo. Proyecciones o «hay suficiente» no son saldo. Solo una apertura por artículo y ubicación.' },
    { name: 'item_id', label: 'Artículo', type: 'select', required: true, options: opts(items, 'id', (i) => `${i.name} (${i.unit})`, 'Elige') },
    { name: 'location_id', label: 'Ubicación', type: 'select', options: opts(state.meta.locations) },
    { name: 'qty', label: 'Cantidad contada', type: 'decimal', required: true },
    { name: 'unit_cost', label: 'Costo unitario (vacío = no valorizado)', type: 'money' },
    { name: 'cutoff_at', label: 'Fecha y hora de corte', type: 'datetime-local', required: true },
    { name: 'evidence', label: 'Evidencia (conteo, foto, documento)', required: true },
  ], async (v, key) => { await api('POST', '/stock/opening', { ...v, cutoff_at: ecToIso(v.cutoff_at) }, { key }); dlg.close(); toast('Apertura asentada'); location.reload(); }));
}

async function newCount() {
  const items = await itemsForStock();
  const rows = h('div', { class: 'lines' });
  const addRow = () => {
    const sel = h('select', { 'aria-label': 'Artículo' }, opts(items, 'id', (i) => `${i.name} (${i.unit})`, 'Elige').map(([v, t]) => h('option', { value: v }, t)));
    const q = h('input', { inputmode: 'decimal', placeholder: 'Cantidad contada', 'aria-label': 'Cantidad contada' });
    const c = h('input', { inputmode: 'decimal', placeholder: 'Costo unit. si sobra', 'aria-label': 'Costo unitario' });
    const row = h('div', { class: 'line-row' }, sel, q, c, h('button', { type: 'button', class: 'btn small danger', onclick: () => row.remove() }, '×'));
    rows.append(row);
  };
  addRow();
  const dlg = modal('Conteo físico', form([
    { name: 'location_id', label: 'Ubicación', type: 'select', options: opts(state.meta.locations) },
    { name: 'cutoff_at', label: 'Corte (fecha y hora del conteo)', type: 'datetime-local', help: 'El saldo del sistema se toma a esta hora; movimientos posteriores no se pisan.' },
    { name: 'reason', label: 'Motivo', value: 'Conteo físico' }, { name: 'evidence', label: 'Evidencia' },
  ], async (v, key) => {
    const lines = [...rows.children].map((r) => ({ item_id: r.children[0].value, counted_qty: r.children[1].value, unit_cost: r.children[2].value })).filter((l) => l.item_id);
    const r = await api('POST', '/stock-counts', { ...v, cutoff_at: ecToIso(v.cutoff_at), lines }, { key });
    dlg.close(); location.hash = '#/conteo/' + r.id;
  }, { submitText: 'Calcular diferencias', extra: h('div', {}, rows, h('button', { type: 'button', class: 'btn small secondary', onclick: addRow }, '+ Artículo')) }));
}

async function counts() {
  const cs = await api('GET', '/stock-counts');
  return h('div', { class: 'card' }, table([{ label: 'Corte', render: (c) => date(c.cutoff_at, true) }, { label: 'Ubicación', key: 'location' },
    { label: 'Estado', render: (c) => chip(c.status === 'asentado' ? 'ok' : 'borrador', c.status) }, { label: 'Motivo', key: 'reason' }], cs,
  { onRow: (c) => { location.hash = '#/conteo/' + c.id; } }));
}

export async function countDetail(id) {
  const c = await api('GET', '/stock-counts/' + id);
  const root = h('div', {}, h('div', { class: 'small muted' }, h('a', { href: '#/inventario' }, 'Inventario'), ' › Conteo'),
    h('h1', {}, 'Conteo físico'), h('div', { class: 'row' }, chip(c.status === 'asentado' ? 'ok' : 'borrador', c.status), h('span', { class: 'muted' }, `Corte ${date(c.cutoff_at, true)}`)),
    h('div', { class: 'card', style: 'margin-top:1rem' }, table([
      { label: 'Artículo', render: (l) => h('a', { href: '#/item/' + l.item_id }, l.name) },
      { label: 'Saldo al corte', render: (l) => `${qty(l.system_qty)} ${l.unit}`, num: true },
      { label: 'Contado', render: (l) => qty(l.counted_qty), num: true },
      { label: 'Diferencia', render: (l) => h('strong', {}, (Number(l.diff) > 0 ? '+' : '') + qty(l.diff)), num: true },
      { label: 'Mov. posteriores al corte', render: (l) => Number(l.movements_after_cutoff) ? chip('pendiente', qty(l.movements_after_cutoff)) : '—', num: true },
    ], c.lines)),
    c.status !== 'asentado' ? h('div', { class: 'card' }, h('p', { class: 'small' }, 'Revisa los movimientos posteriores al corte antes de asentar. El ajuste queda enlazado a este conteo con su motivo.'),
      form([{ name: 'reason', label: 'Motivo del ajuste', value: c.reason || '', required: true }], async (v, key) => {
        const r = await api('POST', `/stock-counts/${id}/post`, v, { key });
        toast(`Ajuste asentado: ${r.effects.length} movimiento(s)`); root.replaceWith(await countDetail(id));
      }, { submitText: 'Asentar ajuste' })) : null);
  return root;
}
