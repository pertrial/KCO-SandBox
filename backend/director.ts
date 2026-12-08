import { randomUUID } from "node:crypto";
import type { SqliteLike } from "./contract.js";
import type { FastifyLike } from "./kcps-bridge.js";
import { computeDamageHp, type DamageState } from "./state-seeder.js";

export type KcsapiFaultRule = {
  id: string;
  type: "kcsapi_fault";
  pathPrefix: string;
  delayMs?: number;
  httpStatus?: number;
  apiResult?: number;
  apiResultMsg?: string;
  remaining?: number;
};

export type ForceBattleDamageRule = {
  id: string;
  type: "force_battle_damage";
  pathPrefix?: string;
  slotIndex: number;
  damageState?: Exclude<DamageState, "healthy"> | "healthy";
  targetHp?: number;
  remaining?: number;
};

export type OverrideResponseRule = {
  id: string;
  type: "override_response";
  pathPrefix: string;
  patch: Record<string, unknown>;
  remaining?: number;
};

export type DirectorRule = KcsapiFaultRule | ForceBattleDamageRule | OverrideResponseRule;

export type DirectorOptions = {
  stateStore: {
    db: SqliteLike;
    hasAccount(): boolean;
  };
  responseFormat: "svdata" | "json";
};

const BATTLE_PACKET_PATTERN =
  /^\/kcsapi\/api_req_(sortie|battle_midnight|combined_battle|practice)\/(battle|battle_water|each_battle|each_battle_water|airbattle|ld_airbattle|ld_shooting|night_to_day|ec_battle|ec_night_to_day|ec_midnight_battle|midnight_battle|sp_midnight|midnight_battle_water)$/;

function normalizeKcsPrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed) return "/kcsapi/";
  if (trimmed.startsWith("/kcsapi/")) return trimmed;
  if (trimmed.startsWith("/")) return `/kcsapi${trimmed}`;
  return `/kcsapi/${trimmed}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key] as Record<string, unknown>, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function decodePayload(payload: unknown): { isSvdata: boolean; envelope: Record<string, unknown> } | null {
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
  const isSvdata = trimmed.startsWith("svdata=");
  const jsonText = isSvdata ? trimmed.slice("svdata=".length) : trimmed;
  if (!jsonText.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(jsonText);
    if (!isPlainObject(parsed)) return null;
    return { isSvdata, envelope: parsed };
  } catch {
    return null;
  }
}

function encodePayload(envelope: Record<string, unknown>, isSvdata: boolean): string {
  const json = JSON.stringify(envelope);
  return isSvdata ? `svdata=${json}` : json;
}

function consumeRule(rules: DirectorRule[], rule: DirectorRule) {
  if (rule.remaining === undefined) return;
  rule.remaining -= 1;
  if (rule.remaining <= 0) {
    const index = rules.indexOf(rule);
    if (index >= 0) rules.splice(index, 1);
  }
}

export function createSandboxDirector(options: DirectorOptions) {
  const rules: DirectorRule[] = [];

  function reset() {
    rules.length = 0;
  }

  function listRules() {
    return rules.map((rule) => ({ ...rule }));
  }

  function addRule(raw: Record<string, unknown>): { ok: true; rule: DirectorRule } | { ok: false; error: string } {
    const type = raw.type;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : randomUUID();
    let remaining: number | undefined;
    if (raw.remaining !== undefined && raw.remaining !== null) {
      const rem = Math.trunc(Number(raw.remaining));
      if (!Number.isFinite(rem) || rem <= 0) {
        return { ok: false, error: "remaining must be a positive integer when provided" };
      }
      remaining = rem;
    }

    if (type === "kcsapi_fault") {
      if (typeof raw.pathPrefix !== "string" || !raw.pathPrefix.trim()) {
        return { ok: false, error: "kcsapi_fault requires a non-empty pathPrefix" };
      }
      const rule: KcsapiFaultRule = {
        id,
        type: "kcsapi_fault",
        pathPrefix: normalizeKcsPrefix(raw.pathPrefix),
        ...(raw.delayMs !== undefined ? { delayMs: Math.max(0, Math.trunc(Number(raw.delayMs) || 0)) } : {}),
        ...(raw.httpStatus !== undefined ? { httpStatus: Math.max(100, Math.min(599, Math.trunc(Number(raw.httpStatus) || 200))) } : {}),
        ...(raw.apiResult !== undefined ? { apiResult: Math.trunc(Number(raw.apiResult)) } : {}),
        ...(typeof raw.apiResultMsg === "string" ? { apiResultMsg: raw.apiResultMsg } : {}),
        ...(remaining !== undefined ? { remaining } : {})
      };
      rules.push(rule);
      return { ok: true, rule };
    }

    if (type === "force_battle_damage") {
      const slotIndex = Math.trunc(Number(raw.slotIndex));
      if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 7) {
        return { ok: false, error: "force_battle_damage requires slotIndex (1-based integer 1..7)" };
      }
      if (
        raw.damageState !== undefined &&
        !["healthy", "shoha", "chuha", "taiha"].includes(String(raw.damageState))
      ) {
        return { ok: false, error: "damageState must be one of taiha|chuha|shoha|healthy" };
      }
      const rule: ForceBattleDamageRule = {
        id,
        type: "force_battle_damage",
        ...(typeof raw.pathPrefix === "string" && raw.pathPrefix.trim()
          ? { pathPrefix: normalizeKcsPrefix(raw.pathPrefix) }
          : {}),
        slotIndex,
        ...(raw.damageState !== undefined ? { damageState: raw.damageState as ForceBattleDamageRule["damageState"] } : {}),
        ...(raw.targetHp !== undefined ? { targetHp: Math.max(0, Math.trunc(Number(raw.targetHp) || 0)) } : {}),
        ...(remaining !== undefined ? { remaining } : {})
      };
      rules.push(rule);
      return { ok: true, rule };
    }

    if (type === "override_response") {
      if (typeof raw.pathPrefix !== "string" || !raw.pathPrefix.trim()) {
        return { ok: false, error: "override_response requires a non-empty pathPrefix" };
      }
      if (!isPlainObject(raw.patch)) {
        return { ok: false, error: "override_response requires a plain object patch" };
      }
      const rule: OverrideResponseRule = {
        id,
        type: "override_response",
        pathPrefix: normalizeKcsPrefix(raw.pathPrefix),
        patch: raw.patch,
        ...(remaining !== undefined ? { remaining } : {})
      };
      rules.push(rule);
      return { ok: true, rule };
    }

    return { ok: false, error: "Unsupported rule type. Expected kcsapi_fault | force_battle_damage | override_response" };
  }

  function deleteRules(id?: string): number {
    if (!id) {
      const removed = rules.length;
      rules.length = 0;
      return removed;
    }
    const before = rules.length;
    for (let i = rules.length - 1; i >= 0; i--) {
      if (rules[i].id === id) rules.splice(i, 1);
    }
    return before - rules.length;
  }

  function resolveActiveSortieShip(slotIndex: number, apiData: Record<string, unknown>, requestBody: unknown) {
    if (!options.stateStore.hasAccount()) return null;
    const db = options.stateStore.db;
    let deckId = 0;
    try {
      const sortieRow = db.prepare("SELECT deck_id FROM sortie_sessions WHERE id = 1").get() as { deck_id?: unknown } | undefined;
      if (sortieRow && Number(sortieRow.deck_id) > 0) {
        deckId = Number(sortieRow.deck_id);
      }
    } catch {
      // ignore
    }
    if (!deckId && Number(apiData.api_deck_id) > 0) {
      deckId = Math.trunc(Number(apiData.api_deck_id));
    }
    if (!deckId && isPlainObject(requestBody) && Number(requestBody.api_deck_id) > 0) {
      deckId = Math.trunc(Number(requestBody.api_deck_id));
    }
    if (!deckId) deckId = 1;

    const deckRow = db.prepare("SELECT ship_ids_json FROM decks WHERE id = ?").get(deckId) as { ship_ids_json?: unknown } | undefined;
    if (!deckRow || typeof deckRow.ship_ids_json !== "string") return null;
    let shipIds: number[] = [];
    try {
      const parsed = JSON.parse(deckRow.ship_ids_json);
      if (Array.isArray(parsed)) shipIds = parsed.map((v) => Math.trunc(Number(v)));
    } catch {
      return null;
    }
    const shipId = shipIds[slotIndex - 1] ?? -1;
    if (!Number.isInteger(shipId) || shipId <= 0) return null;
    const shipRow = db.prepare("SELECT id, hp, max_hp FROM ships WHERE id = ?").get(shipId) as
      { id: number; hp: number; max_hp: number } | undefined;
    return shipRow ? { id: Number(shipRow.id), hp: Number(shipRow.hp), maxHp: Number(shipRow.max_hp) } : null;
  }

  function register(app: FastifyLike) {
    app.get("/__sandbox/director/rules", async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { rules: listRules() };
    });

    app.post("/__sandbox/director/rules", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const body = (request.body ?? {}) as Record<string, unknown>;
      const result = addRule(body);
      if (!result.ok) {
        return reply.code(400).send({ error: result.error });
      }
      return { ok: true, rule: result.rule, rulesCount: rules.length };
    });

    app.delete("/__sandbox/director/rules", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const queryId = typeof (request.query as { id?: unknown })?.id === "string"
        ? (request.query as { id: string }).id.trim()
        : undefined;
      const bodyId = isPlainObject(request.body) && typeof request.body.id === "string"
        ? request.body.id.trim()
        : undefined;
      const targetId = queryId || bodyId || undefined;
      const removed = deleteRules(targetId);
      return { ok: true, removed, rulesCount: rules.length };
    });

    app.delete("/__sandbox/director/rules/:id", async (request, reply) => {
      reply.header("cache-control", "no-store");
      const id = String((request.params as { id?: string })?.id ?? "").trim();
      const removed = deleteRules(id);
      return { ok: true, removed, rulesCount: rules.length };
    });

    app.addHook("preHandler", async (request: any, reply: any) => {
      const rawUrl = typeof request.url === "string" ? request.url : "";
      const pathname = rawUrl.split("?", 1)[0];
      if (!pathname.startsWith("/kcsapi/")) return;

      const faultRule = rules.find(
        (rule): rule is KcsapiFaultRule =>
          rule.type === "kcsapi_fault" && pathname.startsWith(rule.pathPrefix)
      );
      if (!faultRule) return;

      consumeRule(rules, faultRule);

      if (faultRule.delayMs && faultRule.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, faultRule.delayMs));
      }

      const httpStatus = faultRule.httpStatus ?? 200;
      const envelope = {
        api_result: faultRule.apiResult ?? 201,
        api_result_msg: faultRule.apiResultMsg ?? "Injected sandbox fault"
      };
      const isSvdata = options.responseFormat === "svdata";
      const serialized = encodePayload(envelope, isSvdata);
      const contentType = isSvdata ? "text/plain; charset=utf-8" : "application/json; charset=utf-8";

      return reply
        .code(httpStatus)
        .header("cache-control", "no-store")
        .type(contentType)
        .send(serialized);
    });

    app.addHook("onSend", async (request: any, reply: any, payload: unknown) => {
      const rawUrl = typeof request.url === "string" ? request.url : "";
      const pathname = rawUrl.split("?", 1)[0];
      if (!pathname.startsWith("/kcsapi/")) return payload;
      if (rules.length === 0) return payload;

      const battleRules = rules.filter((rule): rule is ForceBattleDamageRule => {
        if (rule.type !== "force_battle_damage") return false;
        return rule.pathPrefix
          ? pathname.startsWith(rule.pathPrefix)
          : BATTLE_PACKET_PATTERN.test(pathname);
      });

      const overrideRules = rules.filter(
        (rule): rule is OverrideResponseRule =>
          rule.type === "override_response" && pathname.startsWith(rule.pathPrefix)
      );

      if (battleRules.length === 0 && overrideRules.length === 0) return payload;

      const decoded = decodePayload(payload);
      if (!decoded) return payload;

      let mutated = false;
      const { envelope, isSvdata } = decoded;

      if (battleRules.length > 0 && envelope.api_result === 1 && isPlainObject(envelope.api_data)) {
        const apiData = envelope.api_data as Record<string, unknown>;
        for (const rule of battleRules) {
          consumeRule(rules, rule);
          const idx = rule.slotIndex - 1;
          const ship = resolveActiveSortieShip(rule.slotIndex, apiData, request.body);
          const fMaxArr = Array.isArray(apiData.api_f_maxhps) ? (apiData.api_f_maxhps as unknown[]) : null;
          const packetMaxHp = fMaxArr && Number.isFinite(Number(fMaxArr[idx])) && Number(fMaxArr[idx]) > 0
            ? Math.trunc(Number(fMaxArr[idx]))
            : 0;
          const maxHp = packetMaxHp || ship?.maxHp || 1;
          const newHp = rule.targetHp !== undefined
            ? Math.max(0, Math.min(maxHp > 1 ? maxHp : rule.targetHp, rule.targetHp))
            : computeDamageHp(maxHp, rule.damageState ?? "taiha");

          if (Array.isArray(apiData.api_f_nowhps) && idx >= 0 && idx < apiData.api_f_nowhps.length) {
            (apiData.api_f_nowhps as number[])[idx] = newHp;
            mutated = true;
          }
          if (ship) {
            try {
              options.stateStore.db.prepare("UPDATE ships SET hp = ? WHERE id = ?").run(newHp, ship.id);
            } catch {
              // ignore DB sync errors if table state is transient
            }
          }
        }
      }

      if (overrideRules.length > 0) {
        for (const rule of overrideRules) {
          consumeRule(rules, rule);
          const baseData = isPlainObject(envelope.api_data) ? (envelope.api_data as Record<string, unknown>) : {};
          envelope.api_data = deepMerge(baseData, rule.patch);
          mutated = true;
        }
      }

      if (!mutated) return payload;
      if (typeof reply.removeHeader === "function") {
        reply.removeHeader("content-length");
      }
      return encodePayload(envelope, isSvdata);
    });
  }

  return {
    register,
    reset,
    listRules,
    addRule,
    deleteRules
  };
}
