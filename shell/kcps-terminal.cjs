// Standalone poi-plugin-kcps-terminal compatible local HTTP server + Sandbox Control Plane.
// Strictly binds to 127.0.0.1 and has zero dependency on KCO's tools/browser/* files.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const GAME_STAGE_WIDTH = 1200;
const GAME_STAGE_HEIGHT = 720;
const DEFAULT_JPEG_WIDTH = 900;
const DEFAULT_JPEG_HEIGHT = 540;
const DEFAULT_JPEG_QUALITY = 85;
const TERMINAL_NAME = "kco-sandbox-terminal";
const TERMINAL_VERSION = "1.0.0";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length"
]);

function redactQuery(urlObj) {
  const params = {};
  for (const [key, value] of urlObj.searchParams.entries()) {
    params[key] = key.toLowerCase() === "token" ? "[REDACTED]" : value;
  }
  return params;
}

function clamp01(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

function parsePositiveInt(value) {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function readRequestBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (err) => reject(err));
  });
}

async function readRequestJson(req) {
  try {
    const buf = await readRequestBuffer(req);
    const text = buf.toString("utf8").trim();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createKcpsTerminalServer(deps) {
  const {
    port,
    token = "",
    workDir,
    gameUrl = "",
    headless = false,
    offscreen = false,
    getGameWebContents,
    getContentBounds,
    getLatestPaintImage,
    waitForPaintImage,
    getBlockedExternalUrls,
    localFetch,
    reloadGame,
    log = () => {}
  } = deps;

  if (!workDir) {
    throw new Error("createKcpsTerminalServer requires workDir");
  }
  fs.mkdirSync(workDir, { recursive: true });
  const unknownLogPath = path.join(workDir, "unknown-endpoints.jsonl");

  const stats = {
    startedAt: new Date().toISOString(),
    port,
    counts: {
      capture: 0,
      mouse: 0,
      data: 0,
      response: 0,
      request: 0,
      reload: 0,
      hello: 0,
      sandboxProxy: 0,
      unknown: 0
    },
    unknownPaths: []
  };

  let buttonDown = false;
  let cachedStageRect = null;
  let cachedStageRectAt = 0;
  let activeFaults = [];

  function checkToken(urlObj, pathname) {
    if (!token) return true;
    const supplied = urlObj.searchParams.get("token") || "";
    if (supplied === token) return true;
    // Match DelayCapturer.py behavior: GET /capture?format=png without token
    if (
      pathname === "/capture" &&
      (urlObj.searchParams.get("format") || "").toLowerCase() === "png" &&
      process.env.KC_KCPS_PNG_NO_TOKEN !== "0"
    ) {
      return true;
    }
    return false;
  }

  function consumeFault(pathname) {
    for (let i = 0; i < activeFaults.length; i += 1) {
      const f = activeFaults[i];
      if (!f.pathPrefix || pathname.startsWith(f.pathPrefix)) {
        if (typeof f.remaining === "number") {
          f.remaining -= 1;
          if (f.remaining <= 0) activeFaults.splice(i, 1);
        }
        return f;
      }
    }
    return null;
  }

  function getSafeContentSize() {
    try {
      const bounds = typeof getContentBounds === "function" ? getContentBounds() : null;
      if (bounds && bounds.width > 0 && bounds.height > 0) {
        return { width: Math.round(bounds.width), height: Math.round(bounds.height) };
      }
    } catch {
      // fall back to fixed stage dimensions
    }
    return { width: GAME_STAGE_WIDTH, height: GAME_STAGE_HEIGHT };
  }

  async function detectStageCanvasRect(wc) {
    const cssRect = await wc.executeJavaScript(
      `(() => {
        const pick = (doc, offsetX, offsetY) => {
          const c = doc.querySelector('#game_frame canvas, canvas');
          if (!c) return null;
          const r = c.getBoundingClientRect();
          if (r.width < 100 || r.height < 60) return null;
          return { x: r.left + offsetX, y: r.top + offsetY, width: r.width, height: r.height };
        };
        const direct = pick(document, 0, 0);
        if (direct) return direct;
        const frames = document.querySelectorAll('iframe#game_frame, iframe');
        for (const frame of frames) {
          try {
            const fDoc = frame.contentDocument;
            if (!fDoc) continue;
            const fr = frame.getBoundingClientRect();
            const nested = pick(fDoc, fr.left, fr.top);
            if (nested) return nested;
          } catch {
            // ignore cross-origin or unloaded frames
          }
        }
        return null;
      })()`,
      true
    );
    if (cssRect && Number.isFinite(cssRect.width) && Number.isFinite(cssRect.height)) {
      return cssRect;
    }
    return null;
  }

  async function resolveStageRect(wc, { bypassCache = false } = {}) {
    const now = Date.now();
    const content = getSafeContentSize();
    if (
      !bypassCache &&
      cachedStageRect &&
      now - cachedStageRectAt < 250 &&
      cachedStageRect.boundsWidth === content.width &&
      cachedStageRect.boundsHeight === content.height
    ) {
      return cachedStageRect.rect;
    }

    const zoom = wc.getZoomFactor() || 1;
    let rect = {
      x: 0,
      y: 0,
      width: Math.max(1, Math.min(content.width, Math.round(GAME_STAGE_WIDTH * zoom))),
      height: Math.max(1, Math.min(content.height, Math.round(GAME_STAGE_HEIGHT * zoom)))
    };

    try {
      const cssRect = await detectStageCanvasRect(wc);
      if (cssRect) {
        const x = Math.max(0, Math.round(cssRect.x * zoom));
        const y = Math.max(0, Math.round(cssRect.y * zoom));
        const width = Math.max(1, Math.round(cssRect.width * zoom));
        const height = Math.max(1, Math.round(cssRect.height * zoom));
        rect = {
          x,
          y,
          width: content.width > 0 ? Math.min(width, Math.max(1, content.width - x)) : width,
          height: content.height > 0 ? Math.min(height, Math.max(1, content.height - y)) : height
        };
      }
    } catch {
      // Fallback to zoom-derived rect while page is loading
    }

    cachedStageRect = {
      boundsWidth: content.width,
      boundsHeight: content.height,
      rect
    };
    cachedStageRectAt = now;
    return rect;
  }

  async function waitForStageCanvasReady(timeoutMs) {
    const deadline = Date.now() + Math.max(500, timeoutMs);
    while (Date.now() < deadline) {
      const wc = getGameWebContents();
      if (wc && !wc.isDestroyed() && !wc.isLoadingMainFrame()) {
        try {
          const cssRect = await detectStageCanvasRect(wc);
          if (cssRect) {
            cachedStageRect = null;
            const stageRect = await resolveStageRect(wc, { bypassCache: true });
            return { ready: true, stageRect };
          }
        } catch {
          // keep polling until page finishes initializing
        }
      }
      await sleep(150);
    }
    const wc = getGameWebContents();
    const stageRect = wc && !wc.isDestroyed() ? await resolveStageRect(wc, { bypassCache: true }) : null;
    return { ready: false, stageRect };
  }

  function cropFallbackPaintImage(paintImg, stageRect) {
    const imgSize = paintImg.getSize();
    if (!imgSize || imgSize.width <= 0 || imgSize.height <= 0) return paintImg;

    const content = getSafeContentSize();
    const scaleX = content.width > 0 ? imgSize.width / content.width : 1;
    const scaleY = content.height > 0 ? imgSize.height / content.height : 1;

    const x = Math.max(0, Math.min(imgSize.width - 1, Math.round(stageRect.x * scaleX)));
    const y = Math.max(0, Math.min(imgSize.height - 1, Math.round(stageRect.y * scaleY)));
    const width = Math.max(1, Math.min(imgSize.width - x, Math.round(stageRect.width * scaleX)));
    const height = Math.max(1, Math.min(imgSize.height - y, Math.round(stageRect.height * scaleY)));

    if (x === 0 && y === 0 && width === imgSize.width && height === imgSize.height) {
      return paintImg;
    }
    return paintImg.crop({ x, y, width, height });
  }

  async function captureFrame(wc, stageRect) {
    let raw = null;
    try {
      raw = await wc.capturePage(stageRect);
    } catch (err) {
      log(`capturePage threw: ${err && err.message ? err.message : err}`);
    }

    if (raw && !raw.isEmpty()) {
      return raw;
    }

    // Fallback for offscreen rendering when capturePage() returns empty
    let paintImg = typeof getLatestPaintImage === "function" ? getLatestPaintImage() : null;
    if ((!paintImg || paintImg.isEmpty()) && typeof waitForPaintImage === "function") {
      paintImg = await waitForPaintImage(500);
    }
    if (paintImg && !paintImg.isEmpty()) {
      return cropFallbackPaintImage(paintImg, stageRect);
    }
    return null;
  }

  function sendJson(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store"
    });
    res.end(body);
  }

  async function handleCapture(urlObj, res) {
    stats.counts.capture += 1;
    const wc = getGameWebContents();
    if (!wc || wc.isDestroyed()) {
      return sendJson(res, 503, { error: "game view not ready" });
    }
    const stageRect = await resolveStageRect(wc);
    const raw = await captureFrame(wc, stageRect);
    if (!raw || raw.isEmpty()) {
      return sendJson(res, 500, { error: "captured empty frame" });
    }

    const format = (urlObj.searchParams.get("format") || "jpeg").toLowerCase();
    const reqWidth = parsePositiveInt(urlObj.searchParams.get("width"));
    const reqHeight = parsePositiveInt(urlObj.searchParams.get("height"));

    if (format === "png") {
      const targetWidth = reqWidth > 0 ? reqWidth : GAME_STAGE_WIDTH;
      const targetHeight = reqHeight > 0 ? reqHeight : GAME_STAGE_HEIGHT;
      const size = raw.getSize();
      const image =
        size.width === targetWidth && size.height === targetHeight
          ? raw
          : raw.resize({ width: targetWidth, height: targetHeight, quality: "good" });
      const buf = image.toPNG();
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": buf.length,
        "Cache-Control": "no-store"
      });
      res.end(buf);
      return;
    }

    const targetWidth = reqWidth > 0 ? reqWidth : DEFAULT_JPEG_WIDTH;
    const targetHeight = reqHeight > 0 ? reqHeight : DEFAULT_JPEG_HEIGHT;
    const size = raw.getSize();
    const resized =
      size.width === targetWidth && size.height === targetHeight
        ? raw
        : raw.resize({ width: targetWidth, height: targetHeight, quality: "good" });
    const buf = resized.toJPEG(DEFAULT_JPEG_QUALITY);
    res.writeHead(200, {
      "Content-Type": "image/jpeg",
      "Content-Length": buf.length,
      "Cache-Control": "no-store"
    });
    res.end(buf);
  }

  async function handleMouse(urlObj, res) {
    stats.counts.mouse += 1;
    const wc = getGameWebContents();
    if (!wc || wc.isDestroyed()) {
      return sendJson(res, 503, { error: "game view not ready" });
    }
    const type = (urlObj.searchParams.get("type") || "").toLowerCase();
    const nx = clamp01(urlObj.searchParams.get("x"));
    const ny = clamp01(urlObj.searchParams.get("y"));
    if (nx === null || ny === null) {
      return sendJson(res, 400, { error: "invalid x/y coordinates" });
    }
    const stageRect = await resolveStageRect(wc);
    const x = Math.round(stageRect.x + nx * stageRect.width);
    const y = Math.round(stageRect.y + ny * stageRect.height);

    if (type === "enter") {
      wc.sendInputEvent({ type: "mouseEnter", x, y });
    } else if (type === "move") {
      wc.sendInputEvent({
        type: "mouseMove",
        x,
        y,
        ...(buttonDown ? { button: "left", modifiers: ["leftButtonDown"] } : {})
      });
    } else if (type === "down") {
      buttonDown = true;
      wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    } else if (type === "up") {
      buttonDown = false;
      wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    } else if (type === "leave") {
      buttonDown = false;
      wc.sendInputEvent({ type: "mouseLeave", x, y });
    } else {
      return sendJson(res, 400, { error: `unsupported mouse type: ${type}` });
    }

    res.writeHead(200, {
      "Content-Length": 0,
      "Cache-Control": "no-store"
    });
    res.end();
  }

  function buildBackendQuery(urlObj) {
    const params = new URLSearchParams();
    for (const [key, value] of urlObj.searchParams.entries()) {
      if (key.toLowerCase() === "token") continue;
      params.append(key, value);
    }
    return params.toString();
  }

  async function handleKcpsBackendProxy(kind, urlObj, res, { fallbackLocal = false } = {}) {
    stats.counts[kind] += 1;
    const type = urlObj.searchParams.get("type") || "";
    if (!type) {
      return sendJson(res, 400, { error: "missing type" });
    }
    const query = buildBackendQuery(urlObj);
    let upstream = await localFetch(`/__sandbox/kcps/${kind}?${query}`);
    if (fallbackLocal && upstream.status === 404) {
      upstream = await localFetch(`/local/kcps/${kind}?${query}`);
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      "Content-Length": buf.length,
      "Cache-Control": "no-store"
    });
    res.end(buf);
  }

  async function fetchBackendJson(pathname, fallbackPathname = null) {
    try {
      let response = await localFetch(pathname);
      if (fallbackPathname && response.status === 404) {
        response = await localFetch(fallbackPathname);
      }
      const text = await response.text();
      if (!response.ok) {
        return { error: `HTTP ${response.status}`, body: text.slice(0, 300) };
      }
      return text.trim() ? JSON.parse(text) : null;
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  }

  async function handleSandboxReverseProxy(req, urlObj, res) {
    stats.counts.sandboxProxy += 1;
    const targetPath = `${urlObj.pathname}${urlObj.search}`;
    const method = (req.method || "GET").toUpperCase();
    const forwardHeaders = {};
    for (const [key, value] of Object.entries(req.headers || {})) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || value === undefined) continue;
      forwardHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
    }

    const init = {
      method,
      headers: forwardHeaders
    };
    if (method !== "GET" && method !== "HEAD") {
      const reqBody = await readRequestBuffer(req);
      if (reqBody.length > 0) {
        init.body = reqBody;
      }
    }

    try {
      const upstream = await localFetch(targetPath, init);
      const buf = Buffer.from(await upstream.arrayBuffer());
      const resHeaders = {
        "Content-Length": buf.length,
        "Cache-Control": "no-store"
      };
      const contentType = upstream.headers.get("content-type");
      if (contentType) {
        resHeaders["Content-Type"] = contentType;
      }
      res.writeHead(upstream.status, resHeaders);
      res.end(buf);
    } catch (err) {
      sendJson(res, 502, {
        error: "backend proxy failed",
        path: urlObj.pathname,
        detail: String(err && err.message ? err.message : err)
      });
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = urlObj.pathname;

      // Sandbox Control Plane (loopback-only, no token required, exempt from terminal fault injection)
      if (pathname === "/__sandbox/status") {
        const wc = getGameWebContents();
        const alive = Boolean(wc && !wc.isDestroyed());
        const stageRect = alive ? await resolveStageRect(wc) : null;
        const [kcpsStatus, clockStatus] = await Promise.all([
          fetchBackendJson("/__sandbox/kcps/status", "/local/kcps/status"),
          fetchBackendJson("/__sandbox/clock")
        ]);
        const blockedExternalUrls = typeof getBlockedExternalUrls === "function"
          ? getBlockedExternalUrls()
          : [];
        return sendJson(res, 200, {
          name: TERMINAL_NAME,
          version: TERMINAL_VERSION,
          ...stats,
          configuredGameUrl: gameUrl,
          gameUrl: alive ? wc.getURL() : null,
          zoomFactor: alive ? wc.getZoomFactor() : null,
          contentBounds: getSafeContentSize(),
          stageRect,
          headless: Boolean(headless),
          offscreen: Boolean(offscreen),
          blockedExternalUrls,
          activeFaults,
          backend: {
            ok: Boolean(kcpsStatus && kcpsStatus.ok === true),
            kcps: kcpsStatus,
            clock: clockStatus
          }
        });
      }

      if (pathname === "/__sandbox/fault") {
        if (req.method === "GET") {
          return sendJson(res, 200, { ok: true, activeFaults });
        }
        if (req.method === "DELETE") {
          activeFaults = [];
          return sendJson(res, 200, { ok: true, activeFaults });
        }
        const body = await readRequestJson(req);
        const remaining =
          body.remaining === null
            ? null
            : Number.isInteger(body.remaining)
              ? body.remaining
              : 1;
        const fault = {
          pathPrefix: typeof body.pathPrefix === "string" ? body.pathPrefix : "",
          status: Number.isInteger(body.status) ? body.status : 500,
          delayMs: Math.max(0, Number(body.delayMs) || 0),
          remaining
        };
        activeFaults.push(fault);
        return sendJson(res, 200, { ok: true, activeFaults });
      }

      if (pathname === "/__sandbox/reload") {
        stats.counts.reload += 1;
        cachedStageRect = null;
        const body = req.method === "POST" ? await readRequestJson(req) : {};
        const waitParam = (urlObj.searchParams.get("wait") || "").toLowerCase();
        const shouldWait =
          waitParam === "1" ||
          waitParam === "true" ||
          body.wait === true ||
          body.wait === 1;
        const timeoutMs =
          parsePositiveInt(urlObj.searchParams.get("timeoutMs")) ||
          parsePositiveInt(body.timeoutMs) ||
          15000;

        await reloadGame();
        let ready = null;
        let stageRect = null;
        if (shouldWait) {
          const result = await waitForStageCanvasReady(timeoutMs);
          ready = result.ready;
          stageRect = result.stageRect;
        }
        const wc = getGameWebContents();
        return sendJson(res, 200, {
          ok: true,
          waited: shouldWait,
          ready,
          gameUrl: wc && !wc.isDestroyed() ? wc.getURL() : null,
          stageRect
        });
      }

      if (pathname.startsWith("/__sandbox/")) {
        await handleSandboxReverseProxy(req, urlObj, res);
        return;
      }

      // Standard poi-plugin-kcps-terminal protocol endpoints
      if (!checkToken(urlObj, pathname)) {
        return sendJson(res, 401, { error: "unauthorized" });
      }

      const fault = consumeFault(pathname);
      if (fault) {
        if (fault.delayMs > 0) {
          await sleep(fault.delayMs);
        }
        return sendJson(res, fault.status, { error: "injected sandbox fault", path: pathname });
      }

      if (pathname === "/hello" || pathname === "/version") {
        stats.counts.hello += 1;
        return sendJson(res, 200, {
          ok: true,
          name: TERMINAL_NAME,
          version: TERMINAL_VERSION
        });
      }

      if (pathname === "/capture") {
        await handleCapture(urlObj, res);
        return;
      }

      if (pathname === "/mouse") {
        await handleMouse(urlObj, res);
        return;
      }

      if (pathname === "/data") {
        await handleKcpsBackendProxy("data", urlObj, res, { fallbackLocal: true });
        return;
      }

      if (pathname === "/response") {
        await handleKcpsBackendProxy("response", urlObj, res, { fallbackLocal: true });
        return;
      }

      if (pathname === "/request") {
        await handleKcpsBackendProxy("request", urlObj, res, { fallbackLocal: true });
        return;
      }

      if (pathname === "/reload" || pathname === "/refresh" || pathname === "/game/reload") {
        stats.counts.reload += 1;
        cachedStageRect = null;
        await reloadGame();
        res.writeHead(200, { "Content-Length": 0, "Cache-Control": "no-store" });
        res.end();
        return;
      }

      // Unknown endpoint spy: record redacted unknown paths
      stats.counts.unknown += 1;
      const entry = {
        at: new Date().toISOString(),
        method: req.method,
        pathname,
        query: redactQuery(urlObj)
      };
      stats.unknownPaths.push(entry);
      if (stats.unknownPaths.length > 50) stats.unknownPaths.shift();
      fs.promises.appendFile(unknownLogPath, `${JSON.stringify(entry)}\n`, "utf8").catch(() => {});
      log(`kcps-terminal unknown endpoint: ${req.method} ${pathname}`);
      sendJson(res, 404, { error: "unknown endpoint", pathname });
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      log(`kcps-terminal error: ${message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      } else {
        res.end();
      }
    }
  });

  server.listen(port, "127.0.0.1", () => {
    log(`kcps-terminal listening on http://127.0.0.1:${port}`);
  });

  server.on("error", (error) => {
    log(`kcps-terminal server error: ${error && error.message ? error.message : error}`);
  });

  return {
    server,
    close() {
      return new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  };
}

module.exports = { createKcpsTerminalServer };
