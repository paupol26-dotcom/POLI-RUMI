// Dinero: cuentas, cobros, liquidaciones, gastos, aportes/retiros y transferencias (RF18–RF22).
import { add, api, h, form, modal, table, chip, usd, date, toast, label, opts, dl, errorText, tabs, ecToIso } from '../core.js';
import { state, refreshMeta } from '../main.js';

export async function render() {
  return h('div', {},
    h('div', { class: 'row between' }, h('h1', {}, 'Dinero'), h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => newPayment() }, '+ Cobro'),
      h('button', { class: 'btn secondary', onclick: () => newSettlement() }, '+ Liquidación'),
      h('button', { class: 'btn secondary', onclick: () => newExpense() }, '+ Gasto'),
      h('button', { class: 'btn secondary', onclick: () => newMovement() }, 'Aporte / retiro / transferencia'))),
    h('p', { class: 'small muted' }, 'Pago, aplicación al pedido y liquidación son eventos distintos. Una captura de pantalla deja el cobro «reportado» hasta cotejarlo.'),
    tabs([
      { label: 'Cuentas', render: accounts },
      { label: 'Cobros', render: payments },
      { label: 'Liquidaciones', render: settlements },
      { label: 'Gastos', render: expenses },
      { label: 'Movimientos', render: movements },
    ]));
}

async function accounts() {
  const accs = await api('GET', '/accounts');
  return h('div', { class: 'card' }, h('p', { class: 'small muted' }, 'Saldo calculado = movimientos verificados registrados en el gestor. No es conciliación bancaria automática.'),
    table([{ label: 'Cuenta', key: 'name' }, { label: 'Tipo', render: (a) => label(a.type) }, { label: 'Saldo calculado', render: (a) => usd(a.balance), num: true }], accs));
}

async function payments() {
  const ps = await api('GET', '/payments');
  const root = h('div', { class: 'card' });
  const reload = async () => root.replaceWith(await payments());
  add(root, table([
    { label: 'Cobro', render: (p) => h('div', {}, h('strong', {}, p.code), h('div', { class: 'small muted' }, `${label(p.method)} · ${date(p.effective_date)} · ${p.reference || 'sin ref.'}`)) },
    { label: 'Bruto', render: (p) => usd(p.gross), num: true },
    { label: 'Estado', render: (p) => chip(p.status) },
    { label: 'Aplicado a', render: (p) => p.allocations.length ? p.allocations.map((a) => h('div', {}, h('a', { href: '#/pedido/' + a.order_id }, a.code), ' ', usd(a.amount))) : h('span', { class: 'muted' }, 'sin aplicar') },
    { label: 'Sin aplicar', render: (p) => usd(p.unallocated), num: true },
    { label: 'Liquidado', render: (p) => usd(p.settled), num: true },
    { label: '', render: (p) => h('div', { class: 'row' },
      p.status === 'reportado' ? h('button', { class: 'btn small gold', onclick: () => verify(p, reload) }, 'Verificar') : null,
      p.status === 'reportado' ? h('button', { class: 'btn small danger', onclick: async () => { const reason = prompt('Motivo del rechazo'); if (!reason) return;
        try { await api('POST', `/payments/${p.id}/reject`, { reason }); reload(); } catch (e) { toast(errorText(e), 'err'); } } }, 'Rechazar') : null,
      p.status === 'verificado' ? h('button', { class: 'btn small danger', onclick: async () => { const reason = prompt('Motivo y evidencia del reverso'); if (!reason) return;
        try { await api('POST', `/payments/${p.id}/reverse`, { reason }); reload(); } catch (e) { toast(errorText(e), 'err'); } } }, 'Reversar') : null,
      Number(p.unallocated) > 0 && !['rechazado', 'reversado'].includes(p.status) ? h('button', { class: 'btn small secondary', onclick: () => allocate(p, reload) }, 'Aplicar') : null) },
  ], ps, { empty: 'Sin cobros registrados.' }));
  return root;
}

