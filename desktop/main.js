const { app, BrowserWindow, Menu, dialog, ipcMain, shell, net } = require("electron");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const REPO_SLUG = "layne1202/pelagic";
const MIRROR_ORIGIN = "https://c6si.com";
const MIRROR_API_URL = `${MIRROR_ORIGIN}/pelagic/api/latest-release`;
const MIRROR_DL_PREFIX = "/pelagic/dl/";
const ALLOWED_UPDATE_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "c6si.com",
]);

function isAllowedUpdateUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_UPDATE_HOSTS.has(host)) return false;
    if (host === "github.com") {
      return parsed.pathname.toLowerCase().startsWith(`/${REPO_SLUG.toLowerCase()}/`);
    }
    if (host === "c6si.com") {
      return parsed.pathname.startsWith(MIRROR_DL_PREFIX);
    }
    return true;
  } catch {
    return false;
  }
}

function buildMirrorUrls(tagName, assetName) {
  const rawTag = String(tagName || "").trim();
  const safeAsset = assetName ? path.basename(String(assetName)) : "";
  if (!rawTag || /[\\/\s?#]/.test(rawTag) || rawTag.includes("..") || !safeAsset) {
    return { mirrorDownloadUrl: null, mirrorSha256Url: null };
  }
  const tag = /^v/i.test(rawTag) ? rawTag : `v${rawTag}`;
  const encTag = encodeURIComponent(tag);
  const encAsset = encodeURIComponent(safeAsset);
  return {
    mirrorDownloadUrl: `${MIRROR_ORIGIN}${MIRROR_DL_PREFIX}${encTag}/${encAsset}`,
    mirrorSha256Url: `${MIRROR_ORIGIN}${MIRROR_DL_PREFIX}${encTag}/SHA256SUMS.txt`,
  };
}

function normalizeReleasesPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    if (Array.isArray(payload.releases)) return payload.releases;
    if (payload.release && typeof payload.release === "object") return [payload.release];
    if (typeof payload.tag_name === "string") return [payload];
  }
  return [];
}

function parseSha256FromSums(sumsText, assetName) {
  const target = path.basename(String(assetName || ""));
  if (!target || typeof sumsText !== "string") return "";
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!m) continue;
    const fileToken = path.basename(m[2].trim());
    if (fileToken === target) {
      return `sha256:${m[1].toLowerCase()}`;
    }
  }
  return "";
}

let currentLang = "zh";
let updateDownloadInProgress = false;
let activeUpdateDlDir = null;

function matchesPlatformAssetName(name, platform = process.platform, arch = process.arch) {
  const low = String(name || "").toLowerCase();
  if (platform === "win32") {
    if (!low.endsWith(".exe")) return false;
    if (arch === "arm64") {
      return low.includes("arm64") && !low.includes("x64");
    }
    return low.includes("x64") && !low.includes("arm64");
  }
  if (platform === "darwin") {
    if (!low.endsWith(".dmg")) return false;
    if (arch === "arm64") {
      return (low.includes("arm64") || low.includes("universal")) && !low.includes("x64") && !low.includes("intel");
    }
    if (arch === "x64") {
      return (low.includes("x64") || low.includes("universal")) && !low.includes("arm64");
    }
    return false;
  }
  return false;
}

function isAllowedInstallerName(name) {
  return matchesPlatformAssetName(name);
}

function pickInstallerAsset(assets, requestedName = "", platform = process.platform, arch = process.arch) {
  if (!Array.isArray(assets)) return null;
  const req = requestedName ? path.basename(String(requestedName)) : "";
  const candidates = assets.filter(
    (a) =>
      typeof a?.name === "string" &&
      typeof a?.browser_download_url === "string" &&
      matchesPlatformAssetName(a.name, platform, arch)
  );
  if (req) {
    return candidates.find((a) => a.name === req) || null;
  }
  return candidates[0] || null;
}

function compareSemverDesc(tagA, tagB) {
  const a = parseSemver(tagA);
  const b = parseSemver(tagB);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}

/**
 * Pick the newest non-draft, non-prerelease GitHub release that already carries
 * a matching installer for this platform/arch (e.g. matching .dmg on macOS, .exe on Windows).
 * Prevents macOS users from being prompted for a release that only has a Windows .exe so far.
 */
function selectPlatformRelease(releases, requestedName = "", platform = process.platform, arch = process.arch) {
  if (!Array.isArray(releases)) return null;
  const stable = releases
    .filter((r) => r && !r.draft && !r.prerelease && typeof r.tag_name === "string")
    .sort((a, b) => compareSemverDesc(a.tag_name, b.tag_name));
  for (const rel of stable) {
    const asset = pickInstallerAsset(rel.assets, requestedName, platform, arch);
    if (asset) {
      return { release: rel, asset };
    }
  }
  return null;
}

function hasSha256SumsAsset(release) {
  return Boolean(
    Array.isArray(release?.assets) &&
    release.assets.some(
      (a) =>
        typeof a?.name === "string" &&
        a.name.toLowerCase() === "sha256sums.txt" &&
        typeof a?.browser_download_url === "string"
    )
  );
}

async function fetchLatestPlatformRelease(requestedName = "", opts = {}) {
  const pickFrom = (rawPayload, source) => {
    const releases = normalizeReleasesPayload(rawPayload);
    const pool = opts?.requireSha256Sums ? releases.filter(hasSha256SumsAsset) : releases;
    const matched = selectPlatformRelease(pool, requestedName, process.platform, process.arch);
    return matched ? { ...matched, source } : null;
  };
  let ghErr = null;
  try {
    const releases = await fetchJson(
      `https://api.github.com/repos/${REPO_SLUG}/releases?per_page=10`,
      6000
    );
    const matched = pickFrom(releases, "github");
    if (matched) return matched;
    return null;
  } catch (err) {
    ghErr = err;
    writeLog(
      "WARN",
      `GitHub release check failed (${err instanceof Error ? err.message : String(err)}); trying mirror ${MIRROR_API_URL}`
    );
  }
  try {
    const mirrorPayload = await fetchJson(MIRROR_API_URL, 8000);
    return pickFrom(mirrorPayload, "mirror");
  } catch (mirrorErr) {
    writeLog(
      "WARN",
      `Mirror release check failed (${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)})`
    );
    throw ghErr || mirrorErr;
  }
}

