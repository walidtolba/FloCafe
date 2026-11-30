/**
 * clearSalesData: removes sales history after a backup while keeping the menu,
 * customers, staff, settings and stock.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/clear-sales-data.test.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-clear-sales-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');
const { initDatabase, getDatabase, closeDatabase, now, clearSalesData } = require('../main/db');

function isNativeAbiMismatch(error: any): boolean {
  return error?.code === 'ERR_DLOPEN_FAILED' && String(error?.message || '').includes('NODE_MODULE_VERSION');
}

const count = (db: any, table: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as any).c;

async function main() {
  try {
    initDatabase();
  } catch (error: any) {
    if (isNativeAbiMismatch(error)) {
      console.log('Skipping: better-sqlite3 ABI mismatch (run via Electron)');
      process.exit(77);
    }
    throw error;
  }
  const db = getDatabase();
  const ts = now();
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES ('owner-clear', 'Owner', 'owner-clear@test.local', 'x', 'owner', 1, ?, ?)`).run(ts, ts);
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('cat-clear', 'Drinks', 1)`).run();
  db.prepare(`INSERT INTO products (id, category_id, name, price, cost, track_inventory, stock_quantity, is_active, sort_order) VALUES ('prod-clear', 'cat-clear', 'Tea', 20, 5, 1, 42, 1, 1)`).run();
  const customerId = 'cust-clear';
  db.prepare(`INSERT INTO customers (id, name, phone, created_at, updated_at) VALUES (?, 'Alice', '+10000000000', ?, ?)`).run(customerId, ts, ts);
  db.prepare(`INSERT INTO tables (id, number, capacity, status, is_active, created_at, updated_at) VALUES ('t-1', '1', 4, 'occupied', 1, ?, ?)`).run(ts, ts);

  db.prepare(`INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at) VALUES ('ORD-1', 'owner-clear', 'takeaway', 'completed', 40, 40, ?, ?)`).run(ts, ts);
  const orderId = (db.prepare(`SELECT id FROM orders WHERE order_number = 'ORD-1'`).get() as any).id;
  db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at) VALUES (?, 'prod-clear', 'Tea', 20, 2, 40, 0, 40, 'served', ?, ?)`).run(orderId, ts, ts);
  db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, balance, payment_status, paid_at, created_at, updated_at) VALUES ('BILL-1', ?, 40, 40, 0, 'paid', ?, ?, ?)`).run(orderId, ts, ts, ts);
  const billId = (db.prepare(`SELECT id FROM bills WHERE bill_number = 'BILL-1'`).get() as any).id;
  db.prepare(`INSERT INTO refunds (bill_id, amount_cents, method, approved_by, created_by, created_at) VALUES (?, 500, 'cash', 'owner-clear', 'owner-clear', ?)`).run(billId, ts);
  db.prepare(`INSERT INTO loyalty_ledger (customer_id, bill_id, type, amount, created_at) VALUES (?, ?, 'credit', 5, ?)`).run(customerId, billId, ts);
  db.prepare(`INSERT INTO loyalty_ledger (customer_id, bill_id, type, amount, created_at) VALUES (?, NULL, 'credit', 7, ?)`).run(customerId, ts);
  db.prepare(`INSERT INTO sequences (name, date, current_value) VALUES ('orders', '20260101', 9)`).run();

  try {
    const result = await clearSalesData();
    assertOrThrow(fs.existsSync(result.backupPath), 'a backup file is written before clearing');
    assertEqualOrThrow(result.cleared.orders, 1, 'reports how many orders were cleared');

    for (const table of ['orders', 'order_items', 'bills', 'refunds']) {
      assertEqualOrThrow(count(db, table), 0, `${table} is emptied`);
    }
    assertEqualOrThrow((db.prepare(`SELECT COUNT(*) AS c FROM sequences WHERE name IN ('orders', 'bills')`).get() as any).c, 0, 'order and bill numbering restart');
    assertEqualOrThrow((db.prepare(`SELECT status FROM tables WHERE id = 't-1'`).get() as any).status, 'available', 'occupied tables are freed');
    assertEqualOrThrow((db.prepare(`SELECT COUNT(*) AS c FROM loyalty_ledger`).get() as any).c, 1, 'sale-linked loyalty rows go, manual adjustments stay');

    assertEqualOrThrow(count(db, 'products'), 1, 'products are kept');
    assertEqualOrThrow(count(db, 'categories'), 1, 'categories are kept');
    assertEqualOrThrow(count(db, 'customers'), 1, 'customers are kept');
    assertOrThrow(count(db, 'users') >= 1, 'staff accounts are kept');
    assertEqualOrThrow((db.prepare(`SELECT stock_quantity FROM products WHERE id = 'prod-clear'`).get() as any).stock_quantity, 42, 'stock levels are untouched');
    assertEqualOrThrow((db.prepare(`SELECT cost FROM products WHERE id = 'prod-clear'`).get() as any).cost, 5, 'product costs are kept');
    console.log('clear-sales-data: all checks passed');
  } finally {
    closeDatabase();
  }
}

main().catch((err) => {
  console.error('Test crashed:', err);
  process.exit(1);
});
