export type KcoSerializers = {
  toAirBase: (base: unknown, slotItems?: unknown[]) => unknown;
  toBasic: (player: unknown, furniture?: unknown, useItems?: unknown[], resourceManifest?: unknown) => unknown;
  toBuildDocks: (docks: unknown[]) => unknown;
  toDeck: (deck: unknown) => unknown;
  toMapInfo: (save: unknown, gameplayProfile?: unknown) => Array<{ api_id: number }>;
  toMaterialValues: (materials: unknown) => unknown;
  toRepairDocks: (docks: unknown[], ships?: unknown[]) => unknown;
  toShip: (ship: unknown, slotItems?: unknown[]) => { api_id: number };
  toSlotItem: (item: unknown) => { api_id: number };
};

export type SandboxStateStoreLike = {
  db: unknown;
  hasAccount(): boolean;
  getSave(): any;
};

export type FastifyLike = {
  get(url: string, handler: (request: any, reply: any) => any): any;
  post(url: string, handler: (request: any, reply: any) => any): any;
  delete(url: string, handler: (request: any, reply: any) => any): any;
  addHook(name: string, handler: (...args: any[]) => any): any;
  hasRoute?: (options: { method: string; url: string }) => boolean;
};

export type SandboxKcpsBridgeOptions = {
  stateStore: SandboxStateStoreLike;
  resourceManifest: unknown;
  gameplayProfile: unknown;
  serializers: KcoSerializers;
  buildPoiMasters: () => unknown;
  isChsEnabled: () => boolean;
};

export type TraceEntry = {
  seq: number;
  at: number;
  method: string;
  pathname: string;
  requestBody: Record<string, unknown>;
  statusCode: number;
  apiResult: number | null;
  hasData: boolean;
};

type SortieSlice = {
  combinedFlag: number;
  sortieStatus: boolean[];
  sortieMapId: number | string;
  escapedPos: number[];
  currentNode: number;
  dropCount: number;
  spotHistory: number[];
  item: unknown;
  itemHistory: unknown[];
  spAttackCount: Record<string, number>;
  nextEnemyInfo: unknown[];
  _toEscapeIdx: number[];
  bossSpot: number;
};

type BattleResultSummary = {
  deckShipId: number[];
  deckHp: number[];
  deckInitHp: number[];
  enemyShipId: number[];
  enemyHp: number[];
  valid?: boolean;
  time?: number;
  rank?: string;
  boss?: boolean;
  map?: number;
  mapCell?: number;
  quest?: string;
  enemy?: string;
  combined?: boolean;
  mvp?: [number, number];
  dropItem?: unknown;
  dropShipId?: number;
  enemyFormation?: number;
  eventItem?: unknown;
};

type BattleSlice = {
  _status: {
    deckId: number;
    map: number;
    bossCell: number;
    currentCell: number;
    enemyFormation: number;
    colorNo: number;
    packet: unknown[];
    battle: { packet: unknown[] } | null;
    time: number;
    result: BattleResultSummary | null;
  };
  result: BattleResultSummary | null;
};

const MAX_TRACE_ENTRIES = 500;

function createEmptySortie(): SortieSlice {
  return {
    combinedFlag: 0,
    sortieStatus: [false, false, false, false],
    sortieMapId: 0,
    escapedPos: [],
    currentNode: 0,
    dropCount: 0,
    spotHistory: [],
    item: null,
    itemHistory: [],
    spAttackCount: {},
    nextEnemyInfo: [],
    _toEscapeIdx: [],
    bossSpot: 0
  };
}

function createEmptyBattle(): BattleSlice {
  return {
    _status: {
      deckId: 0,
      map: 0,
      bossCell: 0,
      currentCell: 0,
      enemyFormation: 0,
      colorNo: 0,
      packet: [],
      battle: null,
      time: 0,
      result: null
    },
    result: null
  };
}

function keyedByApiId<T extends { api_id: number }>(rows: T[]) {
  return Object.fromEntries(rows.map((row) => [String(row.api_id), row]));
}

function toInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function sanitizeRequestBody(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return sanitizeRequestBody(parsed);
        }
      } catch {
        return {};
      }
    }
    const entries: Array<[string, unknown]> = [];
    for (const [k, v] of new URLSearchParams(trimmed).entries()) {
      if (k !== "api_token") entries.push([k, v]);
    }
    return Object.fromEntries(entries);
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter(([key]) => key !== "api_token")
    );
  }
  return {};
}

