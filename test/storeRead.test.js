"use strict";

// core/storeRead.js: reading what the game store holds on disk, read-only.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const store = require("../core/storeRead");

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gridcheck-store-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "gamestore.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE skillPlans (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE items_rows (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE VIEW items AS SELECT key, json FROM items_rows;
    CREATE TABLE _persistence_outbox (operation_id INTEGER PRIMARY KEY, table_name TEXT, state TEXT);
  `);
  const insert = db.prepare("INSERT INTO skillPlans (key, json) VALUES (?, ?)");
  insert.run("140000005", JSON.stringify({ plan: "alpha", entries: [{ typeID: 3300 }] }));
  insert.run("140000006", JSON.stringify({ plan: "beta" }));
  db.prepare("INSERT INTO items_rows (key, json) VALUES (?, ?)")
    .run(`ledger${store.ROW_KEY_SEP}grant-1`, JSON.stringify({ quantity: 5 }));
  db.prepare("INSERT INTO _persistence_outbox (table_name, state) VALUES (?, ?)").run("items", "applied");
  db.close();
  return file;
}

test("a row is read from disk, whole or at a path, from a table or a typed view", (t) => {
  const file = makeStore(t);
  assert.deepEqual(store.readRow(file, "skillPlans", "140000005").value, { plan: "alpha", entries: [{ typeID: 3300 }] });
  assert.equal(store.readRow(file, "skillPlans", "140000005", "entries.0.typeID").value, 3300);
  assert.equal(store.readRow(file, "skillPlans", "140000099").found, false);
  // "group/id" names a grouped row.
  assert.deepEqual(store.readRow(file, "items", "ledger/grant-1").value, { quantity: 5 });
  assert.throws(() => store.readRow(file, "nope", "1"), /no table nope/);
  assert.throws(() => store.readRow(file, "x; DROP TABLE skillPlans", "1"), /no table|not a table name/);
});

test("keys are listed by prefix, grouped keys shown with a slash", (t) => {
  const file = makeStore(t);
  assert.deepEqual(store.listKeys(file, "skillPlans", { prefix: "1400000" }), {
    table: "skillPlans", total: 2, keys: ["140000005", "140000006"],
  });
  assert.deepEqual(store.listKeys(file, "items").keys, ["ledger/grant-1"]);
});

test("the journal's unretired entries are counted by table and state", (t) => {
  const file = makeStore(t);
  assert.deepEqual(store.readOutbox(file), { pending: 1, tables: { items: { applied: 1 } } });
});

test("waiting for a value returns once it is on disk, or reports the last value at the timeout", async (t) => {
  const file = makeStore(t);
  const met = await store.waitForRow(file, "skillPlans", "140000006", { dotted: "plan", equals: "beta", timeoutMs: 500 });
  assert.equal(met.met, true);
  setTimeout(() => {
    const db = new DatabaseSync(file);
    db.prepare("UPDATE skillPlans SET json = ? WHERE key = ?").run(JSON.stringify({ plan: "gamma" }), "140000006");
    db.close();
  }, 150);
  const later = await store.waitForRow(file, "skillPlans", "140000006", { dotted: "plan", equals: "gamma", timeoutMs: 3000 });
  assert.equal(later.met, true);
  assert.ok(later.waitedMs >= 100, String(later.waitedMs));
  const changed = await store.waitForRow(file, "skillPlans", "140000006", { dotted: "plan", notEquals: "beta", timeoutMs: 500 });
  assert.deepEqual({ met: changed.met, value: changed.value }, { met: true, value: "gamma" });
  const missed = await store.waitForRow(file, "skillPlans", "140000006", { dotted: "plan", equals: "delta", timeoutMs: 200 });
  assert.deepEqual({ met: missed.met, value: missed.value }, { met: false, value: "gamma" });
});
