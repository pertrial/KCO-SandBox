import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import type { SqliteLike } from "./contract.js";
import type { FastifyLike } from "./kcps-bridge.js";
import { getClockState, realNow, restoreClockState, type ClockState } from "./virtual-clock.js";

export type SaveSlotsContainer = {
  currentSaveSlots: {
    stateStore: {
      db: SqliteLike;
      close(): void;
    };
  };
};

export type SnapshotManagerOptions = {
  workDir: string;
  databasePath: string;
  slotContainer: SaveSlotsContainer;
  recreateSaveSlots: () => SaveSlotsContainer["currentSaveSlots"];
  onReset?: () => void;
};

type SnapshotMeta = {
  name: string;
  savedAt: string;
  savedAtMs: number;
  clock: ClockState;
  sourceDbPath: string;
};

const VALID_SNAPSHOT_NAME = /^[a-zA-Z0-9._-]{1,80}$/;

function validateSnapshotName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!VALID_SNAPSHOT_NAME.test(trimmed)) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  return trimmed;
}

function removeWalFiles(dbPath: string) {
  for (const suffix of ["-wal", "-shm"]) {
    const filePath = `${dbPath}${suffix}`;
    if (existsSync(filePath)) {
      rmSync(filePath, { force: true });
    }
  }
}

export function registerSnapshotRoutes(app: FastifyLike, options: SnapshotManagerOptions) {
  const snapshotsDir = path.join(options.workDir, "snapshots");

  function ensureSnapshotsDir() {
    mkdirSync(snapshotsDir, { recursive: true });
  }

  function snapshotSqlitePath(name: string) {
    return path.join(snapshotsDir, `${name}.sqlite`);
  }

  function snapshotMetaPath(name: string) {
    return path.join(snapshotsDir, `${name}.meta.json`);
  }

  function readMeta(name: string): SnapshotMeta | null {
    const metaFile = snapshotMetaPath(name);
    if (!existsSync(metaFile)) return null;
    try {
      return JSON.parse(readFileSync(metaFile, "utf8")) as SnapshotMeta;
    } catch {
      return null;
    }
  }

  app.get("/__sandbox/snapshots", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    ensureSnapshotsDir();
    const files = readdirSync(snapshotsDir)
      .filter((file) => file.endsWith(".sqlite"))
      .sort();

    const snapshots = files.map((file) => {
      const name = file.slice(0, -".sqlite".length);
      const filePath = path.join(snapshotsDir, file);
      const stats = statSync(filePath);
      const meta = readMeta(name);
      return {
        name,
        sizeBytes: stats.size,
        savedAt: meta?.savedAt ?? stats.mtime.toISOString(),
        savedAtMs: meta?.savedAtMs ?? stats.mtimeMs,
        clock: meta?.clock ?? null
      };
    });

    return { snapshotsDir, snapshots };
  });

  app.post("/__sandbox/snapshots/save", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as { name?: unknown };
    const name = validateSnapshotName(body.name);
    if (!name) {
      return reply.code(400).send({
        error: "Invalid snapshot name. Use 1-80 chars matching [a-zA-Z0-9._-] without '..'."
      });
    }

    ensureSnapshotsDir();
    const store = options.slotContainer.currentSaveSlots.stateStore;
    const activeDbPath = path.resolve(String(store.db.name || options.databasePath));
    const targetSqlite = snapshotSqlitePath(name);
    const targetMeta = snapshotMetaPath(name);

    store.db.pragma("wal_checkpoint(TRUNCATE)");
    copyFileSync(activeDbPath, targetSqlite);

    const nowReal = realNow();
    const meta: SnapshotMeta = {
      name,
      savedAt: new Date(nowReal).toISOString(),
      savedAtMs: nowReal,
      clock: getClockState(),
      sourceDbPath: activeDbPath
    };
    writeFileSync(targetMeta, JSON.stringify(meta, null, 2) + "\n", "utf8");

    return {
      ok: true,
      name,
      filePath: targetSqlite,
      meta
    };
  });

  app.post("/__sandbox/snapshots/restore", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const body = (request.body ?? {}) as { name?: unknown; restoreClock?: unknown };
    const name = validateSnapshotName(body.name);
    if (!name) {
      return reply.code(400).send({
        error: "Invalid snapshot name. Use 1-80 chars matching [a-zA-Z0-9._-] without '..'."
      });
    }

    const sourceSqlite = snapshotSqlitePath(name);
    if (!existsSync(sourceSqlite)) {
      return reply.code(404).send({ error: `Snapshot '${name}' not found` });
    }

    const meta = readMeta(name);
    const currentStore = options.slotContainer.currentSaveSlots.stateStore;
    const activeDbPath = path.resolve(String(currentStore.db.name || options.databasePath));

    currentStore.close();
    try {
      removeWalFiles(activeDbPath);
      copyFileSync(sourceSqlite, activeDbPath);
      options.slotContainer.currentSaveSlots = options.recreateSaveSlots();
    } catch (error) {
      // Best-effort reopen so server isn't left with a closed DB handle
      try {
        options.slotContainer.currentSaveSlots = options.recreateSaveSlots();
      } catch {
        // ignore secondary failure
      }
      return reply.code(500).send({
        error: `Failed to restore snapshot '${name}': ${error instanceof Error ? error.message : String(error)}`
      });
    }

    options.onReset?.();

    if (body.restoreClock === true && meta?.clock) {
      restoreClockState(meta.clock);
    }

    return {
      ok: true,
      restored: name,
      clock: getClockState()
    };
  });
}
