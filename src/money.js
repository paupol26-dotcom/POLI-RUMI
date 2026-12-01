'use strict';
// Cobros, aplicaciones, liquidaciones, cuentas, movimientos de dinero y gastos (RF18–RF22, RB01, RB09).
const U = require('./util');
const { toM, fromM, money, BizError, uuid, nowIso } = U;
const { nextCode } = require('./db');

const METHODS = { efectivo: 'Caja efectivo', transferencia: 'Banco', deuna: 'Deuna Negocios', payphone: 'PayPhone', otro: 'Banco' };
const MM_TYPES = ['aporte', 'retiro', 'transferencia', 'pago_proveedor', 'gasto', 'reembolso', 'cobro', 'liquidacion', 'comision', 'retencion', 'ajuste'];

function accountByName(db, name) { return db.prepare('SELECT * FROM accounts WHERE name=?').get(name); }

function listAccounts(db) {
  return db.prepare('SELECT * FROM accounts WHERE active=1 ORDER BY rowid').all().map((a) => {
    const bal = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM money_movements WHERE account_id=?').get(a.id).s;
    return { ...a, balance: money(bal) };
  });
}
function createAccount(db, ctx, input) {
  U.required(input, ['name', 'type']);
  return U.tx(db, () => {
    const id = uuid();
    db.prepare('INSERT INTO accounts(id,name,type,created_at) VALUES (?,?,?,?)').run(id, input.name, input.type, nowIso());
    return { id, audit_id: U.audit(db, ctx, 'account.create', 'account', id, input) };
  });
}
function postMoney(db, ctx, m) {
  if (m.posting_key) {
    const prev = db.prepare('SELECT * FROM money_movements WHERE posting_key=?').get(m.posting_key);
    if (prev) return prev;
  }
  const id = uuid();
  db.prepare(`INSERT INTO money_movements(id,account_id,amount,type,effective_date,origin_type,origin_id,pair_id,note,posting_key,created_at,actor)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, m.account_id, m.amount, m.type, m.effective_date || nowIso(), m.origin_type || null,
    m.origin_id || null, m.pair_id || null, m.note || null, m.posting_key || null, nowIso(), ctx.actor || 'sistema');
  return { id };
}
function listMovements(db, f = {}) {
  return db.prepare(`SELECT m.*, a.name account FROM money_movements m JOIN accounts a ON a.id=m.account_id
    ${f.account_id ? 'WHERE m.account_id=?' : ''} ORDER BY m.effective_date DESC, m.created_at DESC LIMIT 500`).all(...(f.account_id ? [f.account_id] : []))
    .map((m) => ({ ...m, amount: money(m.amount) }));
}

/** Aporte, retiro, transferencia interna (dos patas), pago a proveedor, reembolso a cliente. */
function createMoneyMovement(db, ctx, input) {
  U.required(input, ['type', 'amount', 'account_id']);
  return U.idempotent(db, ctx, 'money.create', input, () => {
    const amt = U.roundCents(toM(input.amount));
    if (!(amt > 0)) throw new BizError('VALIDATION', 'Importe debe ser > 0');
    U.get(db, 'accounts', input.account_id, 'Cuenta');
    const date = input.effective_date || nowIso();
    const id = uuid();
    const base = { effective_date: date, note: input.note };
    switch (input.type) {
      case 'aporte':
        postMoney(db, ctx, { ...base, account_id: input.account_id, amount: amt, type: 'aporte', origin_type: 'owner', origin_id: id, posting_key: `mm:${id}` });
        break;
      case 'retiro':
        postMoney(db, ctx, { ...base, account_id: input.account_id, amount: -amt, type: 'retiro', origin_type: 'owner', origin_id: id, posting_key: `mm:${id}` });
        break;
      case 'transferencia': {
        if (!input.to_account_id || input.to_account_id === input.account_id) throw new BizError('VALIDATION', 'Indica cuenta destino distinta');
        U.get(db, 'accounts', input.to_account_id, 'Cuenta destino');
        postMoney(db, ctx, { ...base, account_id: input.account_id, amount: -amt, type: 'transferencia', origin_type: 'transfer', origin_id: id, pair_id: id, posting_key: `mm:${id}:out` });
        postMoney(db, ctx, { ...base, account_id: input.to_account_id, amount: amt, type: 'transferencia', origin_type: 'transfer', origin_id: id, pair_id: id, posting_key: `mm:${id}:in` });
        break;
      }
      case 'pago_proveedor': {
        if (!input.purchase_id) throw new BizError('VALIDATION', 'Indica la compra que se paga');
        const p = U.get(db, 'purchases', input.purchase_id, 'Compra');
        const paid = -db.prepare("SELECT COALESCE(SUM(amount),0) s FROM money_movements WHERE origin_type='purchase' AND origin_id=?").get(p.id).s;
        if (paid + amt > p.total) throw new BizError('RULE', `El pago supera el saldo de la compra (${money(p.total - paid)}). Un anticipo excedente se registra aparte.`);
        postMoney(db, ctx, { ...base, account_id: input.account_id, amount: -amt, type: 'pago_proveedor', origin_type: 'purchase', origin_id: p.id, posting_key: `mm:${id}` });
        break;
      }
      case 'reembolso': {
        if (!input.order_id) throw new BizError('VALIDATION', 'Indica el pedido del reembolso');
        if (!input.note) throw new BizError('VALIDATION', 'El reembolso requiere motivo/evidencia');
        const sales = require('./sales');
        const m = sales.orderMoney(db, input.order_id);
        const credit = m.verified - m.total;
        if (amt > m.verified) throw new BizError('RULE', 'El reembolso supera lo cobrado verificado del pedido');
        if (amt > credit && !input.return_case) throw new BizError('RULE', `El reembolso supera el crédito a favor (${money(Math.max(0, credit))}). Vincúlalo a una devolución aceptada.`);
        postMoney(db, ctx, { ...base, account_id: input.account_id, amount: -amt, type: 'reembolso', origin_type: 'sales_order', origin_id: input.order_id, posting_key: `mm:${id}` });
        break;
      }
      case 'ajuste':
        if (!input.note) throw new BizError('VALIDATION', 'El ajuste requiere motivo');
        postMoney(db, ctx, { ...base, account_id: input.account_id, amount: input.sign === '-' ? -amt : amt, type: 'ajuste', origin_type: 'adjustment', origin_id: id, posting_key: `mm:${id}` });
        break;
      default:
        throw new BizError('VALIDATION', 'Tipo de movimiento no admitido aquí');
    }
    const audit_id = U.audit(db, ctx, 'money.' + input.type, 'money', id, input, input.note);
    return { id, audit_id };
  });
}

// ---------- Cobros ----------
function fmtPayment(db, p) {
  const alloc = db.prepare(`SELECT a.*, o.code FROM payment_allocations a JOIN sales_orders o ON o.id=a.order_id WHERE payment_id=? AND a.status='activa'`).all(p.id);
  const settled = db.prepare('SELECT COALESCE(SUM(sl.gross),0) s FROM settlement_lines sl JOIN settlements s ON s.id=sl.settlement_id WHERE sl.payment_id=?').get(p.id).s;
  const allocated = alloc.reduce((s, a) => s + a.amount, 0);
  const acc = p.account_id ? db.prepare('SELECT name, type FROM accounts WHERE id=?').get(p.account_id) : null;
  return { ...p, gross: money(p.gross), allocated: money(allocated), unallocated: money(p.gross - allocated), settled: money(settled),
    account: acc?.name || null, account_type: acc?.type || null,
    allocations: alloc.map((a) => ({ ...a, amount: money(a.amount) })) };
}
function listPayments(db, f = {}) {
  const rows = db.prepare(`SELECT * FROM payments ${f.status ? 'WHERE status=?' : ''} ORDER BY effective_date DESC, created_at DESC LIMIT 300`).all(...(f.status ? [f.status] : []));
  return rows.map((p) => fmtPayment(db, p));
}
function allocateRaw(db, p, allocations) {
  const current = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM payment_allocations WHERE payment_id=? AND status='activa'").get(p.id).s;
  let sum = current;
  for (const a of allocations) {
    const amt = U.roundCents(toM(a.amount));
    if (!(amt > 0)) throw new BizError('VALIDATION', 'Importe aplicado debe ser > 0');
    const o = U.get(db, 'sales_orders', a.order_id, 'Pedido');
    if (o.status === 'borrador' || o.status === 'cotizacion') {
      // Anticipo sobre cotización: permitido, pero no confirma el pedido.
    }
    sum += amt;
    if (sum > p.gross) throw new BizError('RULE', 'La suma aplicada supera el importe del cobro; el exceso queda como crédito sin aplicar.');
    db.prepare('INSERT INTO payment_allocations(id,payment_id,order_id,amount,created_at) VALUES (?,?,?,?,?)').run(uuid(), p.id, a.order_id, amt, nowIso());
  }
}
function createPayment(db, ctx, input) {
  U.required(input, ['method', 'gross']);
  if (!METHODS[input.method]) throw new BizError('VALIDATION', 'Medio de pago no aprobado');
  return U.idempotent(db, ctx, 'payment.create', input, () => {
    const gross = U.roundCents(toM(input.gross));
    if (!(gross > 0)) throw new BizError('VALIDATION', 'Importe debe ser > 0');
    const account = input.account_id || accountByName(db, METHODS[input.method])?.id || null;
    const id = uuid(), code = nextCode(db, 'COB');
    db.prepare(`INSERT INTO payments(id,code,method,gross,reference,effective_date,status,account_id,customer_id,evidence,notes,created_at)
      VALUES (?,?,?,?,?,?,'reportado',?,?,?,?,?)`).run(id, code, input.method, gross, input.reference || null, input.effective_date || nowIso(),
      account, input.customer_id || null, input.evidence || null, input.notes || null, nowIso());
    const p = db.prepare('SELECT * FROM payments WHERE id=?').get(id);
    if (input.allocations?.length) allocateRaw(db, p, input.allocations);
    const audit_id = U.audit(db, ctx, 'payment.create', 'payment', id, { code, gross: input.gross, method: input.method });
    return { id, code, status: 'reportado', audit_id };
  });
}
function allocatePayment(db, ctx, id, input) {
  return U.idempotent(db, ctx, 'payment.allocate', { id, input }, () => {
    const p = U.get(db, 'payments', id, 'Cobro');
    if (['rechazado', 'reversado'].includes(p.status)) throw new BizError('RULE', 'Cobro rechazado o reversado');
    allocateRaw(db, p, input.allocations || []);
    if (p.status === 'verificado') for (const a of input.allocations || []) require('./sales').maybeClose(db, a.order_id);
    return { id, audit_id: U.audit(db, ctx, 'payment.allocate', 'payment', id, input) };
  });
}
/** Verificación explícita con evidencia de cotejo: genera el efecto financiero en la cuenta destino. */
function verifyPayment(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'payment.verify', { id }, () => {
    const p = U.get(db, 'payments', id, 'Cobro');
    U.checkVersion(p, input.expected_version);
    if (p.status !== 'reportado') throw new BizError('RULE', `El cobro está ${p.status}`);
    if (!input.verify_evidence) throw new BizError('VALIDATION', 'Indica la evidencia de cotejo (p. ej., estado de cuenta, cierre de caja)', { fieldErrors: { verify_evidence: 'Obligatorio' } });
    if (!p.account_id) throw new BizError('VALIDATION', 'El cobro necesita cuenta destino');
    db.prepare("UPDATE payments SET status='verificado', verify_evidence=?, verified_at=?, version=version+1 WHERE id=?").run(input.verify_evidence, nowIso(), id);
    postMoney(db, ctx, { account_id: p.account_id, amount: p.gross, type: 'cobro', effective_date: p.effective_date, origin_type: 'payment', origin_id: id, posting_key: `pay:${id}` });
    const sales = require('./sales');
    for (const a of db.prepare("SELECT DISTINCT order_id FROM payment_allocations WHERE payment_id=? AND status='activa'").all(id)) sales.maybeClose(db, a.order_id);
    return { id, status: 'verificado', audit_id: U.audit(db, ctx, 'payment.verify', 'payment', id, null, input.verify_evidence) };
  });
}
function rejectPayment(db, ctx, id, input = {}) {
  return U.tx(db, () => {
    const p = U.get(db, 'payments', id, 'Cobro');
    if (p.status !== 'reportado') throw new BizError('RULE', 'Solo un cobro reportado se rechaza; uno verificado se reversa');
    if (!input.reason) throw new BizError('VALIDATION', 'Motivo obligatorio');
    db.prepare("UPDATE payments SET status='rechazado', notes=COALESCE(notes||' · ','')||?, version=version+1 WHERE id=?").run('Rechazado: ' + input.reason, id);
    db.prepare("UPDATE payment_allocations SET status='anulada' WHERE payment_id=?").run(id);
    return { id, status: 'rechazado', audit_id: U.audit(db, ctx, 'payment.reject', 'payment', id, null, input.reason) };
  });
}
function reversePayment(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'payment.reverse', { id }, () => {
    const p = U.get(db, 'payments', id, 'Cobro');
    if (p.status !== 'verificado') throw new BizError('RULE', 'Solo un cobro verificado se reversa');
    if (!input.reason) throw new BizError('VALIDATION', 'Motivo y evidencia obligatorios');
    db.prepare("UPDATE payments SET status='reversado', version=version+1 WHERE id=?").run(id);
    db.prepare("UPDATE payment_allocations SET status='anulada' WHERE payment_id=?").run(id);
    postMoney(db, ctx, { account_id: p.account_id, amount: -p.gross, type: 'cobro', origin_type: 'payment_reversal', origin_id: id, posting_key: `payrev:${id}`, note: input.reason });
    return { id, status: 'reversado', audit_id: U.audit(db, ctx, 'payment.reverse', 'payment', id, null, input.reason) };
  });
}

// ---------- Liquidaciones (RF19) ----------
/**
 * bruto − comisión − IVA comisión − retenciones − devoluciones + ajustes = recibido + diferencia pendiente.
 * Deducciones desconocidas quedan null y la diferencia queda sin clasificar (nunca se asigna sola a comisión).
 */
function createSettlement(db, ctx, input) {
  U.required(input, ['payments', 'received']);
  return U.idempotent(db, ctx, 'settlement.create', input, () => {
    let gross = 0;
    const lines = [];
    for (const pl of input.payments) {
      const p = U.get(db, 'payments', pl.payment_id, 'Cobro');
      if (['rechazado', 'reversado'].includes(p.status)) throw new BizError('RULE', `${p.code} está ${p.status}`);
      const already = db.prepare('SELECT COALESCE(SUM(gross),0) s FROM settlement_lines WHERE payment_id=?').get(p.id).s;
      const g = pl.gross !== undefined && pl.gross !== '' ? U.roundCents(toM(pl.gross)) : p.gross - already;
      if (!(g > 0)) throw new BizError('RULE', `${p.code}: no queda bruto por liquidar`);
      if (already + g > p.gross) throw new BizError('RULE', `${p.code}: el bruto liquidado superaría el cobro (${money(p.gross - already)} pendiente)`);
      gross += g;
      lines.push({ payment_id: p.id, gross: g, account_id: p.account_id });
    }
    const n = (v) => (v === undefined || v === null || v === '' ? null : U.roundCents(toM(v)));
    const d = { commission: n(input.commission), commission_tax: n(input.commission_tax), withholding: n(input.withholding),
      refunds: n(input.refunds), adjustments: n(input.adjustments) };
    const received = U.roundCents(toM(input.received));
    if (received < 0) throw new BizError('VALIDATION', 'Recibido no puede ser negativo');
    const difference = gross - (d.commission || 0) - (d.commission_tax || 0) - (d.withholding || 0) - (d.refunds || 0) + (d.adjustments || 0) - received;
    const id = uuid(), code = nextCode(db, 'LIQ');
    const from = input.from_account_id || lines[0].account_id || null;
    db.prepare(`INSERT INTO settlements(id,code,from_account_id,to_account_id,effective_date,gross,commission,commission_tax,withholding,refunds,adjustments,
      received,difference,status,evidence,notes,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, code, from, input.to_account_id || accountByName(db, 'Banco')?.id || null, input.effective_date || nowIso(), gross,
      d.commission, d.commission_tax, d.withholding, d.refunds, d.adjustments, received, difference,
      difference === 0 ? 'reportada' : 'observada', input.evidence || null, input.notes || null, nowIso());
    for (const l of lines) db.prepare('INSERT INTO settlement_lines(id,settlement_id,payment_id,gross) VALUES (?,?,?,?)').run(uuid(), id, l.payment_id, l.gross);
    const audit_id = U.audit(db, ctx, 'settlement.create', 'settlement', id, { code, gross: money(gross), received: money(received), difference: money(difference) });
    return { id, code, gross: money(gross), received: money(received), difference: money(difference),
      status: difference === 0 ? 'reportada' : 'observada',
      warnings: difference !== 0 ? [`Diferencia pendiente de ${money(difference)} sin clasificar. No se asigna automáticamente a comisión.`] : [], audit_id };
  });
}
function fmtSettlement(db, s) {
  const lines = db.prepare('SELECT sl.*, p.code, p.status payment_status FROM settlement_lines sl JOIN payments p ON p.id=sl.payment_id WHERE settlement_id=?').all(s.id);
  const nm = (id) => (id ? db.prepare('SELECT name FROM accounts WHERE id=?').get(id)?.name : null);
  return { ...s, gross: money(s.gross), commission: money(s.commission), commission_tax: money(s.commission_tax), withholding: money(s.withholding),
    refunds: money(s.refunds), adjustments: money(s.adjustments), received: money(s.received), difference: money(s.difference),
    from_account: nm(s.from_account_id), to_account: nm(s.to_account_id), lines: lines.map((l) => ({ ...l, gross: money(l.gross) })) };
}
function listSettlements(db) {
  return db.prepare('SELECT * FROM settlements ORDER BY effective_date DESC, created_at DESC').all().map((s) => fmtSettlement(db, s));
}
/** Clasifica deducciones (con evidencia) y concilia: solo con cuadre exacto y cobros verificados. */
function reconcileSettlement(db, ctx, id, input = {}) {
  return U.idempotent(db, ctx, 'settlement.reconcile', { id, input }, () => {
    const s = U.get(db, 'settlements', id, 'Liquidación');
    if (s.status === 'conciliada') throw new BizError('RULE', 'Ya conciliada');
    const n = (v, cur) => (v === undefined ? cur : v === null || v === '' ? null : U.roundCents(toM(v)));
    const d = { commission: n(input.commission, s.commission), commission_tax: n(input.commission_tax, s.commission_tax),
      withholding: n(input.withholding, s.withholding), refunds: n(input.refunds, s.refunds), adjustments: n(input.adjustments, s.adjustments) };
    const difference = s.gross - (d.commission || 0) - (d.commission_tax || 0) - (d.withholding || 0) - (d.refunds || 0) + (d.adjustments || 0) - s.received;
    db.prepare(`UPDATE settlements SET commission=?, commission_tax=?, withholding=?, refunds=?, adjustments=?, difference=? WHERE id=?`)
      .run(d.commission, d.commission_tax, d.withholding, d.refunds, d.adjustments, difference, id);
    if (!input.reconcile) {
      db.prepare('UPDATE settlements SET status=? WHERE id=?').run(difference === 0 ? 'reportada' : 'observada', id);
      return { id, difference: money(difference), status: difference === 0 ? 'reportada' : 'observada', audit_id: U.audit(db, ctx, 'settlement.classify', 'settlement', id, input) };
    }
    if (difference !== 0) throw new BizError('RULE', `No cuadra: diferencia ${money(difference)} sin clasificar.`);
    if (!input.evidence) throw new BizError('VALIDATION', 'La conciliación exige evidencia (estado de cuenta/reporte del procesador)');
    const unverified = db.prepare(`SELECT p.code FROM settlement_lines sl JOIN payments p ON p.id=sl.payment_id WHERE sl.settlement_id=? AND p.status<>'verificado'`).all(id);
    if (unverified.length) throw new BizError('RULE', 'Verifica primero los cobros: ' + unverified.map((u) => u.code).join(', '));
    if (!s.from_account_id || !s.to_account_id) throw new BizError('VALIDATION', 'Faltan cuentas origen/destino');
    const date = s.effective_date;
    if (s.from_account_id !== s.to_account_id) {
      postMoney(db, ctx, { account_id: s.from_account_id, amount: -s.received, type: 'liquidacion', effective_date: date, origin_type: 'settlement', origin_id: id, pair_id: id, posting_key: `liq:${id}:out` });
      postMoney(db, ctx, { account_id: s.to_account_id, amount: s.received, type: 'liquidacion', effective_date: date, origin_type: 'settlement', origin_id: id, pair_id: id, posting_key: `liq:${id}:in` });
    }
    const ded = [['comision', (d.commission || 0) + (d.commission_tax || 0)], ['retencion', d.withholding || 0], ['reembolso_procesador', d.refunds || 0]];
    for (const [type, amt] of ded) if (amt) postMoney(db, ctx, { account_id: s.from_account_id, amount: -amt, type: type === 'reembolso_procesador' ? 'ajuste' : type, effective_date: date, origin_type: 'settlement', origin_id: id, posting_key: `liq:${id}:${type}` });
    if (d.adjustments) postMoney(db, ctx, { account_id: s.from_account_id, amount: d.adjustments, type: 'ajuste', effective_date: date, origin_type: 'settlement', origin_id: id, posting_key: `liq:${id}:adj` });
    db.prepare("UPDATE settlements SET status='conciliada', evidence=? WHERE id=?").run(input.evidence, id);
    return { id, status: 'conciliada', audit_id: U.audit(db, ctx, 'settlement.reconcile', 'settlement', id, d, input.evidence) };
  });
}

