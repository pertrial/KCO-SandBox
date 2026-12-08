import type { SqliteLike } from "./contract.js";
import type { FastifyLike } from "./kcps-bridge.js";
import { getClockState } from "./virtual-clock.js";

export type DamageState = "healthy" | "shoha" | "chuha" | "taiha";

type StateStoreWithDb = {
  db: SqliteLike;
  hasAccount(): boolean;
  getSave(): any;
};

type Row = Record<string, unknown>;

export function computeDamageHp(maxHp: number, damageState: DamageState): number {
  const safeMax = Math.max(1, Math.trunc(Number(maxHp) || 1));
  switch (damageState) {
    case "taiha":
      return Math.max(1, Math.floor(safeMax * 0.25));
    case "chuha":
      return Math.max(1, Math.floor(safeMax * 0.5));
    case "shoha":
      return Math.max(1, Math.floor(safeMax * 0.75));
    case "healthy":
      return safeMax;
  }
}

export function isDamageState(value: unknown): value is DamageState {
  return value === "healthy" || value === "shoha" || value === "chuha" || value === "taiha";
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asOptionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.trunc(n);
}

function normalizeDeckIds(ids: number[], minSlots = 6): number[] {
  const slotCount = ids.length === 7 ? 7 : Math.max(6, minSlots);
  const assigned = ids
    .map((id) => Math.trunc(Number(id)))
    .filter((id) => Number.isFinite(id) && id > 0)
    .slice(0, slotCount);
  return [...assigned, ...Array(slotCount - assigned.length).fill(-1)];
}

