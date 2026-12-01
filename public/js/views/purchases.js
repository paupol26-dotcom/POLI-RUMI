// Compras, proveedores, recepciones, pagos y bienes reutilizables (RF05–RF07).
import { add, api, h, form, modal, table, chip, usd, qty, date, toast, label, opts, warnings, dl, errorText, tabs, todayEc, ecToIso } from '../core.js';
import { state } from '../main.js';

export async function list() {
  return h('div', {},
    h('div', { class: 'row between' }, h('h1', {}, 'Compras'), h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => newPurchase() }, '+ Nueva compra'),
      h('button', { class: 'btn secondary', onclick: () => newSupplier() }, '+ Proveedor'))),
    tabs([
      { label: 'Compras', render: async () => {
        const ps = await api('GET', '/purchases');
        return h('div', { class: 'card' }, table([
          { label: 'Compra', render: (p) => h('div', {}, h('strong', {}, p.code), h('div', { class: 'small muted' }, `${p.supplier.name} · ${p.doc_type} ${p.doc_number || '(sin número)'}`)) },
          { label: 'Fecha', render: (p) => date(p.date) },
          { label: 'Total', render: (p) => usd(p.total), num: true },
          { label: 'Estado', render: (p) => h('span', {}, chip(p.status), p.is_historical ? ' ' : '', p.is_historical ? chip('historical') : '') },
          { label: 'Recepción', render: (p) => chip(p.receipt_status === 'recibida' ? 'recibida' : p.receipt_status === 'no aplica' ? 'neutral' : 'pendiente', p.receipt_status) },
          { label: 'Pago', render: (p) => chip(p.payment_status === 'pagada' ? 'pagada' : 'pendiente', p.payment_status) },
        ], ps, { onRow: (p) => { location.hash = '#/compra/' + p.id; } }));
      } },
      { label: 'Proveedores', render: async () => h('div', { class: 'card' }, table([{ label: 'Nombre', key: 'name' }, { label: 'Contacto', key: 'contact' },
        { label: 'Identificación', render: (s) => (s.has_tax_id ? 'registrada' : '—') }, { label: 'Notas', key: 'notes' }], await api('GET', '/suppliers'))) },
      { label: 'Bienes', render: assetsTab },
    ]));
}

export function newSupplier(after) {
  const dlg = modal('Nuevo proveedor', form([
    { name: 'name', label: 'Nombre', required: true }, { name: 'tax_id', label: 'RUC / identificación', help: 'Se guarda como texto; no se muestra completa en listados' },
    { name: 'contact', label: 'Contacto' }, { name: 'notes', label: 'Notas' },
  ], async (v, key) => { const r = await api('POST', '/suppliers', v, { key }); dlg.close(); toast('Proveedor creado'); after ? after(r.id) : location.reload(); }));
}