// ---------- Gastos (RF22) ----------
function listExpenses(db) {
  return db.prepare('SELECT e.*, a.name account FROM expenses e LEFT JOIN accounts a ON a.id=e.account_id ORDER BY effective_date DESC LIMIT 500').all()
    .map((e) => ({ ...e, amount: money(e.amount), tax: money(e.tax) }));
}
function createExpense(db, ctx, input) {
  U.required(input, ['category', 'description', 'amount']);
  return U.idempotent(db, ctx, 'expense.create', input, () => {
    const amt = U.roundCents(toM(input.amount));
    if (!(amt > 0)) throw new BizError('VALIDATION', 'Importe debe ser > 0');
    const id = uuid();
    const paid = input.status === 'pagado';
    if (paid && !input.account_id) throw new BizError('VALIDATION', 'Un gasto pagado necesita la cuenta de pago (o «Cuenta con propietaria» si lo pagó personalmente)');
    db.prepare(`INSERT INTO expenses(id,category,description,amount,tax,effective_date,supplier_id,campaign,order_id,status,account_id,evidence,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.category, input.description, amt, toM(input.tax), input.effective_date || nowIso(),
      input.supplier_id || null, input.campaign || null, input.order_id || null, paid ? 'pagado' : 'pendiente', input.account_id || null, input.evidence || null, nowIso());
    if (paid) postMoney(db, ctx, { account_id: input.account_id, amount: -amt, type: 'gasto', effective_date: input.effective_date, origin_type: 'expense', origin_id: id, posting_key: `exp:${id}` });
    return { id, status: paid ? 'pagado' : 'pendiente', audit_id: U.audit(db, ctx, 'expense.create', 'expense', id, input) };
  });
}
function payExpense(db, ctx, id, input) {
  U.required(input, ['account_id']);
  return U.idempotent(db, ctx, 'expense.pay', { id }, () => {
    const e = U.get(db, 'expenses', id, 'Gasto');
    if (e.status === 'pagado') throw new BizError('RULE', 'Ya pagado');
    db.prepare("UPDATE expenses SET status='pagado', account_id=? WHERE id=?").run(input.account_id, id);
    postMoney(db, ctx, { account_id: input.account_id, amount: -e.amount, type: 'gasto', effective_date: input.effective_date, origin_type: 'expense', origin_id: id, posting_key: `exp:${id}` });
    return { id, status: 'pagado', audit_id: U.audit(db, ctx, 'expense.pay', 'expense', id, input) };
  });
}

module.exports = { METHODS, MM_TYPES, listAccounts, createAccount, listMovements, createMoneyMovement, listPayments, createPayment, allocatePayment,
  verifyPayment, rejectPayment, reversePayment, createSettlement, listSettlements, reconcileSettlement, listExpenses, createExpense, payExpense, postMoney };
