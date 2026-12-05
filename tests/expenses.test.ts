/**
 * Expenses API and its effect on net profit.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/expenses.test.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-expenses-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-expenses';

const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initDatabase, getDatabase, closeDatabase, now } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { reportRoutes } = require('../main/routes/reports');
const { expenseRoutes } = require('../main/routes/expenses');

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

  const app = express();
  app.use(express.json());
  app.use((req: any, res: any, next: any) => {
    req.user = jwt.verify(req.headers.authorization.split(" ")[1], getJWTSecret());
    next();
  });
  app.use("/api/reports", reportRoutes);
  app.use("/api/expenses", expenseRoutes);
  const sign = (userId: string, role: string) => jwt.sign({ userId, email: `${userId}@test.local`, role }, getJWTSecret(), { expiresIn: "1h" });
  const owner = `Bearer ${sign(ownerId, "owner")}`;
  const waiter = `Bearer ${sign(waiterId, "server")}`;
  const day = utcDate(0);
  const add = (body: object, auth = owner) => request(app).post("/api/expenses").set("Authorization", auth).send({ expense_date: day, category: "Rent", amount: 12.5, ...body });
  const list = () => request(app).get(`/api/expenses?start_date=${day}&end_date=${day}`).set("Authorization", owner);
  const totals = async (extra = "") => (await request(app).get(`/api/reports/profit?start_date=${day}&end_date=${day}${extra}`).set("Authorization", owner)).body.profit.totals;

  try {
    assertEqualOrThrow((await add({}, waiter)).status, 403, "a server cannot record expenses");
    for (const bad of [{ amount: 0 }, { amount: "x" }, { category: " " }, { expense_date: "2026-02-31" }]) {
      assertEqualOrThrow((await add(bad)).status, 400, `rejects ${JSON.stringify(bad)}`);
    }
    const created = await add({});
    assertEqualOrThrow(created.status, 201, "owner records an expense");
    assertEqualOrThrow((await totals()).expenses, 12.5, "expense is counted on its day");
    assertEqualOrThrow((await totals()).netProfit, -12.5, "net profit subtracts expenses");
    assertEqualOrThrow((await totals("&category_id=cat-x")).netProfit, null, "a category filter shows no net profit");

    const url = `/api/expenses/${created.body.id}`;
    await request(app).put(url).set("Authorization", owner).send({ expense_date: day, category: "Gas", amount: 20 });
    assertEqualOrThrow((await list()).body.expenses[0].category, "Gas", "expense can be edited");
    assertEqualOrThrow((await totals()).expenses, 20, "edited amount is used");
    assertEqualOrThrow((await request(app).delete(url).set("Authorization", owner)).status, 200, "expense can be deleted");
    assertEqualOrThrow((await totals()).expenses, 0, "deleted expenses are ignored");
    assertEqualOrThrow((await request(app).delete(url).set("Authorization", owner)).status, 404, "cannot delete twice");

    const movement = Number(db.prepare(`INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, reason, created_by, created_at) VALUES (?, "pay_out", 700, "ice", ?, ?)`.replace(/"/g, String.fromCharCode(39))).run(day, ownerId, now()).lastInsertRowid);
    assertEqualOrThrow((await list()).body.payouts.length, 1, "register pay-outs are offered");
    assertEqualOrThrow((await add({ amount: 7, cash_movement_id: movement })).status, 201, "pay-out recorded as expense");
    assertEqualOrThrow((await add({ amount: 7, cash_movement_id: movement })).status, 409, "a pay-out is counted once");
    assertEqualOrThrow((await list()).body.payouts.length, 0, "recorded pay-out is no longer offered");
    db.prepare("UPDATE cash_drawer_movements SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?").run(now(), ownerId, "mistake", movement);
    assertEqualOrThrow((await totals()).expenses, 0, "a voided pay-out stops counting");

    console.log("expenses: all checks passed");
  } finally {
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