function sanitizeReleaseUrl(rawUrl) {
  const fallback = `https://github.com/${REPO_SLUG}/releases`;
  if (typeof rawUrl !== "string" || !rawUrl) return fallback;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "github.com" &&
      parsed.pathname.toLowerCase().startsWith(`/${REPO_SLUG.toLowerCase()}/`)
    ) {
      return parsed.href;
    }
  } catch {}
  return fallback;
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function parseSemver(v) {
  const m = String(v || "").replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function isNewerVersion(latest, current) {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

function readHeaderValue(headers, key) {
  if (!headers || typeof headers !== "object") return "";
  const v = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(v)) return String(v[0] ?? "");
  return v !== undefined && v !== null ? String(v) : "";
}

/**
 * Unified HTTPS GET helper preferring Electron's Chromium `net.request` (so Windows/macOS
 * system proxies, PAC scripts, and VPN rules are honored automatically) with safe fallback
 * to Node `https.get`. Always uses manual redirects so callers enforce `isAllowedUpdateUrl`
 * on every redirect hop, and applies a real connect/idle stall timer.
 */
function openHttpsGet(url, headers, timeoutMs, callbacks) {
  const { onResponse, onRedirect, onError } = callbacks;
  let settled = false;
  let timer = null;
  let activeReq = null;
  let activeNodeRes = null;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const abortReq = () => {
    clearTimer();
    try { if (activeNodeRes && typeof activeNodeRes.destroy === "function") activeNodeRes.destroy(); } catch {}
    try {
      if (activeReq) {
        if (typeof activeReq.abort === "function") activeReq.abort();
        else if (typeof activeReq.destroy === "function") activeReq.destroy();
      }
    } catch {}
  };
  const failOnce = (err) => {
    if (settled) return;
    settled = true;
    abortReq();
    onError(err);
  };
  const armTimer = (ms) => {
    clearTimer();
    if (ms > 0) {
      timer = setTimeout(() => {
        failOnce(new Error(currentLang === "en" ? "Request timed out" : "请求超时"));
      }, ms);
    }
  };

  armTimer(timeoutMs);

  const useElectronNet = Boolean(net && typeof net.request === "function" && (!app?.isReady || app.isReady()));
  if (useElectronNet) {
    try {
      const req = net.request({ method: "GET", url, redirect: "manual" });
      activeReq = req;
      for (const [k, v] of Object.entries(headers || {})) {
        if (v !== undefined && v !== null) req.setHeader(k, String(v));
      }
      req.on("redirect", (statusCode, _method, redirectUrl) => {
        if (settled) return;
        settled = true;
        abortReq();
        onRedirect(redirectUrl, statusCode);
      });
      req.on("response", (res) => {
        if (settled) return;
        armTimer(timeoutMs);
        const statusCode = Number(res.statusCode || 0);
        const loc = readHeaderValue(res.headers, "location");
        if (statusCode >= 300 && statusCode < 400 && loc) {
          settled = true;
          abortReq();
          onRedirect(loc, statusCode);
          return;
        }
        onResponse({
          statusCode,
          headers: res.headers || {},
          onData: (fn) => res.on("data", (chunk) => { armTimer(timeoutMs); fn(chunk); }),
          onEnd: (fn) => res.on("end", () => { settled = true; clearTimer(); fn(); }),
          onError: (fn) => {
            res.on("error", (err) => failOnce(err));
            res.on("aborted", () => failOnce(new Error(currentLang === "en" ? "Connection aborted" : "连接中断")));
          },
          abort: abortReq,
        });
      });
      req.on("error", (err) => failOnce(err));
      req.end();
      return { abort: abortReq };
    } catch {
      // Fall through to Node https.get if Electron net cannot initialize
    }
  }

  const req = https.get(url, { headers, timeout: timeoutMs }, (res) => {
    activeNodeRes = res;
    if (settled) {
      res.destroy();
      return;
    }
    armTimer(timeoutMs);
    const statusCode = Number(res.statusCode || 0);
    const loc = readHeaderValue(res.headers, "location");
    if (statusCode >= 300 && statusCode < 400 && loc) {
      settled = true;
      res.resume();
      clearTimer();
      onRedirect(loc, statusCode);
      return;
    }
    onResponse({
      statusCode,
      headers: res.headers || {},
      onData: (fn) => res.on("data", (chunk) => { armTimer(timeoutMs); fn(chunk); }),
      onEnd: (fn) => res.on("end", () => { settled = true; clearTimer(); fn(); }),
      onError: (fn) => res.on("error", (err) => failOnce(err)),
      abort: abortReq,
    });
  });
  activeReq = req;
  req.on("timeout", () => failOnce(new Error(currentLang === "en" ? "Request timed out" : "请求超时")));
  req.on("error", (err) => failOnce(err));
  return { abort: abortReq };
}

function fetchJson(url, timeoutMs = 8000, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 4) {
      reject(new Error("Too many redirects"));
      return;
    }
    openHttpsGet(
      url,
      {
        "User-Agent": `Pelagic/${app.getVersion()}`,
        Accept: "application/vnd.github+json, application/json",
      },
      timeoutMs,
      {
        onRedirect: (loc) => {
          let nextUrl = "";
          try {
            nextUrl = new URL(loc, url).href;
          } catch {
            reject(new Error("Invalid redirect URL"));
            return;
          }
          let okHost = false;
          try {
            const p = new URL(nextUrl);
            okHost = p.protocol === "https:" && (p.hostname === "api.github.com" || p.hostname === "c6si.com");
          } catch {}
          if (!okHost) {
            reject(new Error(`Blocked untrusted API redirect: ${nextUrl}`));
            return;
          }
          fetchJson(nextUrl, timeoutMs, redirects + 1).then(resolve, reject);
        },
        onResponse: (res) => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.abort();
            const err = new Error(`HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          const MAX_JSON_BYTES = 4 * 1024 * 1024;
          res.onData((c) => {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            totalBytes += buf.length;
            if (totalBytes > MAX_JSON_BYTES) {
              res.abort();
              reject(new Error("Release API response exceeds size limit"));
              return;
            }
            chunks.push(buf);
          });
          res.onEnd(() => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (e) {
              reject(e);
            }
          });
          res.onError(reject);
        },
        onError: reject,
      }
    );
  });
}

function fetchTextAllowed(url, timeoutMs = 10000, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) {
      reject(new Error("Too many redirects"));
      return;
    }
    if (!isAllowedUpdateUrl(url)) {
      reject(new Error(`Blocked untrusted checksum URL: ${url}`));
      return;
    }
    openHttpsGet(
      url,
      { "User-Agent": `Pelagic/${app.getVersion()}` },
      timeoutMs,
      {
        onRedirect: (loc) => {
          let nextUrl = "";
          try {
            nextUrl = new URL(loc, url).href;
          } catch {
            reject(new Error("Invalid redirect URL"));
            return;
          }
          if (!isAllowedUpdateUrl(nextUrl)) {
            reject(new Error(`Blocked untrusted redirect URL: ${nextUrl}`));
            return;
          }
          fetchTextAllowed(nextUrl, timeoutMs, redirects + 1).then(resolve, reject);
        },
        onResponse: (res) => {
          if (!res.statusCode || res.statusCode >= 400) {
            res.abort();
            const err = new Error(`HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          const MAX_SUMS_BYTES = 64 * 1024;
          res.onData((chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_SUMS_BYTES) {
              res.abort();
              reject(new Error("SHA256SUMS.txt exceeds maximum allowed size"));
              return;
            }
            chunks.push(buf);
          });
          res.onEnd(() => resolve(Buffer.concat(chunks).toString("utf8")));
          res.onError(reject);
        },
        onError: reject,
      }
    );
  });
}

function downloadUpdateFile(url, destPath, onProgress, redirects = 0, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) {
      reject(new Error("Too many redirects"));
      return;
    }
    if (!isAllowedUpdateUrl(url)) {
      reject(new Error(`Blocked untrusted update URL: ${url}`));
      return;
    }
    let settled = false;
    let out = null;
    let activeAbort = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { if (activeAbort) activeAbort(); } catch {}
      try { if (out) out.destroy(); } catch {}
      try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
      reject(err);
    };

    const handle = openHttpsGet(
      url,
      { "User-Agent": `Pelagic/${app.getVersion()}` },
      timeoutMs,
      {
        onRedirect: (loc) => {
          let nextUrl = "";
          try {
            nextUrl = new URL(loc, url).href;
          } catch {
            fail(new Error("Invalid redirect URL"));
            return;
          }
          if (!isAllowedUpdateUrl(nextUrl)) {
            fail(new Error(`Blocked untrusted redirect URL: ${nextUrl}`));
            return;
          }
          settled = true;
          downloadUpdateFile(nextUrl, destPath, onProgress, redirects + 1, timeoutMs).then(resolve, reject);
        },
        onResponse: (res) => {
          activeAbort = res.abort;
          if (!res.statusCode || res.statusCode >= 400) {
            fail(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          const total = Number(readHeaderValue(res.headers, "content-length") || 0);
          let received = 0;
          out = fs.createWriteStream(destPath);
          const MAX_UPDATE_BYTES = 1024 * 1024 * 1024; // 1 GB safety cap
          out.on("error", (err) => fail(err));
          res.onData((chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            received += buf.length;
            if (received > MAX_UPDATE_BYTES) {
              fail(new Error("Installer exceeds maximum allowed size"));
              return;
            }
            try {
              out.write(buf);
            } catch (writeErr) {
              fail(writeErr);
              return;
            }
            if (onProgress && total > 0) onProgress(received, total);
          });
          res.onError((err) => fail(err));
          res.onEnd(() => {
            if (settled) return;
            out.once("close", () => {
              if (settled) return;
              settled = true;
              resolve({ path: destPath, bytes: received, expected: total });
            });
            out.end();
          });
        },
        onError: (err) => fail(err),
      }
    );
    activeAbort = handle.abort;
  });
}

function sendAction(action) {
  const win = BrowserWindow.getFocusedWindow() || windows.values().next().value;
  win?.webContents.send("browzarr:action", action);
}

const PYTHON_CANDIDATES = [
  process.env.PELAGIC_PYTHON,
  process.env.BROWZARR_PYTHON,
  process.platform === "win32" ? "python" : "python3",
].filter(Boolean);
const NC_EXT_RE = /\.(nc|nc3|nc4|netcdf|mat)$/i;
const BZPROJ_EXT_RE = /\.bzproj$/i;
const MAX_BZPROJ_BYTES = 16 * 1024 * 1024; // 16 MB
const MAX_PREFS_READ_BYTES = 256 * 1024; // 256 KB
const RECENT_FILE = path.join(app.getPath("userData"), "recent-files.json");
const LAST_DIRS_FILE = path.join(app.getPath("userData"), "last-dirs.json");
// Keep hardware WebGPU acceleration enabled across Windows & macOS GPUs
app.commandLine.appendSwitch("ignore-gpu-blocklist");

function logError(msg) {
  writeLog("ERROR", msg);
}

process.on("uncaughtException", (err) => {
  logError(`UNCAUGHT: ${err?.stack || err}`);
});
process.on("unhandledRejection", (err) => {
  logError(`UNHANDLED: ${err?.stack || err}`);
});

let backendProc = null;
let backendPort = null;
let stoppingBackend = false;
let shutdownInProgress = false;
const apiToken = crypto.randomBytes(32).toString("hex");
let pendingFiles = [];
const windows = new Set();

function isLocalBackendOrigin(urlStr) {
  if (!backendPort || typeof urlStr !== "string" || !urlStr) return false;
  try {
    return new URL(urlStr).origin === `http://127.0.0.1:${backendPort}`;
  } catch {
    return false;
  }
}

