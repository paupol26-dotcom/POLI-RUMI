// Ventas: pedidos/cotizaciones, nueva venta, entrega, cobro, factura externa y clientes (RF14–RF20).
import { add, api, h, form, modal, table, chip, usd, qty, date, toast, label, opts, dl, errorText, warnings, tabs, ecToIso } from '../core.js';
import { state } from '../main.js';
import { newPayment } from './money.js';
import { newOrder as newProduction } from './production.js';
import { auditTab } from './catalog.js';

export async function list(filter = { open: '1' }) {
  const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
  const orders = await api('GET', '/orders?' + qs);
  const root = h('div');
  const sel = h('select', { 'aria-label': 'Filtro', onchange: async () => root.replaceWith(await list(sel.value === 'open' ? { open: '1' } : sel.value ? { status: sel.value } : {})) },
    [['open', 'Abiertos'], ['', 'Todos'], ['cotizacion', 'Cotizaciones'], ['confirmado', 'Confirmados'], ['en_preparacion', 'En preparación'], ['cerrado', 'Cerrados'], ['cancelado', 'Cancelados']]
      .map(([v, t]) => h('option', { value: v, selected: (filter.open && v === 'open') || filter.status === v }, t)));
  add(root, 
    h('div', { class: 'row between' }, h('h1', {}, 'Ventas'), h('div', { class: 'row' },
      h('a', { class: 'btn', href: '#/nueva-venta' }, '+ Nueva venta'), h('a', { class: 'btn secondary', href: '#/clientes' }, 'Clientes'))),
    h('div', { class: 'row', style: 'margin-bottom:1rem' }, sel),
    h('div', { class: 'card' }, table([
      { label: 'Pedido', render: (o) => h('div', {}, h('strong', {}, o.code), h('div', { class: 'small muted' }, `${o.customer?.name || 'Sin cliente'} · ${label(o.channel)} · ${date(o.order_date)}`)) },
      { label: 'Productos', key: 'items' },
      { label: 'Total', render: (o) => usd(o.total), num: true },
      { label: 'Pedido', render: (o) => chip(o.status) },
      { label: 'Entrega', render: (o) => chip(o.delivery_status === 'entregado' ? 'entregado' : 'pendiente', o.delivery_status) },
      { label: 'Cobro', render: (o) => chip(o.money.collection_status === 'cubierto' ? 'cubierto' : o.money.collection_status, o.money.collection_status + (Number(o.money.reported) ? ` (+${usd(o.money.reported)} reportado)` : '')) },
      { label: 'Factura', render: (o) => chip(o.invoice_status === 'emitida' ? 'emitida' : 'neutral', o.invoice_status) },
    ], orders, { onRow: (o) => { location.hash = '#/pedido/' + o.id; }, empty: 'Sin pedidos en este filtro.' })));
  return root;
}

