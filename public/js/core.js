// Núcleo de interfaz: API, DOM, formularios, tablas, modales y formato.

export class ApiError extends Error {
  constructor(body, status) { super(body.message || 'Error'); this.body = body; this.status = status; }
}

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());

/** Llamada a la API. `key` = Idempotency-Key (se reutiliza en reintentos del mismo formulario). */
export async function api(method, url, body, { key } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'poli-rumi' };
  if (method !== 'GET') headers['Idempotency-Key'] = key || newKey();
  let res;
  try {
    res = await fetch('/api/v1' + url, { method, headers, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new ApiError({ message: 'Sin respuesta del servidor. Si guardaste algo, revisa el registro antes de reintentar: reintentar este mismo formulario no duplica.', retryable: true }, 0);
  }
  let data = null;
  try { data = await res.json(); } catch { data = {}; }
  if (res.status === 401 && !url.startsWith('/auth')) { location.hash = '#/login'; }
  if (!res.ok) throw new ApiError(data, res.status);
  return data;
}

/** Constructor de nodos con texto escapado. */
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
export const $ = (s, el = document) => el.querySelector(s);
/** append que ignora null/undefined/false (el nativo los convierte en texto). */
export const add = (el, ...kids) => { el.append(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false)); return el; };

// ---------- Formato ----------
export const usd = (v) => (v === null || v === undefined || v === '' ? '—' : '$' + Number(v).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const qty = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('es-EC', { maximumFractionDigits: 3 }));
export const pct = (v) => (v === null || v === undefined ? '—' : `${(Number(v) * 100).toLocaleString('es-EC', { maximumFractionDigits: 1 })}%`);
export function date(iso, withTime = false) {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00-05:00' : iso);
  return d.toLocaleString('es-EC', { timeZone: 'America/Guayaquil', day: '2-digit', month: 'short', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) });
}
export const todayEc = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
export const nowLocalInput = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 16);
/** Valor de <input type=datetime-local> (hora de Ecuador) → ISO. */
export const ecToIso = (v) => (v ? new Date((v.length === 10 ? v + 'T12:00' : v) + ':00-05:00').toISOString() : undefined);

const STATUS = {
  ok: ['verificado', 'aprobado', 'approved', 'entregado', 'cerrado', 'conciliada', 'recibida', 'pagada', 'pagado', 'cubierto', 'terminada', 'reservado', 'emitida', 'confirmed', 'activo', 'vigente'],
  warn: ['reportado', 'reportada', 'propuesto', 'proposed', 'parcial', 'pago parcial', 'recepción parcial', 'por_fabricar', 'en_proceso', 'en_preparacion', 'pendiente', 'observada', 'estimated', 'sin cobro', 'por recibir', 'sin pago', 'planificada', 'crédito a favor'],
  err: ['rechazado', 'reversado', 'cancelado', 'cancelada', 'anulada', 'withdrawn', 'retirado', 'archivado'],
  info: ['confirmado', 'cotizacion', 'borrador', 'draft', 'historical', 'despachada', 'confirmada'],
};
const ICON = { ok: '✓', warn: '◷', err: '✕', info: '•', neutral: '·' };
const LABEL = { approved: 'aprobado', proposed: 'propuesto', draft: 'borrador', withdrawn: 'retirado', confirmed: 'confirmado', estimated: 'estimado',
  historical: 'histórico', pending: 'pendiente', cotizacion: 'cotización', en_preparacion: 'en preparación', por_fabricar: 'por fabricar', en_proceso: 'en proceso',
  sin_bolsa: 'sin bolsa', con_bolsa: 'con bolsa', set_virtual: 'set', materia_prima: 'materia prima', bien_reutilizable: 'bien reutilizable' };
export const label = (s) => LABEL[s] || String(s ?? '—').replace(/_/g, ' ');
/** Chip de estado con texto + icono (el color nunca es el único indicador). */
export function chip(status, text) {
  const s = String(status ?? '');
  const kind = Object.keys(STATUS).find((k) => STATUS[k].includes(s)) || 'neutral';
  return h('span', { class: `chip ${kind}` }, h('span', { 'aria-hidden': 'true' }, ICON[kind]), text || label(s));
}

// ---------- Notificaciones ----------
export function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 4000);
}
export function errorText(e) {
  const b = e.body || {};
  let msg = b.message || e.message || 'Error';
  if (b.correlation_id && e.status >= 500) msg += ` (ref. ${b.correlation_id.slice(0, 8)})`;
  return msg;
}

// ---------- Modal ----------
export function modal(title, content, { onClose } = {}) {
  const dlg = h('dialog', { 'aria-label': title },
    h('div', { class: 'modal-h' }, h('h2', { style: 'margin:0' }, title), h('button', { class: 'close-x', 'aria-label': 'Cerrar', onclick: () => dlg.close() }, '×')),
    h('div', { class: 'modal-b' }, content));
  dlg.addEventListener('close', () => { dlg.remove(); onClose && onClose(); });
  document.body.append(dlg);
  dlg.showModal();
  const first = dlg.querySelector('input, select, textarea');
  if (first) first.focus();
  return dlg;
}

// ---------- Formularios ----------
/**
 * fields: [{name, label, type, options:[[v,t]], required, value, help, step, placeholder, full}]
 * onSubmit(values, key) → promesa. La clave de idempotencia se conserva entre reintentos del mismo formulario.
 */