function verify(p, reload) {
  const dlg = modal(`Verificar ${p.code}`, form([
    { type: 'note', label: `Confirma que ${usd(p.gross)} llegó a ${p.account || 'la cuenta'}. Esto genera el ingreso en la cuenta destino.` },
    { name: 'verify_evidence', label: 'Evidencia de cotejo', required: true, help: 'Ej.: estado de cuenta del 30/10, reporte PayPhone, cierre de caja' },
  ], async (v, key) => { await api('POST', `/payments/${p.id}/verify`, { ...v, expected_version: p.version }, { key }); dlg.close(); toast('Cobro verificado'); reload(); }, { submitText: 'Verificar' }));
}
async function allocate(p, reload) {
  const orders = await api('GET', '/orders?open=1');
  const dlg = modal(`Aplicar ${p.code} (${usd(p.unallocated)} libre)`, form([
    { name: 'order_id', label: 'Pedido', type: 'select', required: true, options: opts(orders, 'id', (o) => `${o.code} · ${o.customer?.name || ''} · saldo ${usd(o.money.balance)}`, 'Elige') },
    { name: 'amount', label: 'Importe', type: 'money', required: true, value: p.unallocated },
  ], async (v, key) => { await api('POST', `/payments/${p.id}/allocate`, { allocations: [v] }, { key }); dlg.close(); reload(); }));
}

/** Registrar cobro (opcionalmente desde un pedido). Queda «reportado» salvo verificación explícita. */
export async function newPayment({ order, onDone } = {}) {
  const orders = order ? [order] : await api('GET', '/orders?open=1');
  const methodAcc = { efectivo: 'Caja efectivo', transferencia: 'Banco', deuna: 'Deuna Negocios', payphone: 'PayPhone', otro: 'Banco' };
  const suggested = order ? Math.max(0, Number(order.money.balance) - Number(order.money.reported)).toFixed(2) : '';
  const f = form([
    { name: 'method', label: 'Medio', type: 'select', options: state.meta.methods.map((m) => [m, label(m)]), help: 'Mismo PVP para todos los medios: sin recargos ni descuentos automáticos' },
    { name: 'gross', label: 'Importe bruto recibido/reportado', type: 'money', required: true, value: suggested },
    { name: 'account_id', label: 'Cuenta destino', type: 'select', options: opts(state.meta.accounts, 'id', 'name', 'Según medio') },
    { name: 'reference', label: 'Referencia / comprobante' },
    { name: 'effective_date', label: 'Fecha efectiva', type: 'datetime-local' },
    { name: 'order_id', label: 'Aplicar al pedido', type: 'select', value: order?.id, options: opts(orders, 'id', (o) => `${o.code} · saldo ${usd(o.money.balance)}`, 'Sin aplicar (crédito)') },
    { name: 'evidence', label: 'Evidencia del reporte', help: 'Ej.: captura enviada por la clienta (no verifica el dinero por sí sola)' },
    { name: 'verify_now', label: 'Ya lo cotejé en la cuenta (verificar ahora)', type: 'checkbox' },
    { name: 'verify_evidence', label: 'Evidencia de cotejo (si verificas ahora)' },
  ], async (v, key) => {
    if (v.verify_now && !v.verify_evidence) throw { body: { message: 'Para verificar ahora, indica la evidencia de cotejo', field_errors: { verify_evidence: 'Obligatorio' } } };
    const account = v.account_id || state.meta.accounts.find((a) => a.name === methodAcc[v.method])?.id;
    const r = await api('POST', '/payments', { method: v.method, gross: v.gross, account_id: account, reference: v.reference, effective_date: ecToIso(v.effective_date),
      evidence: v.evidence, allocations: v.order_id ? [{ order_id: v.order_id, amount: v.gross }] : [] }, { key });
    if (v.verify_now) await api('POST', `/payments/${r.id}/verify`, { verify_evidence: v.verify_evidence }, { key: key + ':verify' });
    dlg.close(); toast(`Cobro ${r.code} ${v.verify_now ? 'verificado' : 'reportado'}`);
    onDone ? onDone() : location.reload();
  });
  const dlg = modal('Registrar cobro', f);
}

