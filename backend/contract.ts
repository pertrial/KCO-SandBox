export type SqliteLike = {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number; lastInsertRowid?: number | bigint };
  };
  pragma(source: string): unknown;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
  name?: string;
};

export type LoadedKcoModules = {
  app?: Record<string, unknown>;
  saveSlots?: Record<string, unknown>;
  clientLayout?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  gameplayProfile?: Record<string, unknown>;
  chs?: Record<string, unknown>;
  poiState?: Record<string, unknown>;
  serializers?: Record<string, unknown>;
};

export type ContractReport = {
  ok: boolean;
  kcoRoot: string;
  schemaVersion: number | null;
  missingExports: string[];
  missingTables: string[];
  missingColumns: Array<{ table: string; column: string }>;
  warnings: string[];
};

const REQUIRED_EXPORTS: Array<{
  moduleKey: keyof LoadedKcoModules;
  modulePath: string;
  exportName: string;
  expectedType: "function" | "object";
}> = [
  { moduleKey: "app", modulePath: "src/server/app.ts", exportName: "buildApp", expectedType: "function" },
  { moduleKey: "saveSlots", modulePath: "src/state/save-slots.ts", exportName: "createSaveSlots", expectedType: "function" },
  { moduleKey: "clientLayout", modulePath: "src/resources/client-layout.ts", exportName: "resolveClientLayout", expectedType: "function" },
  { moduleKey: "manifest", modulePath: "src/resources/manifest.ts", exportName: "createResourceManifest", expectedType: "function" },
  { moduleKey: "gameplayProfile", modulePath: "src/master/gameplay-profile.ts", exportName: "DEFAULT_GAMEPLAY_PROFILE", expectedType: "object" },
  { moduleKey: "gameplayProfile", modulePath: "src/master/gameplay-profile.ts", exportName: "SYNTHETIC_EVENT_CAPABLE_PROFILE", expectedType: "object" },
  { moduleKey: "chs", modulePath: "src/master/chs.ts", exportName: "isChsEnabled", expectedType: "function" },
  { moduleKey: "chs", modulePath: "src/master/chs.ts", exportName: "setChsEnabled", expectedType: "function" },
  { moduleKey: "poiState", modulePath: "src/kcsapi/poi-state.ts", exportName: "buildPoiMasters", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toAirBase", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toBasic", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toBuildDocks", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toDeck", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toMapInfo", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toMaterialValues", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toRepairDocks", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toShip", expectedType: "function" },
  { moduleKey: "serializers", modulePath: "src/kcsapi/serializers.ts", exportName: "toSlotItem", expectedType: "function" }
];

const REQUIRED_SCHEMA: Record<string, string[]> = {
  players: ["id", "world_id", "nickname", "level", "exp", "combined_fleet", "unlocked_decks"],
  materials: ["player_id", "fuel", "ammo", "steel", "bauxite", "build_kit", "repair_kit", "devmat", "screw", "last_recovery_at"],
  ships: ["id", "master_id", "level", "exp", "hp", "max_hp", "condition", "fuel", "max_fuel", "ammo", "max_ammo", "locked", "sally_area"],
  slot_items: ["id", "master_id", "level", "proficiency", "locked"],
  decks: ["id", "name", "mission_json", "ship_ids_json"],
  repair_docks: ["id", "ship_id", "complete_time", "state"],
  build_docks: ["id", "recipe_json", "result_master_id", "complete_time", "state"],
  quests: ["id", "active", "progress", "completed", "period_key", "progress_json"],
  maps: ["id", "area_id", "map_no", "unlocked", "cleared", "gauge"],
  air_bases: ["area_id", "base_id", "name", "action_kind"],
  air_base_squadrons: ["area_id", "base_id", "squadron_id", "slot_item_id", "state", "count", "max_count", "condition"],
  expedition_runs: ["deck_id", "mission_id", "status", "started_at", "complete_at", "snapshot_json"],
  expedition_settings: ["id", "fixed_seed", "clock_offset_ms", "unlock_all"],
  sortie_sessions: ["id", "deck_id", "area_id", "map_no", "node", "seed", "state_json"],
  battle_sessions: ["id", "state_json"],
  use_items: ["id", "count"]
};

export function validateKcoContract(options: {
  kcoRoot: string;
  modules: LoadedKcoModules;
  db: SqliteLike;
  extraWarnings?: string[];
}): ContractReport {
  const missingExports: string[] = [];
  const missingTables: string[] = [];
  const missingColumns: Array<{ table: string; column: string }> = [];
  const warnings: string[] = [...(options.extraWarnings ?? [])];

  for (const check of REQUIRED_EXPORTS) {
    const mod = options.modules[check.moduleKey];
    const value = mod?.[check.exportName];
    const matches = check.expectedType === "object"
      ? value !== null && typeof value === "object"
      : typeof value === check.expectedType;
    if (!matches) {
      missingExports.push(`${check.modulePath}#${check.exportName}`);
    }
  }

  if (typeof options.modules.gameplayProfile?.syntheticEventProfile !== "function") {
    warnings.push("Optional export src/master/gameplay-profile.ts#syntheticEventProfile is missing.");
  }

  let schemaVersion: number | null = null;
  const existingTables = new Set<string>();
  try {
    const rows = options.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    for (const row of rows) {
      existingTables.add(String(row.name));
    }
    if (existingTables.has("schema_meta")) {
      const meta = options.db.prepare("SELECT version FROM schema_meta LIMIT 1").get() as { version?: unknown } | undefined;
      if (meta && Number.isFinite(Number(meta.version))) {
        schemaVersion = Number(meta.version);
      }
    } else {
      warnings.push("schema_meta table not found; schemaVersion is null.");
    }
  } catch (error) {
    warnings.push(`Failed to inspect sqlite_master: ${error instanceof Error ? error.message : String(error)}`);
  }

  for (const [table, columns] of Object.entries(REQUIRED_SCHEMA)) {
    if (!existingTables.has(table)) {
      missingTables.push(table);
      continue;
    }
    try {
      const infoRows = options.db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
      const existingCols = new Set(infoRows.map((row) => String(row.name)));
      for (const column of columns) {
        if (!existingCols.has(column)) {
          missingColumns.push({ table, column });
        }
      }
    } catch (error) {
      warnings.push(`Failed to inspect columns of ${table}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const ok = missingExports.length === 0 && missingTables.length === 0 && missingColumns.length === 0;
  return {
    ok,
    kcoRoot: options.kcoRoot,
    schemaVersion,
    missingExports,
    missingTables,
    missingColumns,
    warnings
  };
}
