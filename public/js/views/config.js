// Configuración: parámetros fechados, Bolsa Rumi, ubicaciones, cuentas, seguridad e importación (RF26, RF30).
import { add, api, h, form, modal, table, chip, usd, date, toast, label, opts, dl, errorText, ecToIso } from '../core.js';
import { state, refreshMeta } from '../main.js';

const PARAM_LABEL = {
  vat_rate: 'IVA aplicable al PVP (fracción, ej. 0.15)', payment_fee_rate: 'Comisión de cobro absorbida (fracción)', labor_rate_hour: 'Mano de obra (USD/hora)',
  target_margin: 'Margen objetivo sobre venta sin impuestos (fracción)', custom_deposit_rate: 'Anticipo de personalizados (fracción)',
  overhead_per_unit: 'Indirectos asignados por unidad (USD)', balance_policy: 'Bloquear entrega con saldo (1 = sí, 0 = no)',
};

export async function render() {
  const [params, meta] = await Promise.all([api('GET', '/parameters'), refreshMeta()]);
  const current = {};
  for (const p of params) if (!p.valid_to && !current[p.type]) current[p.type] = p;
  const bags = await api('GET', '/items?type=empaque');
  const root = h('div');
  const reload = async () => root.replaceWith(await render());
  add(root, h('h1', {}, 'Configuración'),
    h('div', { class: 'card' }, h('h3', {}, 'Negocio'), dl([['Nombre', `${meta.business.name} ${meta.business.signature}`], ['Ciudad', meta.business.city], ['Eslogan', meta.business.slogan],
      ['Instagram', meta.business.instagram], ['WhatsApp', meta.business.whatsapp], ['Moneda / zona', `${meta.business.currency} · ${meta.business.timezone}`]]),
      h('p', { class: 'small muted' }, 'Logo: coloca el archivo original intacto en public/img/logo.png para mostrarlo en el gestor.')),
    h('div', { class: 'card' }, h('h3', {}, 'Parámetros vigentes'),
      h('p', { class: 'small muted' }, 'Fechados y con evidencia. Un valor desconocido queda vacío (nunca cero) y bloquea los cálculos que lo necesitan. Cambiar un parámetro no altera operaciones confirmadas.'),
      table([
        { label: 'Parámetro', render: (p) => PARAM_LABEL[p.type] || p.type },
        { label: 'Valor', render: (p) => p.value === null ? chip('pendiente', 'sin configurar') : h('strong', {}, String(Number(p.value))) },
        { label: 'Desde', render: (p) => date(p.valid_from) }, { label: 'Evidencia', key: 'evidence' }, { label: 'Aprobó', render: (p) => p.approved_by || '—' },
        { label: '', render: (p) => h('button', { class: 'btn small secondary', onclick: () => editParam(p.type, reload) }, 'Nueva versión') },
      ], Object.values(current)),
      !current.overhead_per_unit ? h('button', { class: 'btn small secondary', style: 'margin-top:.5rem', onclick: () => editParam('overhead_per_unit', reload) }, '+ Indirectos por unidad') : null),
    h('div', { class: 'card' }, h('h3', {}, 'Bolsa Rumi'),
      h('p', { class: 'small muted' }, 'Empaque fabricado: al producirla consume algodón y trabajo; al despachar se descuenta la bolsa una sola vez. Su costo directo no es precio público.'),
      form([{ name: 'item_id', label: 'Artículo de empaque que representa la Bolsa Rumi', type: 'select', value: meta.bag_item_id, options: opts(bags, 'id', (b) => `${b.name} · ${b.sku}`, 'Elige') }],
        async (v, key) => { await api('POST', '/settings/bag-item', v, { key }); toast('Bolsa Rumi configurada'); reload(); })),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h3', {}, 'Ubicaciones'), table([{ label: 'Nombre', key: 'name' }, { label: 'Tipo', key: 'type' }, { label: 'Vendible', render: (l) => (l.sellable ? 'sí' : 'no') }], meta.locations),
        h('button', { class: 'btn small secondary', onclick: () => {
          const dlg = modal('Nueva ubicación', form([{ name: 'name', label: 'Nombre', required: true }, { name: 'type', label: 'Tipo', type: 'select', options: [['almacen', 'Almacén'], ['feria', 'Feria (temporal)'], ['transito', 'Tránsito'], ['cuarentena', 'Cuarentena']] },
            { name: 'sellable', label: 'Vendible', type: 'checkbox', value: true }], async (v, key) => { await api('POST', '/locations', v, { key }); dlg.close(); reload(); }));
        } }, '+ Ubicación')),
      h('div', { class: 'card' }, h('h3', {}, 'Cuentas de dinero'), table([{ label: 'Cuenta', key: 'name' }, { label: 'Tipo', render: (a) => label(a.type) }], meta.accounts),
        h('button', { class: 'btn small secondary', onclick: () => {
          const dlg = modal('Nueva cuenta', form([{ name: 'name', label: 'Nombre', required: true }, { name: 'type', label: 'Tipo', type: 'select', options: [['caja', 'Caja'], ['banco', 'Banco'], ['billetera', 'Billetera'], ['procesador', 'Procesador de pagos'], ['cuenta_propietaria', 'Cuenta con propietaria']] }],
            async (v, key) => { await api('POST', '/accounts', v, { key }); dlg.close(); reload(); }));
        } }, '+ Cuenta'))),
    h('div', { class: 'card' }, h('h3', {}, 'Acceso y seguridad'),
      h('p', {}, `Sesión de ${state.user.name} (${state.user.email}).`),
      h('div', { class: 'row' },
        h('button', { class: 'btn secondary', onclick: () => {
          const dlg = modal('Cambiar contraseña', form([{ name: 'current', label: 'Contraseña actual', type: 'password', required: true }, { name: 'password', label: 'Nueva (mín. 10)', type: 'password', required: true }],
            async (v, key) => { await api('POST', '/auth/password', v, { key }); dlg.close(); toast('Contraseña actualizada'); }));
        } }, 'Cambiar contraseña'),
        h('button', { class: 'btn danger', onclick: async () => { if (!confirm('¿Cerrar todas las sesiones abiertas?')) return; await api('POST', '/auth/revoke-all'); location.hash = '#/login'; location.reload(); } }, 'Cerrar todas las sesiones')),
      h('p', { class: 'small muted' }, 'Respaldo: copia el archivo data/poli-rumi.db y la carpeta data/files (o usa la exportación JSON en Reportes). Ensaya la restauración antes del piloto.')));
  return root;
}

