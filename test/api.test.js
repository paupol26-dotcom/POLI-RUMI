'use strict';
// Pruebas de API: acceso, CSRF, idempotencia por cabecera y datos privados (QA20, QA28).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

test('API: acceso, anti-CSRF, idempotencia y datos privados', async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const { createApp } = require('../src/server');
  const { openDb } = require('../src/db');
  const app = createApp(openDb(':memory:'));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/v1`;
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-Requested-With': 'poli-rumi', ...headers },
      body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, body: await r.json() };
  };
  try {
    // QA20: sin sesión → denegado
    assert.equal((await call('GET', '/items')).status, 401);
    assert.equal((await call('GET', '/export/json')).status, 401);
    const st = await call('GET', '/auth/state');
    assert.equal(st.body.setup_required, true);
    assert.equal((await call('POST', '/auth/setup', { name: 'Paulina', email: 'owner@example.test', password: 'corta' })).status, 400);
    assert.equal((await call('POST', '/auth/setup', { name: 'Paulina', email: 'owner@example.test', password: 'una-clave-larga' })).status, 200);
    assert.equal((await call('POST', '/auth/setup', { name: 'Otra', email: 'x@example.test', password: 'una-clave-larga' })).status, 403);
    // CSRF: mutación sin cabecera
    const noCsrf = await fetch(base + '/items', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' });
    assert.equal(noCsrf.status, 403);
    // Idempotencia por cabecera (QA28: reintento tras fallo de red)
    const body = { sku: 'PR-COL-001', name: 'Collar Brisa', type: 'terminado' };
    const a = await call('POST', '/items', body, { 'Idempotency-Key': 'abc' });
    const b = await call('POST', '/items', body, { 'Idempotency-Key': 'abc' });
    assert.equal(a.status, 200); assert.equal(b.body.id, a.body.id); assert.equal(b.body.replayed, true);
    assert.equal((await call('POST', '/items', { ...body, name: 'x' }, { 'Idempotency-Key': 'abc' })).status, 409);
    // Error estructurado
    const dup = await call('POST', '/items', body);
    assert.equal(dup.status, 409); assert.ok(dup.body.correlation_id); assert.equal(dup.body.code, 'CONFLICT');
    // Datos privados enmascarados salvo acción explícita
    const c = await call('POST', '/customers', { name: 'Clienta', tax_id: '1712345678', email: 'cli@example.test' });
    const g = await call('GET', '/customers/' + c.body.id);
    assert.equal(g.body.tax_id, '******5678');
    const audit = await call('GET', '/audit');
    assert.ok(!JSON.stringify(audit.body).includes('1712345678'));
    // Dashboard responde con definiciones
    const d = await call('GET', '/dashboard');
    assert.ok(d.body.kpis.definitions.cobrado);
    assert.ok(d.body.pendings.revisar.some((x) => /IVA/.test(x.text)));
    // Login incorrecto no revela existencia
    const bad = await call('POST', '/auth/login', { email: 'nadie@example.test', password: 'x' });
    const bad2 = await call('POST', '/auth/login', { email: 'owner@example.test', password: 'x' });
    assert.equal(bad.body.message, bad2.body.message);
  } finally { srv.close(); }
});
