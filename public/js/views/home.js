// Inicio (RF01) y reportes (RF24).
import { add, api, h, usd, date, table, todayEc, chip, qty } from '../core.js';
import { registerMenu, state } from '../main.js';

function periodPicker(from, to, onChange) {
  const f = h('input', { type: 'date', value: from, 'aria-label': 'Desde' });
  const t = h('input', { type: 'date', value: to, 'aria-label': 'Hasta' });
  const today = todayEc();
  const set = (a, b) => onChange(a, b);
  const monday = (() => { const d = new Date(today + 'T12:00:00'); const day = (d.getDay() + 6) % 7; d.setDate(d.getDate() - day); return d.toISOString().slice(0, 10); })();
  return h('div', { class: 'row' },
    h('button', { class: 'btn small secondary', onclick: () => set(today, today) }, 'Hoy'),
    h('button', { class: 'btn small secondary', onclick: () => set(monday, today) }, 'Esta semana'),
    h('button', { class: 'btn small secondary', onclick: () => set(today.slice(0, 8) + '01', today) }, 'Este mes'),
    h('div', { class: 'row' }, f, t, h('button', { class: 'btn small', onclick: () => set(f.value, t.value) }, 'Aplicar')));
}

export async function render(from, to) {
  const q = from ? `?from=${from}&to=${to}` : '';
  const d = await api('GET', '/dashboard' + q);
  const k = d.kpis, p = d.pendings;
  const root = h('div');
  const tile = (lbl, val, def, href) => h('a', { class: 'kpi-tile', href: href || null, title: def }, h('div', { class: 'label' }, lbl), h('div', { class: 'value' }, val), h('div', { class: 'def' }, def));
  const pendList = (title, items, render, empty) => h('div', { class: 'card' }, h('h3', {}, title, ' ', h('span', { class: 'muted small' }, `(${items.length})`)),
    items.length ? items.slice(0, 8).map(render) : h('div', { class: 'muted small' }, empty));
  add(root, 
    h('div', { class: 'row between' }, h('div', {}, h('h1', {}, `Hola, ${state.user?.name || ''}`),
      h('div', { class: 'muted small' }, `Período ${date(k.period.from)} – ${date(k.period.to)} · hora de Ecuador · actualizado ${date(k.as_of, true)}`)),
    periodPicker(k.period.from, k.period.to, async (a, b) => root.replaceWith(await render(a, b)))),
    h('div', { class: 'grid kpi', style: 'margin-top:1rem' },
      tile('Vendido', usd(k.vendido), 'Líneas entregadas en el período (con impuestos)', '#/reportes'),
      tile('Cobrado verificado', usd(k.cobrado_verificado), `Verificado en cuentas · reportado sin verificar: ${usd(k.reportado_sin_verificar)}`, '#/dinero'),
      tile('Por cobrar', usd(k.por_cobrar), 'Pedidos confirmados menos cobros verificados', '#/ventas'),
      tile('Por liquidar', usd(k.por_liquidar), 'Verificado en procesador sin liquidación conciliada', '#/dinero'),
      tile('Margen de contribución', k.margen_contribucion === null ? 'No determinable' : usd(k.margen_contribucion),
        k.margen_contribucion === null ? 'Sin costo conocido en lo entregado' : `${k.margen_pct}% · cobertura de costo ${k.cobertura_costo}% · no es utilidad neta`, '#/reportes')),
    h('div', { class: 'card', style: 'margin-top:1rem' }, h('h3', {}, 'Registrar'),
      h('div', { class: 'quick' },
        h('a', { class: 'btn', href: '#/nueva-venta' }, '◎ Venta'),
        h('button', { class: 'btn secondary', onclick: registerMenu }, 'Cobro · Compra · Gasto · Producción'))),
    h('h2', {}, 'Pendientes'),
    h('div', { class: 'grid two' },
      pendList('Entregar', p.entregar, (o) => h('div', { class: 'pend-item' },
        h('div', {}, h('strong', {}, o.code), ' · ', o.customer, h('div', { class: 'small muted' }, o.items, o.promised_date ? ` · fecha ${date(o.promised_date)} (tentativa)` : '')),
        h('div', { class: 'right' }, Number(o.balance) > 0 ? chip('pendiente', `saldo ${usd(o.balance)}`) : chip('cubierto', 'cubierto'), ' ', h('a', { href: '#/pedido/' + o.id }, 'Abrir'))),
        'No hay entregas pendientes.'),
      pendList('Fabricar', p.fabricar, (po) => h('div', { class: 'pend-item' },
        h('div', {}, h('strong', {}, po.code), ' · ', po.item, h('div', { class: 'small muted' }, `${qty(po.remaining)} pendiente(s)`, po.minutes ? ` · ${po.minutes} min` : '',
          po.shortfall.length ? ` · faltan: ${po.shortfall.join(', ')}` : '')),
        h('a', { href: '#/fab/' + po.id }, 'Abrir')), 'Sin órdenes abiertas.'),
      pendList('Cobros por verificar', p.verificar_cobros, (c) => h('div', { class: 'pend-item' },
        h('div', {}, h('strong', {}, c.code), ' · ', c.method, h('div', { class: 'small muted' }, date(c.effective_date))),
        h('div', {}, usd(c.gross), ' ', h('a', { href: '#/dinero' }, 'Abrir'))), 'Nada reportado pendiente.'),
      pendList('Liquidaciones con diferencia o por conciliar', p.liquidaciones, (s) => h('div', { class: 'pend-item' },
        h('div', {}, h('strong', {}, s.code), h('div', { class: 'small muted' }, `bruto ${usd(s.gross)} · recibido ${usd(s.received)}`)),
        h('div', {}, Number(s.difference) !== 0 ? chip('observada', `diferencia ${usd(s.difference)}`) : chip('reportada', 'por conciliar'), ' ', h('a', { href: '#/dinero' }, 'Abrir'))), 'Sin liquidaciones pendientes.'),
      p.creditos.length ? pendList('Créditos a favor por resolver', p.creditos, (c) => h('div', { class: 'pend-item' },
        h('div', {}, h('strong', {}, c.code)), h('div', {}, usd(c.credit), ' ', h('a', { href: '#/pedido/' + c.id }, 'Abrir'))), '') : null,
      pendList('Revisar datos', p.revisar, (r) => h('div', { class: 'pend-item' }, h('div', { class: 'small' }, r.text), h('a', { href: r.link }, 'Abrir')), 'Todo revisado.')),
  );
  return root;
}

