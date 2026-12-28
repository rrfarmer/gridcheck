"use strict";

// plugins/player: its steps against a fake gateway and bridge, and its probes against fake server modules.

const test = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../plugins/player/plugin");
const { steps } = plugin.tool;

const STATE = { accountID: 3, characterID: 140000005, bridgeSessionID: "s" };

// io as the CLI hands it to a plugin step; calls lists what went to the gateway.
function fakeIO({ gateway = () => ({ result: null }), bridge = () => ({}), slash = "" } = {}) {
  const calls = [];
  return {
    calls,
    readState: () => STATE,
    requireLogin: (state) => state,
    gateway: async (_method, route, body) => {
      calls.push({ route, ...body });
      return gateway(route, body);
    },
    bridge: async (method, route, body) => bridge(route, body, method),
    runSlash: async (command) => {
      calls.push({ slash: command });
      return { text: slash };
    },
  };
}

function parse(type, raw) {
  const problems = [];
  const fields = steps[type].parse(raw, { problem: (key, message) => problems.push(`${key}: ${message}`), bound() {} });
  return { problems, step: { type, ...fields } };
}

test("a call passes the bound IDs on as numbers and binds what the reply names", async () => {
  const { problems, step } = parse("call", { call: "contractProxy.CreateContract", args: [{ itemList: ["$trit", 5], all: "@ids" }],
    assert: "r.items.length === 1", bind: "r.items[0]" });
  assert.deepEqual(problems, []);
  const io = fakeIO({ gateway: () => ({ result: { items: [980000000] } }) });
  // The runner replaces "$name" with the first bound ID before a step runs; "@name" is the plugin's.
  const reply = await steps.call.run({ ...step, args: [{ itemList: ["17", 5], all: "@ids" }] }, io, { ids: ["17", "18"] });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.ids, ["980000000"]);
  assert.deepEqual(io.calls[0].args, [{ itemList: [17, 5], all: [17, 18] }]);
  assert.equal(io.calls[0].service, "contractProxy");
});

test("an expected refusal passes only with its own text, and an acceptance fails it", async () => {
  const { step } = parse("call", { call: "contractProxy.CreateContract", refused: "ConTooManyItems" });
  const refusing = (text) => fakeIO({ gateway: () => { throw new Error(text); } });
  assert.equal((await steps.call.run(step, refusing("CALL_REFUSED ConTooManyItems"))).ok, true);
  assert.equal((await steps.call.run(step, refusing("CALL_REFUSED Item 9 could not be found."))).ok, false);
  assert.equal((await steps.call.run(step, fakeIO())).ok, false);
});

test("a call with \"on\" goes to the object the bind returned", async () => {
  const { step } = parse("call", { call: "agentMgr.DoAction", args: [376], on: { method: "agentMgr.MachoBindObject", args: [[3011128]] } });
  const io = fakeIO({ gateway: (route) => (route === "/bound/bind" ? { boundHandle: "h1" } : { result: true }) });
  assert.equal((await steps.call.run(step, io)).ok, true);
  assert.deepEqual(io.calls.map((call) => [call.route, call.method, call.boundHandle]),
    [["/bound/bind", "MachoBindObject", undefined], ["/bound/call", "DoAction", "h1"]]);
});

test("a gm step fails when the reply is another one, and binds the IDs in it", async () => {
  const { step } = parse("gm", { gm: "/heal $wreck 0", reply: "destroyed", bind: "entity (\\d+)" });
  const io = fakeIO({ slash: "Destroyed entity 42." });
  const reply = await steps.gm.run(step, io, { wreck: ["42"] });
  assert.deepEqual([reply.ok, reply.ids, io.calls[0].slash], [true, ["42"], "/heal 42 0"]);
  assert.equal((await steps.gm.run(step, fakeIO({ slash: "Destruction refused" }), { wreck: ["42"] })).ok, false);
});

