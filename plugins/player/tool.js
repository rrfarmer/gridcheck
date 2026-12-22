"use strict";

// The player plugin's steps: the calls a client makes that the core has no step for, and
// read-only questions to the running server. Formats: PRIMER below.

const actions = require("../../core/actions");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const short = (value, limit = 900) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return !text ? String(text) : text.length > limit ? `${text.slice(0, limit)} ... (${text.length} chars)` : text;
};

function materialize(value, bindings) {
  if (typeof value === "string") {
    if (/^@[A-Za-z]\w*$/.test(value)) {
      const ids = bindings[value.slice(1)];
      if (!ids) throw new Error(`${value} is not bound yet`);
      return ids.map(Number);
    }
    return /^\d+$/.test(value) ? Number(value) : value;
  }
  if (Array.isArray(value)) return value.map((inner) => materialize(inner, bindings));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, materialize(inner, bindings)]));
  return value;
}

const evaluate = (expression, r, b) => new Function("r", "b", `"use strict"; return (${expression});`)(r, b);

function compiles(expression, key, ctx) {
  try {
    new Function("r", "b", `"use strict"; return (${expression});`);
  } catch (error) {
    ctx.problem(key, `not a JavaScript expression: ${error.message}`);
  }
}

function boundIDs(step, result, bindings) {
  if (!step.bind) return [];
  const value = evaluate(step.bind, result, bindings);
  return (Array.isArray(value) ? value : [value]).filter((entry) => entry !== null && entry !== undefined).map(String);
}

function verdict(step, result, bindings) {
  if (step.assert !== undefined && !evaluate(step.assert, result, bindings)) {
    return { ok: false, text: `assert failed: ${step.assert}\ngot ${short(result, 2500)}` };
  }
  return { ok: true, text: `${step.assert !== undefined ? `assert ok: ${step.assert}\n` : ""}${short(result)}`,
    ids: boundIDs(step, result, bindings) };
}

function rpc(io) {
  const state = io.requireLogin(io.readState());
  const session = { userid: state.accountID };
  return {
    state,
    call: async (service, method, args, kwargs) => (await io.gateway("POST", "/call", {
      service, method, args, kwargs: kwargs || undefined, confirm: true, session, bridgeSessionID: state.bridgeSessionID,
    })).result,
    bound: async (bind, method, args, kwargs) => {
      const [service, bindMethod] = bind.method.split(".");
      const made = await io.gateway("POST", "/bound/bind", {
        service, method: bindMethod, args: bind.args || [], confirm: true, session, bridgeSessionID: state.bridgeSessionID,
      });
      return (await io.gateway("POST", "/bound/call", {
        service, method, args, kwargs: kwargs || undefined, confirm: true, session,
        bridgeSessionID: state.bridgeSessionID, boundHandle: made.boundHandle,
      })).result;
    },
  };
}

const commonParse = (raw, ctx) => {
  for (const key of ["assert", "bind"]) if (raw[key] !== undefined) compiles(raw[key], key, ctx);
  return { assert: raw.assert, bind: raw.bind };
};

