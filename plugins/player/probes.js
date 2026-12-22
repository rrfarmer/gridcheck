"use strict";

// The player plugin's server half: one route, POST /player/<probe>. The probes read live state;
// scanBookmark is the only one that writes any.

module.exports = function playerProbes(ctx) {
  const recorders = new WeakMap();
  const lazy = (relative) => { let loaded; return () => (loaded = loaded || ctx.require(relative)); };
  const space = lazy("space/runtime");
  const native = lazy("space/npc/nativeNpcStore");
  const items = lazy("services/inventory/itemStore");
  const types = lazy("services/inventory/itemTypeRegistry");
  const fitting = lazy("services/fitting/liveFittingState");
  const gameStore = lazy("gameStore");

  const plain = (value) => JSON.parse(JSON.stringify(value, (key, inner) => (typeof inner === "bigint" ? Number(inner) : inner)) || "null");
  const sessionOf = (body) => {
    const session = ctx.seams.findSession(Number(body.characterID));
    if (!session) throw new Error(`no session for character ${body.characterID}`);
    return session;
  };
  const sceneOf = (session) => {
    const scene = space().getSceneForSession(session);
    if (!scene) throw new Error("the pilot is not in space");
    return scene;
  };
  const shipOf = (session, scene) => scene.getEntityByID(Number(session._space && session._space.shipID));
  const distance = (a, b) => (a && b && a.position && b.position
    ? Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z) : null);
  const typeRow = (typeID) => {
    const row = types().resolveItemByTypeID(Number(typeID)) || {};
    return { typeID: Number(typeID), name: row.name || null, group: row.groupName || null, groupID: Number(row.groupID) || null,
      categoryID: Number(row.categoryID) || null, volume: Number(row.volume) || null };
  };
  const attribute = (typeID, ...names) => {
    const value = fitting().getTypeAttributeValue(Number(typeID), ...names);
    return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
  };
  const itemRow = (row) => ({ itemID: Number(row.itemID), ...typeRow(row.typeID), flagID: Number(row.flagID),
    quantity: Number(row.stacksize || row.quantity || 1), singleton: Number(row.singleton) || 0,
    chargeSize: attribute(row.typeID, "chargeSize"), metaLevel: attribute(row.typeID, "metaLevelOld", "metaLevel") });
  const dynamic = (scene) => [...(scene.dynamicEntities ? scene.dynamicEntities.values() : [])];
  const entityRow = (entity, ship) => ({ itemID: Number(entity.itemID), kind: entity.kind, name: entity.itemName || null,
    ...typeRow(entity.typeID), ownerID: Number(entity.ownerID) || null, distance: distance(entity, ship),
    droneCommand: entity.droneCommand || undefined, activityState: entity.activityState, targetID: Number(entity.targetEntityID) || null });

  const siteOf = (body, session) => {
    const systemID = Number(session.solarsystemid2 || session.solarsystemid);
    const site = (ctx.require("services/exploration/signatures/signatureRuntime").listSystemSignatureSites(systemID, { loadScene: true }) || [])
      .find((row) => Number(row.instanceID) === Number(body.instanceID));
    if (!site || !site.actualPosition) throw new Error(`no signature with instance ${body.instanceID} in system ${systemID}`);
    return site;
  };

  const probes = {
    // The web gateway leaves the account's role off its session; a normal login (network/tcp/index.js) puts it
    // on. This does the same for the test pilot, from its own account record, so staff commands work.
    staff(body, session) {
      const { composeSessionRoleMask } = ctx.require("services/account/accountRoleProfiles");
      const answer = gameStore().read("accounts", "/");
      const found = Object.entries((answer && answer.data) || {}).find(([, row]) => Number(row && (row.id || row.accountID)) === Number(session.userid));
      const record = found && found[1];
      if (!record) throw new Error(`no account record for user ${session.userid}`);
      session.accountRole = record.role;
      session.role = composeSessionRoleMask(record.role, record.chatRole);
      return { userName: session.userName, role: String(record.role) };
    },
    // Every dynamic ball in the pilot's system, optionally one kind and within some metres.
    entities(body, session) {
      const scene = sceneOf(session);
      const ship = shipOf(session, scene);
      const rows = dynamic(scene).map((entity) => entityRow(entity, ship))
        .filter((row) => (!body.kind || row.kind === body.kind) && (!body.within || (row.distance !== null && row.distance <= body.within)));
      return { count: rows.length, entities: rows.slice(0, 200) };
    },
    // Wrecks and what each holds: native NPC wrecks and item-store wrecks alike.
    wrecks(body, session) {
      const scene = sceneOf(session);
      const ship = shipOf(session, scene);
      const wanted = body.ids ? new Set([].concat(body.ids).map(Number)) : null;
      const wrecks = dynamic(scene).filter((entity) => entity.kind === "wreck" && (!wanted || wanted.has(Number(entity.itemID))))
        .map((entity) => {
          const record = native().getNativeWreck(Number(entity.itemID));
          const source = record ? native().buildNativeWreckContents(Number(entity.itemID)) : items().listContainerItems(null, Number(entity.itemID));
          return { ...entityRow(entity, ship), native: Boolean(record), sourceType: record ? typeRow(record.sourceTypeID) : null,
            items: source.map(itemRow) };
        })
        .filter((row) => !body.within || (row.distance !== null && row.distance <= body.within));
      return { count: wrecks.length, wrecks };
    },
    // Containers in space and their contents.
    containers(body, session) {
      const scene = sceneOf(session);
      const ship = shipOf(session, scene);
      const rows = dynamic(scene).filter((entity) => /container/i.test(String(entity.kind)) || /container/i.test(String(typeRow(entity.typeID).group)))
        .map((entity) => ({ ...entityRow(entity, ship), items: items().listContainerItems(null, Number(entity.itemID)).map(itemRow) }))
        .filter((row) => !body.within || (row.distance !== null && row.distance <= body.within));
      return { count: rows.length, containers: rows };
    },
    // The pilot's active ship: contents by flag, and drones in space.
    ship(body, session) {
      const shipID = Number(body.shipID || (session._space && session._space.shipID) || session.shipid || session.shipID);
      const rows = items().listContainerItems(null, shipID).map(itemRow);
      const scene = session._space ? space().getSceneForSession(session) : null;
      const drones = scene ? dynamic(scene).filter((entity) => entity.kind === "drone" && Number(entity.controllerID) === shipID)
        .map((entity) => ({ ...entityRow(entity, shipOf(session, scene)), holds: items().listContainerItems(null, Number(entity.itemID)).map(itemRow),
          nextCycleAtMs: Number(entity.droneMining && entity.droneMining.nextCycleAtMs) || 0 })) : [];
      return { shipID, items: rows, cargo: rows.filter((row) => row.flagID === 5), droneBay: rows.filter((row) => row.flagID === 87),
        drones };
    },
    // Rocks by distance from the ship.
    asteroids(body, session) {
      const scene = sceneOf(session);
      const ship = shipOf(session, scene);
      const rows = [...(scene.staticEntities || []), ...dynamic(scene)].filter((entity) => entity.kind === "asteroid").map((entity) => entityRow(entity, ship))
        .filter((row) => row.distance !== null && row.distance >= (body.min || 0) && row.distance <= (body.max || 1e9)).sort((x, y) => x.distance - y.distance);
      return { count: rows.length, asteroids: rows.slice(0, 20) };
    },
    items(body) {
      const rows = items().listContainerItems(null, Number(body.locationID)).filter((row) =>
        (!body.typeID || Number(row.typeID) === Number(body.typeID)) && (!body.flagID || Number(row.flagID) === Number(body.flagID)) &&
        (!body.ownerID || Number(row.ownerID) === Number(body.ownerID)));
      return { count: rows.length, items: rows.slice(0, 1000).map((row) => ({ ...itemRow(row), ownerID: Number(row.ownerID) })) };
    },
    session(body, session) {
      return plain({ characterID: Number(session.characterID || session.charid), corporationID: Number(session.corporationID || session.corpid),
        stationID: Number(session.stationid || session.stationID) || null, structureID: Number(session.structureid || session.structureID) || null,
        systemID: Number(session.solarsystemid2 || session.solarsystemid) || null,
        shipID: Number((session._space && session._space.shipID) || session.shipid || session.shipID) || null });
    },
    // The first call starts recording this pilot's combat log lines and messages; later calls read them.
    combatLog(body, session) {
      if (!recorders.has(session)) {
        const lines = [];
        lines.notices = [];
        const original = session.sendNotification;
        session.sendNotification = function recorded(name, ...rest) {
          collect(name, rest, lines);
          return original.call(this, name, ...rest);
        };
        const encoded = session.sendEncodedNotification;
        if (typeof encoded === "function") {
          session.sendEncodedNotification = function recordedEncoded(name, idType, marshalled, payload, ...more) {
            collect(name, [payload], lines);
            return encoded.call(this, name, idType, marshalled, payload, ...more);
          };
        }
        recorders.set(session, lines);
      }
      const lines = recorders.get(session);
      if (body.clear) { lines.length = 0; lines.notices = []; }
      return { count: lines.length, lines: lines.slice(-200), notices: (lines.notices || []).filter((line) => !body.match || new RegExp(body.match, "i").test(line)) };
    },
    // How many item receipts the ledger holds, by the first part of their key.
    receipts() {
      const answer = gameStore().read("items", "/__evejsInventoryGrantReceipts");
      const data = (answer && answer.data) || {};
      const byKind = {};
      const keys = [];
      for (const [key, row] of Object.entries(data)) {
        const text = String((row && (row.key || row.receiptKey || row.idempotencyKey)) || key);
        const kind = text.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<uuid>").split(":")[0];
        byKind[kind] = (byKind[kind] || 0) + 1;
        if (keys.length < 60) keys.push(text.slice(0, 160));
      }
      return { total: Object.keys(data).length, byKind, keys };
    },
    // The mission this pilot has with an agent, joined to its documented courier level.
    mission(body) {
      const record = ctx.require("services/agent/agentMissionRuntime").getMissionRecord(Number(body.characterID), Number(body.agentID)) || null;
      const levels = ctx.require("config/distributionMissionLevels.json");
      const contentID = Number(record && (record.contentID || record.missionID || record.missionTemplateID)) || 0;
      const row = levels.missionsByID[String(contentID)] || null;
      const cargo = row && row.objectiveTypeID ? (typeRow(row.objectiveTypeID).volume || 0) * (row.objectiveQuantity || 1) : null;
      return { contentID, record: plain(record), documented: row && { title: row.title, agentLevels: row.agentLevels, evidence: row.evidence },
        cargoM3: cargo, bandsM3: levels.levelCargoBandsM3 };
    },
    signatures(body, session) {
      const systemID = Number(session.solarsystemid2 || session.solarsystemid);
      const rows = ctx.require("services/exploration/signatures/signatureRuntime").listSystemSignatureSites(systemID, { loadScene: true }) || [];
      return { systemID, count: rows.length, sites: rows.map((site) => ({ label: site.targetID || site.label || null, siteKind: site.siteKind, instanceID: Number(site.instanceID) || null,
        templateID: site.templateID || null, name: site.name || site.dungeonName || null, position: site.actualPosition || null })) };
    },
    // The one probe that writes game state: a coordinate bookmark, as a corp mate's shared scan result arrives,
    // with the site's exact position and no item (beyonceService materializeSignatureBookmark).
    scanBookmark(body, session) {
      const site = siteOf(body, session);
      const runtime = ctx.require("services/bookmark/bookmarkRuntimeState");
      const characterID = Number(body.characterID);
      const personal = runtime.ensureDefaultPersonalFolder(characterID) || {};
      const folderID = Number(body.folderID || (personal.folder || personal).folderID) || 0;
      const point = site.actualPosition;
      const created = runtime.createBookmark(characterID, { folderID, memo: "Shared scan result", note: "", itemID: null, typeID: 5,
        locationID: Number(session.solarsystemid2 || session.solarsystemid), x: point.x, y: point.y, z: point.z, expiryMode: 0 });
      const row = (created && (created.bookmark || created)) || {};
      return { bookmarkID: Number(row.bookmarkID) || 0, created: plain(created) };
    },
    // What stands within 250 km of a signature's true position, and how far the pilot is from it.
    nearSite(body, session) {
      const site = siteOf(body, session);
      const scene = sceneOf(session);
      const ship = shipOf(session, scene);
      const at = { position: site.actualPosition };
      const rows = [...dynamic(scene), ...(scene.staticEntities || [])].filter((entity) => entity !== ship && !["drone", "universeSignatureSite"].includes(entity.kind))
        .map((entity) => ({ ...entityRow(entity, ship), fromSite: distance(entity, at) })).filter((row) => row.fromSite !== null && row.fromSite < 250000);
      return { shipDistance: distance(ship, at), count: rows.length, site: { instanceID: site.instanceID, templateID: site.templateID || null, name: site.name || null }, entities: rows.slice(0, 40) };
    },
  };

  // OnCombatMessage arrives by itself or inside an OnMultiEvent batch.
  function collect(name, rest, lines) {
    if (!["DoDestinyUpdate", "OnMultiEvent", "OnGodmaPrimeItem", "OnItemsChanged"].includes(name)) {
      lines.notices = lines.notices || [];
      lines.notices.push(`${name} ${JSON.stringify(plain(rest)).slice(0, 700)}`);
      if (lines.notices.length > 300) lines.notices.shift();
    }
    const visit = (value, depth) => {
      if (depth > 9 || value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        const at = value.indexOf("OnCombatMessage");
        if (at >= 0) lines.push(plain(value.slice(at)));
        else value.forEach((inner) => visit(inner, depth + 1));
        return;
      }
      if (value.entries || value.items || value.args) [value.entries, value.items, value.args].forEach((inner) => visit(inner, depth + 1));
    };
    if (name === "OnCombatMessage") lines.push(plain(["OnCombatMessage", ...rest]));
    else if (name === "OnMultiEvent" || name === "DoDestinyUpdate") visit(rest, 0);
  }

  return {
    routes: {
      "POST /player/*": ({ body, rest }) => {
        const name = String(rest || "");
        const probe = Object.hasOwn(probes, name) ? probes[name] : null;
        if (!probe) return { statusCode: 404, body: { ok: false, error: `no such probe: ${name}; probes are ${Object.keys(probes).join(", ")}` } };
        try {
          return { statusCode: 200, body: plain(probe(body, probe.length > 1 ? sessionOf(body) : null)) };
        } catch (error) {
          return { statusCode: 500, body: { ok: false, error: `probe ${name}: ${error.message}` } };
        }
      },
    },
  };
};
