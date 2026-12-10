import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  advanceClock,
  freezeClock,
  getClockState,
  installVirtualClock,
  resetClock,
  setClockNow,
  setClockOffset,
  unfreezeClock
} from "./virtual-clock.js";
import { validateKcoContract, type LoadedKcoModules, type SqliteLike } from "./contract.js";
import { createSandboxDirector } from "./director.js";
import { createSandboxKcpsBridge, type FastifyLike, type KcoSerializers } from "./kcps-bridge.js";
import { registerSnapshotRoutes } from "./snapshots.js";
import { registerStateSeederRoutes } from "./state-seeder.js";

// Install virtual clock BEFORE dynamically importing any KCO module
installVirtualClock();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rawKcoRoot = process.env.KCO_ROOT?.trim();
if (!rawKcoRoot) {
  throw new Error(
    "KCO_ROOT environment variable is required. Set KCO_ROOT to your upstream KCO directory (e.g. KCO_ROOT=C:\\path\\to\\KCO)."
  );
}
const kcoRoot = path.resolve(rawKcoRoot);
const kcoGameDir = path.join(kcoRoot, "game");
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 3022);

const workDir = path.resolve(process.env.SANDBOX_WORK_DIR || path.resolve(__dirname, "../.work"));
mkdirSync(workDir, { recursive: true });

const databasePath = path.resolve(process.env.KANCOLLE_DB_PATH || path.join(workDir, "save.sqlite"));
const unknownLogPath = path.resolve(process.env.KANCOLLE_UNKNOWN_LOG || path.join(workDir, "unknown-api.jsonl"));
const responseFormat = process.env.KANCOLLE_RESPONSE_FORMAT === "json" ? "json" : "svdata";
const muteTestAudio = process.env.KANCOLLE_TEST_MUTE !== "0";
const chsInitial = process.env.SANDBOX_CHS === "1";

const eventArea = Math.trunc(Number(process.env.KANCOLLE_EVENT_AREA || 0));
const testEventMode = Number.isInteger(eventArea) && eventArea > 0;
const syntheticEventsEnabled = process.env.KANCOLLE_SYNTHETIC_EVENTS !== "0";

// Vanilla mod isolation paths so KCO_ROOT/.local is never mutated
const gameplayModFile = path.resolve(
  process.env.KANCOLLE_GAMEPLAY_MOD_FILE || path.join(workDir, "mods/gameplay-mods.json")
);
const modPackRoot = path.resolve(
  process.env.KANCOLLE_MOD_PACK_ROOT || path.join(workDir, "mods/packs")
);
const shutterSettingsPath = path.resolve(
  process.env.KANCOLLE_SHUTTER_SETTINGS_PATH || path.join(workDir, "mods/shutter-settings.json")
);
const downloadCacheDirOverride = path.resolve(
  process.env.KANCOLLE_DOWNLOAD_CACHE_DIR || path.join(workDir, "download-cache")
);