export async function newSale() {
  const [items, customers] = await Promise.all([api('GET', '/items'), api('GET', '/customers')]);
  const sellable = items.filter((i) => ['terminado', 'set_virtual', 'empaque'].includes(i.type));
  const rows = h('div', { class: 'lines' });
  const summary = h('div', { class: 'card', style: 'background:var(--crema)' });
  const histChk = h('input', { type: 'checkbox', id: 'is-hist' });
  const lineInfo = new Map();
  const upd = () => {
    let sum = 0, custom = 0;
    for (const r of rows.children) { const v = r.read(); const p = Number(String(v.price ?? '').replace(',', '.')) || 0; const q = Number(String(v.qty).replace(',', '.')) || 0; sum += p * q; if (v.is_custom) custom += p * q; }
    const disc = Number(String(f.inputs.discount.value).replace(',', '.')) || 0;
    const ship = Number(String(f.inputs.shipping.value).replace(',', '.')) || 0;
    summary.replaceChildren(dl([['Líneas', usd(sum)], ['Descuento', usd(disc)], ['Envío', usd(ship)], ['Total final', h('strong', {}, usd(sum - disc + ship))],
      custom ? ['Anticipo requerido (50% personalizados)', usd(Math.round(custom * 0.5 * 100) / 100)] : null]));
  };
  const addRow = () => {
    const sel = h('select', { 'aria-label': 'Producto' }, opts(sellable, 'id', (i) => `${i.name} · ${i.sku}`, 'Elige producto').map(([v, t]) => h('option', { value: v }, t)));
    const pres = h('select', { 'aria-label': 'Presentación' }, [['sin_bolsa', 'Sin bolsa'], ['con_bolsa', 'Con Bolsa Rumi']].map(([v, t]) => h('option', { value: v }, t)));
    const q = h('input', { value: '1', inputmode: 'decimal', 'aria-label': 'Cantidad' });
    const info = h('div', { class: 'small muted', style: 'grid-column:1/-1' });
    const priceIn = h('input', { inputmode: 'decimal', placeholder: 'Precio (personalizado / histórico)', 'aria-label': 'Precio unitario', hidden: true });
    const isCustom = h('input', { type: 'checkbox' });
    const spec = h('input', { placeholder: 'Especificación / diseño acordado', hidden: true, 'aria-label': 'Especificación' });
    let approvedPrice = null;
    const refresh = async () => {
      approvedPrice = null;
      const manual = isCustom.checked || histChk.checked;
      priceIn.hidden = !manual; spec.hidden = !isCustom.checked;
      if (!sel.value) { info.textContent = ''; upd(); return; }
      try {
        const d = await api('GET', '/items/' + sel.value);
        const pv = d.prices.find((p) => p.status === 'approved' && p.presentation === pres.value && !p.valid_to);
        approvedPrice = pv ? pv.pvp_final : null;
        const av = d.availability;
        info.replaceChildren(
          histChk.checked ? 'Venta histórica: conserva el precio vendido. ' : pv ? h('span', {}, 'Precio vigente ', h('strong', {}, usd(pv.pvp_final)), ` desde ${date(pv.valid_from)}. `)
            : isCustom.checked ? 'Personalizado: precio de esta cotización. ' : h('span', { class: 'chip warn' }, 'Sin precio aprobado: no se puede vender (ni con un precio propuesto)'),
          ` Disponible: ${av.available === null ? 'no determinable' : qty(av.available)} al ${date(av.as_of, true)}.`);
      } catch (e) { info.textContent = errorText(e); }
      upd();
    };
    [sel, pres, isCustom].forEach((x) => x.addEventListener('change', refresh));
    histChk.addEventListener('change', refresh);
    [q, priceIn].forEach((x) => x.addEventListener('input', upd));
    const row = h('div', { class: 'line-row' }, sel, pres, q, h('button', { type: 'button', class: 'btn small danger', onclick: () => { row.remove(); upd(); }, 'aria-label': 'Quitar' }, '×'),
      h('label', { class: 'check small' }, isCustom, 'Personalizado'), priceIn, spec, info);
    row.read = () => ({ item_id: sel.value, presentation: pres.value, qty: q.value, is_custom: isCustom.checked, custom_spec: spec.value || undefined,
      unit_price: priceIn.hidden ? undefined : priceIn.value, price: priceIn.hidden ? approvedPrice : priceIn.value });
    rows.append(row);
  };
  addRow();
  let mode = 'borrador';
  const f = form([
    { name: 'channel', label: 'Canal', type: 'select', options: state.meta.channels.map((c) => [c, label(c)]) },
    { name: 'customer_id', label: 'Cliente', type: 'select', options: opts(customers, 'id', (c) => c.name || c.contact, '— sin cliente / nuevo —'), help: 'Para una consulta no se exige cédula ni dirección' },
    { name: 'new_name', label: 'o cliente nuevo: nombre' }, { name: 'new_contact', label: 'Contacto (teléfono / usuario)' },
    { name: 'discount', label: 'Descuento total (USD)', type: 'money', help: 'Se reparte entre líneas; requiere motivo' },
    { name: 'discount_reason', label: 'Motivo del descuento' },
    { name: 'shipping', label: 'Envío cobrado (USD)', type: 'money' },
    { name: 'promised_date', label: 'Fecha tentativa de entrega', type: 'date' },
    { name: 'quote_valid_until', label: 'Vigencia de la cotización', type: 'date' },
    { name: 'order_date', label: 'Fecha de la venta (solo histórica)', type: 'datetime-local' },
    { name: 'notes', label: 'Notas', type: 'textarea' },
  ], async (v, key) => {
    const body = { channel: v.channel, customer_id: v.customer_id || undefined, customer: v.customer_id ? undefined : { name: v.new_name, contact: v.new_contact },
      discount: v.discount, discount_reason: v.discount_reason, shipping: v.shipping, promised_date: v.promised_date || undefined,
      quote_valid_until: v.quote_valid_until || undefined, notes: v.notes, is_historical: histChk.checked, status: mode,
      order_date: histChk.checked ? ecToIso(v.order_date) : undefined,
      lines: [...rows.children].map((r) => r.read()).filter((l) => l.item_id) };
    const r = await api('POST', '/orders', body, { key });
    if (mode === 'confirmar') {
      try {
        const c = await api('POST', `/orders/${r.id}/confirm`, {}, { key: key + ':confirm' });
        (c.warnings || []).forEach((w) => toast(w));
        toast(`Pedido ${r.code} confirmado y reservado`);
      } catch (e) { toast(`Guardado como borrador ${r.code}; no se confirmó: ${errorText(e)}`, 'err'); }
    } else toast(`${r.code} guardado`);
    location.hash = '#/pedido/' + r.id;
  }, {
    submitText: 'Guardar borrador',
    extra: h('div', { class: 'products-block' }, h('h3', {}, '1. Productos'), rows, h('button', { type: 'button', class: 'btn small secondary', onclick: addRow }, '+ Producto'),
      h('label', { class: 'check', style: 'margin-top:.75rem', for: 'is-hist' }, histChk, 'Registrar venta histórica (precio vendido; sin efectos de stock)')),
    secondary: [
      h('button', { type: 'submit', class: 'btn secondary', onclick: () => { mode = 'cotizacion'; } }, 'Guardar cotización'),
      h('button', { type: 'submit', class: 'btn gold', onclick: () => { mode = 'confirmar'; } }, 'Confirmar pedido'),
    ],
  });
  f.querySelector('button[type=submit]').addEventListener('click', () => { mode = 'borrador'; });
  f.prepend(f.querySelector('.products-block'));
  f.querySelector('.products-block').after(h('h3', {}, '2. Canal, cliente y condiciones'));
  ['discount', 'shipping'].forEach((n) => f.inputs[n].addEventListener('input', upd));
  upd();
  return h('div', {}, h('div', { class: 'small muted' }, h('a', { href: '#/ventas' }, 'Ventas'), ' › Nueva'), h('h1', {}, 'Nueva venta'),
    h('p', { class: 'small muted' }, 'Guardar, confirmar (reserva), cobrar y entregar son acciones distintas. Un doble toque no duplica.'),
    h('div', { class: 'grid two' }, h('div', { class: 'card' }, f), h('div', {}, h('h3', {}, 'Resumen'), summary)));
}

