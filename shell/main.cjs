// Standalone, zero-invasion Electron host for KCO-SandBox.
// Reuses KCO's bundled electron.exe binary, with zero dependency on KCO's tools/browser/* scripts.

const path = require("node:path");
const fs = require("node:fs");
const { app, BrowserWindow, Menu, session } = require("electron");
const { createKcpsTerminalServer } = require("./kcps-terminal.cjs");

const GAME_STAGE_WIDTH = 1200;
const GAME_STAGE_HEIGHT = 720;

// Strict loopback-only allowlist (matches KCO guard policy).
const LOOPBACK = /^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i;
const INTERNAL = /^(devtools:|data:|blob:|file:|about:|chrome:)/i;

const GAME_URL = process.env.KC_GAME_URL || "http://127.0.0.1:3022/";
const KCPS_PORT = Math.trunc(Number(process.env.KC_KCPS_PORT || 65511));
const KCPS_TOKEN = process.env.KC_KCPS_TOKEN || "";
const IS_HEADLESS = process.env.KC_HEADLESS === "1";
const IS_OFFSCREEN = process.env.KC_OFFSCREEN === "1";
const IS_MUTED = process.env.KC_MUTE !== "0";
const KC_CHS = process.env.KC_CHS === "1" || process.env.KC_CHS === "0" ? process.env.KC_CHS : null;
const DISABLE_GPU = process.env.KC_DISABLE_GPU === "1";

const SANDBOX_WORK_DIR = path.resolve(
  process.env.SANDBOX_WORK_DIR || path.join(__dirname, "..", ".runtime", "shell")
);
const PROFILE_DIR = path.resolve(
  process.env.KC_BROWSER_PROFILE || path.join(SANDBOX_WORK_DIR, "browser-profile")
);
const LOG_PATH = path.join(SANDBOX_WORK_DIR, "shell.log");

fs.mkdirSync(SANDBOX_WORK_DIR, { recursive: true });
fs.mkdirSync(PROFILE_DIR, { recursive: true });

if (!LOOPBACK.test(GAME_URL)) {
  throw new Error(`Refusing non-loopback KC_GAME_URL: ${GAME_URL}`);
}
if (!Number.isInteger(KCPS_PORT) || KCPS_PORT <= 0 || KCPS_PORT > 65535) {
  throw new Error(`Invalid KC_KCPS_PORT: ${process.env.KC_KCPS_PORT}`);
}

// Configure Electron paths and Chromium switches BEFORE app.whenReady().
if (DISABLE_GPU) {
  app.disableHardwareAcceleration();
}
app.setPath("userData", PROFILE_DIR);
app.commandLine.appendSwitch("disable-features", "MediaRouter,OptimizationHints");
app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

const blockedExternalUrls = [];
let gameWindow = null;
let kcpsServer = null;
let latestPaintImage = null;
let paintWaiters = [];
let loadRetryTimer = null;
let isShuttingDown = false;