function resolvePython() {
  for (const candidate of PYTHON_CANDIDATES) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

function isExistingFile(p) {
  if (typeof p !== "string" || !p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readProjectFileSafe(filePath) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) {
    throw new Error(currentLang === "en" ? "Selected path is not a file" : "所选路径不是有效文件");
  }
  if (st.size > MAX_BZPROJ_BYTES) {
    throw new Error(
      currentLang === "en"
        ? "Project file exceeds the 16 MB size limit"
        : "工程文件大小超过 16 MB 上限"
    );
  }
  return fs.readFileSync(filePath, "utf8");
}

function cleanupStaleUpdateTemps(maxAgeMs = 5 * 60 * 1000) {
  try {
    const tempDir = app.getPath("temp");
    if (!tempDir || !fs.existsSync(tempDir)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(tempDir)) {
      if (!name.startsWith("pelagic-update-")) continue;
      const full = path.join(tempDir, name);
      if (activeUpdateDlDir && path.resolve(full) === path.resolve(activeUpdateDlDir)) continue;
      try {
        const st = fs.lstatSync(full);
        if (!st.isDirectory()) continue;
        if (maxAgeMs <= 0 || now - st.mtimeMs >= maxAgeMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // ignore locked or in-use temp dir
      }
    }
  } catch {
    // ignore
  }
}

function resolveResource(relPath, devFallback) {
  if (app.isPackaged) {
    const packaged = path.join(process.resourcesPath, relPath);
    if (fs.existsSync(packaged)) return packaged;
  }
  return devFallback;
}

function writeLog(level, msg) {
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, "pelagic.log");
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2 * 1024 * 1024) {
      const oldPath = path.join(logDir, "pelagic.old.log");
      try { fs.rmSync(oldPath, { force: true }); } catch {}
      fs.renameSync(logPath, oldPath);
    }
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${msg}\n`, "utf8");
  } catch {
    // ignore logging failure
  }
}

function getBackendPaths() {
  const defaultDevOut = path.resolve(__dirname, "..", "out");
  const siblingPelagicOut = path.resolve(__dirname, "..", "pelagic", "out");
  const outDir = resolveResource(
    "out",
    fs.existsSync(defaultDevOut)
      ? defaultDevOut
      : fs.existsSync(siblingPelagicOut)
        ? siblingPelagicOut
        : defaultDevOut
  );
  const binName = process.platform === "win32" ? "nc_server.exe" : "nc_server";
  // Prefer --onedir layout (instant cold start, zero temp extraction) over legacy --onefile
  const onedirBin = resolveResource(
    path.join("backend", "bin", "nc_server", binName),
    path.resolve(__dirname, "backend", "bin", "nc_server", binName)
  );
  const onefileBin = resolveResource(
    path.join("backend", "bin", binName),
    path.resolve(__dirname, "backend", "bin", binName)
  );
  const isOnedir = fs.existsSync(onedirBin);
  const bundledBin = isOnedir ? onedirBin : onefileBin;
  const serverPy = resolveResource(
    path.join("backend", "nc_server.py"),
    path.resolve(__dirname, "backend", "nc_server.py")
  );
  return { outDir, bundledBin, serverPy, isOnedir };
}

function extractFileArg(argv, workingDirectory = null) {
  for (const arg of argv.slice(app.isPackaged ? 1 : 2)) {
    if (!arg || arg.startsWith("-")) continue;
    const resolved = workingDirectory ? path.resolve(workingDirectory, arg) : path.resolve(arg);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  }
  return null;
}

function readRecentFiles() {
  try {
    const raw = JSON.parse(fs.readFileSync(RECENT_FILE, "utf8"));
    return Array.isArray(raw) ? raw.filter((p) => typeof p === "string" && fs.existsSync(p)).slice(0, 10) : [];
  } catch {
    return [];
  }
}

function readLastDirs() {
  try {
    const raw = JSON.parse(fs.readFileSync(LAST_DIRS_FILE, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function getLastDir(kind) {
  const dirs = readLastDirs();
  const candidate = dirs[kind];
  if (typeof candidate !== "string" || !candidate) return undefined;
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent && parent !== candidate && fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
      return parent;
    }
  } catch {
    // ignore inaccessible drive / network share
  }
  return undefined;
}

function setLastDir(kind, fileOrDirPath) {
  if (typeof fileOrDirPath !== "string" || !fileOrDirPath) return;
  try {
    let dir = fileOrDirPath;
    if (fs.existsSync(dir)) {
      if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
    } else {
      dir = path.dirname(dir);
    }
    if (!dir) return;
    const dirs = readLastDirs();
    dirs[kind] = dir;
    fs.mkdirSync(path.dirname(LAST_DIRS_FILE), { recursive: true });
    fs.writeFileSync(LAST_DIRS_FILE, JSON.stringify(dirs, null, 2), "utf8");
  } catch {
    // ignore
  }
}

function addRecentFile(filePath) {
  const list = readRecentFiles().filter((p) => p.toLowerCase() !== filePath.toLowerCase());
  list.unshift(filePath);
  try {
    fs.mkdirSync(path.dirname(RECENT_FILE), { recursive: true });
    fs.writeFileSync(RECENT_FILE, JSON.stringify(list.slice(0, 10), null, 2), "utf8");
  } catch {
    // ignore
  }
  setLastDir("data", filePath);
  buildAppMenu();
}

let backendTempDir = null;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

function getBackendTempBase() {
  // Prefer a folder next to the executable (keeps extraction off C: when installed on E:/D:),
  // falling back to OS temp under a dedicated pelagic_pyi directory.
  if (app.isPackaged && process.platform === "win32") {
    const appTmp = path.join(path.dirname(process.execPath), "_pyi_tmp");
    try {
      fs.mkdirSync(appTmp, { recursive: true });
      const probe = path.join(appTmp, `.w_${process.pid}`);
      fs.writeFileSync(probe, "");
      fs.unlinkSync(probe);
      return appTmp;
    } catch {
      // Program Files / read-only install dir: fall back to user temp
    }
  }
  const fallback = path.join(app.getPath("temp"), "pelagic_pyi");
  try {
    fs.mkdirSync(fallback, { recursive: true });
  } catch {}
  return fallback;
}

function cleanupStaleBackendTemps(baseDir) {
  try {
    if (!baseDir || !fs.existsSync(baseDir)) return;
    for (const name of fs.readdirSync(baseDir)) {
      const m = /^p_(\d+)$/.exec(name);
      if (!m) continue;
      const ownerPid = Number(m[1]);
      if (ownerPid !== process.pid && !isPidAlive(ownerPid)) {
        try {
          fs.rmSync(path.join(baseDir, name), { recursive: true, force: true });
        } catch {}
      }
    }
  } catch {}
}

function resolveDefaultDiskCacheDir() {
  // On Windows packaged builds installed off C: (e.g. E:\Software\Pelagic), place Disk L2 cache
  // beside the executable so multi-GB SSD cache stays off the system C: drive automatically.
  if (app.isPackaged && process.platform === "win32") {
    const exeDir = path.dirname(process.execPath);
    if (!/^c:[\\/]/i.test(exeDir)) {
      const sibling = path.join(exeDir, "disk_cache");
      try {
        fs.mkdirSync(sibling, { recursive: true });
        const probe = path.join(sibling, `.w_${process.pid}`);
        fs.writeFileSync(probe, "");
        fs.unlinkSync(probe);
        return sibling;
      } catch {
        // Read-only install dir: fall back to userData
      }
    }
  }
  const fallback = path.join(app.getPath("userData"), "disk_cache");
  try {
    fs.mkdirSync(fallback, { recursive: true });
  } catch {}
  return fallback;
}

function readDiskCacheLaunchConfig() {
  const defaultDir = resolveDefaultDiskCacheDir();
  let enabled = true;
  let maxGB = 20;
  let cacheDir = defaultDir;
  let hasUserDir = false;
  try {
    const prefsPath = path.join(app.getPath("userData"), "preferences.json");
    if (fs.existsSync(prefsPath)) {
      const raw = fs.readFileSync(prefsPath, "utf8");
      const parsed = JSON.parse(raw);
      const cc = parsed?.cache;
      if (cc && typeof cc === "object") {
        if (typeof cc.diskEnabled === "boolean") enabled = cc.diskEnabled;
        if (typeof cc.diskMaxGB === "number" && Number.isFinite(cc.diskMaxGB)) {
          maxGB = Math.max(0, Math.min(200, cc.diskMaxGB));
        }
        if (typeof cc.diskDir === "string" && cc.diskDir.trim()) {
          cacheDir = cc.diskDir.trim();
          hasUserDir = true;
        }
      }
    }
  } catch {
    // ignore invalid prefs; backend will validate cacheDir safely
  }
  return { enabled, maxGB, cacheDir, hasUserDir };
}

function startBackend() {
  return new Promise((resolvePromise, rejectPromise) => {
    const { outDir, bundledBin, serverPy, isOnedir } = getBackendPaths();
    if (!fs.existsSync(outDir)) {
      const msg = `Pelagic frontend bundle not found: ${outDir}`;
      writeLog("ERROR", msg);
      rejectPromise(new Error(msg));
      return;
    }

    // Prefer standalone PyInstaller binary (zero Python required on user PCs).
    // Always bind ephemeral port (--port 0) so multiple instances never collide with 403 Forbidden.
    let cmd;
    let args;
    if (fs.existsSync(bundledBin)) {
      cmd = bundledBin;
      args = ["--out-dir", outDir, "--port", "0"];
    } else if (fs.existsSync(serverPy)) {
      cmd = resolvePython();
      args = [serverPy, "--out-dir", outDir, "--port", "0"];
    } else {
      const msg = `Native NetCDF backend not found (checked ${bundledBin} and ${serverPy})`;
      writeLog("ERROR", msg);
      rejectPromise(new Error(msg));
      return;
    }

    const diskCfg = readDiskCacheLaunchConfig();
    const childEnv = {
      ...process.env,
      PELAGIC_API_TOKEN: apiToken,
      PELAGIC_DISK_CACHE_DIR: diskCfg.cacheDir,
      PELAGIC_DISK_CACHE_MAX_GB: String(diskCfg.maxGB),
      PELAGIC_DISK_CACHE_ENABLED: diskCfg.enabled ? "1" : "0",
      PELAGIC_DISK_CACHE_AUTO_SSD: diskCfg.hasUserDir ? "0" : "1",
    };
    // Only allocate _pyi_tmp extraction dir for legacy --onefile binaries
    if (!isOnedir && fs.existsSync(bundledBin) && process.platform === "win32") {
      const tempBase = getBackendTempBase();
      cleanupStaleBackendTemps(tempBase);
      backendTempDir = path.join(tempBase, `p_${process.pid}`);
      try {
        fs.mkdirSync(backendTempDir, { recursive: true });
      } catch {}
      childEnv.TEMP = backendTempDir;
      childEnv.TMP = backendTempDir;
    }

    writeLog("INFO", `Starting backend (${isOnedir ? "onedir" : "legacy"}): ${cmd}`);
    const proc = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: childEnv,
    });
    backendProc = proc;

    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectPromise(new Error(`Timed out starting native NetCDF backend.\n${stderrBuf}`));
      }
    }, 45000);

    proc.stdout.on("data", (chunk) => {
      if (settled) return;
      stdoutBuf += chunk.toString("utf8");
      if (stdoutBuf.length > 65536) {
        stdoutBuf = stdoutBuf.slice(-65536);
      }
      const m = /READY port=(\d+)/.exec(stdoutBuf);
      if (m) {
        settled = true;
        stdoutBuf = "";
        clearTimeout(timer);
        backendPort = Number(m[1]);
        resolvePromise(backendPort);
      }
    });

    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrBuf = (stderrBuf + text).slice(-65536);
    });

    proc.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(err);
      }
    });

    proc.on("exit", (code, sig) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(new Error(`Backend exited unexpectedly (code ${code}, signal ${sig}).\n${stderrBuf}`));
      } else if (!stoppingBackend) {
        const msg = `Native NetCDF backend exited unexpectedly (code ${code}, signal ${sig}).`;
        writeLog("ERROR", `${msg}\n${stderrBuf.slice(-2048)}`);
        const win = BrowserWindow.getFocusedWindow() || windows.values().next().value;
        if (win && !win.isDestroyed()) {
          const en = currentLang === "en";
          dialog.showMessageBox(win, {
            type: "error",
            title: en ? "Backend Crashed" : "数据引擎异常退出",
            message: en ? "The native NetCDF backend stopped unexpectedly." : "本地 NetCDF 数据引擎意外退出。",
            detail: en
              ? `Exit code: ${code}. Please restart Pelagic to resume loading datasets.`
              : `退出码：${code}。请重启 Pelagic 以继续读取数据文件。`,
          }).catch(() => {});
        }
      }
      backendProc = null;
    });
  });
}

function requestBackendShutdown(timeoutMs = 700) {
  return new Promise((resolve) => {
    if (!backendPort || !backendProc) {
      resolve();
      return;
    }
    let finished = false;
    const done = () => {
      if (!finished) {
        finished = true;
        resolve();
      }
    };
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: backendPort,
        path: "/api/nc/shutdown",
        method: "POST",
        headers: {
          "X-Browzarr-Token": apiToken,
          "Content-Length": "2",
          "Content-Type": "application/json",
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", done);
      }
    );
    req.on("timeout", () => { req.destroy(); done(); });
    req.on("error", done);
    req.write("{}");
    req.end();
  });
}

function stopBackend() {
  stoppingBackend = true;
  const proc = backendProc;
  const pid = proc?.pid;
  const tmpDir = backendTempDir;
  backendProc = null;
  backendTempDir = null;
  if (pid) {
    try {
      if (process.platform === "win32") {
        // Synchronous kill guarantees no orphan nc_server.exe processes survive app exit
        execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 3000,
        });
      } else {
        process.kill(pid);
      }
    } catch {
      // process may already have exited cleanly
    }
  }
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function getWindowIcon() {
  const iconFile = process.platform === "win32" ? "icon.ico" : "icon.png";
  const candidate = path.resolve(__dirname, "assets", iconFile);
  return fs.existsSync(candidate) ? candidate : undefined;
}

function createWindow(initialFile = null) {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: "#14161a",
    title: "Pelagic",
    icon: getWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  windows.add(win);
  win.on("closed", () => windows.delete(win));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, navUrl) => {
    if (!isLocalBackendOrigin(navUrl)) {
      event.preventDefault();
      if (/^https:\/\//i.test(navUrl)) {
        shell.openExternal(navUrl).catch(() => {});
      }
    }
  });

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    if (errorCode === -3) return; // ERR_ABORTED
    writeLog("ERROR", `did-fail-load (${errorCode}): ${errorDescription} url=${validatedURL}`);
    if (!win.isDestroyed()) {
      const en = currentLang === "en";
      dialog.showMessageBox(win, {
        type: "error",
        title: en ? "Page Load Failed" : "界面加载失败",
        message: en ? "Failed to load Pelagic UI." : "无法加载 Pelagic 界面。",
        detail: `${errorDescription} (${errorCode})`,
      }).catch(() => {});
    }
  });

  const isNcInit = initialFile && !BZPROJ_EXT_RE.test(initialFile);
  const url = isNcInit
    ? `http://127.0.0.1:${backendPort}/?nativeFile=${encodeURIComponent(initialFile)}`
    : `http://127.0.0.1:${backendPort}/`;
  win.loadURL(url);
  win.maximize();
  win.show();

  win.webContents.once("did-finish-load", () => {
    try {
      win.webContents.setZoomFactor(1);
    } catch {
      // ignore
    }
    if (initialFile) {
      if (BZPROJ_EXT_RE.test(initialFile)) {
        try {
          const text = readProjectFileSafe(initialFile);
          win.webContents.send("browzarr:open-project", text, initialFile);
        } catch (err) {
          logError(`Failed to read project file: ${err}`);
        }
      } else {
        addRecentFile(initialFile);
        win.setTitle(`${path.basename(initialFile)} — Pelagic`);
      }
    }
  });

  return win;
}