export async function detail(id) {
  const o = await api('GET', '/orders/' + id);
  const root = h('div');
  const reload = async () => root.replaceWith(await detail(id));
  const isOpen = ['confirmado', 'en_preparacion'].includes(o.status);
  const isDraft = ['borrador', 'cotizacion'].includes(o.status);
  const act = async (fn) => { try { await fn(); reload(); } catch (e) { toast(errorText(e), 'err'); } };
  add(root, 
    h('div', { class: 'small muted' }, h('a', { href: '#/ventas' }, 'Ventas'), ' › ', o.code),
    h('h1', {}, `${o.status === 'cotizacion' ? 'Cotización' : 'Pedido'} ${o.code}`),
    o.is_historical ? h('div', { class: 'banner hist' }, 'Referencia histórica: no confirma stock ni precio vigente. Cobro y entrega siguen reportados hasta comprobarse.') : null,
    h('div', { class: 'row' }, chip(o.status), chip(o.delivery_status === 'entregado' ? 'entregado' : 'pendiente', 'Entrega: ' + o.delivery_status),
      chip(o.money.collection_status === 'cubierto' ? 'cubierto' : o.money.collection_status, 'Cobro: ' + o.money.collection_status), chip(o.invoice_status === 'emitida' ? 'emitida' : 'neutral', 'Factura: ' + o.invoice_status)),
    warnings(o.warnings),
    h('div', { class: 'grid two', style: 'margin-top:1rem' },
      h('div', { class: 'card' }, h('h3', {}, 'Resumen comercial'), dl([
        ['Cliente', o.customer ? h('a', { href: '#/cliente/' + o.customer.id }, o.customer.name || o.customer.contact) : '—'], ['Canal', label(o.channel)], ['Fecha', date(o.order_date, true)],
        ['Subtotal líneas', usd(o.subtotal)], ['Descuento', Number(o.discount) ? `${usd(o.discount)} · ${o.discount_reason}` : '—'], ['Envío', usd(o.shipping)], ['Total', h('strong', {}, usd(o.total))],
        ['Fecha prometida', o.promised_date ? `${date(o.promised_date)} (tentativa)` : '—'], o.quote_valid_until ? ['Vigencia cotización', date(o.quote_valid_until)] : null,
        ['Notas', o.notes], o.cancel_reason ? ['Cancelación', o.cancel_reason] : null])),
      h('div', { class: 'card' }, h('h3', {}, 'Dinero'), dl([
        ['Obligación vigente', usd(o.money.total)], ['Cobrado verificado', h('strong', {}, usd(o.money.verified))], ['Reportado sin verificar', usd(o.money.reported)],
        ['Reembolsado', usd(o.money.refunds)], ['Saldo', h('strong', {}, Number(o.money.balance) < 0 ? `crédito a favor ${usd(-o.money.balance)}` : usd(o.money.balance))],
        Number(o.money.required_deposit) ? ['Anticipo personalizado (50%)', h('span', {}, usd(o.money.required_deposit), ' ', o.money.deposit_ok ? chip('ok', 'verificado') : chip('pendiente', 'pendiente'))] : null]),
        h('div', { class: 'sheet-menu', style: 'margin-top:.75rem' },
          isDraft ? h('button', { class: 'btn gold', onclick: () => act(async () => { const r = await api('POST', `/orders/${id}/confirm`, { expected_version: o.version }); (r.warnings || []).forEach((w) => toast(w)); }) }, 'Confirmar pedido y reservar') : null,
          !['cancelado'].includes(o.status) ? h('button', { class: 'btn', onclick: () => newPayment({ order: o, onDone: reload }) }, '$ Registrar cobro') : null,
          isOpen && o.delivery_status !== 'entregado' ? h('button', { class: 'btn', onclick: () => deliver(o, reload) }, 'Registrar entrega') : null,
          isOpen ? h('button', { class: 'btn secondary', onclick: () => act(async () => { const r = await api('POST', `/orders/${id}/reserve`); r.shortfall.forEach((s) => toast(`Falta ${s.name}: ${qty(s.qty)}`)); }) }, 'Reintentar reserva') : null,
          o.status !== 'cotizacion' ? h('button', { class: 'btn secondary', onclick: () => invoice(o, reload) }, 'Registrar factura externa') : null,
          !['cerrado', 'cancelado'].includes(o.status) ? h('button', { class: 'btn danger', onclick: () => cancel(o, reload) }, 'Cancelar pendiente') : null))),
    h('div', { class: 'card' }, h('h3', {}, 'Líneas'), table([
      { label: 'Producto', render: (l) => h('div', {}, h('a', { href: '#/item/' + l.item_id }, l.name_snapshot), h('div', { class: 'small muted' }, label(l.presentation), l.is_custom ? ' · personalizado: ' + (l.custom_spec || '') : ''),
        l.components ? h('div', { class: 'small muted' }, 'Incluye: ', l.components.map((c) => `${qty(c.per_unit)}× ${c.name}`).join(', ')) : null) },
      { label: 'Cant.', render: (l) => qty(l.qty), num: true },
      { label: 'PVP congelado', render: (l) => usd(l.unit_price), num: true },
      { label: 'Desc.', render: (l) => Number(l.discount_alloc) ? usd(l.discount_alloc) : '—', num: true },
      { label: 'Total', render: (l) => usd(l.line_total), num: true },
      { label: 'Preparación', render: (l) => h('div', {}, chip(l.prep_status), l.reservations.length ? h('div', { class: 'small muted' }, 'Reservado: ', l.reservations.map((r) => `${qty(r.qty_open)} ${r.name}`).join(', ')) : null) },
      { label: 'Entregado', render: (l) => `${qty(l.qty_delivered)} / ${qty(l.qty)}` + (Number(l.qty_cancelled) ? ` · cancel. ${qty(l.qty_cancelled)}` : '') },
      { label: '', render: (l) => isOpen && l.prep_status === 'por_fabricar' && l.components === null ? h('button', { class: 'btn small secondary', onclick: () => newProduction({ output_item_id: l.item_id, planned_qty: l.pending, order_line_id: l.id }) }, 'Fabricar') : '' },
    ], o.lines)),
    o.production.length ? h('div', { class: 'card' }, h('h3', {}, 'Producción vinculada'), o.production.map((p) => h('div', {}, h('a', { href: '#/fab/' + p.id }, p.code), ' ', chip(p.status)))) : null,
    h('div', { class: 'card' }, h('h3', {}, 'Cobros aplicados'), table([
      { label: 'Cobro', key: 'code' }, { label: 'Medio', render: (p) => label(p.method) }, { label: 'Fecha', render: (p) => date(p.effective_date) },
      { label: 'Aplicado', render: (p) => usd(p.amount), num: true }, { label: 'Estado', render: (p) => chip(p.alloc_status === 'anulada' ? 'anulada' : p.status) }, { label: 'Referencia', key: 'reference' },
    ], o.payments, { empty: 'Sin cobros aplicados.' })),
    h('div', { class: 'card' }, h('h3', {}, 'Entregas'), table([
      { label: 'Fecha real', render: (s) => date(s.effective_at, true) }, { label: 'Modalidad', render: (s) => label(s.mode) },
      { label: 'Detalle', render: (s) => [...s.lines.map((l) => `${qty(l.qty)}× ${l.name_snapshot}`), ...s.packaging.map((p) => `${qty(p.qty)}× ${p.name}`)].join(', ') },
      { label: 'Costo salida', render: (s) => usd(s.cost_total), num: true }, { label: 'Excepción saldo', render: (s) => s.balance_exception || '—' },
    ], o.shipments, { empty: 'Sin entregas.' })),
    h('div', { class: 'card' }, h('h3', {}, 'Facturas externas'), table([
      { label: 'Tipo', key: 'type' }, { label: 'Número', render: (i) => i.number || '—' }, { label: 'Fecha', render: (i) => date(i.date) }, { label: 'Total', render: (i) => usd(i.total), num: true },
      { label: 'Estado', render: (i) => chip(i.status) },
      { label: '', render: (i) => i.status !== 'emitida' && i.status !== 'anulada' ? h('button', { class: 'btn small secondary', onclick: () => invoice(o, reload, i) }, 'Actualizar') : '' },
    ], o.invoices, { empty: 'Generar un pedido o recibir una captura no emite factura. Regístrala cuando exista.' })),
    h('div', { class: 'card' }, h('h3', {}, 'Historial'), await auditTab(id)));
  return root;
}

