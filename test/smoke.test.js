const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");

test("backend smoke test: owner auth and product CRUD", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-pos-test-"));
  const dbPath = path.join(dir, "test.db");
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((err) => err ? reject(err) : resolve()));

  const child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), DATABASE_PATH: dbPath },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  t.after(async () => {
    if (child.exitCode == null) {
      child.kill("SIGTERM");
      await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  let health;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode != null) assert.fail("Server exited early: " + logs);
    try { health = await fetch(base + "/api/health"); if (health.ok) break; }
    catch (_) { /* server is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(health && health.ok, "server should start and answer health checks: " + logs);

  const unauthorized = await fetch(base + "/api/products", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "test-product", name: "Test", price: 1, stock: 1 })
  });
  assert.equal(unauthorized.status, 401, "product writes require owner login");
  const privateList = await fetch(base + "/api/products");
  assert.equal(privateList.status, 401, "product inventory reads require owner login");

  const setup = await fetch(base + "/api/auth/setup", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-owner-password-123" })
  });
  assert.equal(setup.status, 200, "localhost owner setup should work in the isolated test");
  const login = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-owner-password-123" })
  });
  assert.equal(login.status, 200, "owner login should work");
  const cookie = login.headers.get("set-cookie");
  assert.ok(cookie && cookie.includes("shop_pos_session="), "login should set an owner session cookie");

  const product = {
    id: "test-product", barcode: "TEST-001", name: "Test Product", price: 12.5, cost: 7.25, stock: 3,
    batches: [{ date: "2030-01-01", qty: 3, cost: 7.25 }],
    metadata: { categoryId: "test-category", priceHistory: [{ id: "h1", price: 12.5 }], supplierPrices: [] }
  };
  const saved = await fetch(base + "/api/products", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(product)
  });
  assert.equal(saved.status, 200, "authenticated product save should work: " + await saved.clone().text());

  const list = await fetch(base + "/api/products", { headers: { Cookie: cookie } });
  const body = await list.json();
  assert.equal(body.products.length, 1);
  assert.equal(body.products[0].price, 12.5);
  assert.equal(body.products[0].categoryId, "test-category", "product metadata should survive round-trip");
  assert.equal(body.products[0].batches[0].qty, 3);

  const removed = await fetch(base + "/api/products/test-product", {
    method: "DELETE", headers: { Cookie: cookie }
  });
  assert.equal(removed.status, 200, "authenticated product delete should work");
  const after = await (await fetch(base + "/api/products", { headers: { Cookie: cookie } })).json();
  assert.equal(after.products.length, 0);


  const saleHeaders = { "Content-Type": "application/json", Cookie: cookie };
  assert.equal((await fetch(base + "/api/sales")).status, 401, "sales reads require owner login");
  const testSale = {
    id: "test-sale-unique-1", no: 1, date: "2026-10-18T10:00:00.000Z",
    total: 25, received: 30, change: 5, method: "cash",
    lines: [{ id: "test-product", name: "Test Product", barcode: "TEST-001", price: 25, cost: 10, qty: 1 }]
  };
  const saveSale = (payload) => fetch(base + "/api/sales", {
    method: "POST", headers: saleHeaders, body: JSON.stringify(payload)
  });
  assert.equal((await saveSale(testSale)).status, 201, "new sale should save");
  const retriedSale = await saveSale(testSale);
  assert.equal(retriedSale.status, 200, "same sale should be idempotent");
  assert.equal((await retriedSale.json()).alreadyExists, true);
  assert.equal((await saveSale({ ...testSale, total: 26 })).status, 409, "same ID with changed amount must conflict");
  assert.equal((await saveSale({ ...testSale, id: "different-sale" })).status, 409, "same receipt with different ID must conflict");
  assert.equal((await saveSale({ ...testSale, id: "bad-sale", no: 2, lines: [] })).status, 400, "empty sales should be rejected");

  const assignSale = (payload) => fetch(base + "/api/sales/assigned", {
    method: "POST", headers: saleHeaders, body: JSON.stringify(payload)
  });
  const { no: unusedNo, ...unassigned } = testSale;
  const assignedA = { ...unassigned, id: "assigned-sale-a" };
  const assignedB = { ...unassigned, id: "assigned-sale-b" };
  const firstAssigned = await assignSale(assignedA);
  assert.equal(firstAssigned.status, 201, "server should assign a receipt");
  const assignedAResult = await firstAssigned.json();
  assert.equal(assignedAResult.sale.no, 2);
  const secondAssigned = await assignSale(assignedB);
  assert.equal(secondAssigned.status, 201);
  assert.equal((await secondAssigned.json()).sale.no, 3, "separate sales receive unique sequential receipts");
  const assignedRetry = await assignSale(assignedA);
  assert.equal(assignedRetry.status, 200);
  assert.equal((await assignedRetry.json()).sale.no, 2, "retry returns original receipt");
  assert.equal((await assignSale({ ...assignedA, total: 27 })).status, 409, "changed sale cannot reuse ID");
  assert.equal((await assignSale({ ...assignedA, no: 99 })).status, 400, "client cannot assign number on this endpoint");

  const listedSales = await (await fetch(base + "/api/sales", { headers: { Cookie: cookie } })).json();
  assert.equal(listedSales.sales.length, 3);
  assert.deepEqual(listedSales.sales.find(x => x.id === testSale.id), testSale);

  // End-to-end measured checkout/refund: stock stays in base grams while
  // receipts and refunds preserve the exact peso amount and selling unit.
  const measured = {
    id: "measured-flour", barcode: "FLOUR-001", name: "Measured Flour",
    price: 200, cost: 100, stock: 1000,
    batches: [{ date: "2030-01-01", qty: 1000, cost: 0.1 }],
    metadata: { measureUnit: "kg", sellingUnits: [
      { id: "half-kilo", label: "½ kg pack", basePerUnit: 500, priceCents: 9000 }
    ] }
  };
  const measuredSave = await fetch(base + "/api/products", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(measured)
  });
  assert.equal(measuredSave.status, 200, "measured product should save: " + await measuredSave.clone().text());
  const checkout = payload => fetch(base + "/api/checkout", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify(payload)
  });
  const fractionalSale = {
    id: "fractional-sale-1", method: "cash", received: 50,
    lines: [{ id: "measured-flour", qty: 250, unitId: "base" }]
  };
  const sold = await checkout(fractionalSale);
  assert.equal(sold.status, 201, "250g measured checkout should succeed: " + await sold.clone().text());
  const soldBody = await sold.json();
  assert.equal(soldBody.sale.total, 50);
  assert.equal(soldBody.sale.lines[0].lineTotalCents, 5000);
  assert.equal(soldBody.sale.lines[0].baseQty, 250);
  const soldRetry = await checkout(fractionalSale);
  assert.equal(soldRetry.status, 200, "checkout retry must be idempotent");
  const afterFractionalSale = await (await fetch(base + "/api/products", { headers: { Cookie: cookie } })).json();
  const measuredAfterSale = afterFractionalSale.products.find(p => p.id === "measured-flour");
  assert.equal(measuredAfterSale.stock, 750, "checkout deducts exact base grams");
  assert.equal(measuredAfterSale.batches[0].qty, 750, "batch stock follows base-unit deduction");

  const refund = await fetch(base + "/api/refunds/process", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ id: "fractional-refund-1", saleNo: soldBody.sale.no, restock: true,
      reason: "Customer returned 100g", lines: [{ lineIndex: 0, qty: 100 }] })
  });
  assert.equal(refund.status, 200, "partial measured refund should succeed: " + await refund.clone().text());
  const refundBody = await refund.json();
  assert.equal(refundBody.refund.amount, 20, "partial refund must be proportional to original centavos");
  assert.equal(refundBody.refund.lines[0].lineTotalCents, 2000);
  const afterRefund = await (await fetch(base + "/api/products", { headers: { Cookie: cookie } })).json();
  assert.equal(afterRefund.products.find(p => p.id === "measured-flour").stock, 850,
    "restock returns the refunded base grams");

  const alternateSale = await checkout({ id: "alternate-unit-sale-1", method: "cash", received: 90,
    lines: [{ id: "measured-flour", qty: 500, unitId: "half-kilo" }] });
  assert.equal(alternateSale.status, 201, "alternate selling unit should share measured stock: " + await alternateSale.clone().text());
  const alternateBody = await alternateSale.json();
  assert.equal(alternateBody.sale.total, 90);
  assert.equal(alternateBody.sale.lines[0].unitLabel, "½ kg pack");
  assert.equal(alternateBody.sale.lines[0].lineTotalCents, 9000);
  const afterAlternate = await (await fetch(base + "/api/products", { headers: { Cookie: cookie } })).json();
  assert.equal(afterAlternate.products.find(p => p.id === "measured-flour").stock, 350,
    "alternate-unit sale deducts 500g from the same stock pool");

  const oversell = await checkout({ id: "measured-oversell-1", method: "cash", received: 200,
    lines: [{ id: "measured-flour", qty: 1000, unitId: "base" }] });
  assert.equal(oversell.status, 409, "checkout must reject quantities above shared remaining stock");
  const invalidUnit = await checkout({ id: "measured-invalid-unit-1", method: "cash", received: 90,
    lines: [{ id: "measured-flour", qty: 500, unitId: "unknown-pack" }] });
  assert.equal(invalidUnit.status, 409, "checkout must reject unknown selling units");
  const afterRejectedSales = await (await fetch(base + "/api/products", { headers: { Cookie: cookie } })).json();
  assert.equal(afterRejectedSales.products.find(p => p.id === "measured-flour").stock, 350,
    "rejected sales must not change measured stock");

  const overRefund = await fetch(base + "/api/refunds/process", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ id: "fractional-refund-over-1", saleNo: soldBody.sale.no, restock: true,
      reason: "Invalid over-refund", lines: [{ lineIndex: 0, qty: 200 }] })
  });
  assert.equal(overRefund.status, 409, "refunds must not exceed the original measured quantity");
  const afterRejectedRefund = await (await fetch(base + "/api/products", { headers: { Cookie: cookie } })).json();
  assert.equal(afterRejectedRefund.products.find(p => p.id === "measured-flour").stock, 350,
    "rejected refund must not change stock");


  const unauthorizedExpense = await fetch(base + "/api/expenses");
  assert.equal(unauthorizedExpense.status, 401, "expense reads require owner login");
  const testExpense = { id: "expense-test-1", date: "2026-10-18", amount: 18.75, category: "Supplies", note: "Test only", spread: "once" };
  const expenseHeaders = { "Content-Type": "application/json", Cookie: cookie };
  const saveExpense = () => fetch(base + "/api/expenses", { method: "POST", headers: expenseHeaders, body: JSON.stringify(testExpense) });
  assert.equal((await saveExpense()).status, 201, "first expense save should create");
  const retryExpense = await saveExpense();
  assert.equal(retryExpense.status, 200, "retrying the same expense should not duplicate");
  assert.equal((await retryExpense.json()).alreadyExists, true);
  const changedExpense = await fetch(base + "/api/expenses", { method: "POST", headers: expenseHeaders, body: JSON.stringify({ ...testExpense, amount: 19 }) });
  assert.equal(changedExpense.status, 409, "conflicting expense ID should not overwrite");
  const listExpenses = await (await fetch(base + "/api/expenses", { headers: { Cookie: cookie } })).json();
  assert.equal(listExpenses.expenses.length, 1);
  assert.equal(listExpenses.expenses[0].amount, 18.75);
  assert.equal(listExpenses.expenses[0].category, "Supplies");
  // Full-backup migration: preserve relationships and drawer payouts, including retries.
  const backup = {
    items: [{ id: "migration-product", barcode: "MIG-01", name: "Migrated Item", price: 8, stock: 2, batches: [] }],
    sales: [{ no: 50, date: "2026-10-18T11:00:00.000Z", total: 8, received: 8, change: 0,
      method: "cash", shiftId: "migration-shift", lines: [{ id: "migration-product", name: "Migrated Item", price: 8, qty: 1 }] }],
    expenses: [{ id: "migration-expense", date: "2026-10-18", amount: 3, category: "Delivery", note: "Courier", spread: "once" }],
    shifts: [{ id: "migration-shift", cashier: "Owner", openedAt: "2026-10-18T09:00:00.000Z", float: 100,
      payouts: [{ id: "migration-payout", amount: 3, note: "Courier", time: "2026-10-18T12:00:00.000Z" }] }],
    cashiers: [],
    refunds: [{ id: "migration-refund", saleNo: 50, date: "2026-10-18T13:00:00.000Z", amount: 8, reason: "Damaged", by: "Owner" }]
  };
  const migrate = (payload) => fetch(base + "/api/migrate", { method: "POST", headers: saleHeaders, body: JSON.stringify(payload) });
  assert.equal((await migrate(backup)).status, 200, "migration should import complete backup");
  assert.equal((await migrate(backup)).status, 200, "migration retry should be idempotent");
  const migratedSales = await (await fetch(base + "/api/sales", { headers: { Cookie: cookie } })).json();
  assert.equal(migratedSales.sales.find(s => s.no === 50).id, "legacy-sale-50");
  const migratedExpenses = await (await fetch(base + "/api/expenses", { headers: { Cookie: cookie } })).json();
  assert.equal(migratedExpenses.expenses.find(e => e.id === "migration-expense").note, "Courier");
  const sqlite = require("better-sqlite3");
  const checkDb = new sqlite(dbPath, { readonly: true });
  assert.equal(checkDb.prepare("SELECT sale_id FROM refunds WHERE id='migration-refund'").get().sale_id, "legacy-sale-50");
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM cash_movements WHERE id='migration-payout'").get().n, 1);
  assert.equal(checkDb.prepare("SELECT description FROM expenses WHERE id='migration-expense'").get().description, "Courier");
  checkDb.close();
  const broken = { ...backup, refunds: [{ ...backup.refunds[0], id: "orphan-refund", saleNo: 9999 }] };
  assert.equal((await migrate(broken)).status, 400, "orphan refund must roll back migration");
  const afterRollback = new sqlite(dbPath, { readonly: true });
  assert.equal(afterRollback.prepare("SELECT COUNT(*) AS n FROM refunds WHERE id='orphan-refund'").get().n, 0);
  afterRollback.close();

  const deleteExpense = await fetch(base + "/api/expenses/expense-test-1", { method: "DELETE", headers: { Cookie: cookie } });
  assert.equal(deleteExpense.status, 200);
  const afterDelete = await (await fetch(base + "/api/expenses", { headers: { Cookie: cookie } })).json();
  assert.ok(afterDelete.expenses[0].deletedAt, "deleted expense should have tombstone");
  assert.equal((await saveExpense()).status, 409, "deleted expense must not be resurrected");
});