async function settlements() {
  const ss = await api('GET', '/settlements');
  const root = h('div', { class: 'card' });
  const reload = async () => root.replaceWith(await settlements());
  add(root, h('p', { class: 'small muted' }, 'bruto − comisión − IVA de comisión − retenciones − devoluciones + ajustes = recibido + diferencia pendiente. La diferencia nunca se asigna sola a comisión.'),
    table([
      { label: 'Liquidación', render: (s) => h('div', {}, h('strong', {}, s.code), h('div', { class: 'small muted' }, `${date(s.effective_date)} · ${s.from_account || '?'} → ${s.to_account || '?'}`)) },
      { label: 'Cobros', render: (s) => s.lines.map((l) => `${l.code} ${usd(l.gross)}`).join(', ') },
      { label: 'Bruto', render: (s) => usd(s.gross), num: true },
      { label: 'Deducciones', render: (s) => [['com.', s.commission], ['IVA com.', s.commission_tax], ['ret.', s.withholding], ['dev.', s.refunds], ['aj.', s.adjustments]]
        .filter(([, v]) => v !== null).map(([k, v]) => `${k} ${usd(v)}`).join(' · ') || 'sin clasificar' },
      { label: 'Recibido', render: (s) => usd(s.received), num: true },
      { label: 'Diferencia', render: (s) => Number(s.difference) ? chip('observada', usd(s.difference)) : '0,00', num: true },
      { label: 'Estado', render: (s) => chip(s.status) },
      { label: '', render: (s) => s.status !== 'conciliada' ? h('button', { class: 'btn small secondary', onclick: () => classify(s, reload) }, 'Clasificar / conciliar') : '' },
    ], ss, { empty: 'Sin liquidaciones.' }));
  return root;
}
function classify(s, reload) {
  const f = (n, l) => ({ name: n, label: l, type: 'money', value: s[n] ?? '' });
  const dlg = modal(`Liquidación ${s.code}`, form([
    { type: 'note', label: `Bruto ${usd(s.gross)} · recibido ${usd(s.received)} · diferencia actual ${usd(s.difference)}. Clasifica solo con evidencia; deja vacío lo desconocido.` },
    f('commission', 'Comisión'), f('commission_tax', 'IVA de la comisión'), f('withholding', 'Retención'), f('refunds', 'Devoluciones / contracargos'), f('adjustments', 'Ajustes (+)'),
    { name: 'evidence', label: 'Evidencia (reporte del procesador / estado de cuenta)', value: s.evidence || '' },
    { name: 'reconcile', label: 'Conciliar (requiere cuadre exacto, evidencia y cobros verificados)', type: 'checkbox' },
  ], async (v, key) => {
    const r = await api('POST', `/settlements/${s.id}/reconcile`, v, { key });
    dlg.close(); toast(r.status === 'conciliada' ? 'Liquidación conciliada' : `Clasificada · diferencia ${usd(r.difference)}`); reload();
  }));
}
export async function newSettlement() {
  const ps = (await api('GET', '/payments')).filter((p) => !['rechazado', 'reversado'].includes(p.status) && Number(p.settled) < Number(p.gross));
  const checks = h('div', { class: 'lines' }, ps.map((p) => {
    const cb = h('input', { type: 'checkbox', value: p.id });
    const g = h('input', { inputmode: 'decimal', value: (Number(p.gross) - Number(p.settled)).toFixed(2), 'aria-label': 'Bruto a liquidar' });
    const row = h('div', { class: 'line-row' }, h('label', { class: 'check' }, cb, `${p.code} · ${label(p.method)} · ${chip(p.status).textContent}`), g, h('span', { class: 'small muted' }, `de ${usd(p.gross)}`), h('span'));
    row.read = () => (cb.checked ? { payment_id: p.id, gross: g.value } : null);
    return row;
  }));
  const dlg = modal('Nueva liquidación', form([
    { name: 'received', label: 'Importe recibido en la cuenta', type: 'money', required: true },
    { name: 'from_account_id', label: 'Desde (procesador/billetera)', type: 'select', options: opts(state.meta.accounts, 'id', 'name', 'Cuenta del cobro') },
    { name: 'to_account_id', label: 'Hacia', type: 'select', options: opts(state.meta.accounts, 'id', 'name', 'Banco') },
    { name: 'effective_date', label: 'Fecha de acreditación', type: 'datetime-local' },
    { name: 'commission', label: 'Comisión (si consta)', type: 'money' }, { name: 'commission_tax', label: 'IVA de la comisión (si consta)', type: 'money' },
    { name: 'withholding', label: 'Retención (si consta)', type: 'money' }, { name: 'evidence', label: 'Evidencia' },
  ], async (v, key) => {
    const payments_ = [...checks.children].map((r) => r.read()).filter(Boolean);
    const r = await api('POST', '/settlements', { ...v, effective_date: ecToIso(v.effective_date), payments: payments_ }, { key });
    dlg.close(); (r.warnings || []).forEach((w) => toast(w)); toast(`Liquidación ${r.code}: diferencia ${usd(r.difference)}`); location.reload();
  }, { extra: h('div', {}, h('h3', {}, 'Cobros incluidos'), ps.length ? checks : h('p', { class: 'muted' }, 'No hay cobros por liquidar.')) }));
}

