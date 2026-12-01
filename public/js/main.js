// Arranque, acceso, navegación y enrutador.
import { api, h, $, form, toast, errorText, modal } from './core.js';
import * as home from './views/home.js';
import * as catalog from './views/catalog.js';
import * as purchases from './views/purchases.js';
import * as inventory from './views/inventory.js';
import * as production from './views/production.js';
import * as salesV from './views/sales.js';
import * as moneyV from './views/money.js';
import * as config from './views/config.js';

export const state = { user: null, meta: null, business: null };

const NAV = [
  ['#/', 'Inicio', '⌂'], ['#/catalogo', 'Catálogo y precios', '◇'], ['#/compras', 'Compras', '⊞'], ['#/inventario', 'Inventario', '▤'],
  ['#/produccion', 'Producción', '✂'], ['#/ventas', 'Ventas', '◎'], ['#/dinero', 'Dinero', '$'],
];

const routes = [
  [/^#\/?$/, () => home.render()],
  [/^#\/catalogo$/, () => catalog.list()],
  [/^#\/item\/(.+)$/, (m) => catalog.detail(m[1])],
  [/^#\/compras$/, () => purchases.list()],
  [/^#\/compra\/(.+)$/, (m) => purchases.detail(m[1])],
  [/^#\/inventario$/, () => inventory.render()],
  [/^#\/conteo\/(.+)$/, (m) => inventory.countDetail(m[1])],
  [/^#\/produccion$/, () => production.list()],
  [/^#\/fab\/(.+)$/, (m) => production.detail(m[1])],
  [/^#\/ventas$/, () => salesV.list()],
  [/^#\/nueva-venta$/, () => salesV.newSale()],
  [/^#\/pedido\/(.+)$/, (m) => salesV.detail(m[1])],
  [/^#\/clientes$/, () => salesV.customers()],
  [/^#\/cliente\/(.+)$/, (m) => salesV.customer(m[1])],
  [/^#\/dinero$/, () => moneyV.render()],
  [/^#\/reportes$/, () => home.reports()],
  [/^#\/config$/, () => config.render()],
  [/^#\/importar$/, () => config.importer()],
  [/^#\/mas$/, () => more()],
];

export async function refreshMeta() { state.meta = await api('GET', '/meta'); return state.meta; }

function brand(dark = true) {
  return h('div', { class: 'brand' },
    h('img', { src: '/img/logo.png', alt: 'POLI RUMI', onerror: (e) => e.target.replaceWith(h('span', { class: 'name' }, 'POLI RUMI')) }),
    h('span', { class: 'by' }, 'by Poli Crochet'));
}

function shell(content) {
  const hash = location.hash || '#/';
  const cur = (href) => (href === '#/' ? hash === '#/' || hash === '#' : hash.startsWith(href)) ? 'page' : null;
  const side = h('nav', { class: 'side', 'aria-label': 'Principal' }, brand(),
    h('div', { class: 'nav' }, NAV.map(([href, t, ic]) => h('a', { href, 'aria-current': cur(href) }, h('span', { 'aria-hidden': 'true' }, ic), t)),
      h('div', { class: 'sep' }),
      h('a', { href: '#/clientes', 'aria-current': cur('#/clientes') }, 'Clientes'),
      h('a', { href: '#/reportes', 'aria-current': cur('#/reportes') }, 'Reportes'),
      h('a', { href: '#/config', 'aria-current': cur('#/config') }, 'Configuración'),
      h('a', { href: '#/importar', 'aria-current': cur('#/importar') }, 'Importación')));
  const bottom = h('nav', { class: 'bottom-nav', 'aria-label': 'Accesos rápidos' },
    h('a', { href: '#/', 'aria-current': cur('#/') }, h('span', { 'aria-hidden': 'true' }, '⌂'), 'Inicio'),
    h('a', { href: '#/ventas', 'aria-current': cur('#/ventas') }, h('span', { 'aria-hidden': 'true' }, '◎'), 'Ventas'),
    h('button', { class: 'reg', type: 'button', onclick: registerMenu }, h('span', { 'aria-hidden': 'true' }, '+'), 'Registrar'),
    h('a', { href: '#/mas', 'aria-current': cur('#/mas') }, h('span', { 'aria-hidden': 'true' }, '≡'), 'Más'));
  const topbar = h('div', { class: 'topbar' }, searchBox(),
    h('div', { class: 'row' }, h('button', { class: 'btn small secondary', type: 'button', onclick: registerMenu }, '+ Registrar'),
      h('button', { class: 'btn small secondary', type: 'button', onclick: logout }, 'Salir')));
  return h('div', { class: 'shell' }, side, h('main', { class: 'main', id: 'main', tabindex: '-1' }, topbar, content), bottom);
}

export function registerMenu() {
  const go = (href) => () => { dlg.close(); location.hash = href; };
  const dlg = modal('Registrar', h('div', { class: 'sheet-menu' },
    h('button', { class: 'btn', onclick: go('#/nueva-venta') }, '◎ Venta o cotización'),
    h('button', { class: 'btn secondary', onclick: () => { dlg.close(); moneyV.newPayment(); } }, '$ Cobro'),
    h('button', { class: 'btn secondary', onclick: () => { dlg.close(); purchases.newPurchase(); } }, '⊞ Compra'),
    h('button', { class: 'btn secondary', onclick: () => { dlg.close(); moneyV.newExpense(); } }, '− Gasto'),
    h('button', { class: 'btn secondary', onclick: () => { dlg.close(); production.newOrder(); } }, '✂ Fabricación')));
}

function more() {
  return h('div', {}, h('h1', {}, 'Más'),
    h('div', { class: 'sheet-menu' }, [...NAV.slice(1), ['#/clientes', 'Clientes', '◌'], ['#/reportes', 'Reportes', '▦'], ['#/config', 'Configuración', '⚙'], ['#/importar', 'Importación', '⇪']]
      .map(([href, t, ic]) => h('a', { class: 'btn secondary', href }, h('span', { 'aria-hidden': 'true' }, ic), t)),
    h('button', { class: 'btn danger', onclick: logout }, 'Cerrar sesión')));
}

function searchBox() {
  const results = h('div', { class: 'search-results', hidden: true });
  let t;
  const input = h('input', { type: 'search', placeholder: 'Buscar por nombre, SKU, alias o documento', 'aria-label': 'Buscar',
    oninput: () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        const q = input.value.trim();
        if (q.length < 2) { results.hidden = true; return; }
        const r = await api('GET', '/search?q=' + encodeURIComponent(q));
        const links = [
          ...r.items.map((i) => h('a', { href: '#/item/' + i.id }, `◇ ${i.name} · ${i.sku}`)),
          ...r.orders.map((o) => h('a', { href: '#/pedido/' + o.id }, `◎ Pedido ${o.code} · ${o.status}`)),
          ...r.purchases.map((p) => h('a', { href: '#/compra/' + p.id }, `⊞ Compra ${p.code} ${p.doc_number || ''}`)),
          ...r.customers.map((c) => h('a', { href: '#/cliente/' + c.id }, `◌ ${c.name || 'Cliente'}`)),
        ];
        results.replaceChildren(...(links.length ? links : [h('div', { class: 'empty' }, 'Sin resultados')]));
        results.hidden = false;
      }, 250);
    } });
  results.addEventListener('click', () => { results.hidden = true; input.value = ''; });
  return h('div', { class: 'search' }, input, results);
}

async function logout() {
  await api('POST', '/auth/logout').catch(() => {});
  state.user = null;
  location.hash = '#/login';
}

function authView(setup) {
  const fields = setup
    ? [{ type: 'note', label: 'Primera vez: crea la cuenta de propietaria. Solo existirá este acceso.' },
      { name: 'name', label: 'Nombre', required: true, value: 'Paulina', autocomplete: 'name' },
      { name: 'email', label: 'Correo', type: 'email', required: true, autocomplete: 'email' },
      { name: 'password', label: 'Contraseña (mín. 10 caracteres)', type: 'password', required: true, autocomplete: 'new-password' },
      { name: 'setup_token', label: 'Código de instalación (si se configuró)', type: 'password' }]
    : [{ name: 'email', label: 'Correo', type: 'email', required: true, autocomplete: 'username' },
      { name: 'password', label: 'Contraseña', type: 'password', required: true, autocomplete: 'current-password' }];
  const f = form(fields, async (v) => {
    await api('POST', setup ? '/auth/setup' : '/auth/login', v);
    await boot('#/');
  }, { submitText: setup ? 'Crear cuenta' : 'Entrar' });
  return h('div', { class: 'auth' }, h('div', { class: 'card' }, brand(false), h('p', { class: 'slogan' }, 'Piezas que cuentan historias'),
    h('h1', {}, setup ? 'Configurar gestor' : 'Iniciar sesión'), f));
}

async function route() {
  const app = $('#app');
  const hash = location.hash || '#/';
  if (!state.user) {
    const st = await api('GET', '/auth/state');
    state.business = st.business;
    if (!st.user) { app.replaceChildren(authView(st.setup_required)); return; }
    state.user = st.user;
  }
  if (hash === '#/login') { location.hash = '#/'; return; }
  if (!state.meta) await refreshMeta();
  const match = routes.find(([re]) => re.test(hash));
  const content = h('div', {}, h('div', { class: 'muted' }, 'Cargando…'));
  app.replaceChildren(shell(content));
  try {
    const view = match ? await match[1](hash.match(match[0])) : h('div', {}, h('h1', {}, 'No encontrado'), h('a', { href: '#/' }, 'Volver al inicio'));
    content.replaceChildren(view);
  } catch (e) {
    if (e.status === 401) return;
    content.replaceChildren(h('div', { class: 'banner err' }, errorText(e)));
  }
  window.scrollTo(0, 0);
}
export const rerender = () => route();

async function boot(to) {
  state.user = null; state.meta = null;
  if (to) location.hash = to;
  await route();
}

window.addEventListener('hashchange', route);
const net = () => { $('#offline').hidden = navigator.onLine; };
window.addEventListener('online', net); window.addEventListener('offline', net); net();
boot();
export { toast };