test("a drone order goes to the drones the ship controls, not to others of the same owner", async () => {
  const { step } = parse("drones", { drones: "return" });
  const io = fakeIO({ bridge: (route) => (route === "/player/ship" ? { drones: [{ itemID: 7 }] }
    : { grid: { entities: [{ itemID: 7, kind: "drone", ownerID: STATE.characterID }, { itemID: 8, kind: "drone", ownerID: STATE.characterID }] } }) });
  assert.equal((await steps.drones.run(step, io)).ok, true);
  assert.deepEqual([io.calls[0].method, io.calls[0].args], ["CmdReturnBay", [[7]]]);
  assert.equal((await steps.drones.run(step, fakeIO({ bridge: () => ({ drones: [], grid: { entities: [] } }) }))).ok, false);
});

test("a probe asks again until its assert holds, and fails when the time is over", async () => {
  let count = 0;
  const { step } = parse("probe", { probe: "wrecks", assert: "r.count === 2", within: 5 });
  assert.equal((await steps.probe.run(step, fakeIO({ bridge: () => ({ count: count += 1 }) }))).ok, true);
  assert.equal(count, 2);
  const late = await steps.probe.run({ ...step, within: 0 }, fakeIO({ bridge: () => ({ count: 9 }) }));
  assert.equal(late.ok, false);
  assert.match(late.text, /assert failed: r\.count === 2/);
});

test("the check names a wrong step before anything boots", () => {
  assert.equal(parse("call", { call: "nonsense" }).problems.length, 1);
  assert.equal(parse("drones", { drones: "dance" }).problems.length, 1);
  assert.equal(parse("gm", { gm: "/nuke", reply: "(" }).problems.length, 1);
  assert.equal(parse("probe", { probe: "ship", assert: "r.(" }).problems.length, 1);
  assert.equal(parse("staff", { staff: "yes" }).problems.length, 1);
});

test("the plugin applies only where the native wreck store is", () => {
  assert.equal(plugin.applies({ resolve: () => "file" }), true);
  assert.equal(plugin.applies({ resolve: () => null }).ok, false);
});

function probesWith(modules, session) {
  const route = plugin.server({ require: (name) => modules[name] || {}, seams: { findSession: () => session } }).routes["POST /player/*"];
  return (name, body = {}) => route({ rest: name, body: { characterID: 1, ...body } });
}

test("staff gives the session the role of its own account and no other", () => {
  const session = { userid: 3 };
  const ask = probesWith({
    gameStore: { read: () => ({ success: true, data: { other: { id: 2, role: "1" }, e2eagent: { id: 3, role: "64", chatRole: "2" } } }) },
    "services/account/accountRoleProfiles": { composeSessionRoleMask: (role, chat) => BigInt(role) | BigInt(chat) },
  }, session);
  assert.equal(ask("staff").body.role, "64");
  assert.deepEqual([session.accountRole, session.role], ["64", 66n]);
  assert.equal(probesWith({ gameStore: { read: () => ({ data: {} }) } }, { userid: 9 })("staff").statusCode, 500);
});

test("combatLog records lines inside a batch and messages, still delivers them, and clear empties it", () => {
  const sent = [];
  const session = { sendNotification: (...args) => sent.push(args) };
  const ask = probesWith({}, session);
  assert.equal(ask("combatLog").body.count, 0);
  session.sendNotification("OnMultiEvent", "clientID", [[["OnCombatMessage", "OnEnergyNeutAttacker", { amount: 5 }]]]);
  session.sendNotification("OnRemoteMessage", "clientID", ["the ore was lost"]);
  const log = ask("combatLog", { match: "ore was" }).body;
  assert.deepEqual([log.count, log.notices.length, sent.length], [1, 1, 2]);
  assert.match(JSON.stringify(log.lines), /OnEnergyNeutAttacker/);
  assert.equal(ask("combatLog", { clear: true }).body.count, 0);
});

test("receipts counts the ledger by the first part of each key", () => {
  const ask = probesWith({ gameStore: { read: () => ({ data: { a: { key: "contract:1:deliver" }, b: { key: "contract:2:stage" }, "trade:9": {} } }) } }, {});
  assert.deepEqual(ask("receipts").body.byKind, { contract: 2, trade: 1 });
});

test("an unknown probe is refused with the list", () => {
  const reply = probesWith({}, {})("constructor");
  assert.equal(reply.statusCode, 404);
  assert.match(reply.body.error, /wrecks/);
});
