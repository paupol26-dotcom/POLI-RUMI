'use strict';
// Utilidades comunes: decimales exactos, errores de negocio, transacciones y auditoría.
const crypto = require('node:crypto');

// Importes y cantidades se guardan como enteros en millonésimas (6 decimales).
const SCALE = 1_000_000n;

/** Convierte "35,50" | "35.50" | 35.5 | null a millonésimas (Number entero) o null. */
function toM(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'bigint') return Number(v);
  let s = String(v).trim().replace(/\s/g, '');
  // Coma decimal tolerada: "1.234,56" -> "1234.56"; "35,5" -> "35.5"
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else if (s.includes(',')) s = s.replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new BizError('VALIDATION', `Número inválido: ${v}`);
  const neg = s.startsWith('-');
  if (neg) s = s.slice(1);
  const [ent, dec = ''] = s.split('.');
  const frac = (dec + '000000').slice(0, 6);
  // Redondeo half-up en el 7.º decimal
  let n = BigInt(ent) * SCALE + BigInt(frac);
  if (dec.length > 6 && Number(dec[6]) >= 5) n += 1n;
  return Number(neg ? -n : n);
}

/** Millonésimas -> cadena decimal con `dp` decimales (half-up). */
function fromM(m, dp = 6) {
  if (m === null || m === undefined) return null;
  let n = BigInt(Math.round(m));
  const neg = n < 0n;
  if (neg) n = -n;
  const div = 10n ** BigInt(6 - dp);
  n = (n + div / 2n) / div;
  const p = 10n ** BigInt(dp);
  const ent = n / p;
  const frac = (n % p).toString().padStart(dp, '0');
  return (neg && n !== 0n ? '-' : '') + ent.toString() + (dp ? '.' + frac : '');
}
const money = (m) => fromM(m, 2);

/** a*b en millonésimas. */
function mul(a, b) {
  const r = BigInt(Math.round(a)) * BigInt(Math.round(b));
  return Number(divRound(r, SCALE));
}
/** a/b en millonésimas. */
function div(a, b) {
  if (!b) throw new BizError('RULE', 'División por cero en cálculo');
  return Number(divRound(BigInt(Math.round(a)) * SCALE, BigInt(Math.round(b))));
}
function divRound(n, d) {
  const neg = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n, ad = d < 0n ? -d : d;
  const q = (an + ad / 2n) / ad;
  return neg ? -q : q;
}
/** Redondea millonésimas a centavos (half-up). */
function roundCents(m) {
  return Number(divRound(BigInt(Math.round(m)), 10_000n) * 10_000n);
}

class BizError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code; // VALIDATION | RULE | CONFLICT | NOT_FOUND | AUTH | FORBIDDEN
    Object.assign(this, extra);
  }
}
const httpStatus = { VALIDATION: 400, AUTH: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, RULE: 422, RATE: 429 };

const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Ejecuta fn dentro de una transacción con bloqueo de escritura (serializable en SQLite). */
function tx(db, fn) {
  if (db.__inTx) return fn();
  db.exec('BEGIN IMMEDIATE');
  db.__inTx = true;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.__inTx = false;
  }
}

/** Registra evento de auditoría (sin datos sensibles completos). */
function audit(db, ctx, op, entity, entityId, data = null, reason = null) {
  const id = uuid();
  db.prepare(`INSERT INTO audit_events(id, actor, op, entity, entity_id, reason, data, request_id, at)
              VALUES (?,?,?,?,?,?,?,?,?)`).run(
    id, ctx.actor || 'sistema', op, entity, entityId ?? null, reason ?? null,
    data ? JSON.stringify(redact(data)) : null, ctx.requestId || null, nowIso());
  return id;
}
function redact(obj) {
  const SENSITIVE = /tax_id|identificacion|cedula|ruc|email|password|token/i;
  if (Array.isArray(obj)) return obj.map(redact);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE.test(k) && v) out[k] = mask(String(v));
      else out[k] = redact(v);
    }
    return out;
  }
  return obj;
}
const mask = (s) => (s.length <= 4 ? '****' : '*'.repeat(Math.max(0, s.length - 4)) + s.slice(-4));

/**
 * Idempotencia: misma clave + mismo payload -> mismo resultado; payload distinto -> 409.
 * fn se ejecuta dentro de la misma transacción que guarda el resultado.
 */
function idempotent(db, ctx, op, payload, fn) {
  const key = ctx.idempotencyKey;
  if (!key) return tx(db, fn);
  const hash = sha256(op + '|' + JSON.stringify(payload ?? null));
  return tx(db, () => {
    const prev = db.prepare('SELECT * FROM op_requests WHERE key = ?').get(key);
    if (prev) {
      if (prev.payload_hash !== hash) {
        throw new BizError('CONFLICT', 'La clave de operación ya se usó con otros datos.');
      }
      const r = JSON.parse(prev.response);
      return { ...r, replayed: true };
    }
    const r = fn();
    db.prepare('INSERT INTO op_requests(key, op, payload_hash, response, actor, created_at) VALUES (?,?,?,?,?,?)')
      .run(key, op, hash, JSON.stringify(r ?? null), ctx.actor || 'sistema', nowIso());
    return r;
  });
}

/** Control de versión optimista. */
function checkVersion(row, expected) {
  if (expected === undefined || expected === null) return;
  if (Number(expected) !== Number(row.version)) {
    throw new BizError('CONFLICT', 'El registro cambió en otra pestaña u operación. Recarga y revisa.', { currentVersion: row.version });
  }
}

function required(obj, fields) {
  const errs = {};
  for (const f of fields) if (obj[f] === undefined || obj[f] === null || obj[f] === '') errs[f] = 'Obligatorio';
  if (Object.keys(errs).length) throw new BizError('VALIDATION', 'Faltan datos obligatorios', { fieldErrors: errs });
}

function get(db, table, id, label = 'Registro') {
  const r = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!r) throw new BizError('NOT_FOUND', `${label} no encontrado`);
  return r;
}

/** Fecha de negocio (America/Guayaquil, UTC-5 fijo) YYYY-MM-DD de un ISO. */
function ecDate(iso) {
  const d = new Date(new Date(iso).getTime() - 5 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
/** Inicio (ISO UTC) de un día de Ecuador. */
function ecDayStartIso(ymd) {
  return new Date(`${ymd}T00:00:00-05:00`).toISOString();
}

module.exports = {
  toM, fromM, money, mul, div, roundCents, BizError, httpStatus, uuid, nowIso, sha256,
  tx, audit, idempotent, checkVersion, required, get, ecDate, ecDayStartIso, mask, SCALE,
};