function editParam(type, reload) {
  const dlg = modal('Nueva versión de parámetro', form([
    { type: 'note', label: PARAM_LABEL[type] || type },
    { name: 'value', label: 'Valor (vacío = desconocido)', type: 'decimal' },
    { name: 'valid_from', label: 'Vigente desde', type: 'datetime-local', required: true },
    { name: 'evidence', label: 'Fuente / evidencia', required: true, help: 'No uses recuerdos ni ejemplos históricos: indica la fuente verificada' },
    { name: 'basis', label: 'Base de cálculo' },
  ], async (v, key) => {
    await api('POST', '/parameters', { ...v, type, valid_from: ecToIso(v.valid_from) }, { key });
    dlg.close(); toast('Parámetro versionado'); reload();
  }));
}

export async function importer() {
  const out = h('div');
  const ta = h('textarea', { rows: 10, 'aria-label': 'Contenido CSV', placeholder: 'sku,nombre,tipo,unidad,coleccion,categoria,alias,calidad,aprobacion,costo_ref,fuente\nPR-COL-001,Collar Brisa Pastel,terminado,unidad,Brisa,collar,Racimo Pastel,estimated,draft,,S03' });
  const file = h('input', { type: 'file', accept: '.csv,text/csv', 'aria-label': 'Archivo CSV', onchange: async () => { ta.value = await file.files[0].text(); } });
  const preview = async () => {
    try {
      const r = await api('POST', '/imports/catalog/preview', { csv: ta.value });
      out.replaceChildren(h('div', { class: 'card' },
        r.already_committed ? h('div', { class: 'banner info' }, 'Este mismo archivo ya se importó con este mapeo: volver a asentar no duplica.') : null,
        h('p', {}, `Filas: ${r.summary.total} · crear ${r.summary.crear} · coinciden ${r.summary.coincide} · rechazadas ${r.summary.rechazar}`),
        table([{ label: 'Fila', key: 'row' }, { label: 'SKU', key: 'sku' }, { label: 'Nombre', key: 'name' }, { label: 'Tipo', key: 'type' },
          { label: 'Decisión', render: (x) => chip(x.decision === 'crear' ? 'ok' : x.decision === 'rechazar' ? 'rechazado' : 'info', x.decision) },
          { label: 'Errores', render: (x) => x.errors.join('; ') || '—' }], r.rows),
        h('button', { class: 'btn gold', style: 'margin-top:.75rem', onclick: async () => {
          try { const c = await api('POST', '/imports/catalog/commit', { csv: ta.value }); toast(c.replayed ? 'Ya importado antes: sin duplicados' : `Lote asentado: ${c.result.created.length} artículo(s)`); await refreshMeta(); }
          catch (e) { toast(errorText(e), 'err'); }
        } }, 'Aprobar y asentar lote')));
    } catch (e) { out.replaceChildren(h('div', { class: 'banner err' }, errorText(e))); }
  };
  return h('div', {}, h('h1', {}, 'Importación con vista previa'),
    h('p', { class: 'small muted' }, 'Catálogo candidato desde CSV. Se valida cada fila, se detectan duplicados por SKU y la misma carga no se asienta dos veces. Importar texto histórico nunca modifica stock ni dinero: los saldos se abren con conteo.'),
    h('div', { class: 'card' }, h('div', { class: 'field' }, h('label', {}, 'Archivo CSV'), file), h('div', { class: 'field', style: 'margin-top:.5rem' }, h('label', {}, 'o pega el contenido'), ta),
      h('p', { class: 'small muted' }, 'Columnas: sku, nombre, tipo (material | terminado | empaque | set_virtual), unidad, coleccion, categoria, alias (separados por |), calidad, aprobacion, costo_ref, fuente.'),
      h('button', { class: 'btn', onclick: preview }, 'Vista previa')), out);
}
