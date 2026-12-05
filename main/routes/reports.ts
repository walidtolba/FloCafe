import { Router, Request, Response } from 'express';
import Decimal from 'decimal.js';
import {
  dayBoundsInTimezone, getDatabase, getSettingValue, localDateInTimezone, parseDbTimestamp,
  tenantBusinessDayStartTime,
} from '../db';
import { requirePermission } from '../services/authorization';
import { getHttpRequestSignal, trackHttpRequestWork } from '../shutdown';
import { sumExpenses } from './expenses';
import * as whatsapp from '../services/whatsapp';
import { parsePhoneE164 } from '../lib/phone';
import { getOrdersWithItemsForBills } from './bills';
import { aggregateTaxComponents } from '../services/tax-components';
import { getTenantCurrency } from '../services/refund';
import { getCurrencyMinorUnitFactor, resolveRegionalSnapshot } from '../countries';
import { computeDayAggregates, expectedCashFromAggregates, paymentMethodBreakdown } from './cash-closures';
import { getCurrencyFractionDigits } from '../countries';
import { buildDailySalesExportDataset } from '../services/daily-sales-export';
import {
  dailySalesExportFilename,
  serializeDailySalesExportCsv,
  serializeDailySalesExportXlsx,
} from '../services/daily-sales-export-files';
import {
  serializeXReportCsv,
  serializeXReportXlsx,
  serializeZReportCsv,
  serializeZReportXlsx,
  type XReportExport,
  type ZReportExport,
} from '../services/cash-close-export';

const router = Router();

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Mirrors main/routes/tables.ts's ACTIVE_ORDER_STATUS_SQL — an order still
// "occupying" its table until it's completed or cancelled.
const ACTIVE_ORDER_STATUS_SQL = "o.status NOT IN ('completed', 'cancelled')";

// Resolves through the country profile when the stored timezone is missing
// or invalid, matching resolveRegionalSnapshot's own contract, instead of
// letting bucketByLocalHourAndWeekday()/dayBoundsInTimezone() silently fall
// back to UTC — reporting a tenant-local day or hour bucket in the wrong
// zone produces incorrect report data. Only throws RegionalNotConfiguredError
// when the country itself is unresolvable.
function tenantTimezone(): string {
  return resolveRegionalSnapshot({
    country: getSettingValue('country') ?? undefined,
    currency: getSettingValue('currency') ?? undefined,
    timezone: getSettingValue('timezone') ?? undefined,
  }).timezone;
}

function tenantStartTime(): string {
  return tenantBusinessDayStartTime();
}

function reportToday(): string {
  return localDateInTimezone(new Date(), tenantTimezone(), tenantStartTime());
}

function reportDayBounds(date: string): [string, string] {
  return dayBoundsInTimezone(date, tenantTimezone(), tenantStartTime());
}

function reportDate(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
}

/**
 * Buckets order timestamps into local hour-of-day (0-23) and local
 * day-of-week (0=Sunday..6=Saturday), using the tenant's configured
 * timezone rather than server/UTC time — otherwise "busiest hour" would
 * reflect UTC, not when the restaurant is actually busy. SQLite has no
 * IANA timezone support (only fixed offsets), so this bucketing happens
 * in JS via Intl instead of in SQL.
 */
function bucketByLocalHourAndWeekday(timestamps: string[], timeZone: string, startTime?: string): { hourCounts: number[]; dayCounts: number[] } {
  const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' });

  const hourCounts = new Array(24).fill(0);
  const dayCounts = new Array(7).fill(0);

  for (const ts of timestamps) {
    const d = parseDbTimestamp(ts);
    if (isNaN(d.getTime())) continue;
    const hour = parseInt(hourFmt.format(d), 10);
    if (hour >= 0 && hour <= 23) hourCounts[hour]++;
    const businessDate = localDateInTimezone(d, timeZone, startTime);
    const dayIdx = new Date(`${businessDate}T12:00:00Z`).getUTCDay();
    if (dayIdx >= 0 && dayIdx < 7) dayCounts[dayIdx]++;
  }

  return { hourCounts, dayCounts };
}

/** argmax/argmin over counts, restricted to indices where include(count) is true. Returns null if nothing qualifies. */
function pickExtreme(counts: number[], mode: 'max' | 'min', include: (count: number) => boolean): { index: number; count: number } | null {
  let best: { index: number; count: number } | null = null;
  counts.forEach((count, index) => {
    if (!include(count)) return;
    if (!best || (mode === 'max' ? count > best.count : count < best.count)) {
      best = { index, count };
    }
  });
  return best;
}