async function deliver(o, reload) {
  const items = await api('GET', '/items?type=empaque');
  const bag = state.meta.bag_item_id;
  const lineInputs = {};
  const pending = o.lines.filter((l) => Number(l.pending) > 0);
  const bagsDefault = pending.filter((l) => l.presentation === 'con_bolsa').reduce((s, l) => s + Number(l.pending), 0);
  const packRows = h('div', { class: 'lines' });
  const addPack = (itemId, q) => {
    const sel = h('select', { 'aria-label': 'Empaque' }, opts(items, 'id', 'name', 'Empaque').map(([v, t]) => h('option', { value: v, selected: v === itemId }, t)));
    const qi = h('input', { inputmode: 'decimal', value: q ?? '1', 'aria-label': 'Cantidad de empaque' });
    const row = h('div', { class: 'line-row' }, sel, qi, h('span'), h('button', { type: 'button', class: 'btn small danger', onclick: () => row.remove() }, '×'));
    packRows.append(row);
  };
  if (bag && bagsDefault) addPack(bag, String(bagsDefault));
  const extra = h('div', {},
    h('h3', {}, 'Cantidades a entregar'),
    pending.map((l) => { lineInputs[l.id] = h('input', { inputmode: 'decimal', value: l.pending, 'aria-label': `Cantidad de ${l.name_snapshot}` });
      return h('div', { class: 'field' }, h('label', {}, `${l.name_snapshot} (pendiente ${qty(l.pending)})`), lineInputs[l.id]); }),
    !o.is_historical ? h('div', {}, h('h3', {}, 'Empaques reales usados'), h('p', { class: 'small muted' }, 'Una Bolsa Rumi por presentación que la requiere; si un conjunto va en una sola bolsa, cuenta una.'),
      packRows, h('button', { type: 'button', class: 'btn small secondary', onclick: () => addPack() }, '+ Empaque')) : null);
  const needsExc = !o.is_historical && Number(o.money.balance) > 0;
  const dlg = modal('Registrar entrega', form([
    needsExc ? { type: 'note', kind: 'warn', label: `Saldo verificado pendiente: ${usd(o.money.balance)}. La política bloquea entregar con saldo salvo excepción motivada.` } : null,
    { name: 'mode', label: 'Modalidad', type: 'select', options: [['retiro', 'Retiro / entrega en mano'], ['envio', 'Envío']] },
    { name: 'address', label: 'Dirección (solo envío)' }, { name: 'tracking', label: 'Guía / rastreo' },
    { name: 'logistics_cost', label: 'Costo logístico asumido', type: 'money' },
    { name: 'effective_at', label: 'Fecha y hora real de entrega/despacho', type: 'datetime-local' },
    needsExc ? { name: 'balance_exception', label: 'Excepción: motivo para entregar con saldo' } : null,
  ].filter(Boolean), async (v, key) => {
    const body = { ...v, effective_at: ecToIso(v.effective_at), expected_version: o.version, balance_exception: v.balance_exception || undefined,
      lines: Object.entries(lineInputs).map(([id, i]) => ({ order_line_id: id, qty: i.value })).filter((l) => Number(l.qty.replace(',', '.')) > 0),
      packaging: [...packRows.children].map((r) => ({ item_id: r.children[0].value, qty: r.children[1].value })).filter((p) => p.item_id) };
    const r = await api('POST', `/orders/${o.id}/dispatch`, body, { key });
    dlg.close(); toast(`Entrega asentada · costo de salida ${usd(r.cost_total)}`); reload();
  }, { submitText: 'Confirmar entrega física', extra }));
}