async function promptOpenFile(win) {
  const en = currentLang === "en";
  const target = win || BrowserWindow.getFocusedWindow() || windows.values().next().value;
  const lastDir = getLastDir("data");
  const openOpts = {
    title: en ? "Open NetCDF / MATLAB File" : "打开 NetCDF / MATLAB 文件",
    ...(lastDir ? { defaultPath: lastDir } : {}),
    properties: ["openFile"],
    filters: [
      { name: en ? "Scientific Data (NetCDF / MATLAB)" : "科学数据文件 (NetCDF / MATLAB)", extensions: ["nc", "nc3", "nc4", "netcdf", "mat"] },
      { name: en ? "NetCDF Data Files" : "NetCDF 数据文件", extensions: ["nc", "nc3", "nc4", "netcdf"] },
      { name: en ? "MATLAB Data Files (.mat)" : "MATLAB 数据文件 (.mat)", extensions: ["mat"] },
      { name: en ? "All Files" : "所有文件", extensions: ["*"] },
    ],
  };
  const res = target
    ? await dialog.showOpenDialog(target, openOpts)
    : await dialog.showOpenDialog(openOpts);
  if (res.canceled || !res.filePaths.length) return null;
  const chosen = res.filePaths[0];
  addRecentFile(chosen);
  if (target) {
    target.webContents.send("browzarr:open-file", chosen);
  } else if (backendPort) {
    createWindow(chosen);
  }
  return chosen;
}

async function promptOpenMultiFiles(win) {
  const en = currentLang === "en";
  const target = win || BrowserWindow.getFocusedWindow() || windows.values().next().value;
  const lastDir = getLastDir("data");
  const openOpts = {
    title: en ? "Select Multiple NetCDF Files (Merge Along Time)" : "选择多个 NetCDF 文件（按时间维虚拟合并）",
    ...(lastDir ? { defaultPath: lastDir } : {}),
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: en ? "Scientific Data (NetCDF / MATLAB)" : "科学数据文件 (NetCDF / MATLAB)", extensions: ["nc", "nc3", "nc4", "netcdf", "mat"] },
      { name: en ? "NetCDF Data Files" : "NetCDF 数据文件", extensions: ["nc", "nc3", "nc4", "netcdf"] },
      { name: en ? "All Files" : "所有文件", extensions: ["*"] },
    ],
  };
  const res = target
    ? await dialog.showOpenDialog(target, openOpts)
    : await dialog.showOpenDialog(openOpts);
  if (res.canceled || !res.filePaths.length) return null;
  setLastDir("data", res.filePaths[0]);
  if (target) {
    target.webContents.send("browzarr:open-multi", res.filePaths);
  } else if (backendPort) {
    const created = createWindow(null);
    created.webContents.once("did-finish-load", () => {
      if (!created.isDestroyed()) {
        created.webContents.send("browzarr:open-multi", res.filePaths);
      }
    });
  }
  return res.filePaths;
}

