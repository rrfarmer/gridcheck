"use strict";

// What a player does that the core has no step for, on stock EveJS: any gateway call, drone orders, slash
// commands with a checked reply, and probes that read the server's live wrecks, holds, drones and sites.
// Steps are in tool.js, the server half in probes.js.

const { PRIMER, steps } = require("./tool");

module.exports = {
  name: "player",
  apiVersion: 1,
  applies({ resolve }) {
    return resolve("space/npc/nativeNpcStore") ? true
      : { ok: false, reason: "no native NPC wreck store in this tree (no server/src/space/npc/nativeNpcStore.js)" };
  },
  server: (ctx) => require("./probes")(ctx),
  tool: { steps, primer: PRIMER },
};