export function form(fields, onSubmit, { submitText = 'Guardar', extra = null, secondary = null } = {}) {
  const key = newKey();
  const f = h('form', { class: 'f', novalidate: true });
  const errBox = h('div', { class: 'banner err', role: 'alert', hidden: true });
  const inputs = {};
  for (const fd of fields) {
    if (fd.type === 'section') { f.append(h('h3', { style: 'margin:.5rem 0 0' }, fd.label)); continue; }
    if (fd.type === 'note') { f.append(h('div', { class: `banner ${fd.kind || 'info'}` }, fd.label)); continue; }
    const id = 'f-' + fd.name + '-' + Math.random().toString(36).slice(2, 7);
    let input;
    if (fd.type === 'select') {
      input = h('select', { id, name: fd.name, required: fd.required }, (fd.options || []).map(([v, t]) => h('option', { value: v, selected: String(fd.value ?? '') === String(v) }, t)));
    } else if (fd.type === 'textarea') {
      input = h('textarea', { id, name: fd.name, required: fd.required, placeholder: fd.placeholder }, fd.value ?? '');
    } else if (fd.type === 'checkbox') {
      input = h('input', { id, name: fd.name, type: 'checkbox', checked: !!fd.value });
      inputs[fd.name] = input;
      f.append(h('label', { class: 'check', for: id }, input, fd.label));
      continue;
    } else {
      const t = fd.type === 'money' || fd.type === 'decimal' ? 'text' : (fd.type || 'text');
      input = h('input', { id, name: fd.name, type: t, required: fd.required, value: fd.value ?? '', placeholder: fd.placeholder,
        inputmode: fd.type === 'money' || fd.type === 'decimal' ? 'decimal' : null, autocomplete: fd.autocomplete || 'off', step: fd.step });
    }
    inputs[fd.name] = input;
    const err = h('div', { class: 'error', id: id + '-err', hidden: true });
    input.setAttribute('aria-describedby', id + '-err');
    f.append(h('div', { class: 'field' }, h('label', { for: id }, fd.label, fd.required ? ' *' : ''), input, fd.help ? h('div', { class: 'help' }, fd.help) : null, err));
  }
  if (extra) f.append(extra);
  f.append(errBox);
  const btn = h('button', { class: 'btn', type: 'submit' }, submitText);
  f.append(h('div', { class: 'row' }, btn, secondary));
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (btn.getAttribute('aria-busy') === 'true') return; // doble toque
    errBox.hidden = true;
    f.querySelectorAll('.error').forEach((e) => { e.hidden = true; });
    f.querySelectorAll('[aria-invalid]').forEach((e) => e.removeAttribute('aria-invalid'));
    const vals = {};
    for (const [k, el] of Object.entries(inputs)) vals[k] = el.type === 'checkbox' ? el.checked : el.value.trim();
    const missing = fields.filter((fd) => fd.required && fd.type !== 'checkbox' && !vals[fd.name]);
    if (missing.length) {
      for (const m of missing) markErr(inputs[m.name], 'Obligatorio');
      inputs[missing[0].name].focus();
      return;
    }
    btn.setAttribute('aria-busy', 'true');
    try {
      await onSubmit(vals, key);
    } catch (e) {
      errBox.textContent = errorText(e);
      errBox.hidden = false;
      const fe = e.body?.field_errors || {};
      for (const [k, v] of Object.entries(fe)) if (inputs[k]) markErr(inputs[k], v);
      errBox.focus?.();
    } finally {
      btn.removeAttribute('aria-busy');
    }
  });
  f.inputs = inputs;
  return f;
}
function markErr(input, msg) {
  input.setAttribute('aria-invalid', 'true');
  const err = document.getElementById(input.id + '-err');
  if (err) { err.textContent = msg; err.hidden = false; }
}

// ---------- Tablas ----------
/** cols: [{key|render, label, num}] ; onRow(row) opcional. En móvil se ven como tarjetas. */
export function table(cols, rows, { onRow, empty = 'Sin registros todavía.' } = {}) {
  if (!rows || !rows.length) return h('div', { class: 'empty' }, empty);
  return h('table', { class: 't cards' },
    h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.num ? 'num' : '' }, c.label)))),
    h('tbody', {}, rows.map((r) => h('tr', {
      class: onRow ? 'click' : '', tabindex: onRow ? '0' : null,
      onclick: onRow ? () => onRow(r) : null, onkeydown: onRow ? (e) => { if (e.key === 'Enter') onRow(r); } : null,
    }, cols.map((c) => h('td', { 'data-label': c.label, class: c.num ? 'num' : '' }, c.render ? c.render(r) : (r[c.key] ?? '—')))))));
}

export function tabs(defs, initial) {
  const wrap = h('div');
  const bar = h('div', { class: 'tabs', role: 'tablist' });
  const body = h('div', { role: 'tabpanel' });
  const show = async (i) => {
    [...bar.children].forEach((b, j) => b.setAttribute('aria-selected', String(i === j)));
    body.replaceChildren(h('div', { class: 'muted' }, 'Cargando…'));
    try { body.replaceChildren(await defs[i].render()); } catch (e) { body.replaceChildren(h('div', { class: 'banner err' }, errorText(e))); }
  };
  defs.forEach((d, i) => bar.append(h('button', { role: 'tab', type: 'button', onclick: () => show(i) }, d.label)));
  wrap.append(bar, body);
  show(initial || 0);
  return wrap;
}

export const opts = (rows, v = 'id', t = 'name', blank) => [...(blank ? [['', blank]] : []), ...rows.map((r) => [r[v], typeof t === 'function' ? t(r) : r[t]])];
export function warnings(list) {
  return (list || []).length ? h('div', {}, list.map((w) => h('div', { class: 'banner warn' }, '⚠ ', w))) : null;
}
export function dl(pairs) {
  return h('dl', { class: 'dl' }, pairs.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v ?? '—')]));
}
