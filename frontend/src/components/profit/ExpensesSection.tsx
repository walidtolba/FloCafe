'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import { Pencil, Trash2 } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

interface Expense {
  id: number;
  expense_date: string;
  category: string;
  amount: number;
  note: string | null;
}

interface Payout {
  id: number;
  business_date: string;
  amount: number;
  reason: string | null;
}

interface Form {
  id: number | null;
  expense_date: string;
  category: string;
  amount: string;
  note: string;
  cash_movement_id: number | null;
}

export function ExpensesSection({ startDate, endDate, today, onChange }: { startDate: string; endDate: string; today: string; onChange: () => void }) {
  const t = useTranslations('profit');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const emptyForm: Form = { id: null, expense_date: today, category: '', amount: '', note: '', cash_movement_id: null };
  const [form, setForm] = useState<Form>(emptyForm);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [payouts, setPayouts] = useState<Payout[]>([]);
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.get('/expenses', { params: { start_date: startDate, end_date: endDate }, signal: controller.signal })
      .then((res) => {
        setExpenses(res.data.expenses || []);
        setPayouts(res.data.payouts || []);
      })
      .catch(() => {
        if (!controller.signal.aborted) toast.error(tCommon('somethingWrong'));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startDate, endDate, version]);

  const changed = () => {
    setVersion((value) => value + 1);
    onChange();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    const body = { ...form, amount: Number(form.amount) };
    try {
      if (form.id === null) await api.post('/expenses', body);
      else await api.put(`/expenses/${form.id}`, body);
      setForm(emptyForm);
      changed();
    } catch {
      toast.error(tCommon('somethingWrong'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: number) => {
    if (!window.confirm(t('deleteExpenseConfirm'))) return;
    try {
      await api.delete(`/expenses/${id}`);
      if (form.id === id) setForm(emptyForm);
      changed();
    } catch {
      toast.error(tCommon('somethingWrong'));
    }
  };

  return (
    <section className="mt-5 rounded-2xl border border-border bg-card p-5 shadow-sm">
      <h2 className="mb-3 font-semibold text-foreground">{t('expenses')}</h2>
      <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
        <Input type="date" required max={today} value={form.expense_date} onChange={(e) => setForm({ ...form, expense_date: e.target.value })} className="w-40" aria-label={t('expenseDate')} />
        <Input required maxLength={80} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder={t('expenseCategory')} className="w-48" />
        <Input type="number" required min="0.01" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} placeholder={t('expenseAmount')} className="w-32" />
        <Input maxLength={500} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder={t('expenseNote')} className="min-w-40 flex-1" />
        <Button type="submit" disabled={saving}>{form.id === null ? t('addExpense') : tCommon('save')}</Button>
        {(form.id !== null || form.cash_movement_id !== null) && (
          <Button type="button" variant="outline" onClick={() => setForm(emptyForm)}>{tCommon('cancel')}</Button>
        )}
      </form>

      {expenses.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{t('noExpenses')}</p>
      ) : (
        <ul className="mt-3 divide-y divide-border text-sm">
          {expenses.map((expense) => (
            <li key={expense.id} className="flex items-center gap-3 py-2">
              <span className="tabular-nums text-muted-foreground">{expense.expense_date}</span>
              <span className="font-medium text-foreground">{expense.category}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{expense.note}</span>
              <span className="font-semibold tabular-nums">{fmt(expense.amount)}</span>
              <button type="button" aria-label={tCommon('edit')} className="rounded p-1 text-muted-foreground hover:bg-muted"
                onClick={() => setForm({ id: expense.id, expense_date: expense.expense_date, category: expense.category, amount: String(expense.amount), note: expense.note ?? '', cash_movement_id: null })}>
                <Pencil size={15} />
              </button>
              <button type="button" aria-label={tCommon('delete')} className="rounded p-1 text-red-600 hover:bg-muted" onClick={() => remove(expense.id)}>
                <Trash2 size={15} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {payouts.length > 0 && (
        <div className="mt-4 border-t border-border pt-3 text-sm">
          <h3 className="mb-1 font-semibold text-foreground">{t('registerPayouts')}</h3>
          <ul>
            {payouts.map((payout) => (
              <li key={payout.id} className="flex items-center gap-3 py-1">
                <span className="tabular-nums text-muted-foreground">{payout.business_date}</span>
                <span className="min-w-0 flex-1 truncate">{payout.reason}</span>
                <span className="tabular-nums">{fmt(payout.amount)}</span>
                <Button type="button" variant="outline" size="sm"
                  onClick={() => setForm({ id: null, expense_date: payout.business_date, category: payout.reason?.slice(0, 80) ?? '', amount: String(payout.amount), note: '', cash_movement_id: payout.id })}>
                  {t('addAsExpense')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