function cancel(o, reload) {
  const dlg = modal('Cancelar cantidades pendientes', form([
    { type: 'note', kind: 'warn', label: 'Libera reservas pendientes. No borra cobros ni deshace producción; si hay anticipo queda crédito/reembolso por resolver.' },
    { name: 'reason', label: 'Motivo', required: true },
  ], async (v, key) => {
    const r = await api('POST', `/orders/${o.id}/cancel`, { ...v, expected_version: o.version }, { key });
    dlg.close(); (r.warnings || []).forEach((w) => toast(w)); reload();
  }, { submitText: 'Cancelar pendiente' }));
}

function invoice(o, reload, existing) {
  const dlg = modal(existing ? 'Actualizar factura' : 'Factura externa', form([
    { name: 'type', label: 'Tipo', type: 'select', value: existing?.type, options: [['factura', 'Factura'], ['nota_venta', 'Nota de venta'], ['nota_credito', 'Nota de crédito']] },
    { name: 'number', label: 'Número', value: existing?.number || '' }, { name: 'date', label: 'Fecha', type: 'date', value: existing?.date || '' },
    { name: 'total', label: 'Total', type: 'money', value: existing?.total || o.total },
    { name: 'status', label: 'Estado', type: 'select', value: existing?.status || 'pendiente', options: [['pendiente', 'Pendiente'], ['borrador', 'Borrador'], ['emitida', 'Emitida (verificada)'], ['anulada', 'Anulada']] },
    { name: 'file_note', label: 'Archivo / referencia', value: existing?.file_note || '' },
  ], async (v, key) => {
    if (existing) await api('PATCH', '/invoices/' + existing.id, v, { key }); else await api('POST', `/orders/${o.id}/invoices`, v, { key });
    dlg.close(); reload();
  }));
}