export function registerStateSeederRoutes(app: FastifyLike, stateStore: StateStoreWithDb) {
  function requireAccount(reply: any): boolean {
    if (!stateStore.hasAccount()) {
      reply.code(409).header("cache-control", "no-store").send({
        error: "No local account has been registered yet."
      });
      return false;
    }
    return true;
  }

  app.get("/__sandbox/state/summary", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    if (!stateStore.hasAccount()) {
      return {
        hasAccount: false,
        player: null,
        materials: null,
        fleets: [],
        ships: [],
        repairDocks: [],
        buildDocks: [],
        activeQuests: [],
        expeditionRuns: [],
        clock: getClockState()
      };
    }

    const db = stateStore.db;
    const playerRow = db.prepare("SELECT * FROM players WHERE id = 1").get() as Row | undefined;
    const matRow = db.prepare("SELECT * FROM materials WHERE player_id = 1").get() as Row | undefined;
    const deckRows = db.prepare("SELECT * FROM decks ORDER BY id").all() as Row[];
    const shipRows = db.prepare("SELECT * FROM ships ORDER BY id").all() as Row[];
    const repairRows = db.prepare("SELECT * FROM repair_docks ORDER BY id").all() as Row[];
    const buildRows = db.prepare("SELECT * FROM build_docks ORDER BY id").all() as Row[];
    const questRows = db.prepare("SELECT * FROM quests WHERE active = 1 ORDER BY id").all() as Row[];
    const expRows = db.prepare("SELECT * FROM expedition_runs ORDER BY deck_id").all() as Row[];

    return {
      hasAccount: true,
      player: playerRow
        ? {
            id: Number(playerRow.id),
            worldId: Number(playerRow.world_id),
            nickname: String(playerRow.nickname),
            level: Number(playerRow.level),
            exp: Number(playerRow.exp),
            combinedFleet: Number(playerRow.combined_fleet),
            unlockedDecks: Number(playerRow.unlocked_decks),
            maxChara: Number(playerRow.max_chara),
            maxSlotItem: Number(playerRow.max_slotitem)
          }
        : null,
      materials: matRow
        ? {
            fuel: Number(matRow.fuel),
            ammo: Number(matRow.ammo),
            steel: Number(matRow.steel),
            bauxite: Number(matRow.bauxite),
            buildKit: Number(matRow.build_kit),
            repairKit: Number(matRow.repair_kit),
            devmat: Number(matRow.devmat),
            screw: Number(matRow.screw),
            lastRecoveryAt: Number(matRow.last_recovery_at)
          }
        : null,
      fleets: deckRows.map((row) => ({
        id: Number(row.id),
        name: String(row.name),
        shipIds: parseJsonSafe<number[]>(row.ship_ids_json, [-1, -1, -1, -1, -1, -1]),
        missionState: parseJsonSafe(row.mission_json, { state: 0, missionId: 0, completeTime: 0 })
      })),
      ships: shipRows.map((row) => ({
        id: Number(row.id),
        masterId: Number(row.master_id),
        level: Number(row.level),
        hp: Number(row.hp),
        maxHp: Number(row.max_hp),
        cond: Number(row.condition),
        fuel: Number(row.fuel),
        maxFuel: Number(row.max_fuel),
        ammo: Number(row.ammo),
        maxAmmo: Number(row.max_ammo),
        locked: Number(row.locked),
        sallyArea: Number(row.sally_area)
      })),
      repairDocks: repairRows.map((row) => ({
        id: Number(row.id),
        state: Number(row.state),
        shipId: Number(row.ship_id),
        completeTime: Number(row.complete_time)
      })),
      buildDocks: buildRows.map((row) => ({
        id: Number(row.id),
        state: Number(row.state),
        resultMasterId: Number(row.result_master_id),
        completeTime: Number(row.complete_time)
      })),
      activeQuests: questRows.map((row) => ({
        id: Number(row.id),
        active: Number(row.active),
        progress: Number(row.progress),
        completed: Number(row.completed),
        periodKey: String(row.period_key),
        progressJson: parseJsonSafe(row.progress_json, {})
      })),
      expeditionRuns: expRows.map((row) => ({
        deckId: Number(row.deck_id),
        missionId: Number(row.mission_id),
        status: String(row.status),
        startedAt: Number(row.started_at),
        completeAt: Number(row.complete_at)
      })),
      clock: getClockState()
    };
  });

  app.post("/__sandbox/state/ship", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const shipId = asOptionalInt(body.shipId);
    if (!shipId || shipId <= 0) {
      return reply.code(400).send({ error: "shipId must be a positive integer" });
    }
    if (body.damageState !== undefined && !isDamageState(body.damageState)) {
      return reply.code(400).send({ error: "damageState must be one of healthy|shoha|chuha|taiha" });
    }

    const db = stateStore.db;
    const existing = db.prepare("SELECT * FROM ships WHERE id = ?").get(shipId) as Row | undefined;
    if (!existing) {
      return reply.code(404).send({ error: `Ship ${shipId} not found` });
    }

    const nextMaxHp = Math.max(1, asOptionalInt(body.maxHp) ?? Number(existing.max_hp));
    let nextHp = Number(existing.hp);
    if (isDamageState(body.damageState)) {
      nextHp = computeDamageHp(nextMaxHp, body.damageState);
    } else if (body.hp !== undefined) {
      const parsedHp = asOptionalInt(body.hp);
      if (parsedHp === undefined) return reply.code(400).send({ error: "hp must be a finite number" });
      nextHp = Math.max(0, Math.min(nextMaxHp, parsedHp));
    } else if (nextHp > nextMaxHp) {
      nextHp = nextMaxHp;
    }

    const condRaw = body.condition !== undefined ? body.condition : body.cond;
    const nextCondition = condRaw !== undefined
      ? Math.max(0, Math.min(100, asOptionalInt(condRaw) ?? Number(existing.condition)))
      : Number(existing.condition);
    const nextFuel = body.fuel !== undefined
      ? Math.max(0, asOptionalInt(body.fuel) ?? Number(existing.fuel))
      : Number(existing.fuel);
    const nextAmmo = body.ammo !== undefined
      ? Math.max(0, asOptionalInt(body.ammo) ?? Number(existing.ammo))
      : Number(existing.ammo);
    const nextLevel = body.level !== undefined
      ? Math.max(1, Math.min(185, asOptionalInt(body.level) ?? Number(existing.level)))
      : Number(existing.level);
    const nextLocked = body.locked !== undefined
      ? (body.locked === true || Number(body.locked) === 1 ? 1 : 0)
      : Number(existing.locked);
    const nextSallyArea = body.sallyArea !== undefined
      ? Math.max(0, asOptionalInt(body.sallyArea) ?? Number(existing.sally_area))
      : Number(existing.sally_area);

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE ships
        SET hp = ?, max_hp = ?, condition = ?, fuel = ?, ammo = ?, level = ?, locked = ?, sally_area = ?
        WHERE id = ?
      `).run(nextHp, nextMaxHp, nextCondition, nextFuel, nextAmmo, nextLevel, nextLocked, nextSallyArea, shipId);
    });
    tx();

    const updated = db.prepare("SELECT * FROM ships WHERE id = ?").get(shipId) as Row;
    return {
      ok: true,
      ship: {
        id: Number(updated.id),
        masterId: Number(updated.master_id),
        level: Number(updated.level),
        hp: Number(updated.hp),
        maxHp: Number(updated.max_hp),
        cond: Number(updated.condition),
        condition: Number(updated.condition),
        fuel: Number(updated.fuel),
        ammo: Number(updated.ammo),
        locked: Number(updated.locked),
        sallyArea: Number(updated.sally_area)
      }
    };
  });

  app.post("/__sandbox/state/fleet", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const deckId = asOptionalInt(body.deckId);
    if (!deckId || deckId < 1 || deckId > 4) {
      return reply.code(400).send({ error: "deckId must be an integer between 1 and 4" });
    }
    if (body.damageState !== undefined && !isDamageState(body.damageState)) {
      return reply.code(400).send({ error: "damageState must be one of healthy|shoha|chuha|taiha" });
    }

    const db = stateStore.db;
    const deckRow = db.prepare("SELECT * FROM decks WHERE id = ?").get(deckId) as Row | undefined;
    if (!deckRow) {
      return reply.code(404).send({ error: `Deck ${deckId} not found` });
    }

    let shipIds = parseJsonSafe<number[]>(deckRow.ship_ids_json, [-1, -1, -1, -1, -1, -1]);
    if (body.shipIds !== undefined) {
      if (!Array.isArray(body.shipIds)) {
        return reply.code(400).send({ error: "shipIds must be an array of ship IDs" });
      }
      const normalized = normalizeDeckIds(body.shipIds as number[]);
      for (const id of normalized) {
        if (id > 0) {
          const exists = db.prepare("SELECT id FROM ships WHERE id = ?").get(id);
          if (!exists) {
            return reply.code(404).send({ error: `Ship ${id} not found` });
          }
        }
      }
      shipIds = normalized;
    }

    const condRaw = body.condition !== undefined ? body.condition : body.cond;
    const targetCondition = condRaw !== undefined ? Math.max(0, Math.min(100, asOptionalInt(condRaw) ?? 49)) : undefined;
    const fillSupply = body.fillSupply === true;
    const damageState = isDamageState(body.damageState) ? body.damageState : undefined;

    const tx = db.transaction(() => {
      if (body.shipIds !== undefined) {
        db.prepare("UPDATE decks SET ship_ids_json = ? WHERE id = ?").run(JSON.stringify(shipIds), deckId);
      }
      const activeIds = shipIds.filter((id) => id > 0);
      for (const id of activeIds) {
        const shipRow = db.prepare("SELECT hp, max_hp, condition, fuel, max_fuel, ammo, max_ammo FROM ships WHERE id = ?").get(id) as Row | undefined;
        if (!shipRow) continue;
        const maxHp = Number(shipRow.max_hp);
        const hp = damageState ? computeDamageHp(maxHp, damageState) : Number(shipRow.hp);
        const condition = targetCondition !== undefined ? targetCondition : Number(shipRow.condition);
        const fuel = fillSupply ? Number(shipRow.max_fuel) : Number(shipRow.fuel);
        const ammo = fillSupply ? Number(shipRow.max_ammo) : Number(shipRow.ammo);
        db.prepare("UPDATE ships SET hp = ?, condition = ?, fuel = ?, ammo = ? WHERE id = ?")
          .run(hp, condition, fuel, ammo, id);
      }
    });
    tx();

    const activeIds = shipIds.filter((id) => id > 0);
    const updatedShips = activeIds
      .map((id) => db.prepare("SELECT id, master_id, level, hp, max_hp, condition, fuel, ammo, locked FROM ships WHERE id = ?").get(id) as Row | undefined)
      .filter((row): row is Row => Boolean(row))
      .map((row) => ({
        id: Number(row.id),
        masterId: Number(row.master_id),
        level: Number(row.level),
        hp: Number(row.hp),
        maxHp: Number(row.max_hp),
        cond: Number(row.condition),
        fuel: Number(row.fuel),
        ammo: Number(row.ammo),
        locked: Number(row.locked)
      }));

    return {
      ok: true,
      deck: {
        id: deckId,
        name: String(deckRow.name),
        shipIds
      },
      ships: updatedShips
    };
  });

  app.post("/__sandbox/state/dock", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const kind = body.kind;
    const dockId = asOptionalInt(body.dockId);
    if (kind !== "repair" && kind !== "build") {
      return reply.code(400).send({ error: "kind must be 'repair' or 'build'" });
    }
    if (!dockId || dockId < 1 || dockId > 4) {
      return reply.code(400).send({ error: "dockId must be an integer between 1 and 4" });
    }

    const db = stateStore.db;
    let computedCompleteTime: number | undefined;
    if (body.remainingSeconds !== undefined) {
      const sec = Number(body.remainingSeconds);
      if (!Number.isFinite(sec)) return reply.code(400).send({ error: "remainingSeconds must be a finite number" });
      computedCompleteTime = Math.max(0, Math.trunc(Date.now() + sec * 1000));
    } else if (body.completeTime !== undefined) {
      const ct = asOptionalInt(body.completeTime);
      if (ct === undefined) return reply.code(400).send({ error: "completeTime must be a finite number" });
      computedCompleteTime = Math.max(0, ct);
    }

    if (kind === "repair") {
      const existing = db.prepare("SELECT * FROM repair_docks WHERE id = ?").get(dockId) as Row | undefined;
      const nextShipId = asOptionalInt(body.shipId) ?? Number(existing?.ship_id ?? 0);
      const nextCompleteTime = computedCompleteTime ?? Number(existing?.complete_time ?? 0);
      const nextState = asOptionalInt(body.state) ?? Number(existing?.state ?? 0);

      const tx = db.transaction(() => {
        if (existing) {
          db.prepare("UPDATE repair_docks SET ship_id = ?, complete_time = ?, state = ? WHERE id = ?")
            .run(nextShipId, nextCompleteTime, nextState, dockId);
        } else {
          db.prepare("INSERT INTO repair_docks (id, ship_id, complete_time, state) VALUES (?, ?, ?, ?)")
            .run(dockId, nextShipId, nextCompleteTime, nextState);
        }
      });
      tx();

      return {
        ok: true,
        kind,
        dock: {
          id: dockId,
          state: nextState,
          shipId: nextShipId,
          completeTime: nextCompleteTime
        }
      };
    }

    const existing = db.prepare("SELECT * FROM build_docks WHERE id = ?").get(dockId) as Row | undefined;
    const nextResultMasterId = asOptionalInt(body.resultMasterId ?? body.shipId) ?? Number(existing?.result_master_id ?? 0);
    const nextCompleteTime = computedCompleteTime ?? Number(existing?.complete_time ?? 0);
    const nextState = asOptionalInt(body.state) ?? Number(existing?.state ?? 0);
    const recipeJson = typeof existing?.recipe_json === "string" ? existing.recipe_json : "{}";

    const tx = db.transaction(() => {
      if (existing) {
        db.prepare("UPDATE build_docks SET result_master_id = ?, complete_time = ?, state = ? WHERE id = ?")
          .run(nextResultMasterId, nextCompleteTime, nextState, dockId);
      } else {
        db.prepare("INSERT INTO build_docks (id, recipe_json, result_master_id, complete_time, state) VALUES (?, ?, ?, ?, ?)")
          .run(dockId, recipeJson, nextResultMasterId, nextCompleteTime, nextState);
      }
    });
    tx();

    return {
      ok: true,
      kind,
      dock: {
        id: dockId,
        state: nextState,
        resultMasterId: nextResultMasterId,
        completeTime: nextCompleteTime
      }
    };
  });

  app.post("/__sandbox/state/expedition", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const deckId = asOptionalInt(body.deckId);
    if (!deckId || deckId < 1 || deckId > 4) {
      return reply.code(400).send({ error: "deckId must be an integer between 1 and 4" });
    }

    const db = stateStore.db;
    const existingRun = db.prepare("SELECT * FROM expedition_runs WHERE deck_id = ?").get(deckId) as Row | undefined;
    if (!existingRun) {
      if (body.status === "idle" || body.status === "clear") {
        const tx = db.transaction(() => {
          db.prepare("UPDATE decks SET mission_json = ? WHERE id = ?")
            .run(JSON.stringify({ state: 0, missionId: 0, completeTime: 0 }), deckId);
        });
        tx();
        return {
          ok: true,
          deckId,
          missionId: 0,
          status: "idle",
          completeAt: 0,
          mission: [0, 0, 0, 0]
        };
      }
      return reply.code(404).send({ error: `No expedition run found for deck ${deckId}` });
    }

    const now = Date.now();
    let targetCompleteAt = Number(existingRun.complete_at);
    if (body.remainingSeconds !== undefined) {
      const sec = Number(body.remainingSeconds);
      if (!Number.isFinite(sec)) return reply.code(400).send({ error: "remainingSeconds must be a finite number" });
      targetCompleteAt = Math.max(0, Math.trunc(now + sec * 1000));
    } else if (body.completeTime !== undefined) {
      const ct = asOptionalInt(body.completeTime);
      if (ct === undefined) return reply.code(400).send({ error: "completeTime must be a finite number" });
      targetCompleteAt = Math.max(0, ct);
    }

    const targetStatus = typeof body.status === "string" && body.status.trim()
      ? body.status.trim()
      : String(existingRun.status);
    const missionId = Number(existingRun.mission_id);
    const missionStateObj = targetStatus === "claimed" || targetStatus === "idle"
      ? { state: 0, missionId: 0, completeTime: 0 }
      : {
          state: targetStatus === "returning" || targetCompleteAt <= now ? 2 : 1,
          missionId,
          completeTime: targetCompleteAt
        };

    const tx = db.transaction(() => {
      if (targetStatus === "idle") {
        db.prepare("DELETE FROM expedition_runs WHERE deck_id = ?").run(deckId);
      } else {
        db.prepare("UPDATE expedition_runs SET complete_at = ?, status = ? WHERE deck_id = ?")
          .run(targetCompleteAt, targetStatus, deckId);
      }
      // KCO stores decks.mission_json as { state, missionId, completeTime } which toDeck serializes to [state, missionId, completeTime, 0]
      db.prepare("UPDATE decks SET mission_json = ? WHERE id = ?")
        .run(JSON.stringify(missionStateObj), deckId);
    });
    tx();

    return {
      ok: true,
      deckId,
      missionId: missionStateObj.missionId,
      status: targetStatus,
      completeAt: missionStateObj.completeTime,
      mission: [missionStateObj.state, missionStateObj.missionId, missionStateObj.completeTime, 0]
    };
  });

  app.post("/__sandbox/state/quest", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const questId = asOptionalInt(body.questId);
    if (!questId || questId <= 0) {
      return reply.code(400).send({ error: "questId must be a positive integer" });
    }

    const db = stateStore.db;
    const existing = db.prepare("SELECT * FROM quests WHERE id = ?").get(questId) as Row | undefined;
    const nextActive = body.active !== undefined
      ? (body.active === true || Number(body.active) === 1 ? 1 : 0)
      : Number(existing?.active ?? 0);
    const nextProgress = body.progress !== undefined
      ? Math.max(0, asOptionalInt(body.progress) ?? Number(existing?.progress ?? 0))
      : Number(existing?.progress ?? 0);
    const nextCompleted = body.completed !== undefined
      ? (body.completed === true || Number(body.completed) === 1 ? 1 : 0)
      : Number(existing?.completed ?? 0);
    const nextPeriodKey = typeof body.periodKey === "string"
      ? body.periodKey
      : String(existing?.period_key ?? "");
    const nextProgressJson = body.progressJson !== undefined
      ? (typeof body.progressJson === "string" ? body.progressJson : JSON.stringify(body.progressJson))
      : String(existing?.progress_json ?? "{}");

    const tx = db.transaction(() => {
      if (existing) {
        db.prepare(`
          UPDATE quests
          SET active = ?, progress = ?, completed = ?, period_key = ?, progress_json = ?
          WHERE id = ?
        `).run(nextActive, nextProgress, nextCompleted, nextPeriodKey, nextProgressJson, questId);
      } else {
        db.prepare(`
          INSERT INTO quests (id, active, progress, completed, period_key, progress_json)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(questId, nextActive, nextProgress, nextCompleted, nextPeriodKey, nextProgressJson);
      }
    });
    tx();

    return {
      ok: true,
      quest: {
        id: questId,
        active: nextActive,
        progress: nextProgress,
        completed: nextCompleted,
        periodKey: nextPeriodKey,
        progressJson: parseJsonSafe(nextProgressJson, nextProgressJson)
      }
    };
  });

  app.post("/__sandbox/state/materials", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const columnMap: Array<[string, string]> = [
      ["fuel", "fuel"],
      ["ammo", "ammo"],
      ["steel", "steel"],
      ["bauxite", "bauxite"],
      ["buildKit", "build_kit"],
      ["repairKit", "repair_kit"],
      ["devmat", "devmat"],
      ["screw", "screw"]
    ];

    const updates: Array<{ col: string; value: number }> = [];
    for (const [key, col] of columnMap) {
      if (body[key] !== undefined) {
        const val = asOptionalInt(body[key]);
        if (val === undefined || val < 0) {
          return reply.code(400).send({ error: `${key} must be a non-negative integer` });
        }
        updates.push({ col, value: val });
      }
    }

    const db = stateStore.db;
    if (updates.length > 0) {
      const tx = db.transaction(() => {
        const setSql = updates.map((u) => `${u.col} = ?`).join(", ");
        db.prepare(`UPDATE materials SET ${setSql}, last_recovery_at = ? WHERE player_id = 1`)
          .run(...updates.map((u) => u.value), Date.now());
      });
      tx();
    }

    const matRow = db.prepare("SELECT * FROM materials WHERE player_id = 1").get() as Row | undefined;
    return {
      ok: true,
      materials: matRow
        ? {
            fuel: Number(matRow.fuel),
            ammo: Number(matRow.ammo),
            steel: Number(matRow.steel),
            bauxite: Number(matRow.bauxite),
            buildKit: Number(matRow.build_kit),
            repairKit: Number(matRow.repair_kit),
            devmat: Number(matRow.devmat),
            screw: Number(matRow.screw),
            lastRecoveryAt: Number(matRow.last_recovery_at)
          }
        : null
    };
  });

  app.post("/__sandbox/state/airbase", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!requireAccount(reply)) return;

    const body = (request.body ?? {}) as Record<string, unknown>;
    const areaId = asOptionalInt(body.areaId);
    const baseId = asOptionalInt(body.baseId);
    if (!areaId || areaId <= 0 || !baseId || baseId <= 0) {
      return reply.code(400).send({ error: "areaId and baseId must be positive integers" });
    }

    const db = stateStore.db;
    const baseRow = db.prepare("SELECT * FROM air_bases WHERE area_id = ? AND base_id = ?").get(areaId, baseId) as Row | undefined;
    if (!baseRow) {
      return reply.code(404).send({ error: `Air base (${areaId}, ${baseId}) not found` });
    }

    const squadronId = asOptionalInt(body.squadronId);
    const actionKind = asOptionalInt(body.actionKind);
    const condition = asOptionalInt(body.condition);
    const count = asOptionalInt(body.count);

    if (squadronId !== undefined) {
      const sq = db.prepare(
        "SELECT * FROM air_base_squadrons WHERE area_id = ? AND base_id = ? AND squadron_id = ?"
      ).get(areaId, baseId, squadronId);
      if (!sq) {
        return reply.code(404).send({ error: `Squadron ${squadronId} not found in air base (${areaId}, ${baseId})` });
      }
    }

    const tx = db.transaction(() => {
      if (actionKind !== undefined) {
        db.prepare("UPDATE air_bases SET action_kind = ? WHERE area_id = ? AND base_id = ?")
          .run(actionKind, areaId, baseId);
      }

      if (condition !== undefined || count !== undefined) {
        const targetSquadrons = squadronId !== undefined
          ? (db.prepare(
              "SELECT * FROM air_base_squadrons WHERE area_id = ? AND base_id = ? AND squadron_id = ?"
            ).all(areaId, baseId, squadronId) as Row[])
          : (db.prepare(
              "SELECT * FROM air_base_squadrons WHERE area_id = ? AND base_id = ?"
            ).all(areaId, baseId) as Row[]);

        const now = Date.now();
        for (const sq of targetSquadrons) {
          const maxCount = Number(sq.max_count);
          const nextCond = condition !== undefined ? Math.max(0, Math.min(3, condition)) : Number(sq.condition);
          const nextCount = count !== undefined
            ? Math.max(0, maxCount > 0 ? Math.min(maxCount, count) : count)
            : Number(sq.count);
          const nextCondUpdatedAt = condition !== undefined ? now : Number(sq.condition_updated_at);
          db.prepare(`
            UPDATE air_base_squadrons
            SET condition = ?, count = ?, condition_updated_at = ?
            WHERE area_id = ? AND base_id = ? AND squadron_id = ?
          `).run(nextCond, nextCount, nextCondUpdatedAt, areaId, baseId, Number(sq.squadron_id));
        }
      }
    });
    tx();

    const updatedBase = db.prepare("SELECT * FROM air_bases WHERE area_id = ? AND base_id = ?").get(areaId, baseId) as Row;
    const updatedSquadrons = db.prepare(
      "SELECT * FROM air_base_squadrons WHERE area_id = ? AND base_id = ? ORDER BY squadron_id"
    ).all(areaId, baseId) as Row[];

    return {
      ok: true,
      airBase: {
        areaId: Number(updatedBase.area_id),
        baseId: Number(updatedBase.base_id),
        name: String(updatedBase.name),
        actionKind: Number(updatedBase.action_kind)
      },
      squadrons: updatedSquadrons.map((sq) => ({
        squadronId: Number(sq.squadron_id),
        slotItemId: Number(sq.slot_item_id),
        state: Number(sq.state),
        count: Number(sq.count),
        maxCount: Number(sq.max_count),
        condition: Number(sq.condition)
      }))
    };
  });
}
