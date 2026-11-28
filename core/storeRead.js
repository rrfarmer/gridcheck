"use strict";

// What the tree's game store holds on disk, read while the server runs.
//
// EveJS keeps every table, plain or typed, readable as (key, json) rows, and saves them in one
// group per save slot on its persistence worker. Reading gamestore.sqlite read-only shows what a
// crash would leave: what the server has saved, not what it holds in memory. The file is opened
// read-only and closed after each read, so the server's writes are never blocked for long.

const fs = require("node:fs");

const ROW_KEY_SEP = "\u001f";

function openStore(file) {
  if (!fs.existsSync(file)) throw new Error(`no game store at ${file}`);
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(file, { readOnly: true });
}

function withStore(file, read) {
  const db = openStore(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return read(db);
  } finally {
    db.close();
  }
}

function quoteName(name) {
  const text = String(name || "");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) throw new Error(`not a table name: ${JSON.stringify(text)}`);
  return `"${text}"`;
}

function hasTable(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('table', 'view') AND name = ?").get(table));
}

function requireTable(db, table) {
  if (!hasTable(db, table)) throw new Error(`the game store has no table ${table}`);
}

// A row key as typed: "group/id" stands for the store's group separator.
function rowKey(key) {
  return String(key).replace("/", ROW_KEY_SEP);
}

function shownKey(key) {
  return String(key).split(ROW_KEY_SEP).join("/");
}

// The value at a dotted path ("a.b.0") inside a row's JSON, or undefined.
function atPath(value, dotted) {
  if (!dotted) return value;
  let current = value;
  for (const part of String(dotted).split(".")) {
    if (current === null || typeof current !== "object" || !(part in current)) return undefined;
    current = current[part];
  }
  return current;
}

// One row: { table, key, found, value }.
function readRow(file, table, key, dotted = null) {
  return withStore(file, (db) => {
    requireTable(db, table);
    const row = db.prepare(`SELECT json FROM ${quoteName(table)} WHERE key = ?`).get(rowKey(key));
    if (!row) return { table, key, found: false, value: undefined };
    return { table, key, found: true, value: atPath(JSON.parse(row.json), dotted) };
  });
}

// Row keys, optionally starting with a prefix: { table, keys, total }.
function listKeys(file, table, { prefix = "", limit = 50 } = {}) {
  return withStore(file, (db) => {
    requireTable(db, table);
    const keys = db.prepare(`SELECT key FROM ${quoteName(table)}`).all()
      .map((row) => shownKey(row.key))
      .filter((key) => key.startsWith(prefix))
      .sort();
    return { table, total: keys.length, keys: keys.slice(0, Math.max(0, limit)) };
  });
}

// Journal entries the persistence worker has not retired yet: a crash replays these at start.
function readOutbox(file) {
  return withStore(file, (db) => {
    if (!hasTable(db, "_persistence_outbox")) return { pending: 0, tables: {} };
    const rows = db.prepare("SELECT table_name, state FROM _persistence_outbox").all();
    const tables = {};
    for (const row of rows) {
      const entry = tables[row.table_name] || (tables[row.table_name] = {});
      entry[row.state] = (entry[row.state] || 0) + 1;
    }
    return { pending: rows.length, tables };
  });
}

function sameValue(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

// Polls the file until the row (or the value at a path) equals `equals`, or until it exists when
// `equals` is undefined. Resolves { met, waitedMs, value }.
// `notEquals` waits instead until the value is on disk and differs from it.
async function waitForRow(file, table, key, { dotted = null, equals, notEquals, timeoutMs = 10_000, everyMs = 100 } = {}) {
  const startedAt = Date.now();
  let last;
  for (;;) {
    last = readRow(file, table, key, dotted);
    const present = last.found && last.value !== undefined;
    const met = equals !== undefined ? sameValue(last.value, equals)
      : notEquals !== undefined ? present && !sameValue(last.value, notEquals) : present;
    if (met) return { met: true, waitedMs: Date.now() - startedAt, value: last.value };
    if (Date.now() - startedAt >= timeoutMs) return { met: false, waitedMs: Date.now() - startedAt, value: last.value };
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

module.exports = { ROW_KEY_SEP, atPath, listKeys, readOutbox, readRow, rowKey, shownKey, waitForRow };
