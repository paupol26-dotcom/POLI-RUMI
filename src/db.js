'use strict';
// Base transaccional: SQLite (node:sqlite). Importes/cantidades en millonésimas (INTEGER).
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { uuid, nowIso } = require('./util');

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'propietaria',
  pw_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, last_login_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, user_agent TEXT);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, op TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT,
  reason TEXT, data TEXT, request_id TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_audit_entity ON audit_events(entity, entity_id);

CREATE TABLE IF NOT EXISTS op_requests (
  key TEXT PRIMARY KEY, op TEXT NOT NULL, payload_hash TEXT NOT NULL, response TEXT, actor TEXT, created_at TEXT NOT NULL);

-- Parámetros fechados (RB07, RF30). value NULL = desconocido (bloquea cálculos que lo requieren).
CREATE TABLE IF NOT EXISTS parameters (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'general', value INTEGER, unit TEXT,
  valid_from TEXT NOT NULL, valid_to TEXT, basis TEXT, evidence TEXT, approved_by TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS locations (
  id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, type TEXT NOT NULL, sellable INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS collections (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, status TEXT NOT NULL DEFAULT 'activa');

-- Artículos: material | terminado | empaque | set_virtual
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
  category TEXT, unit TEXT NOT NULL DEFAULT 'unidad', collection_id TEXT REFERENCES collections(id),
  status TEXT NOT NULL DEFAULT 'activo', quality TEXT NOT NULL DEFAULT 'pending', approval TEXT NOT NULL DEFAULT 'draft',
  ref_cost INTEGER, ref_cost_source TEXT, min_level INTEGER, color TEXT, size TEXT, provider_code TEXT,
  image_ownership TEXT, source TEXT, notes TEXT, version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS item_aliases (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), alias TEXT NOT NULL, context TEXT, source TEXT);

-- Sets: versiones inmutables
CREATE TABLE IF NOT EXISTS bundle_versions (
  id TEXT PRIMARY KEY, set_item_id TEXT NOT NULL REFERENCES items(id), version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'vigente', created_at TEXT NOT NULL, UNIQUE(set_item_id, version));
CREATE TABLE IF NOT EXISTS bundle_components (
  bundle_version_id TEXT NOT NULL REFERENCES bundle_versions(id), component_item_id TEXT NOT NULL REFERENCES items(id),
  qty INTEGER NOT NULL CHECK (qty > 0), PRIMARY KEY (bundle_version_id, component_item_id));

-- Recetas versionadas
CREATE TABLE IF NOT EXISTS recipe_versions (
  id TEXT PRIMARY KEY, output_item_id TEXT NOT NULL REFERENCES items(id), version INTEGER NOT NULL,
  yield_qty INTEGER NOT NULL CHECK (yield_qty > 0), minutes INTEGER, status TEXT NOT NULL DEFAULT 'vigente',
  quality TEXT NOT NULL DEFAULT 'pending', notes TEXT, created_at TEXT NOT NULL, UNIQUE(output_item_id, version));
CREATE TABLE IF NOT EXISTS recipe_lines (
  id TEXT PRIMARY KEY, recipe_version_id TEXT NOT NULL REFERENCES recipe_versions(id),
  material_item_id TEXT NOT NULL REFERENCES items(id), qty INTEGER, waste_rate INTEGER NOT NULL DEFAULT 0, notes TEXT);

-- Versiones de precio (RF04): borrador → propuesto → aprobado → retirado
CREATE TABLE IF NOT EXISTS price_versions (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), presentation TEXT NOT NULL DEFAULT 'sin_bolsa',
  scenario TEXT, status TEXT NOT NULL DEFAULT 'draft', pvp_final INTEGER, cost_total INTEGER, cost_complete INTEGER,
  tax_rate INTEGER, margin INTEGER, breakdown TEXT, valid_from TEXT, valid_to TEXT, reason TEXT, source TEXT,
  approved_by TEXT, approved_at TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS suppliers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, tax_id TEXT, contact TEXT, notes TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS purchases (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, supplier_id TEXT NOT NULL REFERENCES suppliers(id),
  doc_type TEXT NOT NULL DEFAULT 'factura', doc_number TEXT, date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'borrador',
  subtotal INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0, shipping INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0, is_historical INTEGER NOT NULL DEFAULT 0, notes TEXT,
  version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_purchase_doc ON purchases(supplier_id, doc_type, doc_number) WHERE doc_number IS NOT NULL;
CREATE TABLE IF NOT EXISTS purchase_lines (
  id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES purchases(id), item_id TEXT REFERENCES items(id),
  classification TEXT NOT NULL, description TEXT NOT NULL, qty INTEGER NOT NULL CHECK (qty > 0), unit TEXT NOT NULL,
  conversion_factor INTEGER, unit_price INTEGER NOT NULL, discount INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0,
  line_total INTEGER NOT NULL, qty_received_base INTEGER NOT NULL DEFAULT 0, qty_returned_base INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES purchases(id), date TEXT NOT NULL,
  location_id TEXT NOT NULL REFERENCES locations(id), notes TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipt_lines (
  id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES receipts(id), purchase_line_id TEXT NOT NULL REFERENCES purchase_lines(id),
  qty_base INTEGER NOT NULL, unit_cost INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, purchase_line_id TEXT REFERENCES purchase_lines(id), acquired_at TEXT,
  cost INTEGER, location_id TEXT REFERENCES locations(id), state TEXT NOT NULL DEFAULT 'en_uso', notes TEXT,
  disposed_at TEXT, created_at TEXT NOT NULL);

-- Kardex inmutable (RF08). Saldo = suma de movimientos. Nunca se edita.
CREATE TABLE IF NOT EXISTS stock_movements (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), location_id TEXT NOT NULL REFERENCES locations(id),
  qty INTEGER NOT NULL, unit_cost INTEGER, type TEXT NOT NULL, origin_type TEXT NOT NULL, origin_id TEXT NOT NULL,
  posting_key TEXT UNIQUE, reversed_movement_id TEXT, effective_at TEXT NOT NULL, created_at TEXT NOT NULL, actor TEXT, note TEXT);
CREATE INDEX IF NOT EXISTS ix_mov_item_loc ON stock_movements(item_id, location_id);
-- Costo promedio ponderado móvil por artículo (D02 propuesta)
CREATE TABLE IF NOT EXISTS item_costs (item_id TEXT PRIMARY KEY REFERENCES items(id), avg_cost INTEGER, qty_valued INTEGER NOT NULL DEFAULT 0, updated_at TEXT);

CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), location_id TEXT NOT NULL REFERENCES locations(id),
  qty INTEGER NOT NULL CHECK (qty > 0), qty_open INTEGER NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'activa', expires_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_res_owner ON reservations(owner_type, owner_id);

CREATE TABLE IF NOT EXISTS stock_counts (
  id TEXT PRIMARY KEY, location_id TEXT NOT NULL REFERENCES locations(id), cutoff_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'borrador', reason TEXT, evidence TEXT, posted_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stock_count_lines (
  id TEXT PRIMARY KEY, count_id TEXT NOT NULL REFERENCES stock_counts(id), item_id TEXT NOT NULL REFERENCES items(id),
  system_qty INTEGER NOT NULL, counted_qty INTEGER NOT NULL, diff INTEGER NOT NULL, unit_cost INTEGER);

CREATE TABLE IF NOT EXISTS production_orders (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, output_item_id TEXT NOT NULL REFERENCES items(id),
  recipe_version_id TEXT REFERENCES recipe_versions(id), recipe_snapshot TEXT, labor_rate INTEGER,
  planned_qty INTEGER NOT NULL CHECK (planned_qty > 0), done_good INTEGER NOT NULL DEFAULT 0, done_defect INTEGER NOT NULL DEFAULT 0,
  order_line_id TEXT, planned_date TEXT, status TEXT NOT NULL DEFAULT 'planificada', deposit_exception TEXT,
  location_id TEXT NOT NULL REFERENCES locations(id), notes TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS production_progress (
  id TEXT PRIMARY KEY, production_order_id TEXT NOT NULL REFERENCES production_orders(id), qty_good INTEGER NOT NULL,
  qty_defect INTEGER NOT NULL, minutes INTEGER, material_cost INTEGER NOT NULL, labor_cost INTEGER NOT NULL,
  unit_cost INTEGER, usages TEXT, effective_at TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY, name TEXT, contact TEXT, city TEXT, tax_id TEXT, email TEXT, notes TEXT, created_at TEXT NOT NULL);

-- Pedidos (incluye cotizaciones): cotizacion | borrador | confirmado | en_preparacion | cerrado | cancelado
CREATE TABLE IF NOT EXISTS sales_orders (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, customer_id TEXT REFERENCES customers(id), channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'borrador', is_historical INTEGER NOT NULL DEFAULT 0, order_date TEXT NOT NULL,
  discount INTEGER NOT NULL DEFAULT 0, discount_reason TEXT, shipping INTEGER NOT NULL DEFAULT 0,
  subtotal INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, quote_valid_until TEXT, promised_date TEXT,
  promised_date_tentative INTEGER NOT NULL DEFAULT 1, notes TEXT, cancel_reason TEXT, confirmed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_lines (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES sales_orders(id), item_id TEXT NOT NULL REFERENCES items(id),
  name_snapshot TEXT NOT NULL, presentation TEXT NOT NULL DEFAULT 'sin_bolsa', qty INTEGER NOT NULL CHECK (qty > 0),
  unit_price INTEGER NOT NULL, tax_rate INTEGER, line_gross INTEGER NOT NULL, discount_alloc INTEGER NOT NULL DEFAULT 0,
  line_total INTEGER NOT NULL, price_version_id TEXT, components_snapshot TEXT, is_custom INTEGER NOT NULL DEFAULT 0,
  custom_spec TEXT, design_approved_evidence TEXT, qty_delivered INTEGER NOT NULL DEFAULT 0, qty_cancelled INTEGER NOT NULL DEFAULT 0,
  cost_delivered INTEGER NOT NULL DEFAULT 0, cost_known INTEGER NOT NULL DEFAULT 1, prep_status TEXT NOT NULL DEFAULT 'pendiente');

CREATE TABLE IF NOT EXISTS shipments (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES sales_orders(id), mode TEXT NOT NULL, address TEXT, tracking TEXT,
  status TEXT NOT NULL DEFAULT 'entregada', effective_at TEXT NOT NULL, logistics_cost INTEGER, balance_exception TEXT,
  cost_total INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shipment_lines (
  id TEXT PRIMARY KEY, shipment_id TEXT NOT NULL REFERENCES shipments(id), order_line_id TEXT NOT NULL REFERENCES order_lines(id),
  qty INTEGER NOT NULL, value INTEGER NOT NULL, cost INTEGER, cost_known INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS shipment_packaging (
  shipment_id TEXT NOT NULL REFERENCES shipments(id), item_id TEXT NOT NULL REFERENCES items(id), qty INTEGER NOT NULL, cost INTEGER);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, type TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS money_movements (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), amount INTEGER NOT NULL, type TEXT NOT NULL,
  effective_date TEXT NOT NULL, origin_type TEXT, origin_id TEXT, pair_id TEXT, note TEXT, posting_key TEXT UNIQUE,
  created_at TEXT NOT NULL, actor TEXT);

-- Cobros (RF18): reportado → verificado / rechazado; verificado → reversado
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, method TEXT NOT NULL, gross INTEGER NOT NULL CHECK (gross > 0),
  reference TEXT, effective_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'reportado', account_id TEXT REFERENCES accounts(id),
  customer_id TEXT REFERENCES customers(id), evidence TEXT, verify_evidence TEXT, notes TEXT, verified_at TEXT,
  version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payment_allocations (
  id TEXT PRIMARY KEY, payment_id TEXT NOT NULL REFERENCES payments(id), order_id TEXT NOT NULL REFERENCES sales_orders(id),
  amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'activa', created_at TEXT NOT NULL);

-- Liquidaciones (RF19)
CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, from_account_id TEXT REFERENCES accounts(id), to_account_id TEXT REFERENCES accounts(id),
  effective_date TEXT NOT NULL, gross INTEGER NOT NULL, commission INTEGER, commission_tax INTEGER, withholding INTEGER,
  refunds INTEGER, adjustments INTEGER, received INTEGER NOT NULL, difference INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'reportada', evidence TEXT, notes TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settlement_lines (
  id TEXT PRIMARY KEY, settlement_id TEXT NOT NULL REFERENCES settlements(id), payment_id TEXT NOT NULL REFERENCES payments(id), gross INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS invoice_refs (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES sales_orders(id), type TEXT NOT NULL, number TEXT, date TEXT,
  total INTEGER, status TEXT NOT NULL DEFAULT 'pendiente', file_note TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY, category TEXT NOT NULL, description TEXT NOT NULL, amount INTEGER NOT NULL, tax INTEGER,
  effective_date TEXT NOT NULL, supplier_id TEXT REFERENCES suppliers(id), campaign TEXT, order_id TEXT,
  status TEXT NOT NULL DEFAULT 'pendiente', account_id TEXT REFERENCES accounts(id), evidence TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, file_hash TEXT NOT NULL, mapping_version TEXT NOT NULL, status TEXT NOT NULL,
  rows_total INTEGER, rows_ok INTEGER, rows_error INTEGER, result TEXT, created_at TEXT NOT NULL, UNIQUE(kind, file_hash, mapping_version));

CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  seedBase(db);
  return db;
}

/** Configuración inicial del negocio: ubicaciones, cuentas y parámetros confirmados. */
function seedBase(db) {
  if (db.prepare("SELECT v FROM meta WHERE k='seeded'").get()) return;
  const t = nowIso();
  db.exec('BEGIN');
  const meta = db.prepare('INSERT INTO meta(k,v) VALUES (?,?)');
  meta.run('business', JSON.stringify({
    name: 'POLI RUMI', signature: 'by Poli Crochet', city: 'Quito', slogan: 'Piezas que cuentan historias',
    instagram: '@polirumi.ec', whatsapp: '+593984619033', currency: 'USD', timezone: 'America/Guayaquil',
  }));
  const loc = db.prepare('INSERT INTO locations(id,name,type,sellable) VALUES (?,?,?,?)');
  loc.run(uuid(), 'Taller', 'almacen', 1);
  loc.run(uuid(), 'Cuarentena', 'cuarentena', 0);
  loc.run(uuid(), 'Tránsito', 'transito', 0);
  const acc = db.prepare('INSERT INTO accounts(id,name,type,created_at) VALUES (?,?,?,?)');
  for (const [n, ty] of [['Caja efectivo', 'caja'], ['Banco', 'banco'], ['Deuna Negocios', 'billetera'],
    ['PayPhone', 'procesador'], ['Cuenta con propietaria', 'cuenta_propietaria']]) acc.run(uuid(), n, ty, t);
  const p = db.prepare(`INSERT INTO parameters(id,type,value,unit,valid_from,basis,evidence,approved_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  // Confirmados en el registro de decisiones (S03/S04)
  p.run(uuid(), 'labor_rate_hour', 4_000_000, 'USD/h', '2026-01-01T05:00:00.000Z', 'Mano de obra por hora', 'S03/S04 regla confirmada', 'Paulina', t);
  p.run(uuid(), 'target_margin', 300_000, 'fracción', '2026-01-01T05:00:00.000Z', 'Margen objetivo sobre venta antes de impuestos (no markup)', 'S03/S04 regla confirmada', 'Paulina', t);
  p.run(uuid(), 'custom_deposit_rate', 500_000, 'fracción', '2026-01-01T05:00:00.000Z', 'Reserva de personalizados sobre PVP final de líneas personalizadas', 'S03 regla confirmada', 'Paulina', t);
  // Pendientes: desconocido = NULL, nunca cero (RB07, QA19)
  p.run(uuid(), 'vat_rate', null, 'fracción', '2026-01-01T05:00:00.000Z', 'IVA aplicable al PVP', 'Pendiente de verificar (D07)', null, t);
  p.run(uuid(), 'payment_fee_rate', null, 'fracción', '2026-01-01T05:00:00.000Z', 'Provisión proporcional de comisión de cobro absorbida', 'Pendiente de verificar (D07)', null, t);
  p.run(uuid(), 'balance_policy', 1_000_000, 'bandera', '2026-01-01T05:00:00.000Z', '1 = bloquear entrega con saldo salvo excepción motivada (D04)', 'Propuesta D04', 'Paulina', t);
  meta.run('seeded', t);
  db.exec('COMMIT');
}

function nextCode(db, prefix) {
  const r = db.prepare('INSERT INTO counters(name,n) VALUES (?,1) ON CONFLICT(name) DO UPDATE SET n=n+1 RETURNING n').get(prefix);
  return `${prefix}-${String(r.n).padStart(4, '0')}`;
}

module.exports = { openDb, nextCode };
