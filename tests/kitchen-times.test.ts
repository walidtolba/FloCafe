/**
 * Kitchen item updates record the order's cooking and ready times.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/kitchen-times.test.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-kitchen-times-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-kitchen-times';

const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');
const bcrypt = require('bcryptjs');
const { initDatabase, getDatabase, closeDatabase, now } = require('../main/db');
const { stampKitchenTimes } = require('../main/services/kds');

function isNativeAbiMismatch(error: any): boolean {
  return error?.code === 'ERR_DLOPEN_FAILED' && String(error?.message || '').includes('NODE_MODULE_VERSION');
}

function utcDate(offsetDays: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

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
  db.prepare(`UPDATE settings SET value = 'UTC' WHERE key = 'timezone'`).run();
  if ((db.prepare(`SELECT COUNT(*) as c FROM settings WHERE key = 'timezone'`).get() as any).c === 0) {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('timezone', 'UTC')`).run();
  }
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('country', 'IN', ?) ON CONFLICT(key) DO UPDATE SET value='IN', updated_at=excluded.updated_at`).run(now());

  const ownerId = 'owner-profit';
  const waiterId = 'server-profit';
  for (const [id, role] of [[ownerId, 'owner'], [waiterId, 'server']]) {
    db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(id, id, `${id}@test.local`, bcrypt.hashSync('pw', 10), role, now(), now());
  }
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('cat-x', 'X', 1)`).run();
  const addProduct = (id: string, name: string, price: number, cost: number | null) =>
    db.prepare(`INSERT INTO products (id, category_id, name, price, cost, is_active, sort_order) VALUES (?, 'cat-x', ?, ?, ?, 1, 1)`).run(id, name, price, cost);
  addProduct('prod-tea', 'Tea', 20, 5);
  addProduct('prod-nocost', 'Water', 10, null);
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('cat-y', 'Y', 2)`).run();
  db.prepare(`INSERT INTO products (id, category_id, name, price, cost, is_active, sort_order) VALUES ('prod-cake', 'cat-y', 'Cake', 50, 20, 1, 1)`).run();

  try {
    const orderId = Number(db.prepare(`INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at) VALUES ('ORD-K', ?, 'takeaway', 'pending', 0, 0, ?, ?)`).run(ownerId, now(), now()).lastInsertRowid);
    const items = [1, 2].map(() => Number(db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at) VALUES (?, 'p', 'Tea', 1, 1, 1, 0, 1, 'pending', ?, ?)`).run(orderId, now(), now()).lastInsertRowid));
    const move = (id: number, status: string) => {
      db.prepare('UPDATE order_items SET status = ? WHERE id = ?').run(status, id);
      stampKitchenTimes(db, orderId, status);
      return db.prepare('SELECT cooking_started_at AS started, ready_at AS ready FROM orders WHERE id = ?').get(orderId) as any;
    };
    const first = move(items[0], 'preparing');
    assertOrThrow(first.started && !first.ready, 'the first item cooking starts the clock');
    assertOrThrow(!move(items[0], 'ready').ready, 'the order is not ready while an item is pending');
    assertOrThrow(Boolean(move(items[1], 'ready').ready), 'the last item ready stops the clock');
    assertEqualOrThrow(move(items[1], 'preparing').started, first.started, 'the start time is kept');
    console.log('kitchen-times: all checks passed');
  } finally {
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