export async function customers() {
  const cs = await api('GET', '/customers');
  return h('div', {}, h('div', { class: 'row between' }, h('h1', {}, 'Clientes'), h('button', { class: 'btn', onclick: () => {
    const dlg = modal('Nuevo cliente', form([{ name: 'name', label: 'Nombre' }, { name: 'contact', label: 'Contacto (teléfono / usuario)' }, { name: 'city', label: 'Ciudad' },
      { name: 'notes', label: 'Preferencias / notas' }, { type: 'section', label: 'Datos fiscales (solo si se necesitan)' },
      { name: 'tax_id', label: 'Cédula / RUC' }, { name: 'email', label: 'Correo' }],
    async (v, key) => { const r = await api('POST', '/customers', v, { key }); dlg.close(); if (r.possible_duplicate) toast('Posible duplicado por contacto: revísalo'); location.hash = '#/cliente/' + r.id; }));
  } }, '+ Cliente')),
  h('div', { class: 'card' }, table([{ label: 'Nombre', render: (c) => c.name || '—' }, { label: 'Contacto', render: (c) => c.contact || '—' }, { label: 'Ciudad', render: (c) => c.city || '—' },
    { label: 'Pedidos', key: 'orders', num: true }, { label: 'Datos fiscales', render: (c) => (c.has_tax_id ? 'registrados' : '—') }], cs, { onRow: (c) => { location.hash = '#/cliente/' + c.id; } })));
}