export async function newPurchase() {
  const [suppliers, items] = await Promise.all([api('GET', '/suppliers'), api('GET', '/items')]);
  if (!suppliers.length) { toast('Primero crea un proveedor'); newSupplier(() => newPurchase()); return; }
  const stockItems = items.filter((i) => i.type !== 'set_virtual');
  const rows = h('div', { class: 'lines' });
  const addRow = () => {
    const cls = h('select', { 'aria-label': 'Clasificación' }, state.meta.purchase_classes.map((c) => h('option', { value: c }, label(c))));
    const item = h('select', { 'aria-label': 'Artículo' }, opts(stockItems, 'id', (i) => `${i.name} (${i.unit})`, '— artículo del catálogo —').map(([v, t]) => h('option', { value: v }, t)));
    const desc = h('input', { placeholder: 'Descripción (bienes/servicios)', 'aria-label': 'Descripción' });
    const q = h('input', { placeholder: 'Cantidad', inputmode: 'decimal', 'aria-label': 'Cantidad' });
    const unit = h('input', { placeholder: 'Unidad de compra (vacío = unidad base)', 'aria-label': 'Unidad de compra' });
    const factor = h('input', { placeholder: 'Factor a unidad base', inputmode: 'decimal', 'aria-label': 'Factor de conversión' });
    const price = h('input', { placeholder: 'Precio unitario', inputmode: 'decimal', 'aria-label': 'Precio unitario' });
    const disc = h('input', { placeholder: 'Descuento', inputmode: 'decimal', 'aria-label': 'Descuento' });
    const tax = h('input', { placeholder: 'Impuesto de la línea', inputmode: 'decimal', 'aria-label': 'Impuesto' });
    const row = h('div', { class: 'card', style: 'background:var(--crema)' },
      h('div', { class: 'fields-2' }, cls, item, desc, q, unit, factor, price, disc, tax,
        h('button', { type: 'button', class: 'btn small danger', onclick: () => row.remove() }, 'Quitar línea')));
    row.read = () => ({ classification: cls.value, item_id: item.value || null, description: desc.value, qty: q.value, unit: unit.value || undefined,
      conversion_factor: factor.value || undefined, unit_price: price.value, discount: disc.value || 0, tax: tax.value || 0 });
    rows.append(row);
  };
  addRow();
  const dlg = modal('Nueva compra', form([
    { name: 'supplier_id', label: 'Proveedor', type: 'select', required: true, options: opts(suppliers) },
    { name: 'doc_type', label: 'Tipo de documento', type: 'select', options: [['factura', 'Factura'], ['nota_venta', 'Nota de venta'], ['recibo', 'Recibo'], ['sin_documento', 'Sin documento']] },
    { name: 'doc_number', label: 'Número de documento', help: 'Si falta, queda pendiente; no se inventa' },
    { name: 'date', label: 'Fecha', type: 'date', value: todayEc(), required: true },
    { name: 'shipping', label: 'Envío / flete', type: 'money', help: 'Se prorratea al costo de los artículos inventariables' },
    { name: 'doc_total', label: 'Total del documento (para cuadrar)', type: 'money' },
    { name: 'is_historical', label: 'Compra histórica (no genera stock actual)', type: 'checkbox' },
    { name: 'confirm', label: 'Confirmar al guardar', type: 'checkbox', value: true },
    { name: 'notes', label: 'Notas' },
  ], async (v, key) => {
    const r = await api('POST', '/purchases', { ...v, lines: [...rows.children].map((r) => r.read()) }, { key });
    dlg.close();
    toast(`Compra ${r.code} guardada. Recibir mercadería es un paso aparte.`);
    (r.warnings || []).forEach((w) => toast(w, 'err'));
    location.hash = '#/compra/' + r.id;
  }, { extra: h('div', {}, h('h3', {}, 'Líneas'), h('p', { class: 'small muted' }, 'Ej.: sarta de cuentas → unidad «sarta», factor = cuentas por sarta verificadas. Sin factor validado no se recibe.'),
    rows, h('button', { type: 'button', class: 'btn small secondary', onclick: addRow }, '+ Línea')) }));
}

