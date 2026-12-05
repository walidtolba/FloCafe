import { Router, Request, Response } from 'express';
import { getDatabase, now } from '../db';
import { requirePermission } from '../services/authorization';
import { getTenantCurrency } from '../services/refund';
import { getCurrencyMinorUnitFactor } from '../countries';

const router = Router();
router.use(requirePermission('reports.financial.view'));

// An expense taken from the register stops counting if that pay-out is voided.
const LIVE_EXPENSES = `
  FROM expenses e
  LEFT JOIN cash_drawer_movements m ON m.id = e.cash_movement_id
  WHERE e.deleted_at IS NULL AND m.voided_at IS NULL AND e.expense_date BETWEEN ? AND ?`;

function minorFactor(): number {
  return getCurrencyMinorUnitFactor(getTenantCurrency(getDatabase()));
}

export function sumExpenses(startDate: string, endDate: string): number {
  const row = getDatabase().prepare(`SELECT COALESCE(SUM(e.amount_cents), 0) AS cents ${LIVE_EXPENSES}`)
    .get(startDate, endDate) as { cents: number };
  return row.cents / minorFactor();
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function parseExpense(body: any) {
  const category = typeof body?.category === 'string' ? body.category.trim() : '';
  const note = typeof body?.note === 'string' ? body.note.trim() : '';
  const cents = Math.round(Number(body?.amount) * minorFactor());
  if (!isDate(body?.expense_date)) throw badRequest('expense_date must be YYYY-MM-DD');
  if (!category || category.length > 80) throw badRequest('category is required (max 80 characters)');
  if (note.length > 500) throw badRequest('note must not exceed 500 characters');
  if (!Number.isSafeInteger(cents) || cents <= 0) throw badRequest('amount must be greater than zero');
  return { date: body.expense_date as string, category, note: note || null, cents };
}

function handle(res: Response, run: () => void): void {
  try {
    run();
  } catch (error: any) {
    if (!error.statusCode) console.error('[Expenses] Internal error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Internal server error' });
  }
}

const actor = (req: Request): string => String((req as any).user?.userId || '');

router.get('/', (req: Request, res: Response) => handle(res, () => {
  const { start_date: start, end_date: end } = req.query;
  if (!isDate(start) || !isDate(end)) throw badRequest('start_date and end_date must be YYYY-MM-DD');
  const factor = minorFactor();
  const db = getDatabase();
  const expenses = (db.prepare(`SELECT e.id, e.expense_date, e.category, e.amount_cents, e.note, e.cash_movement_id ${LIVE_EXPENSES}
    ORDER BY e.expense_date DESC, e.id DESC`).all(start, end) as any[])
    .map(({ amount_cents, ...row }) => ({ ...row, amount: amount_cents / factor }));
  const payouts = (db.prepare(`
    SELECT id, business_date, amount_cents, reason FROM cash_drawer_movements
    WHERE movement_type = 'pay_out' AND voided_at IS NULL AND business_date BETWEEN ? AND ?
      AND id NOT IN (SELECT cash_movement_id FROM expenses WHERE cash_movement_id IS NOT NULL AND deleted_at IS NULL)
    ORDER BY business_date DESC, id DESC`).all(start, end) as any[])
    .map(({ amount_cents, ...row }) => ({ ...row, amount: amount_cents / factor }));
  res.json({ expenses, payouts });
}));

router.post('/', (req: Request, res: Response) => handle(res, () => {
  const db = getDatabase();
  const input = parseExpense(req.body);
  const movementId = req.body?.cash_movement_id ?? null;
  if (movementId !== null) {
    const movement = db.prepare(`SELECT 1 FROM cash_drawer_movements WHERE id = ? AND movement_type = 'pay_out' AND voided_at IS NULL`).get(movementId);
    if (!movement) throw badRequest('cash_movement_id is not an active pay-out');
    const used = db.prepare('SELECT 1 FROM expenses WHERE cash_movement_id = ? AND deleted_at IS NULL').get(movementId);
    if (used) throw Object.assign(new Error('This pay-out is already recorded as an expense'), { statusCode: 409 });
  }
  const at = now();
  const result = db.prepare(`INSERT INTO expenses (expense_date, category, amount_cents, note, cash_movement_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(input.date, input.category, input.cents, input.note, movementId, actor(req), at, at);
  res.status(201).json({ id: Number(result.lastInsertRowid) });
}));

function expenseId(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('id must be a positive integer');
  return id;
}

function requireChanged(changes: number): void {
  if (!changes) throw Object.assign(new Error('Expense not found'), { statusCode: 404 });
}

router.put('/:id', (req: Request, res: Response) => handle(res, () => {
  const input = parseExpense(req.body);
  requireChanged(getDatabase().prepare(`UPDATE expenses SET expense_date = ?, category = ?, amount_cents = ?, note = ?, updated_by = ?, updated_at = ?
    WHERE id = ? AND deleted_at IS NULL`).run(input.date, input.category, input.cents, input.note, actor(req), now(), expenseId(req)).changes);
  res.json({ success: true });
}));

router.delete('/:id', (req: Request, res: Response) => handle(res, () => {
  requireChanged(getDatabase().prepare('UPDATE expenses SET deleted_by = ?, deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(actor(req), now(), expenseId(req)).changes);
  res.json({ success: true });
}));

export const expenseRoutes = router;