async function importKcoModule(relativePath: string): Promise<Record<string, unknown>> {
  const fullPath = path.join(kcoGameDir, relativePath);
  return (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
}

async function main() {
  const [
    appMod,
    saveSlotsMod,
    clientLayoutMod,
    manifestMod,
    gameplayProfileMod,
    chsMod,
    poiStateMod,
    serializersMod,
    masterDataMod,
    equipmentRulesMod,
    localEquipRulesMod,
    catalogMod
  ] = await Promise.all([
    importKcoModule("src/server/app.ts"),
    importKcoModule("src/state/save-slots.ts"),
    importKcoModule("src/resources/client-layout.ts"),
    importKcoModule("src/resources/manifest.ts"),
    importKcoModule("src/master/gameplay-profile.ts"),
    importKcoModule("src/master/chs.ts"),
    importKcoModule("src/kcsapi/poi-state.ts"),
    importKcoModule("src/kcsapi/serializers.ts"),
    importKcoModule("src/master/data.ts"),
    importKcoModule("src/kcsapi/equipment-rules.ts"),
    importKcoModule("src/master/local-equipment-rules.ts"),
    importKcoModule("src/master/catalog.ts")
  ]);

  const loadedModules: LoadedKcoModules = {
    app: appMod,
    saveSlots: saveSlotsMod,
    clientLayout: clientLayoutMod,
    manifest: manifestMod,
    gameplayProfile: gameplayProfileMod,
    chs: chsMod,
    poiState: poiStateMod,
    serializers: serializersMod
  };

  const buildApp = appMod.buildApp as (options: Record<string, unknown>) => Promise<FastifyLike & { listen: (opts: { port: number; host: string }) => Promise<string>; close: () => Promise<void> }>;
  const createSaveSlots = saveSlotsMod.createSaveSlots as (options: { databasePath: string; allowSyntheticEvents?: boolean }) => any;
  const resolveClientLayout = clientLayoutMod.resolveClientLayout as (root: string, env?: NodeJS.ProcessEnv) => { cacheDir: string; extraCacheDir: string; downloadCacheDir: string };
  const createResourceManifest = manifestMod.createResourceManifest as (cacheDir: string, extraCacheDir?: string) => Promise<unknown>;
  const DEFAULT_GAMEPLAY_PROFILE = gameplayProfileMod.DEFAULT_GAMEPLAY_PROFILE;
  const SYNTHETIC_EVENT_CAPABLE_PROFILE = gameplayProfileMod.SYNTHETIC_EVENT_CAPABLE_PROFILE;
  const syntheticEventProfile = gameplayProfileMod.syntheticEventProfile as ((areaId: number) => unknown) | undefined;
  const isChsEnabled = chsMod.isChsEnabled as () => boolean;
  const setChsEnabled = chsMod.setChsEnabled as (value: boolean) => void;
  const buildPoiMasters = poiStateMod.buildPoiMasters as () => unknown;
  const serializers = serializersMod as unknown as KcoSerializers;

  // Set initial CHS mode (defaults to false / Japanese)
  setChsEnabled(chsInitial);

  const layoutEnv: NodeJS.ProcessEnv = {
    ...process.env,
    KANCOLLE_DOWNLOAD_CACHE_DIR: downloadCacheDirOverride
  };
  const { cacheDir, extraCacheDir, downloadCacheDir } = resolveClientLayout(kcoGameDir, layoutEnv);
  const resourceManifest = await createResourceManifest(cacheDir, extraCacheDir);

  const gameplayProfile = testEventMode && typeof syntheticEventProfile === "function"
    ? syntheticEventProfile(eventArea)
    : syntheticEventsEnabled
      ? SYNTHETIC_EVENT_CAPABLE_PROFILE
      : DEFAULT_GAMEPLAY_PROFILE;

  const saveSlotsOptions = {
    databasePath,
    allowSyntheticEvents: testEventMode || syntheticEventsEnabled
  };

  const slotContainer = {
    currentSaveSlots: createSaveSlots(saveSlotsOptions)
  };

  const stateStoreProxy: any = new Proxy({}, {
    get(_target, prop) {
      const store = slotContainer.currentSaveSlots.stateStore;
      const value = Reflect.get(store, prop);
      return typeof value === "function"
        ? (...args: unknown[]) => Reflect.get(slotContainer.currentSaveSlots.stateStore, prop).apply(slotContainer.currentSaveSlots.stateStore, args)
        : value;
    }
  });

  const saveSlotsProxy: any = new Proxy({}, {
    get(_target, prop) {
      if (prop === "stateStore") return stateStoreProxy;
      const slots = slotContainer.currentSaveSlots;
      const value = Reflect.get(slots, prop);
      return typeof value === "function"
        ? (...args: unknown[]) => Reflect.get(slotContainer.currentSaveSlots, prop).apply(slotContainer.currentSaveSlots, args)
        : value;
    }
  });

  if (testEventMode && stateStoreProxy.hasAccount()) {
    const activation = stateStoreProxy.setActiveEventArea(eventArea);
    if (!activation.ok) {
      console.warn(`[kco-sandbox] Could not activate event area ${eventArea}: ${activation.error}`);
    }
  }

  const app = await buildApp({
    cacheDir,
    extraCacheDir,
    downloadCacheDir,
    stateStore: stateStoreProxy,
    saveSlots: saveSlotsProxy,
    unknownLogPath,
    logGameRequests: process.env.KC_LAUNCHER_MANAGED === "1",
    responseFormat,
    muteTestAudio,
    gameplayProfile,
    gameplayModFile,
    modPackRoot,
    shutterMod: { settingsPath: shutterSettingsPath }
  });

  // Compatibility shim for KanColle HTML5 slot_deprive & slotset_ex into SLOT_EX:
  // 1) HTML5 client sends the exact sentinel api_set_idx="-1" (or api_unset_idx="-1") when
  //    *_slot_kind="1", whereas upstream KCO 0.2.3 validates indices in 0..4 and ignores index
  //    when kind==="extra". All other negative/invalid indices (-2, -99, etc.) are NOT rewritten
  //    so KCO request validation rejects them normally.
  // 2) Upstream KCO 0.2.3 ignores api_mst_equip_exslot (e.g. type 27 medium bulge) whenever
  //    api_mst_equip_exslot_ship has an additive bonus entry (e.g. 268 北方迷彩), falsely rejecting
  //    ships like 初月改二 (968) & 雪風改二 (656) that can normally equip type 27 in SLOT_EX.
  //    We strictly enforce KCO's own validateSlotEquip(..., "normal") + workshop aircraft guard
  //    so incompatible ship types/models are NEVER allowed into SLOT_EX.
  const kcoMasterData = (masterDataMod.masterData ?? {}) as {
    api_mst_equip_exslot?: number[];
    api_mst_equip_exslot_ship?: Record<string, unknown>;
    api_mst_slotitem?: Array<{ api_id: number; api_type: number[] }>;
  };
  const validateSlotEquip = equipmentRulesMod.validateSlotEquip as (
    save: unknown,
    manifest: unknown,
    shipId: number,
    slotIndex: number,
    itemId: number,
    targetSlot: "normal" | "extra"
  ) => { ok: boolean; message?: string };
  const isWorkshopLandAircraft = localEquipRulesMod.isWorkshopLandAircraft as (
    shipMasterId: number,
    slotMaster: unknown
  ) => boolean;
  const buildSlotMasters = catalogMod.buildSlotMasters as (
    manifest: unknown
  ) => Array<{ api_id: number; api_type: number[] }>;
  const universalExslotTypes = new Set<number>(
    (kcoMasterData.api_mst_equip_exslot ?? []).map((n) => Number(n))
  );
  const exslotShipOverrides = kcoMasterData.api_mst_equip_exslot_ship ?? {};
  const slotMasterById = new Map<number, { api_id: number; api_type: number[] }>(
    buildSlotMasters(resourceManifest).map((item) => [Number(item.api_id), item])
  );

  app.addHook("preHandler", async (request: any, reply: any) => {
    const rawUrl = typeof request.url === "string" ? request.url : "";
    const body = request.body;
    if (!body || typeof body !== "object") return;
    if (rawUrl.startsWith("/kcsapi/api_req_kaisou/slot_deprive")) {
      // Strictly normalize ONLY the KanColle HTML5 sentinel "-1" for extra-slot kind "1".
      if (
        String(body.api_set_slot_kind ?? "").trim() === "1" &&
        String(body.api_set_idx ?? "").trim() === "-1"
      ) {
        body.api_set_idx = "0";
      }
      if (
        String(body.api_unset_slot_kind ?? "").trim() === "1" &&
        String(body.api_unset_idx ?? "").trim() === "-1"
      ) {
        body.api_unset_idx = "0";
      }
      return;
    }
    if (rawUrl.startsWith("/kcsapi/api_req_kaisou/slotset_ex")) {
      const shipId = Number(body.api_id);
      const itemId = Number(body.api_item_id);
      if (!Number.isInteger(shipId) || !Number.isInteger(itemId) || itemId <= 0) return;
      const save = stateStoreProxy.getSave();
      const target = save?.ships?.find((s: any) => s.id === shipId);
      const slotItem = save?.slotItems?.find((e: any) => e.id === itemId);
      if (!target || target.exSlotId < 0 || !slotItem) return;

      // Let upstream KCO handler process any request that already passes normal extra-slot rules.
      const extraValidation = validateSlotEquip(
        save,
        resourceManifest,
        shipId,
        0,
        itemId,
        "extra"
      );
      if (extraValidation.ok) return;

      const slotMaster = slotMasterById.get(Number(slotItem.masterId));
      const type2 = Number(slotMaster?.api_type?.[2] ?? 0);
      if (
        slotMaster &&
        universalExslotTypes.has(type2) &&
        Boolean(exslotShipOverrides[String(slotItem.masterId)]) &&
        !isWorkshopLandAircraft(Number(target.masterId), slotMaster)
      ) {
        // Preserve full ship-type / ship-model / equipment qualification via KCO validateSlotEquip!
        const normalValidation = validateSlotEquip(
          save,
          resourceManifest,
          shipId,
          0,
          itemId,
          "normal"
        );
        if (!normalValidation.ok) return;

        const updatedShip = stateStoreProxy.equipExSlotItem(shipId, itemId);
        if (updatedShip) {
          const nextSave = stateStoreProxy.getSave();
          const payload = {
            api_result: 1,
            api_result_msg: "成功",
            api_data: (serializers as any).toShip(updatedShip, nextSave.slotItems)
          };
          if (responseFormat === "json") {
            return reply.type("application/json; charset=utf-8").send(payload);
          }
          return reply.type("text/plain; charset=utf-8").send(`svdata=${JSON.stringify(payload)}`);
        }
      }
    }
  });

  // Register director BEFORE kcpsBridge so kcpsBridge observes director-patched responses
  const director = createSandboxDirector({
    stateStore: stateStoreProxy,
    responseFormat
  });
  director.register(app);

  const kcpsBridge = createSandboxKcpsBridge({
    stateStore: stateStoreProxy,
    resourceManifest,
    gameplayProfile,
    serializers,
    buildPoiMasters,
    isChsEnabled
  });
  kcpsBridge.register(app);

  registerStateSeederRoutes(app, stateStoreProxy);

  registerSnapshotRoutes(app, {
    workDir,
    databasePath,
    slotContainer,
    recreateSaveSlots: () => createSaveSlots(saveSlotsOptions),
    onReset: () => {
      kcpsBridge.reset();
      director.reset();
    }
  });

  // Virtual clock routes
  app.get("/__sandbox/clock", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return getClockState();
  });

  app.post("/__sandbox/clock/advance", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as {
      deltaMs?: unknown;
      seconds?: unknown;
      minutes?: unknown;
      hours?: unknown;
    };
    let deltaMs = 0;
    let hasInput = false;
    if (body.deltaMs !== undefined) {
      const v = Number(body.deltaMs);
      if (!Number.isFinite(v)) return reply.code(400).send({ error: "deltaMs must be a finite number" });
      deltaMs += v;
      hasInput = true;
    }
    if (body.seconds !== undefined) {
      const v = Number(body.seconds);
      if (!Number.isFinite(v)) return reply.code(400).send({ error: "seconds must be a finite number" });
      deltaMs += v * 1000;
      hasInput = true;
    }
    if (body.minutes !== undefined) {
      const v = Number(body.minutes);
      if (!Number.isFinite(v)) return reply.code(400).send({ error: "minutes must be a finite number" });
      deltaMs += v * 60_000;
      hasInput = true;
    }
    if (body.hours !== undefined) {
      const v = Number(body.hours);
      if (!Number.isFinite(v)) return reply.code(400).send({ error: "hours must be a finite number" });
      deltaMs += v * 3_600_000;
      hasInput = true;
    }
    if (!hasInput) {
      return reply.code(400).send({ error: "Provide at least one of deltaMs, seconds, minutes, or hours" });
    }
    return advanceClock(deltaMs);
  });

  app.post("/__sandbox/clock/set", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as {
      epochMs?: unknown;
      nowMs?: unknown;
      iso?: unknown;
      offsetMs?: unknown;
    };
    if (body.offsetMs !== undefined) {
      const offset = Number(body.offsetMs);
      if (!Number.isFinite(offset)) return reply.code(400).send({ error: "offsetMs must be a finite number" });
      return setClockOffset(offset);
    }
    if (body.epochMs !== undefined || body.nowMs !== undefined) {
      const target = Number(body.epochMs ?? body.nowMs);
      if (!Number.isFinite(target)) return reply.code(400).send({ error: "epochMs must be a finite number" });
      return setClockNow(target);
    }
    if (typeof body.iso === "string") {
      const parsed = Date.parse(body.iso);
      if (!Number.isFinite(parsed)) return reply.code(400).send({ error: "Invalid ISO timestamp" });
      return setClockNow(parsed);
    }
    return reply.code(400).send({ error: "Provide epochMs, nowMs, iso, or offsetMs" });
  });

  app.post("/__sandbox/clock/freeze", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as { epochMs?: unknown; nowMs?: unknown; iso?: unknown };
    let target: number | undefined;
    if (body.epochMs !== undefined || body.nowMs !== undefined) {
      target = Number(body.epochMs ?? body.nowMs);
      if (!Number.isFinite(target)) return reply.code(400).send({ error: "epochMs must be a finite number" });
    } else if (typeof body.iso === "string") {
      target = Date.parse(body.iso);
      if (!Number.isFinite(target)) return reply.code(400).send({ error: "Invalid ISO timestamp" });
    }
    return freezeClock(target);
  });

  app.post("/__sandbox/clock/unfreeze", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return unfreezeClock();
  });

  app.post("/__sandbox/clock/reset", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return resetClock();
  });

  // Contract verification route
  app.get("/__sandbox/contract", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return validateKcoContract({
      kcoRoot,
      modules: loadedModules,
      db: stateStoreProxy.db as SqliteLike
    });
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await app.close();
    } finally {
      try {
        slotContainer.currentSaveSlots.stateStore.close();
      } catch {
        // ignore if already closed
      }
    }
    process.exit(0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await app.listen({ port, host });

  console.log(`[kco-sandbox] listening at http://${host}:${port}`);
  console.log(`[kco-sandbox] KCO root: ${kcoRoot}`);
  console.log(`[kco-sandbox] Work dir: ${workDir}`);
  console.log(`[kco-sandbox] SQLite DB: ${databasePath}`);
  console.log(`[kco-sandbox] CHS enabled: ${isChsEnabled()}`);
  console.log(`[kco-sandbox] Local /local/kcps bridge mounted by sandbox: ${kcpsBridge.isLocalBridgeMounted()}`);
}

main().catch((error) => {
  console.error("[kco-sandbox] Fatal startup error:", error);
  process.exit(1);
});