export async function detail(id) {
  const p = await api('GET', '/purchases/' + id);
  const root = h('div');
  const reload = async () => root.replaceWith(await detail(id));
  add(root, 
    h('div', { class: 'small muted' }, h('a', { href: '#/compras' }, 'Compras'), ' › ', p.code),
    h('h1', {}, `Compra ${p.code}`),
    p.is_historical ? h('div', { class: 'banner hist' }, 'Referencia histórica: no confirma stock actual ni caja. El inventario se abre con conteo.') : null,
    h('div', { class: 'row' }, chip(p.status), chip(p.receipt_status === 'recibida' ? 'recibida' : 'pendiente', 'Recepción: ' + p.receipt_status),
      chip(p.payment_status === 'pagada' ? 'pagada' : 'pendiente', 'Pago: ' + p.payment_status)),
    h('div', { class: 'grid two', style: 'margin-top:1rem' },
      h('div', { class: 'card' }, dl([['Proveedor', p.supplier.name], ['Documento', `${p.doc_type} ${p.doc_number || '(pendiente)'}`], ['Fecha', date(p.date)],
        ['Subtotal', usd(p.subtotal)], ['Impuestos', usd(p.tax)], ['Envío', usd(p.shipping)], ['Total', h('strong', {}, usd(p.total))],
        ['Pagado', usd(p.paid)], ['Saldo', usd(p.balance)], ['Notas', p.notes]])),
      h('div', { class: 'card' }, h('h3', {}, 'Acciones'), h('div', { class: 'sheet-menu' },
        p.status === 'borrador' ? h('button', { class: 'btn', onclick: async () => { await api('POST', `/purchases/${id}/confirm`, { expected_version: p.version }); reload(); } }, 'Confirmar compra') : null,
        p.status === 'confirmada' && !p.is_historical && p.receipt_status !== 'recibida' && p.receipt_status !== 'no aplica' ? h('button', { class: 'btn', onclick: () => receive(p, reload) }, 'Registrar recepción') : null,
        Number(p.balance) > 0 && p.status !== 'cancelada' ? h('button', { class: 'btn secondary', onclick: () => pay(p, reload) }, 'Registrar pago al proveedor') : null,
        !p.receipts.length && p.status !== 'cancelada' ? h('button', { class: 'btn danger', onclick: async () => {
          const reason = prompt('Motivo de cancelación'); if (!reason) return;
          try { await api('POST', `/purchases/${id}/cancel`, { reason }); reload(); } catch (e) { toast(errorText(e), 'err'); }
        } }, 'Cancelar compra') : null))),
    h('div', { class: 'card' }, h('h3', {}, 'Líneas'), table([
      { label: 'Descripción', render: (l) => h('div', {}, l.item_id ? h('a', { href: '#/item/' + l.item_id }, l.description) : l.description, h('div', { class: 'small muted' }, label(l.classification))) },
      { label: 'Cantidad', render: (l) => `${qty(l.qty)} ${l.unit}` },
      { label: 'Factor', render: (l) => l.conversion_factor === null ? h('span', { class: 'chip warn' }, 'sin validar') : qty(l.conversion_factor) },
      { label: 'Precio', render: (l) => usd(l.unit_price), num: true }, { label: 'Total línea', render: (l) => usd(l.line_total), num: true },
      { label: 'Recibido (base)', render: (l) => `${qty(l.received_base)} / ${l.ordered_base === null ? '¿?' : qty(l.ordered_base)}` },
      { label: '', render: (l) => Number(l.received_base) > Number(l.returned_base) && l.item_id ? h('button', { class: 'btn small secondary', onclick: () => returnLine(l, reload) }, 'Devolver') : '' },
    ], p.lines)),
    h('div', { class: 'card' }, h('h3', {}, 'Recepciones'), table([{ label: 'Fecha', render: (r) => date(r.date, true) }, { label: 'Ubicación', key: 'location' }, { label: 'Notas', key: 'notes' }], p.receipts, { empty: 'Sin recepciones. La compra no aumenta stock hasta recibir.' })));
  return root;
}