async function expenses() {
  const es = await api('GET', '/expenses');
  const root = h('div', { class: 'card' });
  add(root, h('p', { class: 'small muted' }, 'Las compras de inventario no se registran como gasto: su costo aparece al entregar. Aportes y retiros no son gastos.'),
    table([{ label: 'Fecha', render: (e) => date(e.effective_date) }, { label: 'Categoría', key: 'category' }, { label: 'Descripción', key: 'description' },
      { label: 'Importe', render: (e) => usd(e.amount), num: true }, { label: 'Estado', render: (e) => chip(e.status) }, { label: 'Cuenta', render: (e) => e.account || '—' },
      { label: 'Campaña / feria', render: (e) => e.campaign || '—' },
      { label: '', render: (e) => e.status === 'pendiente' ? h('button', { class: 'btn small secondary', onclick: () => {
        const dlg = modal('Pagar gasto', form([{ name: 'account_id', label: 'Cuenta', type: 'select', options: opts(state.meta.accounts) }, { name: 'effective_date', label: 'Fecha', type: 'datetime-local' }],
          async (v, key) => { await api('POST', `/expenses/${e.id}/pay`, { ...v, effective_date: ecToIso(v.effective_date) }, { key }); dlg.close(); location.reload(); }));
      } }, 'Pagar') : '' }], es, { empty: 'Sin gastos.' }));
  return root;
}
export function newExpense() {
  const dlg = modal('Registrar gasto', form([
    { name: 'category', label: 'Categoría', type: 'select', options: [['feria', 'Feria / stand'], ['publicidad', 'Publicidad'], ['transporte', 'Transporte'], ['servicios', 'Servicios'], ['comisiones', 'Comisiones'], ['herramientas', 'Herramientas menores'], ['otros', 'Otros']] },
    { name: 'description', label: 'Descripción', required: true }, { name: 'amount', label: 'Importe', type: 'money', required: true },
    { name: 'tax', label: 'Impuesto incluido (si consta)', type: 'money' }, { name: 'effective_date', label: 'Fecha', type: 'datetime-local' },
    { name: 'campaign', label: 'Campaña / feria relacionada' },
    { name: 'status', label: 'Estado', type: 'select', options: [['pendiente', 'Pendiente de pago'], ['pagado', 'Pagado']] },
    { name: 'account_id', label: 'Cuenta de pago (si pagado)', type: 'select', options: opts(state.meta.accounts, 'id', 'name', '—'), help: 'Si lo pagaste personalmente: «Cuenta con propietaria»' },
    { name: 'evidence', label: 'Comprobante / evidencia' },
  ], async (v, key) => { await api('POST', '/expenses', { ...v, effective_date: ecToIso(v.effective_date) }, { key }); dlg.close(); toast('Gasto registrado'); location.reload(); }));
}

export function newMovement() {
  const dlg = modal('Movimiento de dinero', form([
    { name: 'type', label: 'Tipo', type: 'select', options: [['aporte', 'Aporte de la propietaria'], ['retiro', 'Retiro de la propietaria'], ['transferencia', 'Transferencia entre cuentas'], ['ajuste', 'Ajuste con motivo']] },
    { name: 'account_id', label: 'Cuenta (origen)', type: 'select', options: opts(state.meta.accounts) },
    { name: 'to_account_id', label: 'Cuenta destino (transferencia)', type: 'select', options: opts(state.meta.accounts, 'id', 'name', '—') },
    { name: 'amount', label: 'Importe', type: 'money', required: true },
    { name: 'sign', label: 'Signo del ajuste', type: 'select', options: [['+', 'Entrada'], ['-', 'Salida']] },
    { name: 'effective_date', label: 'Fecha efectiva', type: 'datetime-local' }, { name: 'note', label: 'Nota / motivo' },
  ], async (v, key) => { await api('POST', '/money-movements', { ...v, effective_date: ecToIso(v.effective_date) }, { key }); dlg.close(); await refreshMeta(); toast('Movimiento registrado'); location.reload(); }));
}

async function movements() {
  const ms = await api('GET', '/money-movements');
  return h('div', { class: 'card' }, table([{ label: 'Fecha', render: (m) => date(m.effective_date, true) }, { label: 'Cuenta', key: 'account' }, { label: 'Tipo', render: (m) => label(m.type) },
    { label: 'Importe', render: (m) => usd(m.amount), num: true }, { label: 'Origen', render: (m) => m.origin_type || '—' }, { label: 'Nota', render: (m) => m.note || '' }], ms, { empty: 'Sin movimientos.' }));
}