async function promptOpenProject(win) {
  const en = currentLang === "en";
  const target = win || BrowserWindow.getFocusedWindow() || windows.values().next().value;
  const lastDir = getLastDir("project") || getLastDir("data");
  const openOpts = {
    title: en ? "Open Pelagic Project (.bzproj)" : "打开 Pelagic 工程文件 (.bzproj)",
    ...(lastDir ? { defaultPath: lastDir } : {}),
    properties: ["openFile"],
    filters: [{ name: en ? "Pelagic Project Files" : "Pelagic 工程文件", extensions: ["bzproj", "json"] }],
  };
  const res = target
    ? await dialog.showOpenDialog(target, openOpts)
    : await dialog.showOpenDialog(openOpts);
  if (res.canceled || !res.filePaths.length) return null;
  try {
    const chosen = res.filePaths[0];
    const content = readProjectFileSafe(chosen);
    setLastDir("project", chosen);
    if (target) {
      target.webContents.send("browzarr:open-project", content, chosen);
    } else if (backendPort) {
      if (BZPROJ_EXT_RE.test(chosen)) {
        createWindow(chosen);
      } else {
        const created = createWindow(null);
        created.webContents.once("did-finish-load", () => {
          if (!created.isDestroyed()) {
            created.webContents.send("browzarr:open-project", content, chosen);
          }
        });
      }
    }
    return chosen;
  } catch (err) {
    dialog.showErrorBox(
      en ? "Failed to Open Project" : "打开工程失败",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

function openFileInApp(filePath) {
  if (!isExistingFile(filePath)) return;
  if (!backendPort) {
    pendingFiles.push(filePath);
    return;
  }
  if (NC_EXT_RE.test(filePath) || BZPROJ_EXT_RE.test(filePath)) {
    createWindow(filePath);
  } else {
    createWindow(null);
  }
}

function buildAppMenu() {
  const en = currentLang === "en";
  const recents = readRecentFiles();
  const recentItems = recents.length
    ? [
        ...recents.map((p) => ({
          label: `${path.basename(p)}  (${path.dirname(p)})`,
          click: () => openFileInApp(p),
        })),
        { type: "separator" },
        {
          label: en ? "Clear Recent Files" : "清空最近记录",
          click: () => {
            try {
              fs.unlinkSync(RECENT_FILE);
            } catch {
              // ignore
            }
            buildAppMenu();
          },
        },
      ]
    : [{ label: en ? "(None)" : "（无）", enabled: false }];

  const template = [
    {
      label: en ? "File(&F)" : "文件(&F)",
      submenu: [
        {
          label: en ? "Open NetCDF / MATLAB File(&O)..." : "打开 NetCDF / MATLAB 文件(&O)...",
          accelerator: "CmdOrCtrl+O",
          click: () => promptOpenFile(),
        },
        {
          label: en ? "Merge Multi-File Time Series(&M)..." : "多文件合并时间维(&M)...",
          accelerator: "CmdOrCtrl+Shift+O",
          click: () => promptOpenMultiFiles(),
        },
        { type: "separator" },
        {
          label: en ? "Open Project (.bzproj)..." : "打开工程 (.bzproj)...",
          click: () => promptOpenProject(),
        },
        {
          label: en ? "Save Project (.bzproj)..." : "保存工程 (.bzproj)...",
          accelerator: "CmdOrCtrl+S",
          click: () => {
            const win = BrowserWindow.getFocusedWindow() || windows.values().next().value;
            win?.webContents.send("browzarr:trigger-save-project");
          },
        },
        {
          label: en ? "Export High-Res PNG..." : "导出高清图片 (PNG)...",
          accelerator: "CmdOrCtrl+Shift+E",
          // Renderer always handles "export-png" as a static PNG export (never MP4)
          click: () => sendAction("export-png"),
        },
        { type: "separator" },
        {
          label: en ? "New Window(&N)" : "新建窗口(&N)",
          accelerator: "CmdOrCtrl+N",
          click: () => createWindow(null),
        },
        {
          label: en ? "Open Recent" : "最近打开",
          submenu: recentItems,
        },
        { type: "separator" },
        {
          label: en ? "Quit(&Q)" : "退出(&Q)",
          accelerator: process.platform === "darwin" ? "Cmd+Q" : "Alt+F4",
          role: "quit",
        },
      ],
    },
    {
      label: en ? "View(&V)" : "视图(&V)",
      submenu: [
        { label: en ? "Sphere Globe" : "球面地球", click: () => sendAction("view-sphere") },
        { label: en ? "Flat Map" : "平面地图", click: () => sendAction("view-flat") },
        { label: en ? "3D Volume" : "3D 体渲染", click: () => sendAction("view-volume") },
        {
          label: en ? "Camera Angles" : "视角",
          submenu: [
            {
              label: en ? "Flat Map" : "平面视图",
              submenu: [
                { label: en ? "Default (Central Meridian)" : "默认视角", click: () => sendAction("cam-flat-default") },
                { label: en ? "North Polar" : "北极俯视", click: () => sendAction("cam-flat-npole") },
                { label: en ? "South Polar" : "南极俯视", click: () => sendAction("cam-flat-spole") },
              ],
            },
            {
              label: en ? "Sphere Globe" : "球面视图",
              submenu: [
                { label: en ? "Default (Central Meridian)" : "默认视角", click: () => sendAction("cam-sphere-default") },
                { label: en ? "East Asia / China" : "东亚 · 中国", click: () => sendAction("cam-sphere-china") },
                { label: en ? "North Pole" : "北极", click: () => sendAction("cam-sphere-north") },
                { label: en ? "South Pole" : "南极", click: () => sendAction("cam-sphere-south") },
              ],
            },
            {
              label: en ? "3D Volume" : "体渲染",
              submenu: [
                { label: en ? "Isometric 3/4 (Default)" : "等轴测 3/4（默认）", click: () => sendAction("cam-vol-iso") },
                { label: en ? "Top (Map Surface)" : "俯视（顶面）", click: () => sendAction("cam-vol-top") },
                { label: en ? "Front (Lon–Depth)" : "正视（经度-深度）", click: () => sendAction("cam-vol-front") },
                { label: en ? "Side (Lat–Depth)" : "侧视（纬度-深度）", click: () => sendAction("cam-vol-side") },
                { label: en ? "Bottom (Seafloor)" : "仰视（海底）", click: () => sendAction("cam-vol-bottom") },
                { label: en ? "Back" : "背视", click: () => sendAction("cam-vol-back") },
              ],
            },
          ],
        },
        { type: "separator" },
        { label: en ? "Reload" : "刷新", accelerator: "CmdOrCtrl+R", role: "reload" },
        { label: en ? "Force Reload" : "强制刷新", accelerator: "CmdOrCtrl+Shift+R", role: "forceReload" },
        { label: en ? "Developer Tools" : "开发者工具", accelerator: process.platform === "darwin" ? "Alt+Cmd+I" : "F12", role: "toggleDevTools" },
        { type: "separator" },
        { label: en ? "Actual Size" : "实际大小", accelerator: "CmdOrCtrl+0", click: () => sendAction("view-zoom-reset") },
        { label: en ? "Zoom In" : "放大", accelerator: "CmdOrCtrl+=", click: () => sendAction("view-zoom-in") },
        { label: en ? "Zoom Out" : "缩小", accelerator: "CmdOrCtrl+-", click: () => sendAction("view-zoom-out") },
        { type: "separator" },
        { label: en ? "Toggle Full Screen" : "全屏 (F11 / Esc 退出)", accelerator: process.platform === "darwin" ? "Ctrl+Cmd+F" : "F11", role: "togglefullscreen" },
      ],
    },
    {
      label: en ? "Tools(&T)" : "工具(&T)",
      submenu: [
        { label: en ? "Stats & Compute" : "统计与运算", click: () => sendAction("tool-stats") },
        { type: "separator" },
        { label: en ? "Array Grid" : "数组表格", accelerator: "CmdOrCtrl+G", click: () => sendAction("tool-grid") },
        { label: en ? "Split Compare" : "分屏对比", click: () => sendAction("tool-split") },
        { label: en ? "Dual-File Diff" : "双文件差值", click: () => sendAction("tool-diff") },
        { label: en ? "Vector Overlay" : "矢量场叠加", click: () => sendAction("tool-vector") },
        { type: "separator" },
        { label: en ? "Dataset Metadata" : "数据集元数据", click: () => sendAction("tool-meta") },
        { label: en ? "Export Python Script" : "导出 Python 脚本", click: () => sendAction("tool-python") },
        { label: en ? "Local SSD Cache…" : "本地 SSD 二级缓存…", click: () => sendAction("tool-disk-cache") },
        { type: "separator" },
        { label: en ? "Command Palette" : "命令面板", accelerator: "CmdOrCtrl+K", click: () => sendAction("tool-cmd") },
      ],
    },
    {
      label: en ? "Help(&H)" : "帮助(&H)",
      submenu: [
        {
          label: en ? "Keyboard Shortcuts (?)" : "快捷键速查 (?)",
          click: () => sendAction("tool-shortcuts"),
        },
        {
          label: en ? "Send Feedback" : "用户反馈",
          click: () => sendAction("tool-feedback"),
        },
        {
          label: en ? "Check for Updates" : "检查更新",
          click: () => sendAction("tool-updates"),
        },
        {
          label: en ? "Star on GitHub ⭐" : "在 GitHub 点亮 Star ⭐",
          click: () => {
            shell.openExternal("https://github.com/layne1202/pelagic").catch(() => {});
            sendAction("tool-star-clicked");
          },
        },
        { type: "separator" },
        {
          label: en ? "About Pelagic" : "关于 Pelagic",
          click: () => sendAction("tool-about"),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// IPC handlers
ipcMain.on("browzarr:get-token", (event) => {
  const frameUrl = event.senderFrame?.url || "";
  event.returnValue = isLocalBackendOrigin(frameUrl) ? apiToken : "";
});
ipcMain.on("browzarr:get-total-mem-gb", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) {
    event.returnValue = 0;
    return;
  }
  event.returnValue = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
});
ipcMain.on("pelagic:set-lang", (event, lang) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return;
  const next = lang === "en" ? "en" : "zh";
  if (next !== currentLang) {
    currentLang = next;
    buildAppMenu();
  }
});
ipcMain.on("pelagic:exit-fullscreen", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed() && win.isFullScreen()) {
    win.setFullScreen(false);
  }
});
ipcMain.handle("browzarr:open-dialog", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  return promptOpenFile(win);
});
ipcMain.handle("browzarr:open-multi-dialog", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  return promptOpenMultiFiles(win);
});
ipcMain.handle("browzarr:open-project-dialog", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  return promptOpenProject(win);
});
ipcMain.handle("browzarr:save-file-dialog", async (event, opts) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return null;
  const en = currentLang === "en";
  const win = BrowserWindow.fromWebContents(event.sender);
  const content = String(opts?.content ?? "");
  if (Buffer.byteLength(content, "utf8") > 16 * 1024 * 1024) {
    throw new Error("File content exceeds maximum allowed size");
  }
  const rawDefault = String(opts?.defaultPath || "workspace.bzproj").slice(0, 260);
  const saveKind = BZPROJ_EXT_RE.test(rawDefault) ? "project" : "export";
  let resolvedDefault = rawDefault;
  if (path.basename(rawDefault) === rawDefault) {
    const baseDir = getLastDir(saveKind) || getLastDir("data");
    if (baseDir) resolvedDefault = path.join(baseDir, rawDefault);
  }
  const res = await dialog.showSaveDialog(win, {
    title: String(opts?.title || (en ? "Save File" : "保存文件")).slice(0, 120),
    defaultPath: resolvedDefault,
    filters: Array.isArray(opts?.filters)
      ? opts.filters
      : [{ name: en ? "All Files" : "所有文件", extensions: ["*"] }],
  });
  if (res.canceled || !res.filePath) return null;
  setLastDir(saveKind, res.filePath);
  if (!opts?.skipWrite) {
    let outContent = content;
    // Enrich .bzproj saves with true relative paths against the chosen save directory
    if (BZPROJ_EXT_RE.test(res.filePath)) {
      try {
        const parsed = JSON.parse(content);
        if (parsed && parsed.format === "browzarr-project" && Array.isArray(parsed.filePaths)) {
          const saveDir = path.dirname(res.filePath);
          parsed.relativeFilePaths = parsed.filePaths.map((fp) => {
            if (typeof fp !== "string" || !fp.trim()) return "";
            const rel = path.relative(saveDir, fp);
            // Cross-drive on Windows produces an absolute path; fall back to sibling basename
            if (!rel || path.isAbsolute(rel)) return path.basename(fp);
            return rel.replace(/\\/g, "/");
          });
          outContent = JSON.stringify(parsed, null, 2);
        }
      } catch {
        // write raw content unchanged if non-JSON
      }
    }
    await fs.promises.writeFile(res.filePath, outContent, "utf8");
  }
  return res.filePath;
});
ipcMain.handle("pelagic:check-paths-exist", (event, paths) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return [];
  if (!Array.isArray(paths)) return [];
  const capped = paths.slice(0, 5000);
  return capped.map((p) => typeof p === "string" && NC_EXT_RE.test(p) && isExistingFile(p));
});
ipcMain.handle("pelagic:check-updates", async (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return { ok: false, error: "unauthorized" };
  const currentVer = app.getVersion();
  try {
    let rawTagName = "";
    let latestTag = null;
    let htmlUrl = `https://github.com/${REPO_SLUG}/releases`;
    let notes = "";
    let installerAsset = null;
    let hasChecksums = false;
    let source = "github";
    try {
      const matched = await fetchLatestPlatformRelease("", { requireSha256Sums: true });
      if (matched?.release?.tag_name && matched.asset) {
        rawTagName = String(matched.release.tag_name).trim();
        latestTag = rawTagName.replace(/^v/i, "");
        htmlUrl = sanitizeReleaseUrl(matched.release.html_url);
        notes = matched.release.body ? String(matched.release.body).slice(0, 1200) : "";
        installerAsset = matched.asset;
        hasChecksums = hasSha256SumsAsset(matched.release);
        source = matched.source || "github";
      }
    } catch (e) {
      if (e?.statusCode !== 404) {
        throw e;
      }
    }
    // Only notify users when BOTH a matching platform installer (e.g. macOS .dmg / Windows .exe)
    // AND SHA256SUMS.txt are actually published on the newer release.
    const hasUpdate = Boolean(
      latestTag && installerAsset && hasChecksums && isNewerVersion(latestTag, currentVer)
    );
    const mirrorUrls =
      hasUpdate && rawTagName && installerAsset?.name
        ? buildMirrorUrls(rawTagName, installerAsset.name)
        : { mirrorDownloadUrl: null, mirrorSha256Url: null };
    return {
      ok: true,
      hasUpdate,
      currentVersion: currentVer,
      latestVersion: hasUpdate ? latestTag : currentVer,
      releaseUrl: htmlUrl,
      notes: hasUpdate ? notes : "",
      assetName: hasUpdate ? installerAsset.name : null,
      assetUrl: hasUpdate ? installerAsset.browser_download_url : null,
      assetSize: hasUpdate ? (installerAsset.size || 0) : 0,
      assetDigest: hasUpdate && typeof installerAsset.digest === "string" ? installerAsset.digest : null,
      mirrorDownloadUrl: mirrorUrls.mirrorDownloadUrl,
      mirrorSha256Url: mirrorUrls.mirrorSha256Url,
      source,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("pelagic:download-update", async (event, payload) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) {
    return { ok: false, error: "unauthorized" };
  }
  if (!app.isPackaged) {
    return { ok: false, error: "Auto-update is only available in packaged builds" };
  }
  if (updateDownloadInProgress) {
    return { ok: false, error: "An update download is already in progress" };
  }
  updateDownloadInProgress = true;
  const win = BrowserWindow.fromWebContents(event.sender);
  const requestedName = payload?.name ? path.basename(String(payload.name)) : "";
  let dlDir = null;
  let keepDlDir = false;
  try {
    // Re-fetch authoritative platform-matched release metadata directly in main process
    // (never trust renderer URL/size/digest, and never fail when latest tag lacks a macOS DMG yet)
    const matched = await fetchLatestPlatformRelease(requestedName);
    const rel = matched?.release;
    const rawTagName = rel?.tag_name ? String(rel.tag_name).trim() : "";
    const latestTag = rawTagName.replace(/^v/i, "");
    if (!latestTag || !isNewerVersion(latestTag, app.getVersion())) {
      return { ok: false, error: "Already on the latest version" };
    }
    const installerAsset = matched?.asset || null;
    if (!installerAsset) {
      return { ok: false, error: "No matching release installer found" };
    }
    const url = String(installerAsset.browser_download_url);
    const name = path.basename(String(installerAsset.name));
    const expectedSize = Number(installerAsset.size || 0);
    const { mirrorDownloadUrl, mirrorSha256Url } = buildMirrorUrls(rawTagName, name);
    if (!isAllowedUpdateUrl(url) || !isAllowedInstallerName(name)) {
      return { ok: false, error: "Untrusted update download URL or filename" };
    }

    // Resolve and cross-verify authoritative SHA-256 digest (asset.digest + SHA256SUMS.txt with mirror fallback)
    let expectedDigest =
      typeof installerAsset.digest === "string" && /^sha256:[0-9a-f]{64}$/i.test(installerAsset.digest.trim())
        ? installerAsset.digest.trim().toLowerCase()
        : "";
    const sha256Asset = Array.isArray(rel?.assets)
      ? rel.assets.find(
          (a) =>
            typeof a?.name === "string" &&
            a.name.toLowerCase() === "sha256sums.txt" &&
            typeof a?.browser_download_url === "string"
        )
      : null;
    const preferMirror = matched?.source === "mirror";
    const sumsCandidates = [];
    const addSumsCandidate = (u) => {
      if (u && isAllowedUpdateUrl(u) && !sumsCandidates.includes(u)) {
        sumsCandidates.push(String(u));
      }
    };
    if (preferMirror) {
      addSumsCandidate(mirrorSha256Url);
      addSumsCandidate(sha256Asset?.browser_download_url);
    } else {
      addSumsCandidate(sha256Asset?.browser_download_url);
      addSumsCandidate(mirrorSha256Url);
    }
    let sumsDigest = "";
    for (let i = 0; i < sumsCandidates.length; i++) {
      const sumsUrl = sumsCandidates[i];
      try {
        const sumsText = await fetchTextAllowed(sumsUrl, i === 0 && sumsCandidates.length > 1 ? 8000 : 12000);
        const parsed = parseSha256FromSums(sumsText, name);
        if (parsed) {
          sumsDigest = parsed;
          break;
        }
      } catch (sumsErr) {
        writeLog(
          "WARN",
          `SHA256SUMS.txt fetch failed (${sumsUrl}): ${sumsErr instanceof Error ? sumsErr.message : String(sumsErr)}`
        );
      }
    }
    if (expectedDigest && sumsDigest && expectedDigest !== sumsDigest) {
      return { ok: false, error: "Release SHA-256 digest mismatch with SHA256SUMS.txt" };
    }
    if (!expectedDigest && sumsDigest) {
      expectedDigest = sumsDigest;
    }
    // Fail closed if release asset has no verified SHA-256 digest
    if (!/^sha256:[0-9a-f]{64}$/i.test(expectedDigest)) {
      return { ok: false, error: "Release asset is missing a required SHA-256 digest" };
    }

    dlDir = fs.mkdtempSync(path.join(app.getPath("temp"), "pelagic-update-"));
    activeUpdateDlDir = dlDir;
    const dest = path.join(dlDir, name);

    // Download installer: prefer mirror immediately if release metadata already resolved via mirror (e.g. China no-VPN),
    // otherwise try GitHub first and automatically fall back to China mirror on failure/timeout.
    const downloadCandidates = [];
    const addDlCandidate = (u) => {
      if (u && isAllowedUpdateUrl(u) && !downloadCandidates.includes(u)) {
        downloadCandidates.push(String(u));
      }
    };
    if (preferMirror) {
      addDlCandidate(mirrorDownloadUrl);
      addDlCandidate(url);
    } else {
      addDlCandidate(url);
      addDlCandidate(mirrorDownloadUrl);
    }
    let dl = null;
    let lastDlErr = null;
    for (let i = 0; i < downloadCandidates.length; i++) {
      const candUrl = downloadCandidates[i];
      const hasFallback = i + 1 < downloadCandidates.length;
      let lastPct = -1;
      try {
        dl = await downloadUpdateFile(
          candUrl,
          dest,
          (recv, total) => {
            const pct = total > 0 ? Math.floor((recv / total) * 100) : 0;
            if (pct !== lastPct && win && !win.isDestroyed()) {
              lastPct = pct;
              win.setProgressBar(total > 0 ? recv / total : -1);
              win.webContents.send("pelagic:update-progress", { pct, received: recv, total });
            }
          },
          0,
          hasFallback ? 15000 : 60000
        );
        break;
      } catch (dlErr) {
        lastDlErr = dlErr;
        try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
        if (hasFallback) {
          writeLog(
            "WARN",
            `Primary update download failed (${candUrl}): ${dlErr instanceof Error ? dlErr.message : String(dlErr)}; retrying mirror ${downloadCandidates[i + 1]}`
          );
          if (win && !win.isDestroyed()) {
            win.setProgressBar(0);
            win.webContents.send("pelagic:update-progress", { pct: 0, received: 0, total: expectedSize });
          }
        }
      }
    }
    if (!dl) {
      throw lastDlErr || new Error("Failed to download update installer");
    }
    if (win && !win.isDestroyed()) win.setProgressBar(-1);
    if (expectedSize && dl.bytes !== expectedSize) {
      return { ok: false, error: "Downloaded installer size mismatch" };
    }
    const actualHex = await computeFileSha256(dest);
    if (`sha256:${actualHex}`.toLowerCase() !== expectedDigest.toLowerCase()) {
      return { ok: false, error: "Downloaded installer SHA-256 verification failed" };
    }
    if (process.platform === "win32") {
      const installDir = path.dirname(process.execPath).replace(/[\\/]+$/, (m, offset) => (offset <= 2 ? m : ""));
      if (!installDir || /["\r\n]/.test(installDir) || /["\r\n]/.test(dest)) {
        return { ok: false, error: "Invalid installation directory path" };
      }
      // NSIS GetDParameter requires /D=<dir> to be the final, unquoted argument.
      // Passing argv0 quoted + windowsVerbatimArguments preserves spaces in both dest and installDir.
      // Always attach an 'error' handler and await 'spawn' vs 'error' so EACCES/antivirus/ENOENT
      // returns a clean error instead of crashing the Electron main process.
      const spawnOutcome = await new Promise((resolve) => {
        let settled = false;
        const child = spawn(
          dest,
          ["/S", "--updated", "--force-run", `/D=${installDir}`],
          {
            argv0: `"${dest}"`,
            detached: true,
            stdio: "ignore",
            windowsVerbatimArguments: true,
          }
        );
        child.once("error", (spawnErr) => {
          if (settled) return;
          settled = true;
          const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
          writeLog("ERROR", `Failed to launch Windows updater: ${msg}`);
          resolve({ ok: false, error: msg });
        });
        child.once("spawn", () => {
          if (settled) return;
          settled = true;
          child.unref();
          resolve({ ok: true });
        });
      });
      if (!spawnOutcome.ok) {
        return { ok: false, error: `Failed to launch installer: ${spawnOutcome.error}` };
      }
      keepDlDir = true;
      setTimeout(() => app.quit(), 250);
      return { ok: true, launched: "silent" };
    }
    const openErr = await shell.openPath(dest);
    if (openErr) {
      return { ok: false, error: openErr };
    }
    keepDlDir = true;
    return { ok: true, launched: "manual", path: path.basename(dest) };
  } catch (err) {
    if (win && !win.isDestroyed()) win.setProgressBar(-1);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (!keepDlDir && dlDir) {
      try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch {}
    }
    activeUpdateDlDir = null;
    updateDownloadInProgress = false;
  }
});

ipcMain.handle("pelagic:load-prefs", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return null;
  const prefsPath = path.join(app.getPath("userData"), "preferences.json");
  try {
    if (!fs.existsSync(prefsPath)) return null;
    const st = fs.statSync(prefsPath);
    if (!st.isFile() || st.size > MAX_PREFS_READ_BYTES) {
      throw new Error("preferences.json exceeds maximum allowed size");
    }
    const raw = fs.readFileSync(prefsPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    try {
      const backup = path.join(app.getPath("userData"), `preferences.corrupt.${Date.now()}.json`);
      if (fs.existsSync(prefsPath)) fs.renameSync(prefsPath, backup);
    } catch {}
    writeLog("WARN", `Corrupt preferences.json backed up: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
});

ipcMain.handle("pelagic:save-prefs", async (event, payload) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return { ok: false, error: "unauthorized" };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "invalid payload" };
  }
  const prefsPath = path.join(app.getPath("userData"), "preferences.json");
  const tmpPath = `${prefsPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const json = JSON.stringify(payload, null, 2);
    if (Buffer.byteLength(json, "utf8") > 64 * 1024) {
      return { ok: false, error: "preferences too large" };
    }
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    await fs.promises.writeFile(tmpPath, json, "utf8");
    let renamed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.promises.rename(tmpPath, prefsPath);
        renamed = true;
        break;
      } catch (renErr) {
        const code = renErr && renErr.code;
        if (
          process.platform === "win32" &&
          (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
          attempt < 3
        ) {
          await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
          continue;
        }
        break;
      }
    }
    if (!renamed) {
      await fs.promises.writeFile(prefsPath, json, "utf8");
      try { await fs.promises.unlink(tmpPath); } catch {}
    }
    return { ok: true };
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("pelagic:clear-prefs", (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return { ok: false, error: "unauthorized" };
  try {
    const prefsPath = path.join(app.getPath("userData"), "preferences.json");
    if (fs.existsSync(prefsPath)) fs.unlinkSync(prefsPath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("pelagic:pick-cache-dir", async (event, currentDir) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return null;
  const en = currentLang === "en";
  const win = BrowserWindow.fromWebContents(event.sender);
  const startPath =
    typeof currentDir === "string" && currentDir.trim() && fs.existsSync(currentDir.trim())
      ? currentDir.trim()
      : resolveDefaultDiskCacheDir();
  const res = await dialog.showOpenDialog(win, {
    title: en ? "Select Local SSD Cache Folder" : "选择本地 SSD 缓存目录",
    defaultPath: startPath,
    properties: ["openDirectory", "createDirectory"],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle("pelagic:open-cache-dir", async (event) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return { ok: false, error: "unauthorized" };
  if (!backendPort) return { ok: false, error: "backend not ready" };
  try {
    // Query authoritative cache directory directly from the authenticated local backend
    // (never trust arbitrary paths from renderer IPC, preventing macOS .app launch / Windows UNC SMB leaks).
    const status = await new Promise((resolve, reject) => {
      const body = "{}";
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: backendPort,
          path: "/api/nc/disk_cache/status",
          method: "POST",
          headers: {
            "X-Browzarr-Token": apiToken,
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
          },
          timeout: 4000,
        },
        (res) => {
          let buf = "";
          res.on("data", (c) => { buf += c.toString("utf8"); });
          res.on("end", () => {
            try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.write(body);
      req.end();
    });
    const dirStr = typeof status?.dir === "string" ? status.dir.trim() : "";
    if (!dirStr || dirStr.startsWith("\\\\") || dirStr.startsWith("//") || /\.(app|bundle|pkg|dmg|exe|lnk)$/i.test(dirStr)) {
      return { ok: false, error: "invalid cache directory" };
    }
    const resolved = path.resolve(dirStr);
    if (resolved.startsWith("\\\\") || resolved.startsWith("//")) {
      return { ok: false, error: "invalid cache directory" };
    }
    if (!fs.existsSync(resolved)) {
      return { ok: false, error: "directory does not exist" };
    }
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, error: "not a regular directory" };
    }
    const errStr = await shell.openPath(resolved);
    return errStr ? { ok: false, error: errStr } : { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const RAW_FEEDBACK_URL =
  process.env.PELAGIC_FEEDBACK_URL ||
  "https://pelagic-feedback-api.layne12021.workers.dev/api/feedback";
const MAX_FEEDBACK_QUEUE_ENTRIES = 100;
const MAX_FEEDBACK_QUEUE_BYTES = 512 * 1024;
let flushInProgress = false;

function getValidatedFeedbackUrl() {
  try {
    const parsed = new URL(String(RAW_FEEDBACK_URL || "").trim());
    if (parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function capFeedbackLines(lines) {
  const valid = [];
  for (const raw of lines) {
    const line = String(raw || "").trim();
    if (!line) continue;
    valid.push(line);
  }
  const trimmed = valid.slice(-MAX_FEEDBACK_QUEUE_ENTRIES);
  const kept = [];
  let totalBytes = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(trimmed[i], "utf8") + 1;
    if (totalBytes + lineBytes > MAX_FEEDBACK_QUEUE_BYTES) break;
    kept.push(trimmed[i]);
    totalBytes += lineBytes;
  }
  kept.reverse();
  return kept;
}

function readFeedbackQueueLines(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  const st = fs.statSync(queuePath);
  if (!st.isFile()) return [];
  let raw = "";
  if (st.size > MAX_FEEDBACK_QUEUE_BYTES * 2) {
    const fd = fs.openSync(queuePath, "r");
    try {
      const readLen = MAX_FEEDBACK_QUEUE_BYTES;
      const buf = Buffer.alloc(readLen);
      const start = Math.max(0, st.size - readLen);
      const n = fs.readSync(fd, buf, 0, readLen, start);
      raw = buf.toString("utf8", 0, n);
      if (start > 0) {
        const nl = raw.indexOf("\n");
        raw = nl >= 0 ? raw.slice(nl + 1) : "";
      }
    } finally {
      fs.closeSync(fd);
    }
  } else {
    raw = fs.readFileSync(queuePath, "utf8");
  }
  return capFeedbackLines(raw.split(/\r?\n/));
}

function writeFeedbackQueueLines(queuePath, lines) {
  const capped = capFeedbackLines(lines);
  if (capped.length === 0) {
    try { if (fs.existsSync(queuePath)) fs.unlinkSync(queuePath); } catch {}
    return;
  }
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  fs.writeFileSync(queuePath, capped.join("\n") + "\n", "utf8");
}

async function postFeedbackRemote(record) {
  const targetUrl = getValidatedFeedbackUrl();
  if (!targetUrl) {
    writeLog("WARN", "Blocked feedback submission: PELAGIC_FEEDBACK_URL must use https:");
    return { ok: false, invalidUrl: true, permanent: true, error: "Invalid feedback endpoint URL (HTTPS required)" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const permanent = res.status >= 400 && res.status < 500;
      const errMsg =
        (typeof data?.error === "string" && data.error.trim()) ||
        (typeof data?.message === "string" && data.message.trim()) ||
        `HTTP ${res.status}`;
      return { ok: false, status: res.status, permanent, error: errMsg };
    }
    if (data?.ok === false) {
      return {
        ok: false,
        status: res.status,
        permanent: true,
        error: (typeof data?.error === "string" && data.error.trim()) || "Feedback rejected",
      };
    }
    return { ok: true, id: data?.id || record.id };
  } catch {
    return { ok: false, offline: true, permanent: false };
  } finally {
    clearTimeout(timer);
  }
}

async function flushFeedbackQueue() {
  if (flushInProgress) return;
  if (!getValidatedFeedbackUrl()) return;
  flushInProgress = true;
  try {
    const queuePath = path.join(app.getPath("userData"), "feedback_queue.jsonl");
    const lines = readFeedbackQueueLines(queuePath);
    if (lines.length === 0) return;
    const dropIds = new Set();
    const malformedLines = new Set();
    for (const line of lines) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        malformedLines.add(line);
        continue;
      }
      const res = await postFeedbackRemote(rec);
      if (res.ok || res.permanent) {
        if (res.permanent) {
          writeLog("WARN", `Dropping permanently rejected feedback entry (HTTP ${res.status || "4xx"}): ${res.error || ""}`);
        }
        if (rec?.id) dropIds.add(String(rec.id));
        else malformedLines.add(line);
      }
    }
    const latestLines = readFeedbackQueueLines(queuePath);
    const remaining = latestLines.filter((line) => {
      if (malformedLines.has(line)) return false;
      try {
        const rec = JSON.parse(line);
        return !(rec?.id && dropIds.has(String(rec.id)));
      } catch {
        return false;
      }
    });
    writeFeedbackQueueLines(queuePath, remaining);
  } catch {
    // Non-fatal background retry
  } finally {
    flushInProgress = false;
  }
}

ipcMain.handle("pelagic:submit-feedback", async (event, payload) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return { ok: false, error: "unauthorized" };
  try {
    if (!getValidatedFeedbackUrl()) {
      return { ok: false, error: "Invalid feedback endpoint URL (HTTPS required)" };
    }
    const record = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      username: String(payload?.username || "").trim().slice(0, 80),
      message: String(payload?.message || "").trim().slice(0, 4000),
      email: String(payload?.email || payload?.contact || "").trim().slice(0, 200),
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
    };
    if (!record.message) return { ok: false, error: "empty" };
    const remote = await postFeedbackRemote(record);
    if (remote.ok) {
      flushFeedbackQueue().catch(() => {});
      return { ok: true, id: remote.id, mode: "online" };
    }
    // HTTP 400-499 client validation errors are permanent failures: NEVER enqueue or fake success!
    if (remote.permanent) {
      return {
        ok: false,
        status: remote.status,
        error: remote.error || `Feedback rejected (HTTP ${remote.status || 400})`,
      };
    }
    // Only enqueue genuine network errors or 5xx transient server failures
    const queuePath = path.join(app.getPath("userData"), "feedback_queue.jsonl");
    const existing = readFeedbackQueueLines(queuePath);
    existing.push(JSON.stringify(record));
    writeFeedbackQueueLines(queuePath, existing);
    return { ok: true, id: record.id, mode: "queued" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.on("browzarr:set-title", (event, title) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed()) win.setTitle(String(title || "Pelagic").slice(0, 180));
});
ipcMain.on("browzarr:dropped-file", (event, filePath) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || typeof filePath !== "string" || !isExistingFile(filePath)) return;
  if (BZPROJ_EXT_RE.test(filePath)) {
    try {
      const content = readProjectFileSafe(filePath);
      setLastDir("project", filePath);
      win.webContents.send("browzarr:open-project", content, filePath);
    } catch (err) {
      const en = currentLang === "en";
      dialog.showErrorBox(
        en ? "Failed to Open Project" : "打开工程失败",
        err instanceof Error ? err.message : String(err)
      );
    }
    return;
  }
  if (NC_EXT_RE.test(filePath)) {
    addRecentFile(filePath);
    win.webContents.send("browzarr:open-file", filePath);
  }
});
ipcMain.on("browzarr:dropped-files", (event, filePaths) => {
  if (!isLocalBackendOrigin(event.senderFrame?.url)) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed() && Array.isArray(filePaths) && filePaths.length > 0) {
    const firstProj = filePaths.find((p) => typeof p === "string" && BZPROJ_EXT_RE.test(p) && isExistingFile(p));
    if (firstProj) {
      try {
        const content = readProjectFileSafe(firstProj);
        setLastDir("project", firstProj);
        win.webContents.send("browzarr:open-project", content, firstProj);
      } catch (err) {
        const en = currentLang === "en";
        dialog.showErrorBox(
          en ? "Failed to Open Project" : "打开工程失败",
          err instanceof Error ? err.message : String(err)
        );
      }
      return;
    }
    const valid = filePaths.filter((p) => typeof p === "string" && NC_EXT_RE.test(p) && isExistingFile(p));
    if (valid.length === 1) {
      addRecentFile(valid[0]);
      win.webContents.send("browzarr:open-file", valid[0]);
    } else if (valid.length > 1) {
      setLastDir("data", valid[0]);
      win.webContents.send("browzarr:open-multi", valid);
    }
  }
});

// macOS Finder double-click support
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  openFileInApp(filePath);
});

// Single-instance lock: double-clicking another .nc opens a new window in the
// same process, sharing the single fast native NetCDF backend.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    const file = extractFileArg(argv, workingDirectory);
    if (file) {
      openFileInApp(file);
    } else {
      const existing = windows.values().next().value;
      if (existing) {
        if (existing.isMinimized()) existing.restore();
        existing.focus();
      } else {
        createWindow(null);
      }
    }
  });

  app.whenReady().then(async () => {
    cleanupStaleUpdateTemps(5 * 60 * 1000);
    if (process.argv.includes("--updated")) {
      setTimeout(() => cleanupStaleUpdateTemps(0), 15000);
    }
    buildAppMenu();
    const initialFile = extractFileArg(process.argv);
    try {
      await startBackend();
    } catch (err) {
      logError(`backend ERROR: ${err?.stack || err}`);
      dialog.showErrorBox(
        currentLang === "en" ? "Pelagic Failed to Start" : "Pelagic 启动失败",
        err instanceof Error ? err.message : String(err)
      );
      app.quit();
      return;
    }

    if (initialFile) {
      createWindow(initialFile);
    } else if (pendingFiles.length > 0) {
      for (const f of pendingFiles.splice(0)) createWindow(f);
    } else {
      createWindow(null);
    }
    setTimeout(() => { flushFeedbackQueue().catch(() => {}); }, 3500);
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    if (windows.size === 0 && backendPort) createWindow(null);
  });

  app.on("before-quit", (event) => {
    if (!shutdownInProgress && backendProc) {
      event.preventDefault();
      shutdownInProgress = true;
      stoppingBackend = true;
      const proc = backendProc;
      Promise.race([
        requestBackendShutdown(600).then(
          () =>
            new Promise((resolve) => {
              if (!backendProc || proc.exitCode !== null) return resolve();
              proc.once("exit", resolve);
            })
        ),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]).finally(() => {
        stopBackend();
        app.quit();
      });
      return;
    }
    stopBackend();
  });

  process.on("exit", () => {
    stopBackend();
  });
}