function receive(p, reload) {
  const lines = p.lines.filter((l) => l.classification !== 'servicio');
  const inputs = {};
  const extra = h('div', { class: 'lines' }, lines.map((l) => {
    inputs[l.id] = h('input', { inputmode: 'decimal', value: '', placeholder: `en ${l.unit}`, 'aria-label': `Cantidad recibida de ${l.description}` });
    return h('div', { class: 'field' }, h('label', {}, `${l.description} — pendiente ${l.pending_base === null ? '¿?' : qty(l.pending_base)} (base)`), inputs[l.id],
      l.conversion_factor === null ? h('div', { class: 'error' }, 'Falta factor de conversión validado: no se puede recibir.') : h('div', { class: 'help' }, `1 ${l.unit} = ${qty(l.conversion_factor)} unidad base`));
  }));
  const dlg = modal('Registrar recepción', form([
    { name: 'location_id', label: 'Ubicación', type: 'select', options: opts(state.meta.locations) },
    { name: 'date', label: 'Fecha y hora real', type: 'datetime-local' },
    { name: 'notes', label: 'Notas / lote' },
  ], async (v, key) => {
    const r = await api('POST', `/purchases/${p.id}/receive`, { ...v, date: ecToIso(v.date),
      lines: Object.entries(inputs).filter(([, i]) => i.value.trim()).map(([id, i]) => ({ purchase_line_id: id, qty: i.value })) }, { key });
    dlg.close(); toast(`Recepción asentada: ${r.effects.length} efecto(s)`); reload();
  }, { extra, submitText: 'Asentar recepción' }));
}
function pay(p, reload) {
  const dlg = modal('Pago al proveedor', form([
    { name: 'amount', label: 'Importe', type: 'money', value: p.balance, required: true },
    { name: 'account_id', label: 'Cuenta de pago', type: 'select', options: opts(state.meta.accounts), help: 'Si lo pagaste personalmente, usa «Cuenta con propietaria»' },
    { name: 'effective_date', label: 'Fecha efectiva', type: 'datetime-local' },
    { name: 'note', label: 'Referencia' },
  ], async (v, key) => {
    await api('POST', '/money-movements', { ...v, type: 'pago_proveedor', purchase_id: p.id, effective_date: ecToIso(v.effective_date) }, { key });
    dlg.close(); toast('Pago registrado'); reload();
  }));
}
function returnLine(l, reload) {
  const dlg = modal('Devolución a proveedor', form([
    { name: 'qty_base', label: `Cantidad (unidad base, máx. ${qty(Number(l.received_base) - Number(l.returned_base))})`, type: 'decimal', required: true },
    { name: 'reason', label: 'Motivo', required: true },
  ], async (v, key) => { await api('POST', `/purchase-lines/${l.id}/return`, v, { key }); dlg.close(); toast('Devolución registrada (sin reembolso automático)'); reload(); }));
}

async function assetsTab() {
  const assets = await api('GET', '/assets');
  const root = h('div', {}, h('p', { class: 'small muted' }, 'Exhibidores, sellos y herramientas: permanecen como bienes y no se consumen con las ventas.'),
    h('button', { class: 'btn secondary', onclick: () => {
      const dlg = modal('Nuevo bien', form([{ name: 'name', label: 'Nombre', required: true }, { name: 'cost', label: 'Costo', type: 'money' },
        { name: 'acquired_at', label: 'Fecha de adquisición', type: 'date' }, { name: 'location_id', label: 'Ubicación', type: 'select', options: opts(state.meta.locations, 'id', 'name', '—') },
        { name: 'notes', label: 'Notas' }], async (v, key) => { await api('POST', '/assets', v, { key }); dlg.close(); location.reload(); }));
    } }, '+ Bien'),
    h('div', { class: 'card', style: 'margin-top:.75rem' }, table([{ label: 'Bien', key: 'name' }, { label: 'Costo', render: (a) => usd(a.cost), num: true }, { label: 'Ubicación', key: 'location' },
      { label: 'Estado', render: (a) => chip(a.state === 'baja' ? 'cancelado' : 'activo', label(a.state)) }, { label: 'Adquirido', render: (a) => date(a.acquired_at) },
      { label: '', render: (a) => a.state !== 'baja' ? h('button', { class: 'btn small danger', onclick: async () => {
        const reason = prompt('Motivo de la baja'); if (!reason) return;
        await api('PATCH', '/assets/' + a.id, { state: 'baja', reason }); location.reload();
      } }, 'Dar de baja') : '' }], assets)));
  return root;
}