export async function customer(id, reveal = false) {
  const c = await api('GET', `/customers/${id}${reveal ? '?reveal=1' : ''}`);
  const root = h('div');
  add(root, h('div', { class: 'small muted' }, h('a', { href: '#/clientes' }, 'Clientes'), ' › ', c.name || 'Cliente'), h('h1', {}, c.name || c.contact || 'Cliente'),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, dl([['Contacto', c.contact], ['Ciudad', c.city], ['Notas', c.notes], ['Identificación', c.tax_id], ['Correo', c.email]]),
        !reveal && (c.tax_id || c.email) ? h('button', { class: 'btn small secondary', onclick: async () => root.replaceWith(await customer(id, true)) }, 'Mostrar datos fiscales (queda auditado)') : null,
        h('button', { class: 'btn small secondary', style: 'margin-left:.5rem', onclick: () => {
          const dlg = modal('Editar cliente', form([{ name: 'name', label: 'Nombre', value: c.name || '' }, { name: 'contact', label: 'Contacto', value: c.contact || '' },
            { name: 'city', label: 'Ciudad', value: c.city || '' }, { name: 'notes', label: 'Notas', value: c.notes || '' }],
          async (v, key) => { await api('PATCH', '/customers/' + id, v, { key }); dlg.close(); root.replaceWith(await customer(id)); }));
        } }, 'Editar')),
      h('div', { class: 'card' }, h('h3', {}, 'Pedidos'), table([{ label: 'Pedido', key: 'code' }, { label: 'Fecha', render: (o) => date(o.order_date) }, { label: 'Estado', render: (o) => chip(o.status) }, { label: 'Total', render: (o) => usd(o.total), num: true }],
        c.orders, { onRow: (o) => { location.hash = '#/pedido/' + o.id; } }))));
  return root;
}