const steps = {
  staff: {
    binds: false,
    retries: false,
    keys: () => [],
    parse(raw, ctx) {
      if (raw.staff !== true) ctx.problem(null, '{ "staff": true }');
      return {};
    },
    describe: () => "staff",
    async run(_step, io) {
      const { state } = rpc(io);
      const reply = await io.bridge("POST", "/player/staff", { characterID: state.characterID });
      return { ok: true, text: `the session has its account's role ${reply.role}` };
    },
  },

  call: {
    binds: true,
    retries: true,
    keys: () => ["args", "kwargs", "assert", "bind", "refused", "on"],
    parse(raw, ctx) {
      if (!/^\w+\.\w+$/.test(String(raw.call))) ctx.problem(null, "service.method");
      return { ...commonParse(raw, ctx), call: raw.call, args: raw.args || [], kwargs: raw.kwargs || null,
        refused: raw.refused, on: raw.on };
    },
    describe: (step) => `call ${step.call}${step.refused ? ` (must be refused: ${step.refused})` : ""}`,
    async run(step, io, bindings = {}) {
      const [service, method] = step.call.split(".");
      const { call, bound } = rpc(io);
      const args = materialize(step.args, bindings);
      const kwargs = step.kwargs ? materialize(step.kwargs, bindings) : null;
      let result;
      try {
        result = step.on ? await bound({ method: step.on.method, args: materialize(step.on.args || [], bindings) }, method, args, kwargs)
          : await call(service, method, args, kwargs);
      } catch (error) {
        const text = String(error.message || error);
        if (step.refused) {
          return new RegExp(step.refused, "i").test(text) ? { ok: true, text: `refused as expected: ${short(text)}`, ids: [] }
            : { ok: false, text: `refused, but not with /${step.refused}/: ${short(text)}` };
        }
        return { ok: false, text: short(text, 1500) };
      }
      if (step.refused) return { ok: false, text: `the server accepted it; expected a refusal /${step.refused}/. Got ${short(result)}` };
      return verdict(step, result, bindings);
    },
  },

  gm: {
    binds: true,
    retries: true,
    keys: () => ["reply", "bind"],
    parse(raw, ctx) {
      for (const key of ["reply", "bind"]) {
        if (raw[key] === undefined) continue;
        try { new RegExp(raw[key]); } catch (error) { ctx.problem(key, error.message); }
      }
      return { command: String(raw.gm), reply: raw.reply, bind: raw.bind };
    },
    describe: (step) => `gm ${step.command}${step.reply ? ` (reply ~ ${step.reply})` : ""}`,
    async run(step, io, bindings = {}) {
      const command = step.command.replace(/\$(\w+)/g, (whole, name) => (bindings[name] && bindings[name][0]) || whole);
      const outcome = await io.runSlash(command);
      const text = String((outcome && outcome.text) || "");
      if (step.reply && !new RegExp(step.reply, "i").test(text)) return { ok: false, text: `reply doesn't match /${step.reply}/: ${short(text, 1500)}` };
      const ids = step.bind ? [...text.matchAll(new RegExp(step.bind, "g"))].map((match) => match[1] || match[0]) : [];
      return { ok: true, text: `${command}\n${short(text, 1500)}`, ids };
    },
  },

  drones: {
    binds: true,
    retries: true,
    keys: () => ["target"],
    parse(raw, ctx) {
      if (!["salvage", "mine", "return", "engage"].includes(raw.drones)) ctx.problem(null, "salvage, mine, return or engage");
      return { order: raw.drones, targetText: raw.target };
    },
    describe: (step) => `drones ${step.order}${step.targetText ? ` ${step.targetText}` : ""}`,
    async run(step, io, bindings = {}) {
      const { state, call } = rpc(io);
      const grid = (await io.bridge("GET", `/grid?characterID=${state.characterID}&ext=1`)).grid;
      // Only drones this ship controls: an earlier run's abandoned ones share the owner.
      const mine = (await io.bridge("POST", "/player/ship", { characterID: state.characterID })).drones;
      if (!mine.length) return { ok: false, text: "no drones of this pilot in space" };
      const droneIDs = mine.map((row) => Number(row.itemID));
      const method = { salvage: "CmdSalvage", mine: "CmdMineRepeatedly", return: "CmdReturnBay", engage: "CmdEngage" }[step.order];
      let target = null;
      if (step.targetText !== undefined) target = actions.pickTarget(grid.entities || [], String(step.targetText), bindings);
      const args = step.order === "return" ? [droneIDs] : [droneIDs, target ? Number(target.itemID) : null];
      const result = await call("entity", method, args);
      return { ok: true, text: `${method} ${droneIDs.length} drone(s)${target ? ` -> ${target.label || target.typeName} ${target.itemID}` : ""}: ${short(result, 300)}`,
        ids: target ? [String(target.itemID)] : droneIDs.map(String) };
    },
  },

  probe: {
    binds: true,
    retries: false,
    keys: () => ["params", "assert", "bind", "within"],
    parse(raw, ctx) {
      return { ...commonParse(raw, ctx), probe: String(raw.probe), params: raw.params || {}, within: Number(raw.within) || 0 };
    },
    describe: (step) => `probe ${step.probe}${step.within ? ` (within ${step.within}s)` : ""}`,
    async run(step, io, bindings = {}) {
      const { state } = rpc(io);
      const startedAt = Date.now();
      for (;;) {
        const reply = await io.bridge("POST", `/player/${step.probe}`, {
          characterID: state.characterID, ...materialize(step.params, bindings),
        });
        const outcome = verdict(step, reply, bindings);
        const waited = (Date.now() - startedAt) / 1000;
        if (outcome.ok) return { ...outcome, text: `after ${waited.toFixed(1)}s: ${outcome.text}` };
        if (waited >= step.within) return outcome;
        await sleep(1000);
      }
    },
  },
};

const PRIMER = `Player calls and server probes (the player plugin). assert and bind are JavaScript over r, the result, and b, the bindings (name -> [IDs]). In args and params "$name" is the first bound ID and "@name" the whole list.
- { "staff": true }: puts the account's own role on the headless session, as a client's login does. The web gateway leaves it off, so staff commands such as /nuke are refused without it.
- { "call": "contractProxy.CreateContract", "args": [...], "kwargs": {...}, "assert": "r.items.length === 1", "bind": "r.items[0]", "as": "contract" }: a gateway call. "refused": "<regex>" expects the server to refuse it with that text. "on": { "method": "agentMgr.MachoBindObject", "args": [[<agentID>]] } makes the call on the object that one binds.
- { "gm": "/heal $wreck 0", "reply": "<regex>", "bind": "<regex>", "as": "x" }: a slash command whose reply must match; bind takes IDs from the reply.
- { "drones": "salvage" | "mine" | "engage" | "return", "target": "<target>" }: an order to the drones this ship controls.
- { "probe": "<name>", "params": {...}, "assert": "...", "within": 20, "bind": "...", "as": "x" }: asks the server, again each second until the assert holds or "within" seconds are over. Probes: ship (contents and drones), wrecks and containers (with what they hold), entities, asteroids, items, session, combatLog (this pilot's combat log lines and messages from the first call on; "clear" empties it), receipts (the item receipt ledger by kind), mission, signatures, nearSite. scanBookmark is the only one that writes game state: a coordinate bookmark on a signature, as a shared scan result.
A run on a server that is already up sees the wrecks, cans and drones an earlier run left. Start with { "gm": "/unspawn range=2000000 only=groupWreck,groupCargoContainer,categoryDrone" }.`;

module.exports = { PRIMER, materialize, steps };