router.get('/daily-stats', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    const today = reportToday();
    const [start, end] = reportDayBounds(today);
    const salesToday = db.prepare(`
      SELECT
        COALESCE((SELECT SUM(paid_amount) FROM bills WHERE paid_at >= ? AND paid_at < ?), 0)
        - COALESCE((SELECT SUM(CAST(amount_cents AS REAL)) / ? FROM refunds WHERE created_at >= ? AND created_at < ?), 0) AS sales
    `).get(start, end, minorFactor, start, end) as { sales: number };
    const paymentMethodsToday = paymentMethodBreakdown(db, { startDate: today }) as { total: number }[];

    const runningOrders = db.prepare(`
      SELECT COUNT(*) as count FROM orders WHERE status IN ('pending', 'preparing')
    `).get() as { count: number };

    const pendingOrders = db.prepare(`
      SELECT COUNT(*) as count FROM orders WHERE status = 'pending'
    `).get() as { count: number };

    const tablesOccupied = db.prepare(`
      SELECT COUNT(*) as count FROM tables WHERE status = 'occupied'
    `).get() as { count: number };

    // Avg Table Turn: how long dine-in tables took to turn over today, for
    // orders that finished today (mirrors /insights' avgPrepTimeMinutes idiom).
    const tableTurn = db.prepare(`
      SELECT AVG((julianday(completed_at) - julianday(created_at)) * 24 * 60) as avgMinutes,
        COUNT(*) as sampleSize
      FROM orders
      WHERE type = 'dine_in' AND status = 'completed' AND completed_at IS NOT NULL
        AND completed_at >= ? AND completed_at < ?
    `).get(start, end) as { avgMinutes: number | null; sampleSize: number };

    // Avg Current Occupancy: how long tables occupied right now have been seated.
    const currentOccupancy = db.prepare(`
      SELECT AVG((julianday('now') - julianday(o.created_at)) * 24 * 60) as avgMinutes,
        COUNT(*) as sampleSize
      FROM tables t
      JOIN orders o ON o.table_id = t.id AND ${ACTIVE_ORDER_STATUS_SQL}
      WHERE t.status = 'occupied'
    `).get() as { avgMinutes: number | null; sampleSize: number };

    res.json({
      sales: salesToday.sales,
      runningOrders: runningOrders.count,
      pendingOrders: pendingOrders.count,
      tablesOccupied: tablesOccupied.count,
      avgTableTurnMinutes: tableTurn.sampleSize > 0 && tableTurn.avgMinutes !== null ? Math.round(tableTurn.avgMinutes) : null,
      avgCurrentOccupancyMinutes: currentOccupancy.sampleSize > 0 && currentOccupancy.avgMinutes !== null ? Math.round(currentOccupancy.avgMinutes) : null,
      paymentMethods: paymentMethodsToday,
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/summary', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    // #208: an explicit date param is a tenant-local `YYYY-MM-DD`; resolve
    // it to the corresponding half-open UTC range. `reportDate` validates the param shape.
    const date = reportDate(req.query.date, reportToday());
    const [start, end] = reportDayBounds(date);

    const ordersToday = db.prepare(`
      SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total
      FROM orders WHERE created_at >= ? AND created_at < ?
    `).get(start, end) as { count: number; total: number };

    const billsToday = db.prepare(`
      SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total,
        COALESCE((SELECT SUM(paid_amount) FROM bills WHERE paid_at >= ? AND paid_at < ?), 0)
        - COALESCE((SELECT SUM(CAST(amount_cents AS REAL)) / ? FROM refunds WHERE created_at >= ? AND created_at < ?), 0) as collected
      FROM bills WHERE created_at >= ? AND created_at < ?
    `).get(start, end, minorFactor, start, end, start, end) as { count: number; total: number; collected: number };
    const paymentMethodsToday = paymentMethodBreakdown(db, { startDate: date });

    const customersToday = db.prepare(`
      SELECT COUNT(*) as count FROM customers WHERE created_at >= ? AND created_at < ?
    `).get(start, end) as { count: number };

    const ordersByStatus = db.prepare(`
      SELECT status, COUNT(*) as count FROM orders WHERE created_at >= ? AND created_at < ? GROUP BY status
    `).all(start, end);

    res.json({
      summary: {
        date,
        orders: { count: ordersToday.count, total: ordersToday.total },
        bills: { count: billsToday.count, total: billsToday.total, collected: billsToday.collected },
        customers: { new: customersToday.count },
        ordersByStatus,
        paymentMethods: paymentMethodsToday,
      }
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/financial-summary', requirePermission('reports.financial.view'), (req: Request, res: Response) => {
  try {
    const today = reportToday();
    const startDate = reportDate(req.query.start_date, today);
    const endDate = reportDate(req.query.end_date, startDate);
    if ((req.query.start_date !== undefined && reportDate(req.query.start_date, '') === '')
      || (req.query.end_date !== undefined && reportDate(req.query.end_date, '') === '')) {
      return res.status(400).json({ error: 'start_date and end_date must use YYYY-MM-DD format' });
    }
    if (startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }
    const [start] = reportDayBounds(startDate);
    const [, end] = reportDayBounds(endDate);
    const db = getDatabase();
    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    const collections = db.prepare(`
      SELECT COUNT(*) AS bill_count, COALESCE(SUM(paid_amount), 0) AS gross_collected
      FROM bills WHERE paid_at >= ? AND paid_at < ?
    `).get(start, end) as { bill_count: number; gross_collected: number };
    const refundTotals = db.prepare(`
      SELECT COUNT(*) AS refund_count, COALESCE(SUM(CAST(r.amount_cents AS REAL)) / ?, 0) AS refunded
      FROM refunds r JOIN bills b ON b.id = r.bill_id
      WHERE b.paid_at >= ? AND b.paid_at < ?
    `).get(minorFactor, start, end) as { refund_count: number; refunded: number };
    const refunds = db.prepare(`
      SELECT r.id, CAST(r.amount_cents AS REAL) / ? AS amount, r.method, r.reason,
        r.created_at, b.bill_number, b.paid_at, o.order_number,
        COALESCE(approver.name, creator.name, 'Unknown') AS approved_by_name
      FROM refunds r
      JOIN bills b ON b.id = r.bill_id
      JOIN orders o ON o.id = b.order_id
      LEFT JOIN users approver ON approver.id = r.approved_by
      LEFT JOIN users creator ON creator.id = r.created_by
      WHERE b.paid_at >= ? AND b.paid_at < ?
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 50
    `).all(minorFactor, start, end);
    const grossCollected = Number(collections.gross_collected || 0);
    const refunded = Number(refundTotals.refunded || 0);

    res.json({
      financialSummary: {
        startDate,
        endDate,
        grossCollected,
        refunded,
        netCollected: grossCollected - refunded,
        billCount: Number(collections.bill_count || 0),
        refundCount: Number(refundTotals.refund_count || 0),
        averageOrderValue: collections.bill_count ? (grossCollected - refunded) / collections.bill_count : 0,
        paymentMethods: paymentMethodBreakdown(db, { startDate, endDate, paidOnly: true, attributeRefundsToBillDate: true }),
        refunds,
      },
    });
  } catch (error: any) {
    console.error('[API] Internal error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

// Dynamic tax-component report for receipt/report consumers. Components are
// derived item by item so mixed legacy + categorized bills cannot double-count
// the categorized portion already present in the bill-level tax_breakdown.
router.get('/tax-components', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const today = reportToday();
    const startDate = reportDate(req.query.start_date, today);
    const endDate = reportDate(req.query.end_date, today);
    if (startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }
    const windowStart = reportDayBounds(startDate)[0];
    const windowEnd = reportDayBounds(endDate)[1];

    const bills = db.prepare(`
      SELECT b.*
      FROM bills b
      JOIN orders o ON o.id = b.order_id
      WHERE b.created_at >= ? AND b.created_at < ?
        AND o.status != 'cancelled'
      ORDER BY b.created_at, b.id
    `).all(windowStart, windowEnd) as any[];

    const orders = getOrdersWithItemsForBills(db, bills);
    const documents = bills.map((bill) => ({
      tax_amount: bill.tax_amount,
      tax_snapshot: bill.tax_snapshot,
      tax_breakdown: bill.tax_breakdown,
      items: orders.get(Number(bill.id))?.items || [],
    }));
    const taxAmount = bills.reduce(
      (sum, bill) => sum.plus(bill.tax_amount || 0),
      new Decimal(0),
    );

    res.json({
      taxComponents: {
        startDate,
        endDate,
        billCount: bills.length,
        taxAmount: taxAmount.toDecimalPlaces(6).toNumber(),
        components: aggregateTaxComponents(documents),
      },
    });
  } catch (error: any) {
    console.error('[API] Tax component report failed:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/sales', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const today = reportToday();
    const startDate = reportDate(req.query.start_date, today);
    const endDate = reportDate(req.query.end_date, today);
    if (startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }
    // #208: half-open UTC ranges so the orders/bills indexes apply instead
    // of `date(...)` on every row. The bounds represent tenant business days.
    const windowStart = reportDayBounds(startDate)[0];
    const windowEnd = reportDayBounds(endDate)[1];

    // Daily series is grouped by the tenant business date rather than
    // the UTC date stored in SQLite.
    const dailyRows = db.prepare(`
      SELECT created_at, total
      FROM orders
      WHERE created_at >= ? AND created_at < ?
    `).all(windowStart, windowEnd) as { created_at: string; total: number }[];
    const dailyByDate = new Map<string, { orders: number; sales: number }>();
    const timeZone = tenantTimezone();
    const startTime = tenantStartTime();
    for (const row of dailyRows) {
      const date = localDateInTimezone(parseDbTimestamp(row.created_at), timeZone, startTime);
      const bucket = dailyByDate.get(date) || { orders: 0, sales: 0 };
      bucket.orders += 1;
      bucket.sales += Number(row.total || 0);
      dailyByDate.set(date, bucket);
    }
    const dailySales = [...dailyByDate.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, totals]) => ({ date, ...totals }));

    const byPaymentMethod = paymentMethodBreakdown(db, { startDate, endDate, paidOnly: true }) as { method: string; count: number; total: number }[];

    const byOrderType = db.prepare(`
      SELECT type, COUNT(*) as count, SUM(total) as total
      FROM orders
      WHERE created_at >= ? AND created_at < ?
      GROUP BY type
    `).all(windowStart, windowEnd);

    res.json({
      sales: {
        startDate,
        endDate,
        dailySales,
        byPaymentMethod,
        byOrderType,
      }
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

const PROFIT_MAX_DAYS = 800;

function shiftIsoDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function roundMoney(value: number): number {
  return Math.round(value * 10000) / 10000;
}

interface ProfitItemRow {
  order_id: number;
  created_at: string;
  product_id: string;
  product_name: string;
  quantity: number;
  net_sales: number;
  unit_cost: number;
  cost_known: number;
  user_id: string | null;
  staff_name: string | null;
  customer_id: string | null;
  customer_name: string | null;
}

interface ProfitTotals {
  netSales: number;
  cost: number;
  profit: number;
  marginPct: number | null;
  orders: number;
  itemsSold: number;
}

function loadProfitItems(startDate: string, endDate: string, categoryId?: string): ProfitItemRow[] {
  const windowStart = reportDayBounds(startDate)[0];
  const windowEnd = reportDayBounds(endDate)[1];
  // Cost comes from the sale-time snapshot; rows created before the snapshot
  // existed fall back to the item's current variant/product cost.
  const rows = getDatabase().prepare(`
    SELECT oi.order_id, o.created_at, o.user_id, u.name AS staff_name, o.customer_id, c.name AS customer_name, oi.product_id, oi.product_name, oi.quantity,
      (oi.subtotal - COALESCE(oi.discount_amount, 0)) AS net_sales,
      COALESCE(oi.unit_cost, pv.cost_price, p.cost, 0) AS unit_cost,
      CASE WHEN COALESCE(oi.unit_cost, pv.cost_price, p.cost, 0) > 0 THEN 1 ELSE 0 END AS cost_known
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    LEFT JOIN products p ON p.id = oi.product_id
    LEFT JOIN product_variants pv ON pv.id = oi.variant_id
    LEFT JOIN users u ON u.id = o.user_id
    LEFT JOIN customers c ON c.id = o.customer_id
    WHERE o.created_at >= ? AND o.created_at < ?
      AND o.status != 'cancelled'
      AND oi.status NOT IN ('cancelled', 'voided', 'refunded', 'void_adjustment')
      ${categoryId ? 'AND p.category_id = ?' : ''}
  `).all(...(categoryId ? [windowStart, windowEnd, categoryId] : [windowStart, windowEnd])) as ProfitItemRow[];
  return applyAmountRefunds(rows);
}

/**
 * Item refunds already drop out through the item status; amount refunds (a
 * sum or the whole bill) only exist in `refunds`, so they reduce each order's
 * net sales by the refunded share of what was paid. A fully refunded order is
 * treated as reversed, so its cost is removed too.
 */
function applyAmountRefunds(rows: ProfitItemRow[]): ProfitItemRow[] {
  const orderIds = [...new Set(rows.map((row) => row.order_id))];
  if (orderIds.length === 0) return rows;
  const db = getDatabase();
  const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
  const refundedShare = new Map<number, number>();
  for (let start = 0; start < orderIds.length; start += 500) {
    const chunk = orderIds.slice(start, start + 500);
    const placeholders = chunk.map(() => '?').join(',');
    const totals = db.prepare(`
      SELECT b.order_id,
        SUM(b.paid_amount) AS paid,
        COALESCE(SUM((SELECT SUM(r.amount_cents) FROM refunds r WHERE r.bill_id = b.id AND r.order_item_id IS NULL)), 0) AS refunded_cents
      FROM bills b
      WHERE b.order_id IN (${placeholders})
      GROUP BY b.order_id
    `).all(...chunk) as { order_id: number; paid: number; refunded_cents: number }[];
    for (const total of totals) {
      const paid = Number(total.paid) || 0;
      const refunded = (Number(total.refunded_cents) || 0) / minorFactor;
      if (paid > 0 && refunded > 0) refundedShare.set(total.order_id, Math.min(1, refunded / paid));
    }
  }
  if (refundedShare.size === 0) return rows;
  return rows.map((row) => {
    const share = refundedShare.get(row.order_id);
    if (!share) return row;
    const fullyRefunded = share >= 0.9999;
    return {
      ...row,
      net_sales: (Number(row.net_sales) || 0) * (1 - share),
      unit_cost: fullyRefunded ? 0 : row.unit_cost,
      quantity: fullyRefunded ? 0 : row.quantity,
      cost_known: fullyRefunded ? 1 : row.cost_known,
    };
  });
}

function summariseProfit(rows: ProfitItemRow[]): ProfitTotals {
  let netSales = 0;
  let cost = 0;
  let itemsSold = 0;
  const orders = new Set<number>();
  for (const row of rows) {
    netSales += Number(row.net_sales) || 0;
    cost += (Number(row.unit_cost) || 0) * (Number(row.quantity) || 0);
    itemsSold += Number(row.quantity) || 0;
    if (Number(row.quantity) || Number(row.net_sales)) orders.add(row.order_id);
  }
  const profit = netSales - cost;
  return {
    netSales: roundMoney(netSales),
    cost: roundMoney(cost),
    profit: roundMoney(profit),
    marginPct: netSales > 0 ? Math.round((profit / netSales) * 1000) / 10 : null,
    orders: orders.size,
    itemsSold: roundMoney(itemsSold),
  };
}

function rankByOrderOwner(rows: ProfitItemRow[], id: 'user_id' | 'customer_id', name: 'staff_name' | 'customer_name') {
  const groups = new Map<string, { name: string; netSales: number; orders: Set<number> }>();
  for (const row of rows) {
    const key = row[id];
    if (!key || (!Number(row.quantity) && !Number(row.net_sales))) continue;
    const group = groups.get(String(key)) ?? { name: row[name] ?? String(key), netSales: 0, orders: new Set<number>() };
    group.netSales += Number(row.net_sales) || 0;
    group.orders.add(row.order_id);
    groups.set(String(key), group);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({
      id: key,
      name: group.name,
      orders: group.orders.size,
      netSales: roundMoney(group.netSales),
      averageOrder: roundMoney(group.netSales / group.orders.size),
    }))
    .sort((left, right) => right.netSales - left.netSales)
    .slice(0, 10);
}

/** Per-hour buckets in business-day order, for single-day reports. */
function hourlySeries(rows: ProfitItemRow[], timeZone: string, startTime: string) {
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
  const dayStart = Number(startTime.slice(0, 2)) || 0;
  const hours = new Map<number, { netSales: number; cost: number }>();
  for (const row of rows) {
    if (!Number(row.quantity) && !Number(row.net_sales)) continue;
    const hour = Number(formatter.format(parseDbTimestamp(row.created_at)));
    const offset = (hour - dayStart + 24) % 24;
    const bucket = hours.get(offset) ?? { netSales: 0, cost: 0 };
    bucket.netSales += Number(row.net_sales) || 0;
    bucket.cost += (Number(row.unit_cost) || 0) * (Number(row.quantity) || 0);
    hours.set(offset, bucket);
  }
  if (hours.size === 0) return [];
  const first = Math.min(...hours.keys());
  return Array.from({ length: Math.max(...hours.keys()) - first + 1 }, (_, index) => {
    const offset = first + index;
    const bucket = hours.get(offset) ?? { netSales: 0, cost: 0 };
    return {
      period: String((offset + dayStart) % 24).padStart(2, '0'),
      netSales: roundMoney(bucket.netSales),
      cost: roundMoney(bucket.cost),
      profit: roundMoney(bucket.netSales - bucket.cost),
    };
  });
}

router.get('/profit', requirePermission('reports.financial.view'), (req: Request, res: Response) => {
  try {
    const today = reportToday();
    const startDate = reportDate(req.query.start_date, today);
    const endDate = reportDate(req.query.end_date, today);
    if (startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }
    const spanDays = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000) + 1;
    if (spanDays > PROFIT_MAX_DAYS) {
      return res.status(400).json({ error: `date range must not exceed ${PROFIT_MAX_DAYS} days` });
    }
    const groupBy = req.query.group_by === 'month' ? 'month' : 'day';
    const timeZone = tenantTimezone();
    const startTime = tenantStartTime();

    const categoryId = typeof req.query.category_id === 'string' && req.query.category_id ? req.query.category_id : undefined;
    const rows = loadProfitItems(startDate, endDate, categoryId);
    // Rent and salaries belong to no category, so a filtered report stays gross-only.
    const withExpenses = (value: ProfitTotals, from: string, to: string) => {
      const expenses = categoryId ? null : roundMoney(sumExpenses(from, to));
      return { ...value, expenses, netProfit: expenses === null ? null : roundMoney(value.profit - expenses) };
    };
    const totals = withExpenses(summariseProfit(rows), startDate, endDate);

    const buckets = new Map<string, { netSales: number; cost: number }>();
    const bucketKey = (date: string) => (groupBy === 'month' ? date.slice(0, 7) : date);
    for (let offset = 0; offset < spanDays; offset += 1) {
      buckets.set(bucketKey(shiftIsoDate(startDate, offset)), { netSales: 0, cost: 0 });
    }
    const products = new Map<string, { productId: string; name: string; quantity: number; netSales: number; cost: number; missingCost: boolean }>();
    for (const row of rows) {
      if (!Number(row.quantity) && !Number(row.net_sales)) continue;
      const key = bucketKey(localDateInTimezone(parseDbTimestamp(row.created_at), timeZone, startTime));
      const bucket = buckets.get(key) ?? { netSales: 0, cost: 0 };
      const lineCost = (Number(row.unit_cost) || 0) * (Number(row.quantity) || 0);
      bucket.netSales += Number(row.net_sales) || 0;
      bucket.cost += lineCost;
      buckets.set(key, bucket);

      const entry = products.get(String(row.product_id)) ?? {
        productId: String(row.product_id), name: row.product_name, quantity: 0, netSales: 0, cost: 0, missingCost: false,
      };
      entry.quantity += Number(row.quantity) || 0;
      entry.netSales += Number(row.net_sales) || 0;
      entry.cost += lineCost;
      if (!row.cost_known) entry.missingCost = true;
      products.set(entry.productId, entry);
    }

    const series = [...buckets.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([period, value]) => ({
        period,
        netSales: roundMoney(value.netSales),
        cost: roundMoney(value.cost),
        profit: roundMoney(value.netSales - value.cost),
      }));
    const active = series.filter((point) => point.netSales !== 0 || point.cost !== 0);
    const best = active.reduce<typeof series[number] | null>((acc, point) => (!acc || point.profit > acc.profit ? point : acc), null);
    const worst = active.reduce<typeof series[number] | null>((acc, point) => (!acc || point.profit < acc.profit ? point : acc), null);

    let previous: { startDate: string; endDate: string; totals: ReturnType<typeof withExpenses> } | null = null;
    if (req.query.compare === 'previous') {
      const previousEnd = shiftIsoDate(startDate, -1);
      const previousStart = shiftIsoDate(previousEnd, -(spanDays - 1));
      previous = { startDate: previousStart, endDate: previousEnd, totals: withExpenses(summariseProfit(loadProfitItems(previousStart, previousEnd, categoryId)), previousStart, previousEnd) };
    }

    res.json({
      profit: {
        startDate,
        endDate,
        groupBy,
        totals,
        previous,
        series,
        hourly: spanDays === 1 ? hourlySeries(rows, timeZone, startTime) : null,
        staff: rankByOrderOwner(rows, 'user_id', 'staff_name'),
        customers: rankByOrderOwner(rows, 'customer_id', 'customer_name'),
        bestPeriod: best,
        worstPeriod: worst,
        products: [...products.values()]
          .map((entry) => {
            const profit = entry.netSales - entry.cost;
            return {
              productId: entry.productId,
              name: entry.name,
              quantity: roundMoney(entry.quantity),
              netSales: roundMoney(entry.netSales),
              cost: roundMoney(entry.cost),
              profit: roundMoney(profit),
              marginPct: entry.netSales > 0 ? Math.round((profit / entry.netSales) * 1000) / 10 : null,
              missingCost: entry.missingCost,
            };
          })
          .sort((left, right) => right.profit - left.profit),
      },
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/topProducts', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const today = reportToday();
    const startDate = reportDate(req.query.start_date, today);
    const endDate = reportDate(req.query.end_date, today);
    if (startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 10;
    const windowStart = reportDayBounds(startDate)[0];
    const windowEnd = reportDayBounds(endDate)[1];

    const topProducts = db.prepare(`
      SELECT oi.product_id, oi.product_name,
        SUM(oi.quantity) as total_quantity,
        SUM(oi.subtotal) as total_revenue,
        COUNT(DISTINCT oi.order_id) as order_count
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      WHERE o.created_at >= ? AND o.created_at < ?
      GROUP BY oi.product_id
      ORDER BY total_quantity DESC
      LIMIT ?
    `).all(windowStart, windowEnd, limit);

    res.json({ topProducts });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/topCategories', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const today = reportToday();
    const startDate = reportDate(req.query.start_date, today);
    const endDate = reportDate(req.query.end_date, today);
    if (startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 10;
    const windowStart = reportDayBounds(startDate)[0];
    const windowEnd = reportDayBounds(endDate)[1];

    const topCategories = db.prepare(`
      SELECT c.id as category_id, COALESCE(c.name, 'Uncategorized') as name,
        COALESCE(SUM(oi.quantity), 0) as quantity,
        COALESCE(SUM(oi.subtotal), 0) as revenue
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      JOIN products p ON p.id = oi.product_id
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE o.created_at >= ? AND o.created_at < ? AND oi.status != 'cancelled'
      GROUP BY c.id
      ORDER BY revenue DESC
      LIMIT ?
    `).all(windowStart, windowEnd, limit);

    res.json({ topCategories });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/recentOrders', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 20;
    const date = req.query.date === undefined ? undefined : reportDate(req.query.date, '');
    const startDate = req.query.start_date === undefined ? undefined : reportDate(req.query.start_date, '');
    const endDate = req.query.end_date === undefined ? undefined : reportDate(req.query.end_date, '');
    if (req.query.date !== undefined && !date) {
      return res.status(400).json({ error: 'date must use YYYY-MM-DD format' });
    }
    if ((req.query.start_date !== undefined && !startDate) || (req.query.end_date !== undefined && !endDate)) {
      return res.status(400).json({ error: 'start_date and end_date must use YYYY-MM-DD format' });
    }
    if (date && (startDate || endDate)) {
      return res.status(400).json({ error: 'date cannot be combined with start_date or end_date' });
    }
    if (startDate && endDate && startDate > endDate) {
      return res.status(400).json({ error: 'start_date must be on or before end_date' });
    }

    // Without a date, "most recent overall" (dashboard live view). With one,
    // scoped to that day — lets the dashboard show a past day's orders
    // instead of always the latest regardless of which date is selected.
    // #208: range filter hits idx_orders_created_at instead of full scan.
    const params: any[] = [];
    let where = '';
    if (date) {
      const [s, e] = reportDayBounds(date);
      where = 'WHERE o.created_at >= ? AND o.created_at < ?';
      params.push(s, e);
    } else if (startDate || endDate) {
      const effectiveStart = startDate || endDate!;
      const effectiveEnd = endDate || startDate!;
      const [s] = reportDayBounds(effectiveStart);
      const [, e] = reportDayBounds(effectiveEnd);
      where = 'WHERE o.created_at >= ? AND o.created_at < ?';
      params.push(s, e);
    }

    const recentOrders = db.prepare(`
      SELECT o.*, t.number as table_name, c.name as customer_name
      FROM orders o
      LEFT JOIN tables t ON o.table_id = t.id
      LEFT JOIN customers c ON o.customer_id = c.id
      ${where}
      ORDER BY o.created_at DESC
      LIMIT ?
    `).all(...params, limit);

    // #208: batch all items in one IN() query instead of per-order N+1.
    const orderIds = recentOrders.map((o: any) => o.id);
    const itemsByOrder = new Map<number, any[]>();
    if (orderIds.length > 0) {
      const placeholders = orderIds.map(() => '?').join(',');
      const items = db.prepare(`SELECT * FROM order_items WHERE order_id IN (${placeholders}) ORDER BY order_id, id`).all(...orderIds);
      for (const item of items as any[]) {
        const list = itemsByOrder.get(item.order_id) || [];
        list.push(item);
        itemsByOrder.set(item.order_id, list);
      }
    }
    const ordersWithItems = recentOrders.map((order: any) => ({
      ...order,
      items: itemsByOrder.get(order.id) || [],
    }));

    res.json({ recentOrders: ordersWithItems });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/tables', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const [start, end] = reportDayBounds(reportToday());

    const tableStats = db.prepare(`
      SELECT t.*,
        COUNT(DISTINCT o.id) as total_orders,
        COALESCE(SUM(o.total), 0) as total_revenue,
        MAX(o.created_at) as last_order_at
      FROM tables t
      LEFT JOIN orders o ON t.id = o.table_id
        AND o.created_at >= ? AND o.created_at < ?
      GROUP BY t.id
    `).all(start, end);

    const tableUtilization = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'occupied' THEN 1 ELSE 0 END) as occupied,
        SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) as available,
        SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END) as reserved,
        SUM(CASE WHEN status = 'cleaning' THEN 1 ELSE 0 END) as cleaning,
        COUNT(*) as total
      FROM tables
    `).get();

    res.json({
      tableStats,
      tableUtilization
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

// ── GET /insights — dashboard metrics beyond today's snapshot ──────────────
// AOV, top staff, top categories, busiest/idlest hour & day-of-week, and
// average kitchen prep time, aggregated over a trailing window (default 30
// days) so hour/day patterns reflect a consistent trend rather than one day.
router.get('/insights', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    const days = Math.min(Math.max(parseInt(req.query.days as string) || 30, 1), 365);
    // #208: "N days back" in the tenant's local calendar, with a UTC range
    // so the window filters on the index. The same timezone drives the
    // hour/day-of-week bucketing below.
    const timeZone = tenantTimezone();
    const today = reportToday();
    const startDateValue = new Date(`${today}T00:00:00Z`);
    startDateValue.setUTCDate(startDateValue.getUTCDate() - days);
    const startDate = startDateValue.toISOString().slice(0, 10);
    const [windowStart] = reportDayBounds(startDate);

    // AOV — same revenue basis ("paid bills") as the existing daily-stats tile.
    const revenue = db.prepare(`
      SELECT COUNT(*) as billCount,
        COALESCE(SUM(paid_amount), 0)
        - COALESCE((SELECT SUM(CAST(amount_cents AS REAL)) / ? FROM refunds WHERE created_at >= ?), 0) as total
      FROM bills
      WHERE paid_at >= ?
    `).get(minorFactor, windowStart, windowStart) as { billCount: number; total: number };
    const aov = revenue.billCount > 0 ? revenue.total / revenue.billCount : 0;

    // Kitchen velocity — substitutes for "best cook", which isn't derivable:
    // order_items has no per-chef attribution (marking an item ready doesn't
    // record who did it), so there's no data to rank individual cooks by.
    // Average prep time is the closest real signal for kitchen performance.
    const prepTime = db.prepare(`
      SELECT AVG((julianday(ready_at) - julianday(cooking_started_at)) * 24 * 60) as avgMinutes,
        COUNT(*) as sampleSize
      FROM orders
      WHERE cooking_started_at IS NOT NULL AND ready_at IS NOT NULL
        AND created_at >= ? AND status != 'cancelled'
    `).get(windowStart) as { avgMinutes: number | null; sampleSize: number };

    // Top staff by revenue — covers whoever creates orders (owner/manager/
    // cashier/server, per POST /orders' own role gate), i.e. "best cashier".
    const topStaff = db.prepare(`
      SELECT u.id as user_id, u.name, u.role,
        COALESCE(SUM(o.total), 0) as revenue,
        COUNT(o.id) as orderCount
      FROM orders o
      JOIN users u ON u.id = o.user_id
      WHERE o.created_at >= ? AND o.status != 'cancelled'
      GROUP BY u.id
      ORDER BY revenue DESC
      LIMIT 5
    `).all(windowStart);

    // Top categories by revenue.
    const topCategories = db.prepare(`
      SELECT c.id as category_id, COALESCE(c.name, 'Uncategorized') as name,
        COALESCE(SUM(oi.quantity), 0) as quantity,
        COALESCE(SUM(oi.subtotal), 0) as revenue
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      JOIN products p ON p.id = oi.product_id
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE o.created_at >= ? AND oi.status != 'cancelled'
      GROUP BY c.id
      ORDER BY revenue DESC
      LIMIT 5
    `).all(windowStart);

    // Busiest/idlest hour & day-of-week, bucketed in the tenant's local timezone.
    const orderTimestamps = (db.prepare(
      `SELECT created_at FROM orders WHERE created_at >= ? AND status != 'cancelled'`
    ).all(windowStart) as { created_at: string }[]).map((r) => r.created_at);

    const { hourCounts, dayCounts } = bucketByLocalHourAndWeekday(orderTimestamps, timeZone, tenantStartTime());

    // Hours with zero orders are excluded from busiest/idlest — almost
    // certainly "closed overnight" rather than a meaningful idle signal,
    // and would otherwise trivially always "win" idlest hour.
    const busiestHour = pickExtreme(hourCounts, 'max', (c) => c > 0);
    const idlestHour = pickExtreme(hourCounts, 'min', (c) => c > 0);

    // Day-of-week zero counts ARE kept — "closed Mondays" is a real,
    // useful signal, unlike an overnight hour with no foot traffic.
    const busiestDay = pickExtreme(dayCounts, 'max', () => true);
    const idlestDay = pickExtreme(dayCounts, 'min', () => true);

    res.json({
      windowDays: days,
      aov,
      ordersAnalyzed: orderTimestamps.length,
      avgPrepTimeMinutes: prepTime.sampleSize > 0 && prepTime.avgMinutes !== null ? Math.round(prepTime.avgMinutes) : null,
      topStaff,
      topCategories,
      busiestHour: busiestHour ? { hour: busiestHour.index, orderCount: busiestHour.count } : null,
      idlestHour: idlestHour ? { hour: idlestHour.index, orderCount: idlestHour.count } : null,
      busiestDayOfWeek: busiestDay ? { dayIndex: busiestDay.index, orderCount: busiestDay.count } : null,
      idlestDayOfWeek: idlestDay ? { dayIndex: idlestDay.index, orderCount: idlestDay.count } : null,
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

// ── GET /x-report — live day report (cierre de caja, issue #649) ──────
// Reuses the snapshot pipeline from `cash-closures.ts` so the X read and
// the stored Z snapshot never drift apart. Same role gate as the other
// owner/manager reports. Refund attribution matches financial-summary
// (paid_at) for display totals; the cash-only expected figure includes active
// movements and uses refunds by `refunds.created_at` for drawer reality. The
// opening float is reported separately and intentionally excluded from X's
// expected figure.
//
// UNIT CONVENTIONS for the X envelope (do not rename fields):
//   * grossCollected, refunded, netCollected, paymentMethods[].total,
//     staffSales[].revenue, taxComponents are DISPLAY MAJOR UNITS
//     (minorFactor-divided, matching financial-summary / tax-components).
//   * expectedCashCents is INTEGER CENTS (drawer math; the consuming
//     client must convert the counted input to cents before subtracting).
//
// X vs Z expected (deliberate gap, not a bug):
//   X's expectedCashCents excludes the opening float, which is reported
//   separately. Same-day X and Z expected values therefore differ by exactly
//   opening_float_cents. Consumers must not compare them directly; X is the
//   live drawer expectation, Z is the point-in-time snapshot that bakes in the
//   float.
router.get('/x-report', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const today = reportToday();
    const date = reportDate(req.query.date, today);
    const db = getDatabase();
    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    const [periodStart, periodEnd] = reportDayBounds(date);

    const aggregates = computeDayAggregates(db, date);

    const closedRow = db.prepare(
      `SELECT z_number FROM cash_closures WHERE business_date = ? AND scope = 'day' LIMIT 1`
    ).get(date) as { z_number: number } | undefined;

    // F3: most recent prior closed day for this business date, used by the
    // modal to prefill the opening float (server-side one-shot query; the
    // frontend no longer walks back day-by-day).
    const priorRow = db.prepare(
      `SELECT business_date, counted_cash_cents FROM cash_closures
         WHERE business_date < ? AND scope = 'day'
         ORDER BY business_date DESC LIMIT 1`
    ).get(date) as { business_date: string; counted_cash_cents: number } | undefined;

    res.json({
      xReport: {
        businessDate: date,
        periodStart,
        periodEnd,
        grossCollected: aggregates.grossCollectedCents / minorFactor,
        refunded: aggregates.refundedCents / minorFactor,
        netCollected: aggregates.netCollectedCents / minorFactor,
        billCount: aggregates.billCount,
        refundCount: aggregates.refundCount,
        paymentMethods: aggregates.paymentMethods.map((row) => ({
          method: row.method,
          count: row.count,
          total: row.total_cents / minorFactor,
        })),
        staffSales: aggregates.staffSales.map((row) => ({
          user_id: row.user_id,
          name: row.name,
          role: row.role,
          revenue: row.revenue_cents / minorFactor,
          orderCount: row.orderCount,
        })),
        taxComponents: aggregates.taxComponents,
        openingFloatCents: aggregates.cashMovements.find((movement) => movement.movement_type === 'opening_float')?.amount_cents ?? null,
        payInCents: aggregates.payInCents,
        payOutCents: aggregates.payOutCents,
        safeDropCents: aggregates.safeDropCents,
        cashMovements: aggregates.cashMovements,
        expectedCashCents: aggregates.cashSalesCents
          + aggregates.payInCents
          - aggregates.payOutCents
          - aggregates.safeDropCents
          - aggregates.cashRefundsByCreatedAtCents,
        // F3: server-resolved prior close; null fields when no prior close
        // exists. The frontend only shows the "no prior close" hint when
        // this is genuinely null (never on transport error).
        priorClosedCashCents: priorRow?.counted_cash_cents ?? null,
        priorBusinessDate: priorRow?.business_date ?? null,
        alreadyClosed: !!closedRow,
        zNumber: closedRow?.z_number,
      },
    });
  } catch (error: any) {
    console.error('[API] Internal error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

// ── GET /z-report — stored day-close snapshot (cierre de caja, issue #649) ──────
// Reads the immutable `cash_closures` row for the requested business date.
// 404 with `{ alreadyClosed: false }` when no day-close row exists yet.
// Same role gate as /x-report.
router.get('/z-report', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const today = reportToday();
    const date = reportDate(req.query.date, today);
    const db = getDatabase();
    const row = db.prepare(
      `SELECT * FROM cash_closures WHERE business_date = ? AND scope = 'day' LIMIT 1`
    ).get(date) as any;
    if (!row) {
      return res.status(404).json({ error: 'Day not closed', alreadyClosed: false, businessDate: date });
    }
    // F6: resolve the operator's display name (id -> name) for the response.
    // Falls back to the raw id when the user row is missing.
    const userRow = db.prepare(`SELECT name FROM users WHERE id = ?`).get(row.closed_by) as { name: string } | undefined;
    res.json({
      zReport: {
        id: row.id,
        scope: row.scope,
        business_date: row.business_date,
        period_start: row.period_start,
        period_end: row.period_end,
        opening_float_cents: row.opening_float_cents,
        expected_cash_cents: row.expected_cash_cents,
        counted_cash_cents: row.counted_cash_cents,
        variance_cents: row.variance_cents,
        pay_in_cents: row.pay_in_cents,
        pay_out_cents: row.pay_out_cents,
        safe_drop_cents: row.safe_drop_cents,
        gross_collected_cents: row.gross_collected_cents,
        refunded_cents: row.refunded_cents,
        net_collected_cents: row.net_collected_cents,
        bill_count: row.bill_count,
        refund_count: row.refund_count,
        payment_methods: JSON.parse(row.payment_methods_json || '[]'),
        staff_sales: JSON.parse(row.staff_sales_json || '[]'),
        tax_components: JSON.parse(row.tax_components_json || '[]'),
        cash_movements: JSON.parse(row.cash_movements_json || '[]'),
        z_number: row.z_number,
        closed_by: row.closed_by,
        closed_by_name: userRow?.name ?? row.closed_by,
        notes: row.notes,
        created_at: row.created_at,
      },
    });
  } catch (error: any) {
    console.error('[API] Internal error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.get('/x-report/export', requirePermission('reports.view'), async (req: Request, res: Response) => {
  try {
    const date = reportDate(req.query.date, reportToday());
    const format = req.query.format === 'csv' ? 'csv' : req.query.format === 'xlsx' ? 'xlsx' : null;
    if (!format) return res.status(400).json({ error: 'format must be xlsx or csv' });

    const db = getDatabase();
    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    const [periodStart, periodEnd] = reportDayBounds(date);
    const aggregates = computeDayAggregates(db, date);
    const report: XReportExport = {
      businessDate: date,
      periodStart,
      periodEnd,
      grossSales: aggregates.grossCollectedCents / minorFactor,
      refunds: aggregates.refundedCents / minorFactor,
      netCollections: aggregates.netCollectedCents / minorFactor,
      billCount: aggregates.billCount,
      expectedCash: expectedCashFromAggregates(aggregates) / minorFactor,
      openingFloat: aggregates.openingFloatCents / minorFactor,
      payIn: aggregates.payInCents / minorFactor,
      payOut: aggregates.payOutCents / minorFactor,
      safeDrops: aggregates.safeDropCents / minorFactor,
      paymentMethods: aggregates.paymentMethods.map((row) => ({
        method: row.method,
        count: row.count,
        total: row.total_cents / minorFactor,
      })),
      staffSales: aggregates.staffSales.map((row) => ({
        name: row.name,
        role: row.role,
        orderCount: row.orderCount,
        revenue: row.revenue_cents / minorFactor,
      })),
    };
    const filename = `x-report-${date}.${format}`;
    if (format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(await serializeXReportXlsx(report));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(serializeXReportCsv(report));
  } catch (error: unknown) {
    console.error('[API] X report export error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/z-report/export', requirePermission('reports.view'), async (req: Request, res: Response) => {
  try {
    const date = reportDate(req.query.date, reportToday());
    const format = req.query.format === 'csv' ? 'csv' : req.query.format === 'xlsx' ? 'xlsx' : null;
    if (!format) return res.status(400).json({ error: 'format must be xlsx or csv' });

    const db = getDatabase();
    const row = db.prepare(
      `SELECT * FROM cash_closures WHERE business_date = ? AND scope = 'day' LIMIT 1`
    ).get(date) as any;
    if (!row) return res.status(404).json({ error: 'Day not closed' });

    const minorFactor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
    const userRow = db.prepare('SELECT name FROM users WHERE id = ?').get(row.closed_by) as { name: string } | undefined;
    const report: ZReportExport = {
      businessDate: row.business_date,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      grossSales: row.gross_collected_cents / minorFactor,
      refunds: row.refunded_cents / minorFactor,
      netCollections: row.net_collected_cents / minorFactor,
      billCount: row.bill_count,
      expectedCash: row.expected_cash_cents / minorFactor,
      openingFloat: row.opening_float_cents / minorFactor,
      payIn: row.pay_in_cents / minorFactor,
      payOut: row.pay_out_cents / minorFactor,
      safeDrops: row.safe_drop_cents / minorFactor,
      paymentMethods: JSON.parse(row.payment_methods_json || '[]').map((payment: any) => ({
        method: payment.method,
        count: payment.count,
        total: payment.total_cents / minorFactor,
      })),
      staffSales: JSON.parse(row.staff_sales_json || '[]').map((staff: any) => ({
        name: staff.name,
        role: staff.role,
        orderCount: staff.orderCount,
        revenue: staff.revenue_cents / minorFactor,
      })),
      zNumber: row.z_number,
      closedAt: row.created_at,
      closedBy: userRow?.name ?? row.closed_by,
      notes: row.notes,
      countedCash: row.counted_cash_cents / minorFactor,
      cashVariance: row.variance_cents / minorFactor,
    };
    const filename = `z-report-Z${row.z_number}-${date}.${format}`;
    if (format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(await serializeZReportXlsx(report));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(serializeZReportCsv(report));
  } catch (error: unknown) {
    console.error('[API] Z report export error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post(
  '/cash-closes/:id/whatsapp',
  requirePermission('reports.view'),
  requirePermission('whatsapp.use'),
  async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid cash close id' });
    }

    const { phone_e164: phoneE164, body } = req.body ?? {};
    if (typeof phoneE164 !== 'string' || !phoneE164) {
      return res.status(400).json({ error: 'phone_e164 required', reason: 'phone_required' });
    }
    const parsedPhone = parsePhoneE164(phoneE164, getSettingValue('country') || '');
    if (!parsedPhone) {
      return res.status(400).json({ error: 'Valid phone_e164 required', reason: 'invalid_phone' });
    }
    if (typeof body !== 'string' || !body.trim() || body.length > 4096) {
      return res.status(400).json({ error: 'body must be a non-empty string of at most 4096 characters', reason: 'invalid_body' });
    }

    const db = getDatabase();
    const close = db.prepare(
      "SELECT id FROM cash_closures WHERE id = ? AND scope = 'day'"
    ).get(id);
    if (!close) return res.status(404).json({ error: 'Cash close not found' });

    const userId = (req as Request & { user?: { userId?: string } }).user?.userId ?? null;
    const result = await trackHttpRequestWork(req, whatsapp.sendMessage({
      phoneE164: parsedPhone.e164,
      body,
      billId: null,
      customerId: null,
      kind: 'z_report',
      userId,
      signal: getHttpRequestSignal(req),
    }));
    if (!result.ok) {
      if (result.reason === 'not_connected') {
        return res.json({ fallback: true, reason: 'not_connected' });
      }
      const status = result.reason === 'cooldown' || result.reason === 'rate_limited' ? 429 : 400;
      return res.status(status).json({ error: result.error, reason: result.reason });
    }
    return res.json({ success: true, messageId: result.messageId });
  },
);

// Owner-only daily sales export (xlsx workbook or summary/items CSV pair).
// Accounting lives in buildDailySalesExportDataset; serializers only encode.
router.get('/daily-sales/export', requirePermission('reports.daily-sales.export'), async (req: Request, res: Response) => {
  try {
    const date = reportDate(req.query.date, reportToday());
    const format = req.query.format === 'csv' ? 'csv' : req.query.format === 'xlsx' ? 'xlsx' : null;
    if (!format) {
      return res.status(400).json({ error: 'format must be xlsx or csv' });
    }
    const part = req.query.part === 'summary' || req.query.part === 'items' ? req.query.part : undefined;
    if (format === 'csv' && !part) {
      return res.status(400).json({ error: 'CSV export requires part=summary or part=items' });
    }

    const dataset = buildDailySalesExportDataset(date);
    const filename = dailySalesExportFilename(date, format, part);

    if (format === 'xlsx') {
      const buffer = await serializeDailySalesExportXlsx(dataset, {
        fractionDigits: getCurrencyFractionDigits(dataset.summary.currency),
      });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(buffer);
    }

    const csv = serializeDailySalesExportCsv(dataset, part!);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(csv);
  } catch (error: unknown) {
    const statusCode = typeof error === 'object' && error !== null
      ? (error as { statusCode?: number }).statusCode
      : undefined;
    const message = error instanceof Error ? error.message : 'Internal server error';
    if (statusCode === 409) {
      return res.status(409).json({ error: message });
    }
    console.error('[API] Daily sales export error:', error);
    res.status(statusCode || 500).json({ error: statusCode ? message : 'Internal server error' });
  }
});

export const reportRoutes = router;