export async function reports(from, to, group = 'item') {
  const q = `?group=${group}` + (from ? `&from=${from}&to=${to}` : '');
  const [r, d] = await Promise.all([api('GET', '/reports/sales' + q), api('GET', '/dashboard' + (from ? `?from=${from}&to=${to}` : ''))]);
  const root = h('div');
  const k = d.kpis;
  add(root, 
    h('h1', {}, 'Reportes'),
    h('div', { class: 'muted small' }, `${date(r.period.from)} – ${date(r.period.to)} · America/Guayaquil · as of ${date(r.as_of, true)}`),
    periodPicker(r.period.from, r.period.to, async (a, b) => root.replaceWith(await reports(a, b, group))),
    h('div', { class: 'row', style: 'margin:.75rem 0' },
      h('button', { class: `btn small ${group === 'item' ? '' : 'secondary'}`, onclick: async () => root.replaceWith(await reports(r.period.from, r.period.to, 'item')) }, 'Por producto'),
      h('button', { class: `btn small ${group === 'channel' ? '' : 'secondary'}`, onclick: async () => root.replaceWith(await reports(r.period.from, r.period.to, 'channel')) }, 'Por canal')),
    h('div', { class: 'card' }, table([
      { label: group === 'channel' ? 'Canal' : 'Producto', key: 'key' }, { label: 'Cant.', key: 'qty', num: true },
      { label: 'Vendido', render: (x) => usd(x.vendido), num: true }, { label: 'Venta neta', render: (x) => usd(x.venta_neta), num: true },
      { label: 'Costo', render: (x) => usd(x.costo), num: true }, { label: 'Margen', render: (x) => x.margen === null ? 'no determinable' : `${usd(x.margen)} (${x.margen_pct}%)`, num: true },
      { label: 'Cobertura costo', render: (x) => x.cobertura_pct + '%', num: true },
    ], r.rows, { empty: 'Sin entregas en el período.' })),
    h('div', { class: 'card' }, h('h3', {}, 'Resumen del período'),
      h('div', { class: 'grid two' },
        h('div', {}, h('p', {}, `Vendido: ${usd(k.vendido)} · Venta neta: ${usd(k.venta_neta)}` + (Number(k.venta_sin_tasa) ? ` · sin tasa registrada: ${usd(k.venta_sin_tasa)}` : '')),
          h('p', {}, `Cobrado verificado: ${usd(k.cobrado_verificado)} · Reportado sin verificar: ${usd(k.reportado_sin_verificar)}`),
          h('p', {}, `Por cobrar: ${usd(k.por_cobrar)} · Por liquidar: ${usd(k.por_liquidar)} · Gastos registrados: ${usd(k.gastos_periodo)}`)),
        h('div', { class: 'small muted' }, Object.values(k.definitions).map((t) => h('p', {}, t))))),
    h('div', { class: 'card' }, h('h3', {}, 'Exportar'),
      h('p', { class: 'small muted' }, 'Exportación completa en JSON (IDs y relaciones) o tablas CSV. Los datos personales se enmascaran salvo que lo pidas explícitamente; cada exportación queda auditada.'),
      h('div', { class: 'row' },
        h('a', { class: 'btn secondary', href: '/api/v1/export/json' }, 'JSON completo'),
        h('a', { class: 'btn secondary', href: '/api/v1/export/json?personal=1' }, 'JSON con datos personales'),
        ...['sales_orders', 'order_lines', 'payments', 'stock_movements', 'items', 'purchases', 'expenses'].map((t) => h('a', { class: 'btn small secondary', href: '/api/v1/export/csv/' + t }, t + '.csv')))),
  );
  return root;
}