function parseKcsPayload(payload: unknown): Record<string, unknown> | null {
  let text: string;
  if (typeof payload === "string") {
    text = payload;
  } else if (Buffer.isBuffer(payload)) {
    text = payload.toString("utf8");
  } else if (payload instanceof Uint8Array) {
    text = Buffer.from(payload).toString("utf8");
  } else {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  const jsonText = trimmed.startsWith("svdata=") ? trimmed.slice("svdata=".length) : trimmed;
  if (!jsonText.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildPresetDeckSlice(save: any) {
  const apiDeck: Record<string, {
    api_preset_no: number;
    api_name: string;
    api_name_id: string;
    api_lock_flag: number;
    api_ship: number[];
  }> = {};
  for (const preset of save.presetDecks ?? []) {
    apiDeck[String(preset.presetNo)] = {
      api_preset_no: preset.presetNo,
      api_name: preset.name,
      api_name_id: "",
      api_lock_flag: preset.locked,
      api_ship: preset.shipIds
    };
  }
  return {
    api_max_num: save.presetDeckSettings?.maxNum ?? 0,
    api_deck: apiDeck
  };
}

function extractBattleSummaryFromPacket(packet: Record<string, unknown>, save: any, deckId: number): BattleResultSummary {
  const decks = Array.isArray(save.decks) ? save.decks : [];
  const ships = Array.isArray(save.ships) ? save.ships : [];
  const deck = decks.find((d: any) => d.id === deckId) ?? decks[0];
  const shipIds: number[] = deck ? [...deck.shipIds, -1, -1, -1, -1, -1, -1].slice(0, 6) : [-1, -1, -1, -1, -1, -1];
  const fNow = Array.isArray(packet.api_f_nowhps) ? (packet.api_f_nowhps as number[]) : [];
  const fMax = Array.isArray(packet.api_f_maxhps) ? (packet.api_f_maxhps as number[]) : [];
  const eShips = Array.isArray(packet.api_ship_ke)
    ? (packet.api_ship_ke as number[]).filter((id) => typeof id === "number" && id > 0)
    : [];
  const eNow = Array.isArray(packet.api_e_nowhps)
    ? (packet.api_e_nowhps as number[]).slice(0, eShips.length)
    : [];
  return {
    deckShipId: shipIds,
    deckHp: shipIds.map((id, idx) => {
      if (id <= 0) return 0;
      const s = ships.find((ship: any) => ship.id === id);
      return s ? s.hp : toInt(fNow[idx], 0);
    }),
    deckInitHp: shipIds.map((id, idx) => {
      if (id <= 0) return 0;
      const v = toInt(fNow[idx], -1);
      if (v >= 0) return v;
      const s = ships.find((ship: any) => ship.id === id);
      return s ? s.maxHp : toInt(fMax[idx], 0);
    }),
    enemyShipId: eShips,
    enemyHp: eNow.map((hp) => Math.max(0, toInt(hp, 0)))
  };
}

function hasRegisteredRoute(app: FastifyLike, method: string, url: string): boolean {
  if (typeof app.hasRoute !== "function") return false;
  try {
    return app.hasRoute({ method, url });
  } catch {
    return false;
  }
}

export function createSandboxKcpsBridge(options: SandboxKcpsBridgeOptions) {
  const lastResponses = new Map<string, { at: number; data: unknown }>();
  const lastRequests = new Map<string, { at: number; method: string; body: Record<string, unknown> }>();
  const trace: TraceEntry[] = [];
  let traceSeq = 0;
  let sortie: SortieSlice = createEmptySortie();
  let battle: BattleSlice = createEmptyBattle();
  let activeSortieDeckId = 0;
  let localBridgeMounted = false;

  function reset() {
    lastResponses.clear();
    lastRequests.clear();
    trace.length = 0;
    sortie = createEmptySortie();
    battle = createEmptyBattle();
    activeSortieDeckId = 0;
  }

  function clearTrace() {
    const cleared = trace.length;
    trace.length = 0;
    return cleared;
  }

  function recordTraceEntry(entry: Omit<TraceEntry, "seq">) {
    trace.push({ seq: ++traceSeq, ...entry });
    if (trace.length > MAX_TRACE_ENTRIES) {
      trace.splice(0, trace.length - MAX_TRACE_ENTRIES);
    }
  }

  function recordResponse(pathname: string, postBody: Record<string, unknown>, apiData: unknown) {
    if (!pathname.startsWith("/kcsapi/")) return;
    const now = Date.now();
    lastResponses.set(pathname, { at: now, data: apiData });

    const data = (apiData && typeof apiData === "object" ? apiData : {}) as Record<string, unknown>;
    const save = options.stateStore.hasAccount() ? options.stateStore.getSave() : null;

    if (pathname === "/kcsapi/api_port/port") {
      sortie = createEmptySortie();
      activeSortieDeckId = 0;
      battle._status.deckId = 0;
      battle._status.packet = [];
      battle._status.battle = null;
      battle._status.time = 0;
      return;
    }

    if (pathname === "/kcsapi/api_req_map/start") {
      const deckId = Math.max(1, Math.min(4, toInt(postBody.api_deck_id, 1)));
      const areaId = toInt(data.api_maparea_id, toInt(postBody.api_maparea_id, 0));
      const mapNo = toInt(data.api_mapinfo_no, toInt(postBody.api_mapinfo_no, 0));
      const mapId = areaId * 10 + mapNo;
      const nodeNo = toInt(data.api_no, 0);
      const bossCell = toInt(data.api_bosscell_no, 0);
      const colorNo = toInt(data.api_color_no, 0);
      const combinedFlag = save?.player?.combinedFleet ?? 0;

      activeSortieDeckId = deckId;
      const status = [false, false, false, false];
      status[deckId - 1] = true;
      if (combinedFlag > 0 && deckId === 1) status[1] = true;

      sortie = {
        combinedFlag,
        sortieStatus: status,
        sortieMapId: mapId > 0 ? String(mapId) : 0,
        escapedPos: [],
        currentNode: nodeNo,
        dropCount: 0,
        spotHistory: [0, nodeNo],
        item: data.api_itemget ?? null,
        itemHistory: data.api_itemget ? [data.api_itemget] : [],
        spAttackCount: {},
        nextEnemyInfo: Array.isArray(data.api_e_deck_info) ? data.api_e_deck_info : [],
        _toEscapeIdx: [],
        bossSpot: bossCell
      };

      battle = {
        _status: {
          deckId,
          map: mapId,
          bossCell,
          currentCell: nodeNo,
          enemyFormation: 0,
          colorNo,
          packet: [],
          battle: null,
          time: now,
          result: null
        },
        result: battle.result
      };
      return;
    }

    if (pathname === "/kcsapi/api_req_map/next") {
      const nodeNo = toInt(data.api_no, 0);
      const bossCell = toInt(data.api_bosscell_no, sortie.bossSpot);
      const colorNo = toInt(data.api_color_no, 0);
      sortie.currentNode = nodeNo;
      sortie.bossSpot = bossCell;
      sortie.spotHistory = [...sortie.spotHistory, nodeNo];
      sortie.nextEnemyInfo = Array.isArray(data.api_e_deck_info) ? data.api_e_deck_info : [];
      sortie.item = data.api_itemget ?? null;
      if (data.api_itemget) {
        sortie.itemHistory = [...sortie.itemHistory, data.api_itemget];
      }
      battle._status.currentCell = nodeNo;
      battle._status.bossCell = bossCell;
      battle._status.colorNo = colorNo;
      battle._status.packet = [];
      battle._status.battle = null;
      battle._status.time = now;
      return;
    }

    if (pathname === "/kcsapi/api_req_combined_battle/goback_port") {
      if (sortie._toEscapeIdx.length > 0) {
        sortie.escapedPos = Array.from(new Set([...sortie.escapedPos, ...sortie._toEscapeIdx]));
        sortie._toEscapeIdx = [];
      }
      return;
    }

    const isBattleResult =
      pathname === "/kcsapi/api_req_sortie/battleresult" ||
      pathname === "/kcsapi/api_req_combined_battle/battleresult" ||
      pathname === "/kcsapi/api_req_practice/battle_result";

    if (isBattleResult) {
      const isCombined = pathname.includes("combined_battle");
      const isPractice = pathname.includes("practice");
      const mapId = isPractice ? 0 : toInt(sortie.sortieMapId, battle._status.map);
      const currentCell = isPractice ? 0 : sortie.currentNode;
      const bossCell = isPractice ? 0 : sortie.bossSpot;
      const enemyInfo = (data.api_enemy_info && typeof data.api_enemy_info === "object"
        ? data.api_enemy_info
        : {}) as Record<string, unknown>;
      const getShip = (data.api_get_ship && typeof data.api_get_ship === "object"
        ? data.api_get_ship
        : null) as Record<string, unknown> | null;
      const dropShipId = getShip ? toInt(getShip.api_ship_id, -1) : -1;
      if (dropShipId > 0 && !isPractice) {
        sortie.dropCount += 1;
      }

      const prevSummary: BattleResultSummary = battle._status.result ?? {
        deckShipId: [-1, -1, -1, -1, -1, -1],
        deckHp: [0, 0, 0, 0, 0, 0],
        deckInitHp: [0, 0, 0, 0, 0, 0],
        enemyShipId: [],
        enemyHp: []
      };

      if (save && activeSortieDeckId > 0) {
        const deck = (save.decks ?? []).find((d: any) => d.id === activeSortieDeckId);
        if (deck) {
          prevSummary.deckShipId = [...deck.shipIds, -1, -1, -1, -1, -1, -1].slice(0, 6);
          prevSummary.deckHp = prevSummary.deckShipId.map((id) => {
            if (id <= 0) return 0;
            const s = (save.ships ?? []).find((ship: any) => ship.id === id);
            return s ? s.hp : 0;
          });
        }
      }

      const escape = (data.api_escape && typeof data.api_escape === "object"
        ? data.api_escape
        : null) as Record<string, unknown> | null;
      if (escape && Array.isArray(escape.api_escape_idx)) {
        sortie._toEscapeIdx = (escape.api_escape_idx as unknown[]).map((v) => toInt(v, 0)).filter((v) => v > 0);
      }

      const mvpMain = Math.max(0, toInt(data.api_mvp, 1) - 1);
      const mvpCombined = Math.max(0, toInt(data.api_mvp_combined, 1) - 1);

      const fullResult: BattleResultSummary = {
        ...prevSummary,
        valid: true,
        time: now,
        rank: typeof data.api_win_rank === "string" ? data.api_win_rank : "",
        boss: !isPractice && bossCell > 0 && currentCell === bossCell,
        map: mapId,
        mapCell: currentCell,
        quest: typeof data.api_quest_name === "string" ? data.api_quest_name : "",
        enemy: typeof enemyInfo.api_deck_name === "string" ? enemyInfo.api_deck_name : "",
        combined: isCombined,
        mvp: [mvpMain, mvpCombined],
        dropItem: data.api_get_useitem ?? null,
        dropShipId,
        enemyFormation: battle._status.enemyFormation,
        eventItem: data.api_get_eventitem ?? null
      };

      battle._status.result = prevSummary;
      battle.result = fullResult;
      return;
    }

    const isBattlePacket =
      /^\/kcsapi\/api_req_(sortie|battle_midnight|combined_battle|practice)\/(battle|battle_water|each_battle|each_battle_water|airbattle|ld_airbattle|ld_shooting|night_to_day|ec_battle|ec_night_to_day|ec_midnight_battle|midnight_battle|sp_midnight|midnight_battle_water)$/.test(
        pathname
      );

    if (isBattlePacket) {
      const nextPacket = [...battle._status.packet, data];
      battle._status.packet = nextPacket;
      battle._status.battle = { packet: nextPacket };
      battle._status.time = now;
      if (Array.isArray(data.api_formation) && data.api_formation.length >= 2) {
        battle._status.enemyFormation = toInt(data.api_formation[1], battle._status.enemyFormation);
      }
      if (save) {
        const deckId = toInt(data.api_deck_id, activeSortieDeckId || 1);
        battle._status.deckId = deckId;
        battle._status.result = extractBattleSummaryFromPacket(data, save, deckId);
      }
    }
  }

  function getDataSlice(rawType: string): unknown {
    const type = rawType.trim();
    if (type === "const") {
      return options.buildPoiMasters();
    }
    if (!options.stateStore.hasAccount()) {
      return null;
    }
    const save = options.stateStore.getSave();
    const { serializers } = options;
    switch (type) {
      case "ships":
        return keyedByApiId(save.ships.map((ship: unknown) => serializers.toShip(ship, save.slotItems)));
      case "equips":
        return keyedByApiId(save.slotItems.map((item: unknown) => serializers.toSlotItem(item)));
      case "fleets": {
        const unlockedDecks = Math.max(1, Math.min(4, Math.trunc(save.player.unlockedDecks || 1)));
        return save.decks
          .filter((deck: any) => deck.id <= unlockedDecks)
          .sort((a: any, b: any) => a.id - b.id)
          .map((deck: unknown) => serializers.toDeck(deck));
      }
      case "repairs":
      case "ndock":
        return serializers.toRepairDocks(save.repairDocks, save.ships);
      case "constructions":
      case "kdock":
        return serializers.toBuildDocks(save.buildDocks);
      case "landBasedAirCorps":
      case "airbase":
        return save.airBases.map((base: unknown) => serializers.toAirBase(base, save.slotItems));
      case "basic":
        return serializers.toBasic(save.player, save.furniture, save.useItems, options.resourceManifest);
      case "resources":
        return serializers.toMaterialValues(save.materials);
      case "maps":
        return keyedByApiId(serializers.toMapInfo(save, options.gameplayProfile));
      case "preSets":
        return buildPresetDeckSlice(save);
      case "miscellaneous":
        return {
          combinedFleet: save.player.combinedFleet > 0,
          combinedFleetType: save.player.combinedFleet
        };
      case "sortie":
        return sortie;
      case "battle":
        return battle;
      default:
        return undefined;
    }
  }

  function normalizePathKey(rawType: string): string {
    const trimmed = rawType.trim();
    if (!trimmed) return "";
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }

  function getResponse(rawType: string) {
    const normalized = normalizePathKey(rawType);
    const entry = lastResponses.get(normalized)
      ?? (!normalized.startsWith("/kcsapi/") ? lastResponses.get(`/kcsapi${normalized}`) : undefined);
    return entry ? entry.data : null;
  }

  function getRequest(rawType: string) {
    const normalized = normalizePathKey(rawType);
    const entry = lastRequests.get(normalized)
      ?? (!normalized.startsWith("/kcsapi/") ? lastRequests.get(`/kcsapi${normalized}`) : undefined);
    return entry ? entry : null;
  }

  function getStatus() {
    const hasAccount = options.stateStore.hasAccount();
    const save = hasAccount ? options.stateStore.getSave() : null;
    return {
      ok: true,
      hasAccount,
      chsEnabled: options.isChsEnabled(),
      nickname: save?.player?.nickname ?? null,
      shipCount: save?.ships?.length ?? 0,
      equipCount: save?.slotItems?.length ?? 0,
      cachedResponses: Array.from(lastResponses.keys()).sort(),
      cachedRequests: Array.from(lastRequests.keys()).sort(),
      traceCount: trace.length,
      sortieActive: sortie.sortieStatus.some(Boolean),
      sortieMapId: sortie.sortieMapId,
      currentNode: sortie.currentNode,
      localBridgeMounted
    };
  }

  function queryTrace(query: { limit?: unknown; since?: unknown; prefix?: unknown }) {
    const since = Number(query?.since ?? 0);
    const prefix = typeof query?.prefix === "string" ? query.prefix.trim() : "";
    const limitRaw = Number(query?.limit ?? 0);
    let filtered = trace;
    if (Number.isFinite(since) && since > 0) {
      filtered = filtered.filter((entry) => entry.seq > since);
    }
    if (prefix) {
      filtered = filtered.filter((entry) => entry.pathname.startsWith(prefix));
    }
    if (Number.isFinite(limitRaw) && limitRaw > 0) {
      filtered = filtered.slice(-Math.trunc(limitRaw));
    }
    return {
      count: filtered.length,
      total: trace.length,
      lastSeq: traceSeq,
      entries: filtered
    };
  }

  function mountPrefix(app: FastifyLike, prefix: string) {
    const registerGet = (suffix: string, handler: (request: any, reply: any) => any) => {
      const url = `${prefix}${suffix}`;
      if (!hasRegisteredRoute(app, "GET", url)) {
        app.get(url, handler);
      }
    };
    const registerDelete = (suffix: string, handler: (request: any, reply: any) => any) => {
      const url = `${prefix}${suffix}`;
      if (!hasRegisteredRoute(app, "DELETE", url)) {
        app.delete(url, handler);
      }
    };

    registerGet("/status", async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return getStatus();
    });

    registerGet("/data", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const type = String((request.query as { type?: unknown })?.type ?? "");
      if (!type) return reply.code(400).send({ error: "missing type" });
      const slice = getDataSlice(type);
      if (slice === undefined) {
        return reply.code(404).send({ error: `unsupported data slice: ${type}` });
      }
      return reply.type("application/json; charset=utf-8").send(slice);
    });

    registerGet("/response", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const type = String((request.query as { type?: unknown })?.type ?? "");
      if (!type) return reply.code(400).send({ error: "missing type" });
      return reply.type("application/json; charset=utf-8").send(getResponse(type));
    });

    registerGet("/request", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const type = String((request.query as { type?: unknown })?.type ?? "");
      if (!type) return reply.code(400).send({ error: "missing type" });
      return reply.type("application/json; charset=utf-8").send(getRequest(type));
    });

    registerGet("/trace", async (request, reply) => {
      reply.header("cache-control", "no-store");
      return queryTrace((request.query ?? {}) as { limit?: unknown; since?: unknown; prefix?: unknown });
    });

    registerDelete("/trace", async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { ok: true, cleared: clearTrace() };
    });
  }

  function register(app: FastifyLike) {
    // Always mount under /__sandbox/kcps/*
    mountPrefix(app, "/__sandbox/kcps");

    // Convenient top-level trace alias under /__sandbox/trace
    if (!hasRegisteredRoute(app, "GET", "/__sandbox/trace")) {
      app.get("/__sandbox/trace", async (request, reply) => {
        reply.header("cache-control", "no-store");
        return queryTrace((request.query ?? {}) as { limit?: unknown; since?: unknown; prefix?: unknown });
      });
    }
    if (!hasRegisteredRoute(app, "DELETE", "/__sandbox/trace")) {
      app.delete("/__sandbox/trace", async (_request, reply) => {
        reply.header("cache-control", "no-store");
        return { ok: true, cleared: clearTrace() };
      });
    }

    // Conditionally mount /local/kcps/* ONLY when target KCO did not already register /local/kcps/status
    if (!hasRegisteredRoute(app, "GET", "/local/kcps/status")) {
      mountPrefix(app, "/local/kcps");
      localBridgeMounted = true;
    } else {
      localBridgeMounted = false;
    }

    // Intercept KCSAPI responses and save-slot changes via Fastify onSend hook
    app.addHook("onSend", async (request: any, reply: any, payload: unknown) => {
      const rawUrl = typeof request.url === "string" ? request.url : "";
      const pathname = rawUrl.split("?", 1)[0];

      if (
        (pathname === "/local/save-slots/select" || pathname === "/local/save-slots/delete") &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300
      ) {
        reset();
        return payload;
      }

      if (!pathname.startsWith("/kcsapi/")) {
        return payload;
      }

      const now = Date.now();
      const requestBody = sanitizeRequestBody(request.body);
      const method = String(request.method || "POST").toUpperCase();
      lastRequests.set(pathname, { at: now, method, body: requestBody });

      const envelope = parseKcsPayload(payload);
      const apiResult = envelope && typeof envelope.api_result === "number" ? envelope.api_result : null;
      const hasData = Boolean(envelope && Object.prototype.hasOwnProperty.call(envelope, "api_data") && envelope.api_data !== undefined);

      recordTraceEntry({
        at: now,
        method,
        pathname,
        requestBody,
        statusCode: Number(reply.statusCode || 200),
        apiResult,
        hasData
      });

      if (apiResult === 1) {
        recordResponse(pathname, requestBody, envelope?.api_data);
      }

      return payload;
    });
  }

  return {
    register,
    reset,
    clearTrace,
    recordResponse,
    getDataSlice,
    getResponse,
    getRequest,
    getStatus,
    queryTrace,
    isLocalBridgeMounted: () => localBridgeMounted
  };
}