function log(line) {
  try {
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\r\n`);
  } catch {
    // logging must never crash the shell
  }
}

function recordBlockedUrl(url, reason) {
  if (blockedExternalUrls.length < 500) {
    blockedExternalUrls.push(url);
  }
  log(`blocked ${reason}: ${url}`);
}

function isAllowedUrl(url) {
  return LOOPBACK.test(url) || INTERNAL.test(url);
}

function localUrl(pathname) {
  const resolved = new URL(pathname, GAME_URL);
  if (!LOOPBACK.test(resolved.href)) {
    throw new Error(`blocked non-loopback request: ${resolved.href}`);
  }
  return resolved;
}

async function localFetch(pathname, init) {
  return fetch(localUrl(pathname), init);
}

function installLoopbackOnlyNetworkGuard() {
  const target = session.defaultSession;
  target.webRequest.onBeforeRequest((details, callback) => {
    if (isAllowedUrl(details.url)) {
      callback({ cancel: false });
      return;
    }
    recordBlockedUrl(details.url, details.resourceType || "request");
    callback({ cancel: true });
  });
  target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  target.setPermissionCheckHandler(() => false);
}

async function syncChineseSettingIfRequested() {
  if (KC_CHS === null) return;
  const enabled = KC_CHS === "1";
  try {
    const response = await localFetch("/debug/api/chs/toggle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled })
    });
    if (response.status === 404) {
      log("KC_CHS requested but backend does not expose /debug/api/chs/toggle (404), continuing");
      return;
    }
    log(`synced KC_CHS=${enabled ? "1" : "0"} status=${response.status}`);
  } catch (error) {
    log(`KC_CHS sync failed: ${error && error.message ? error.message : error}`);
  }
}

function resolvePaintWaiters(image) {
  if (paintWaiters.length === 0) return;
  const waiters = paintWaiters;
  paintWaiters = [];
  for (const resolve of waiters) {
    resolve(image);
  }
}

function waitForPaintImage(timeoutMs = 500) {
  if (latestPaintImage && !latestPaintImage.isEmpty()) {
    return Promise.resolve(latestPaintImage);
  }
  if (!IS_OFFSCREEN || !gameWindow || gameWindow.isDestroyed()) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (img) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(img || latestPaintImage);
    };
    const timer = setTimeout(() => {
      paintWaiters = paintWaiters.filter((fn) => fn !== done);
      done(latestPaintImage);
    }, timeoutMs);
    paintWaiters.push(done);
    try {
      gameWindow.webContents.invalidate();
    } catch {
      // ignore if renderer is not ready yet
    }
  });
}

function lockZoom(wc) {
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.setZoomFactor(1);
    wc.setVisualZoomLevelLimits(1, 1).catch(() => {});
  } catch {
    // ignore zoom lock errors during teardown
  }
}

function clearLoadRetry() {
  if (loadRetryTimer) {
    clearTimeout(loadRetryTimer);
    loadRetryTimer = null;
  }
}

async function loadGameRoot(wc, attempt = 0) {
  clearLoadRetry();
  if (!wc || wc.isDestroyed() || isShuttingDown) return;
  await syncChineseSettingIfRequested();
  try {
    await wc.loadURL(GAME_URL);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    // ERR_ABORTED (-3) commonly happens when a redirect (e.g., launcher -> /kcs2/index.php) supersedes loadURL
    if (error && (error.code === "ERR_ABORTED" || error.errno === -3)) {
      log(`game load redirected/aborted cleanly: ${message}`);
      return;
    }
    log(`game load attempt ${attempt + 1} failed: ${message}`);
    if (attempt < 40 && !isShuttingDown && !wc.isDestroyed()) {
      loadRetryTimer = setTimeout(() => {
        loadGameRoot(wc, attempt + 1).catch(() => {});
      }, 750);
    }
  }
}

async function reloadGame() {
  if (!gameWindow || gameWindow.isDestroyed()) return;
  clearLoadRetry();
  latestPaintImage = null;
  try {
    await session.defaultSession.clearCache();
  } catch (error) {
    log(`http cache clear failed on reload: ${error && error.message ? error.message : error}`);
  }
  await syncChineseSettingIfRequested();
  if (!gameWindow || gameWindow.isDestroyed()) return;
  try {
    await gameWindow.webContents.loadURL(GAME_URL);
  } catch (error) {
    if (error && (error.code === "ERR_ABORTED" || error.errno === -3)) {
      log(`reloadGame redirected cleanly`);
      return;
    }
    throw error;
  }
}

function createGameWindow() {
  const win = new BrowserWindow({
    width: GAME_STAGE_WIDTH,
    height: GAME_STAGE_HEIGHT,
    useContentSize: true,
    resizable: false,
    autoHideMenuBar: true,
    backgroundColor: "#05080b",
    show: !IS_HEADLESS && !IS_OFFSCREEN,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      offscreen: IS_OFFSCREEN
    }
  });

  win.setMenuBarVisibility(false);
  const wc = win.webContents;
  wc.setAudioMuted(IS_MUTED);
  wc.setWindowOpenHandler(({ url }) => {
    if (!isAllowedUrl(url)) {
      recordBlockedUrl(url, "window-open");
    }
    return { action: "deny" };
  });

  wc.on("dom-ready", () => {
    lockZoom(wc);
  });

  wc.on("did-finish-load", () => {
    lockZoom(wc);
    try {
      wc.focus();
    } catch {
      // ignore focus failure in offscreen/headless mode
    }
    log(`game loaded ${wc.getURL()}`);
  });

  wc.on("did-navigate", () => {
    lockZoom(wc);
  });

  if (IS_OFFSCREEN) {
    wc.setFrameRate(30);
    wc.on("paint", (_event, _dirty, image) => {
      if (image && !image.isEmpty()) {
        latestPaintImage = image;
        resolvePaintWaiters(image);
      }
    });
  }

  win.on("closed", () => {
    clearLoadRetry();
    if (gameWindow === win) {
      gameWindow = null;
    }
    latestPaintImage = null;
  });

  gameWindow = win;
  return win;
}

async function shutdown(reason) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  clearLoadRetry();
  log(`shutdown requested (${reason})`);
  if (kcpsServer) {
    const serverRef = kcpsServer;
    kcpsServer = null;
    await serverRef.close().catch(() => {});
  }
}

process.on("SIGINT", () => {
  shutdown("SIGINT").finally(() => app.quit());
});

process.on("SIGTERM", () => {
  shutdown("SIGTERM").finally(() => app.quit());
});

process.on("uncaughtException", (error) => {
  log(`uncaughtException: ${error && error.stack ? error.stack : error}`);
});

process.on("unhandledRejection", (reason) => {
  log(`unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`);
});

app.once("before-quit", () => {
  shutdown("before-quit").catch(() => {});
});

app.on("window-all-closed", () => {
  app.quit();
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  try {
    await session.defaultSession.clearCache();
    log("http cache cleared");
  } catch (error) {
    log(`http cache clear failed: ${error && error.message ? error.message : error}`);
  }

  installLoopbackOnlyNetworkGuard();
  log(
    `sandbox shell start game=${GAME_URL} kcpsPort=${KCPS_PORT} headless=${IS_HEADLESS} offscreen=${IS_OFFSCREEN} mute=${IS_MUTED} chs=${KC_CHS ?? "unchanged"}`
  );

  const win = createGameWindow();

  kcpsServer = createKcpsTerminalServer({
    port: KCPS_PORT,
    token: KCPS_TOKEN,
    workDir: SANDBOX_WORK_DIR,
    gameUrl: GAME_URL,
    headless: IS_HEADLESS,
    offscreen: IS_OFFSCREEN,
    getGameWebContents: () => (gameWindow && !gameWindow.isDestroyed() ? gameWindow.webContents : null),
    getContentBounds: () => {
      if (!gameWindow || gameWindow.isDestroyed()) {
        return { width: GAME_STAGE_WIDTH, height: GAME_STAGE_HEIGHT };
      }
      const [width, height] = gameWindow.getContentSize();
      return { width, height };
    },
    getLatestPaintImage: () => latestPaintImage,
    waitForPaintImage,
    getBlockedExternalUrls: () => blockedExternalUrls.slice(),
    localFetch,
    reloadGame,
    log
  });

  await loadGameRoot(win.webContents);
});
