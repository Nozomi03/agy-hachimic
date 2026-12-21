import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYER_SCRIPT = path.join(__dirname, "pcm-stream-player.py");
const GAME_WATCHER_SCRIPT = path.join(__dirname, "game-watcher.py");
const SETTINGS_HTML_PATH = path.resolve(__dirname, "..", "resources", "settings.html");
const APP_URI = "ui://agy-hachimic/settings.html";

function resolveDefaultVoiceHome() {
  const override = (process.env.VOICE_HOME || "").trim();
  if (override) return path.resolve(override);
  if (process.platform === "win32") {
    const parent = (process.env.LOCALAPPDATA || "").trim() || path.join(os.homedir(), "AppData", "Local");
    const legacy = path.join(parent, "Voice Studio");
    if (fs.existsSync(path.join(legacy, "settings.json")) || fs.existsSync(path.join(legacy, "voices"))) {
      return path.resolve(legacy);
    }
    return path.resolve(parent, "HachiMic");
  }
  if (process.platform === "darwin") {
    const parent = path.join(os.homedir(), "Library", "Application Support");
    const legacy = path.join(parent, "Voice Studio");
    if (fs.existsSync(path.join(legacy, "settings.json")) || fs.existsSync(path.join(legacy, "voices"))) {
      return path.resolve(legacy);
    }
    return path.resolve(parent, "HachiMic");
  }
  const xdg = (process.env.XDG_DATA_HOME || "").trim() || path.join(os.homedir(), ".local", "share");
  return path.resolve(xdg, "voice-studio");
}

const ENV_HACHIMIC_ROOT = (process.env.HACHIMIC_ROOT || "").trim();
const ENV_VOICE_HOME = resolveDefaultVoiceHome();
const ENV_VOICE_PORT = parsePort(process.env.VOICE_PORT, 8794);
const ENV_DEFAULT_VOICE = isValidVoiceId(process.env.HACHIMIC_DEFAULT_VOICE)
  ? process.env.HACHIMIC_DEFAULT_VOICE
  : "kimi";

const HOST = "127.0.0.1";
const MAX_QUEUE_LENGTH = 3;
const MAX_SPOKEN_CHARS = 160;
const PROBE_TIMEOUT_MS = 400;
const HTTP_TIMEOUT_MS = 10000;
const STREAM_TIMEOUT_MS = 90000;
const SWITCH_SHUTDOWN_TIMEOUT_MS = 15000;
const SWITCH_START_TIMEOUT_MS = 60000;

const PROFILE_MODEL_KEY = {
  "cuda-06": "tts06",
  "cuda-17": "tts",
  "cpu-06": "tts06",
};

const VALID_PROFILES = ["cuda-06", "cuda-17", "cpu-06"];

const DEFAULT_GAME_PROCESS_LIST = [
  "Cyberpunk2077.exe",
  "EldenRing.exe",
  "YuanShen.exe",
  "GenshinImpact.exe",
  "StarRail.exe",
  "ZenlessZoneZero.exe",
  "Client-Win64-Shipping.exe",
  "b1-Win64-Shipping.exe",
  "MonsterHunterWilds.exe",
  "cs2.exe",
  "dota2.exe",
  "League of Legends.exe",
  "VALORANT-Win64-Shipping.exe",
  "NarakaBladepoint.exe",
  "RDR2.exe",
  "GTA5.exe",
  "DeltaForceClient-Win64-Shipping.exe",
  "Endfield.exe",
];

function normalizeGameProcessList(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    items = raw.split(/[\r\n,;，；]+/);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

const GAME_POLL_MS = Math.max(
  300,
  Math.min(60000, Number.parseInt(process.env.HACHIMIC_GAME_POLL_MS || "5000", 10) || 5000),
);

const DATA_DIR = parseDataDir(process.argv.slice(2));
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const SERVICE_PID_FILE = path.join(DATA_DIR, "service.pid");

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val && !val.includes("${PLUGIN_DATA}")) return val;
    } else if (arg === "--data-dir" && argv[i + 1]) {
      const val = argv[i + 1].trim();
      if (val && !val.includes("${PLUGIN_DATA}")) return val;
    }
  }
  return path.resolve(__dirname, "..", ".data");
}

function parsePort(value, fallback) {
  const num = Number.parseInt(String(value ?? ""), 10);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
  return fallback;
}

function isValidVoiceId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}

function resolveInstallRoot(rawPath) {
  if (typeof rawPath !== "string") return "";
  let s = rawPath.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return "";
  const normalized = path.normalize(s);
  try {
    if (fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
      return path.dirname(normalized);
    }
  } catch {
    // ignore stat errors
  }
  const lower = path.basename(normalized).toLowerCase();
  if (lower === "launcher.py" || lower === "voice.cmd" || lower === "voice") {
    return path.dirname(normalized);
  }
  return normalized;
}

function defaultPluginConfig() {
  return {
    enabled: true,
    autoStartWithAgy: false,
    autoStartPath: "",
    voiceHome: ENV_VOICE_HOME,
    voicePort: ENV_VOICE_PORT,
    defaultVoice: ENV_DEFAULT_VOICE,
    warmupOnStart: true,
    streamingPlayback: true,
    lowVramGraph: true,
    autoGameMode: true,
    gameDetectFullscreen: true,
    gameProcessList: [...DEFAULT_GAME_PROCESS_LIST],
    preGameProfile: "",
  };
}

let _configCache = null;

function loadPluginConfig() {
  const defaults = defaultPluginConfig();
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      _configCache = null;
      return defaults;
    }
    const stat = fs.statSync(CONFIG_FILE);
    if (
      _configCache &&
      _configCache.mtimeMs === stat.mtimeMs &&
      _configCache.size === stat.size
    ) {
      return _configCache.value;
    }
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      _configCache = null;
      return defaults;
    }
    const autoStartPath =
      typeof parsed.autoStartPath === "string" ? parsed.autoStartPath.trim() : defaults.autoStartPath;
    const autoStartWithAgy =
      typeof parsed.autoStartWithAgy === "boolean"
        ? parsed.autoStartWithAgy
        : Boolean(autoStartPath);
    const value = {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
      autoStartWithAgy,
      autoStartPath,
      voiceHome:
        typeof parsed.voiceHome === "string" && parsed.voiceHome.trim()
          ? parsed.voiceHome.trim()
          : defaults.voiceHome,
      voicePort: parsePort(parsed.voicePort, defaults.voicePort),
      defaultVoice: isValidVoiceId(parsed.defaultVoice)
        ? parsed.defaultVoice
        : defaults.defaultVoice,
      warmupOnStart:
        typeof parsed.warmupOnStart === "boolean"
          ? parsed.warmupOnStart
          : defaults.warmupOnStart,
      streamingPlayback:
        typeof parsed.streamingPlayback === "boolean"
          ? parsed.streamingPlayback
          : defaults.streamingPlayback,
      lowVramGraph:
        typeof parsed.lowVramGraph === "boolean"
          ? parsed.lowVramGraph
          : defaults.lowVramGraph,
      autoGameMode:
        typeof parsed.autoGameMode === "boolean"
          ? parsed.autoGameMode
          : defaults.autoGameMode,
      gameDetectFullscreen:
        typeof parsed.gameDetectFullscreen === "boolean"
          ? parsed.gameDetectFullscreen
          : defaults.gameDetectFullscreen,
      gameProcessList:
        parsed.gameProcessList !== undefined
          ? normalizeGameProcessList(parsed.gameProcessList)
          : defaults.gameProcessList,
      preGameProfile:
        typeof parsed.preGameProfile === "string" &&
        (parsed.preGameProfile === "cuda-06" || parsed.preGameProfile === "cuda-17")
          ? parsed.preGameProfile
          : "",
    };
    _configCache = { mtimeMs: stat.mtimeMs, size: stat.size, value };
    return value;
  } catch {
    _configCache = null;
    return defaults;
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function savePluginConfig(patch) {
  const current = loadPluginConfig();
  const next = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    autoStartWithAgy:
      typeof patch.autoStartWithAgy === "boolean"
        ? patch.autoStartWithAgy
        : current.autoStartWithAgy,
    autoStartPath:
      typeof patch.autoStartPath === "string"
        ? resolveInstallRoot(patch.autoStartPath)
        : current.autoStartPath,
    voiceHome:
      typeof patch.voiceHome === "string" && patch.voiceHome.trim()
        ? patch.voiceHome.trim()
        : current.voiceHome,
    voicePort:
      patch.voicePort !== undefined
        ? parsePort(patch.voicePort, current.voicePort)
        : current.voicePort,
    defaultVoice:
      patch.defaultVoice !== undefined && isValidVoiceId(String(patch.defaultVoice).trim())
        ? String(patch.defaultVoice).trim()
        : current.defaultVoice,
    warmupOnStart:
      typeof patch.warmupOnStart === "boolean"
        ? patch.warmupOnStart
        : current.warmupOnStart,
    streamingPlayback:
      typeof patch.streamingPlayback === "boolean"
        ? patch.streamingPlayback
        : current.streamingPlayback,
    lowVramGraph:
      typeof patch.lowVramGraph === "boolean"
        ? patch.lowVramGraph
        : current.lowVramGraph,
    autoGameMode:
      typeof patch.autoGameMode === "boolean"
        ? patch.autoGameMode
        : current.autoGameMode,
    gameDetectFullscreen:
      typeof patch.gameDetectFullscreen === "boolean"
        ? patch.gameDetectFullscreen
        : current.gameDetectFullscreen,
    gameProcessList:
      patch.gameProcessList !== undefined
        ? normalizeGameProcessList(patch.gameProcessList)
        : current.gameProcessList,
    preGameProfile:
      typeof patch.preGameProfile === "string" &&
      (patch.preGameProfile === "" ||
        patch.preGameProfile === "cuda-06" ||
        patch.preGameProfile === "cuda-17")
        ? patch.preGameProfile
        : current.preGameProfile,
  };
  writeJsonAtomic(CONFIG_FILE, next);
  _configCache = null;
  return next;
}

function getAddress(cfg = loadPluginConfig()) {
  return `${HOST}:${cfg.voicePort}`;
}

function getControlPath(cfg = loadPluginConfig()) {
  return path.join(cfg.voiceHome, "control");
}

function getSettingsPath(cfg = loadPluginConfig()) {
  return path.join(cfg.voiceHome, "settings.json");
}

function preferPythonw(scriptsDir) {
  if (process.platform === "win32") {
    const pyw = path.join(scriptsDir, "pythonw.exe");
    if (fs.existsSync(pyw)) return pyw;
  }
  return path.join(scriptsDir, "python.exe");
}

function getCliPythonPath(cfg = loadPluginConfig()) {
  return preferPythonw(path.join(cfg.voiceHome, "tools", "cli", "Scripts"));
}

function getRuntimePythonPath(profile = "cuda-06", cfg = loadPluginConfig()) {
  if (profile === "cpu-06") {
    const cpuDir = path.join(cfg.voiceHome, "runtimes", "cpu", "Scripts");
    const cpuCandidate = preferPythonw(cpuDir);
    if (fs.existsSync(cpuCandidate)) return cpuCandidate;
    return preferPythonw(path.join(cfg.voiceHome, "runtimes", "cu128", "Scripts"));
  }
  return preferPythonw(path.join(cfg.voiceHome, "runtimes", "cu128", "Scripts"));
}

function getLogPath(cfg = loadPluginConfig()) {
  return path.join(cfg.voiceHome, "studio.log");
}

function readServiceSettings(cfg = loadPluginConfig()) {
  const settingsPath = getSettingsPath(cfg);
  if (!fs.existsSync(settingsPath)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function validatePaths(cfg = loadPluginConfig()) {
  const autoStartRoot = resolveInstallRoot(cfg.autoStartPath);
  const autoStartConfigured = Boolean(cfg.autoStartWithAgy) && Boolean(autoStartRoot);
  const detectedRoot =
    ENV_HACHIMIC_ROOT && fs.existsSync(path.join(ENV_HACHIMIC_ROOT, "launcher.py"))
      ? ENV_HACHIMIC_ROOT
      : "";
  const effectiveRoot = autoStartRoot || detectedRoot || ENV_HACHIMIC_ROOT;
  const serviceSettings = readServiceSettings(cfg);
  const activeProfile = serviceSettings.profile || "cuda-06";
  const runtimePython = getRuntimePythonPath(activeProfile, cfg);
  const cliPython = getCliPythonPath(cfg);

  const launcherExists = effectiveRoot
    ? fs.existsSync(path.join(effectiveRoot, "launcher.py"))
    : false;
  const autoStartLauncherExists = autoStartRoot
    ? fs.existsSync(path.join(autoStartRoot, "launcher.py"))
    : false;

  return {
    autoStartConfigured,
    autoStartRoot,
    autoStartLauncherExists,
    detectedRoot,
    effectiveRoot,
    launcherExists,
    runtimeExists: fs.existsSync(runtimePython),
    cliPythonExists: fs.existsSync(cliPython),
    voiceHomeExists: fs.existsSync(cfg.voiceHome),
    configFile: CONFIG_FILE,
  };
}

function getInstalledProfiles(serviceSettings, cfg = loadPluginConfig()) {
  const installed = [];
  for (const [profile, modelKey] of Object.entries(PROFILE_MODEL_KEY)) {
    const candidates = [];
    if (typeof serviceSettings[modelKey] === "string" && serviceSettings[modelKey].trim()) {
      candidates.push(serviceSettings[modelKey].trim());
    }
    candidates.push(path.join(cfg.voiceHome, "models", modelKey));
    const found = candidates.some((dir) => {
      try {
        return (
          fs.existsSync(path.join(dir, "model.safetensors")) &&
          fs.existsSync(path.join(dir, "speech_tokenizer", "model.safetensors"))
        );
      } catch {
        return false;
      }
    });
    if (found) installed.push(profile);
  }
  return installed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeTcp(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function isServiceRunning(cfg = loadPluginConfig()) {
  try {
    if (!fs.existsSync(getControlPath(cfg))) return false;
  } catch {
    return false;
  }
  return probeTcp(HOST, cfg.voicePort, PROBE_TIMEOUT_MS);
}

function sanitizeText(raw) {
  if (typeof raw !== "string") return "";
  let s = raw;
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/\/)[^)]+\)/g, "$1");
  s = s.replace(/https?:\/\/\S+/g, " ");
  s = s.replace(/file:\/\/\/\S+/g, " ");
  s = s.replace(/[`*_#>~]+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";
  const chars = Array.from(s);
  if (chars.length > MAX_SPOKEN_CHARS) {
    return chars.slice(0, MAX_SPOKEN_CHARS).join("") + "……";
  }
  return s;
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// --- Direct loopback HTTP/1.1 client with HachiMic /api/instance HMAC proof ---

function computeInstanceProof(keyBuf, home, port, peerPort, nonce) {
  const resolved = path.resolve(home);
  const directory = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const message = `HachiMic/1 ${port} ${peerPort} ${nonce} ${directory}`;
  return crypto.createHmac("sha256", keyBuf).update(message, "utf8").digest("hex");
}

function readControlKey(cfg = loadPluginConfig()) {
  const raw = fs.readFileSync(getControlPath(cfg));
  const text = raw.toString("ascii");
  if (text.length !== 64 || !/^[0-9a-f]{64}$/i.test(text)) {
    throw new Error("Invalid HachiMic control token");
  }
  return { keyBuf: Buffer.from(text, "ascii"), controlHex: text };
}

class RawHttpSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.error = null;
    this.waiters = [];

    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._notify();
    });
    socket.on("end", () => {
      this.closed = true;
      this._notify();
    });
    socket.on("close", () => {
      this.closed = true;
      this._notify();
    });
    socket.on("error", (err) => {
      this.error = err;
      this.closed = true;
      this._notify();
    });
  }

  _notify() {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w();
  }

  _waitData() {
    return new Promise((resolve) => {
      if (this.closed) {
        resolve();
        return;
      }
      this.waiters.push(resolve);
    });
  }

  async readHeaders() {
    const sep = Buffer.from("\r\n\r\n");
    while (true) {
      const idx = this.buffer.indexOf(sep);
      if (idx !== -1) {
        const headerText = this.buffer.subarray(0, idx).toString("latin1");
        this.buffer = this.buffer.subarray(idx + 4);
        const lines = headerText.split("\r\n");
        const statusLine = lines.shift() || "";
        const match = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(statusLine);
        if (!match) {
          throw new Error(`Malformed HTTP response: ${statusLine}`);
        }
        const status = Number.parseInt(match[1], 10);
        const headers = {};
        for (const line of lines) {
          const colon = line.indexOf(":");
          if (colon === -1) continue;
          const k = line.slice(0, colon).trim().toLowerCase();
          const v = line.slice(colon + 1).trim();
          headers[k] = v;
        }
        return { status, headers };
      }
      if (this.error) throw this.error;
      if (this.closed) throw new Error("Unexpected EOF while reading HTTP headers");
      await this._waitData();
    }
  }

  async readExact(len) {
    while (this.buffer.length < len) {
      if (this.error) throw this.error;
      if (this.closed) throw new Error("Unexpected EOF while reading HTTP body");
      await this._waitData();
    }
    const out = this.buffer.subarray(0, len);
    this.buffer = this.buffer.subarray(len);
    return out;
  }

  async readBody(headers) {
    const te = (headers["transfer-encoding"] || "").toLowerCase();
    if (te.includes("chunked")) {
      const chunks = [];
      while (true) {
        const sizeLine = await this._readLine();
        const size = Number.parseInt(sizeLine.split(";")[0].trim(), 16);
        if (!Number.isFinite(size) || size < 0) {
          throw new Error("Invalid chunked encoding size");
        }
        if (size === 0) {
          await this._readLine();
          break;
        }
        chunks.push(await this.readExact(size));
        await this.readExact(2);
      }
      return Buffer.concat(chunks);
    }
    if (headers["content-length"] !== undefined) {
      const len = Number.parseInt(headers["content-length"], 10);
      if (!Number.isFinite(len) || len < 0) {
        throw new Error("Invalid Content-Length");
      }
      return this.readExact(len);
    }
    const chunks = [];
    while (true) {
      if (this.buffer.length > 0) {
        chunks.push(this.buffer);
        this.buffer = Buffer.alloc(0);
      }
      if (this.error) throw this.error;
      if (this.closed) break;
      await this._waitData();
    }
    return Buffer.concat(chunks);
  }

  async _readLine() {
    const crlf = Buffer.from("\r\n");
    while (true) {
      const idx = this.buffer.indexOf(crlf);
      if (idx !== -1) {
        const line = this.buffer.subarray(0, idx).toString("latin1");
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      if (this.error) throw this.error;
      if (this.closed) throw new Error("Unexpected EOF in chunked stream");
      await this._waitData();
    }
  }

  async streamLines(headers, onLine) {
    const te = (headers["transfer-encoding"] || "").toLowerCase();
    let carry = "";
    const pushBytes = async (chunk) => {
      carry += chunk.toString("utf8");
      while (true) {
        const nl = carry.indexOf("\n");
        if (nl === -1) break;
        const line = carry.slice(0, nl).trim();
        carry = carry.slice(nl + 1);
        if (line) await onLine(line);
      }
    };

    if (te.includes("chunked")) {
      while (true) {
        const sizeLine = await this._readLine();
        const size = Number.parseInt(sizeLine.split(";")[0].trim(), 16);
        if (!Number.isFinite(size) || size < 0) {
          throw new Error("Invalid chunked encoding size");
        }
        if (size === 0) {
          await this._readLine();
          break;
        }
        const chunk = await this.readExact(size);
        await this.readExact(2);
        await pushBytes(chunk);
      }
    } else if (headers["content-length"] !== undefined) {
      const len = Number.parseInt(headers["content-length"], 10);
      let remaining = len;
      while (remaining > 0) {
        if (this.buffer.length === 0) {
          if (this.error) throw this.error;
          if (this.closed) throw new Error("Unexpected EOF in stream");
          await this._waitData();
          continue;
        }
        const take = Math.min(remaining, this.buffer.length);
        const chunk = this.buffer.subarray(0, take);
        this.buffer = this.buffer.subarray(take);
        remaining -= take;
        await pushBytes(chunk);
      }
    } else {
      while (true) {
        if (this.buffer.length > 0) {
          const chunk = this.buffer;
          this.buffer = Buffer.alloc(0);
          await pushBytes(chunk);
        }
        if (this.error) throw this.error;
        if (this.closed) break;
        await this._waitData();
      }
    }

    const tail = carry.trim();
    if (tail) await onLine(tail);
  }

  writeRequest(method, urlPath, headers, bodyBuf = null) {
    const lines = [`${method} ${urlPath} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      lines.push(`${k}: ${v}`);
    }
    if (bodyBuf && bodyBuf.length > 0) {
      lines.push(`Content-Length: ${bodyBuf.length}`);
    }
    const head = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
    this.socket.write(head);
    if (bodyBuf && bodyBuf.length > 0) {
      this.socket.write(bodyBuf);
    }
  }

  destroy() {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

async function openVerifiedConnection(cfg = loadPluginConfig(), timeoutMs = HTTP_TIMEOUT_MS) {
  const { keyBuf, controlHex } = readControlKey(cfg);
  const address = getAddress(cfg);
  const socket = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host: HOST, port: cfg.voicePort });
    const onErr = (err) => {
      s.destroy();
      reject(err);
    };
    const onTimeout = () => {
      s.destroy();
      const err = new Error("Connection to HachiMic timed out");
      err.code = "ETIMEDOUT";
      reject(err);
    };
    s.setTimeout(Math.min(timeoutMs, 4000));
    s.once("error", onErr);
    s.once("timeout", onTimeout);
    s.once("connect", () => {
      s.removeListener("error", onErr);
      s.removeListener("timeout", onTimeout);
      s.setTimeout(timeoutMs);
      resolve(s);
    });
  });

  const conn = new RawHttpSocket(socket);
  try {
    const nonce = crypto.randomBytes(32).toString("hex");
    const localPort = socket.localPort;
    conn.writeRequest("GET", "/api/instance", {
      Host: address,
      "X-Voice-Studio": "1",
      "X-Voice-Challenge": nonce,
      Connection: "keep-alive",
    });
    const { status, headers } = await conn.readHeaders();
    if (status !== 200) {
      throw new Error(`Instance verification failed (${status})`);
    }
    const proofBody = await conn.readBody(headers);
    if (proofBody.length !== 64) {
      throw new Error("Instance proof length mismatch");
    }
    const expectedHex = computeInstanceProof(
      keyBuf,
      cfg.voiceHome,
      cfg.voicePort,
      localPort,
      nonce,
    );
    const expectedBuf = Buffer.from(expectedHex, "ascii");
    if (!crypto.timingSafeEqual(proofBody, expectedBuf)) {
      throw new Error("Instance proof verification mismatch");
    }
    return { conn, controlHex, address };
  } catch (err) {
    conn.destroy();
    throw err;
  }
}

async function httpRequestJson(
  route,
  data = undefined,
  { sendControl = false, timeoutMs = HTTP_TIMEOUT_MS, cfg = loadPluginConfig() } = {},
) {
  const { conn, controlHex, address } = await openVerifiedConnection(cfg, timeoutMs);
  const timer = setTimeout(() => conn.destroy(), timeoutMs);
  try {
    const hasBody = data !== undefined;
    const bodyBuf = hasBody ? Buffer.from(JSON.stringify(data), "utf8") : null;
    const headers = {
      Host: address,
      "X-Voice-Studio": "1",
      "Content-Type": "application/json",
      Connection: "close",
    };
    if (sendControl) {
      headers["X-Voice-Control"] = controlHex;
    }
    conn.writeRequest(hasBody ? "POST" : "GET", "/api/" + route, headers, bodyBuf);
    const resp = await conn.readHeaders();
    const raw = await conn.readBody(resp.headers);
    const parsed = parseJsonSafe(raw.toString("utf8"));
    if (resp.status !== 200) {
      throw new Error(parsed?.error || `HachiMic HTTP ${resp.status}`);
    }
    if (parsed === null) {
      throw new Error(`Invalid JSON response from /api/${route}`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
    conn.destroy();
  }
}

async function httpStreamNdjson(
  route,
  { timeoutMs = STREAM_TIMEOUT_MS, onLine, cfg = loadPluginConfig() } = {},
) {
  const { conn, address } = await openVerifiedConnection(cfg, timeoutMs);
  const timer = setTimeout(() => conn.destroy(), timeoutMs);
  try {
    conn.writeRequest("GET", "/api/" + route, {
      Host: address,
      "X-Voice-Studio": "1",
      Connection: "close",
    });
    const resp = await conn.readHeaders();
    if (resp.status !== 200) {
      const raw = await conn.readBody(resp.headers);
      const parsed = parseJsonSafe(raw.toString("utf8"));
      throw new Error(parsed?.error || `HachiMic stream HTTP ${resp.status}`);
    }
    await conn.streamLines(resp.headers, onLine);
  } finally {
    clearTimeout(timer);
    conn.destroy();
  }
}

// --- Persistent Windows winmm waveOut PCM stream player ---

class PersistentStreamPlayer {
  constructor() {
    this.child = null;
    this.rl = null;
    this.pythonExe = null;
    this.readyPromise = null;
    this.waiters = new Map();
    this.closed = false;
  }

  ensureReady(cfg = loadPluginConfig()) {
    if (this.closed) {
      return Promise.reject(new Error("Stream player is shutting down"));
    }
    const desiredPython = getCliPythonPath(cfg);
    if (this.child && this.readyPromise && this.pythonExe === desiredPython) {
      return this.readyPromise;
    }
    if (this.child && this.pythonExe !== desiredPython) {
      this._terminateChild();
    }
    if (!fs.existsSync(desiredPython) || !fs.existsSync(PLAYER_SCRIPT)) {
      return Promise.reject(new Error("HachiMic stream player runtime not found"));
    }

    this.pythonExe = desiredPython;
    const child = spawn(desiredPython, ["-I", "-B", "-u", "-X", "utf8", PLAYER_SCRIPT], {
      cwd: __dirname,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    let readyResolve;
    let readyReject;
    let readySettled = false;

    this.readyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });

    const readyTimer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true;
        readyReject(new Error("Timed out starting PCM stream player"));
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }, 5000);

    rl.on("line", (line) => {
      const msg = parseJsonSafe(line.trim());
      if (!msg) return;
      if (msg.event === "ready") {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          readyResolve();
        }
        return;
      }
      if (msg.id && this.waiters.has(msg.id)) {
        const w = this.waiters.get(msg.id);
        this.waiters.delete(msg.id);
        if (msg.event === "error") {
          w.reject(new Error(msg.error || "PCM playback error"));
        } else {
          w.resolve(msg);
        }
      }
    });

    child.stdin.on("error", () => {});
    child.stderr.on("data", () => {});
    child.on("error", (err) => {
      if (!readySettled) {
        readySettled = true;
        clearTimeout(readyTimer);
        readyReject(err);
      }
      this._handleExit(err);
    });
    child.on("close", (code) => {
      if (!readySettled) {
        readySettled = true;
        clearTimeout(readyTimer);
        readyReject(new Error(`PCM stream player exited (${code})`));
      }
      this._handleExit(new Error(`PCM stream player exited (${code})`));
    });

    return this.readyPromise;
  }

  _handleExit(err) {
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    this.child = null;
    this.readyPromise = null;
    this.pythonExe = null;
    const pending = Array.from(this.waiters.values());
    this.waiters.clear();
    for (const w of pending) {
      w.reject(err);
    }
  }

  _send(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error("PCM stream player is not running");
    }
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  async start(id, rate = 24000, cfg = loadPluginConfig()) {
    await this.ensureReady(cfg);
    this._send({ cmd: "start", id, rate });
  }

  sendChunk(id, b64Pcm) {
    this._send({ cmd: "chunk", id, pcm: b64Pcm });
  }

  end(id, timeoutMs = 90000) {
    return new Promise((resolve, reject) => {
      if (!this.child) {
        resolve({ event: "done", id });
        return;
      }
      const timer = setTimeout(() => {
        if (this.waiters.has(id)) {
          this.waiters.delete(id);
          reject(new Error("Timed out waiting for PCM playback end"));
        }
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this._send({ cmd: "end", id });
      } catch (err) {
        clearTimeout(timer);
        this.waiters.delete(id);
        reject(err);
      }
    });
  }

  async abort(id) {
    if (!this.child) return;
    try {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(id);
          resolve();
        }, 1500);
        this.waiters.set(id, {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: () => {
            clearTimeout(timer);
            resolve();
          },
        });
        this._send({ cmd: "abort", id });
      });
    } catch {
      // ignore
    }
  }

  _terminateChild() {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
      child.stdin.end();
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 500);
    if (typeof killTimer.unref === "function") killTimer.unref();
    this._handleExit(new Error("PCM stream player restarted"));
  }

  shutdown() {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
      child.stdin.end();
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 500);
    if (typeof killTimer.unref === "function") killTimer.unref();
  }
}

const streamPlayer = new PersistentStreamPlayer();
let lastAutoStart = null;
let lastMetrics = null;
let managedServicePid = null;
let serviceOpChain = Promise.resolve();
let shutdownPromise = null;

function withServiceLock(fn) {
  const run = serviceOpChain.then(fn, fn);
  serviceOpChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function saveManagedPid(pid, cfg) {
  managedServicePid = Number.isInteger(pid) && pid > 0 ? pid : null;
  if (!managedServicePid) return;
  try {
    writeJsonAtomic(SERVICE_PID_FILE, {
      pid: managedServicePid,
      voiceHome: cfg.voiceHome,
      voicePort: cfg.voicePort,
      startedAt: new Date().toISOString(),
    });
  } catch {
    // ignore
  }
}

function readManagedPid(cfg) {
  const pids = new Set();
  if (Number.isInteger(managedServicePid) && managedServicePid > 0) {
    pids.add(managedServicePid);
  }
  try {
    if (fs.existsSync(SERVICE_PID_FILE)) {
      const data = JSON.parse(fs.readFileSync(SERVICE_PID_FILE, "utf8"));
      if (
        Number.isInteger(data?.pid) &&
        data.pid > 0 &&
        (!cfg || data.voicePort === cfg.voicePort)
      ) {
        pids.add(data.pid);
      }
    }
  } catch {
    // ignore
  }
  return Array.from(pids);
}

function clearManagedPid() {
  managedServicePid = null;
  try {
    if (fs.existsSync(SERVICE_PID_FILE)) {
      fs.unlinkSync(SERVICE_PID_FILE);
    }
  } catch {
    // ignore
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isPythonPid(pid) {
  if (process.platform !== "win32") return true;
  try {
    const res = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 3000,
    });
    const out = (res.stdout || "").toLowerCase();
    return out.includes("python");
  } catch {
    return false;
  }
}

function findListeningPidsOnPort(port) {
  if (process.platform !== "win32") return [];
  try {
    const res = spawnSync("netstat", ["-ano", "-p", "tcp"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 3000,
    });
    const lines = (res.stdout || "").split(/\r?\n/);
    const pids = new Set();
    const targetSuffix = `:${port}`;
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5) continue;
      if (parts[0].toUpperCase() !== "TCP") continue;
      const localAddr = parts[1];
      const state = parts[3].toUpperCase();
      if (state !== "LISTENING") continue;
      if (localAddr === `127.0.0.1${targetSuffix}` || localAddr === `0.0.0.0${targetSuffix}`) {
        const pid = Number.parseInt(parts[4], 10);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    }
    return Array.from(pids);
  } catch {
    return [];
  }
}

function forceKillPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 4000,
      });
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

function removeControlIfExists(cfg) {
  const controlPath = getControlPath(cfg);
  try {
    if (fs.existsSync(controlPath)) {
      fs.unlinkSync(controlPath);
    }
  } catch {
    // ignore
  }
}

function shutdownAllAndExit(exitCode = 0, shouldExit = false) {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      modelInstaller.cancel();
      gameMode.stop();
      streamPlayer.shutdown();
      const cfg = loadPluginConfig();
      try {
        await cleanupOrStopOldService(cfg, {
          gracefulTimeoutMs: 2500,
          killTimeoutMs: 2000,
        });
      } catch {
        // best-effort on exit
      }
    })();
  }
  if (shouldExit) {
    const exitTimer = setTimeout(() => process.exit(exitCode), 4500);
    if (typeof exitTimer.unref === "function") exitTimer.unref();
    shutdownPromise.finally(() => process.exit(exitCode));
  }
  return shutdownPromise;
}

process.on("SIGINT", () => {
  void shutdownAllAndExit(0, true);
});
process.on("SIGTERM", () => {
  void shutdownAllAndExit(0, true);
});
process.on("exit", () => {
  modelInstaller.cancel();
  gameMode.stop();
  streamPlayer.shutdown();
});

// --- Upstream voice.cmd model installer manager ---

const VALID_INSTALL_MODELS = ["cuda-06", "cuda-17", "both", "cpu-06"];
const VALID_MODEL_SOURCES = ["auto", "modelscope", "huggingface"];
const MAX_INSTALL_LOG_LINES = 12;

class ModelInstallManager {
  constructor() {
    this.child = null;
    this.state = {
      running: false,
      model: "",
      source: "modelscope",
      profiles: [],
      currentProfile: "",
      stepIndex: 0,
      totalSteps: 0,
      startedAt: null,
      finishedAt: null,
      ok: null,
      cancelled: false,
      error: "",
      logs: [],
    };
  }

  getState() {
    return {
      ...this.state,
      profiles: [...this.state.profiles],
      logs: [...this.state.logs],
    };
  }

  _pushLog(chunk) {
    const text = String(chunk || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    const parts = text.split(/[\r\n]+/);
    for (const part of parts) {
      const line = part.trim();
      if (!line) continue;
      this.state.logs.push(line.slice(0, 220));
      if (this.state.logs.length > MAX_INSTALL_LOG_LINES) {
        this.state.logs.splice(0, this.state.logs.length - MAX_INSTALL_LOG_LINES);
      }
    }
  }

  start({ model, source = "modelscope", installRoot = "" }, cfg = loadPluginConfig()) {
    if (this.state.running) {
      return {
        ok: false,
        error: "已有模型正在下载中，请等待完成或先点击取消。",
      };
    }
    if (!VALID_INSTALL_MODELS.includes(model)) {
      return {
        ok: false,
        error: `无效的模型参数：${model}`,
      };
    }
    const cleanSource = VALID_MODEL_SOURCES.includes(source) ? source : "auto";
    const resolvedRoot =
      resolveInstallRoot(installRoot || "") || validatePaths(cfg).effectiveRoot;
    const entryName = process.platform === "win32" ? "voice.cmd" : "voice";
    const entryPath = resolvedRoot ? path.join(resolvedRoot, entryName) : "";
    if (!entryPath || !fs.existsSync(entryPath)) {
      return {
        ok: false,
        error: `未找到上游 ${entryName}，请先在下方填写有效的 HachiMic 安装路径。`,
      };
    }

    const profiles = model === "both" ? ["cuda-17", "cuda-06"] : [model];
    this.state = {
      running: true,
      model,
      source: cleanSource,
      profiles,
      currentProfile: profiles[0],
      stepIndex: 0,
      totalSteps: profiles.length,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ok: null,
      cancelled: false,
      error: "",
      logs: [`[启动] ${entryPath} (${profiles.join(" -> ")}, 源: ${cleanSource})`],
    };

    void this._runQueue(entryPath, resolvedRoot, profiles, cleanSource, cfg);
    return { ok: true, started: true, profiles };
  }

  async _runQueue(entryPath, root, profiles, source, cfg) {
    try {
      for (let i = 0; i < profiles.length; i++) {
        if (this.state.cancelled) break;
        const prof = profiles[i];
        this.state.stepIndex = i + 1;
        this.state.currentProfile = prof;
        this._pushLog(`[${i + 1}/${profiles.length}] 正在安装 ${prof} ...`);

        const exitCode = await this._runSingle(entryPath, root, prof, source, cfg);
        if (this.state.cancelled) {
          break;
        }
        if (exitCode !== 0) {
          const tail = this.state.logs[this.state.logs.length - 1] || `exit code ${exitCode}`;
          this.state.ok = false;
          this.state.error = `安装 ${prof} 失败（退出码 ${exitCode}）：${tail}`;
          return;
        }
        this._pushLog(`[完成] ${prof} 已安装`);
      }

      if (this.state.cancelled) {
        this.state.ok = false;
        this.state.error = "已取消下载。";
        this._pushLog("[已取消] 用户中止了下载。");
      } else {
        this.state.ok = true;
        this.state.error = "";
        this._pushLog("[全部完成] 可直接点选上方模型卡片切换使用。");
      }
    } catch (err) {
      this.state.ok = false;
      this.state.error = err?.message || String(err);
      this._pushLog(`[错误] ${this.state.error}`);
    } finally {
      this.child = null;
      this.state.running = false;
      this.state.finishedAt = new Date().toISOString();
    }
  }

  _runSingle(entryPath, root, profile, source, cfg) {
    return new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        VOICE_HOME: cfg.voiceHome,
        VOICE_PORT: String(cfg.voicePort),
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      };
      let child;
      try {
        if (process.platform === "win32") {
          const cmdParts = [`"${entryPath}"`, "install", "--profile", profile, "--yes"];
          if (source !== "auto") cmdParts.push("--source", source);
          child = spawn(
            process.env.COMSPEC || "cmd.exe",
            ["/d", "/s", "/c", `"${cmdParts.join(" ")}"`],
            {
              cwd: root,
              windowsHide: true,
              windowsVerbatimArguments: true,
              stdio: ["ignore", "pipe", "pipe"],
              env,
            },
          );
        } else {
          const args = ["install", "--profile", profile, "--yes"];
          if (source !== "auto") args.push("--source", source);
          child = spawn(entryPath, args, {
            cwd: root,
            stdio: ["ignore", "pipe", "pipe"],
            env,
          });
        }
      } catch (err) {
        reject(err);
        return;
      }

      this.child = child;
      child.stdout.on("data", (buf) => this._pushLog(buf.toString("utf8")));
      child.stderr.on("data", (buf) => this._pushLog(buf.toString("utf8")));
      child.once("error", (err) => {
        if (this.child === child) this.child = null;
        reject(err);
      });
      child.once("close", (code) => {
        if (this.child === child) this.child = null;
        resolve(typeof code === "number" ? code : 1);
      });
    });
  }

  cancel() {
    if (!this.state.running && !this.child) {
      return { ok: true, cancelled: false };
    }
    this.state.cancelled = true;
    const child = this.child;
    if (child && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        if (process.platform === "win32") {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
            timeout: 4000,
          });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
    }
    return { ok: true, cancelled: true };
  }
}

function openUrlInBrowser(url) {
  if (typeof url !== "string" || !url.startsWith(`http://${HOST}:`)) {
    throw new Error("仅允许打开本机 127.0.0.1 的 HachiMic 工作室地址。");
  }
  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (process.platform === "darwin") {
    cmd = "open";
    args = [url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  const child = spawn(cmd, args, {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref();
}

const modelInstaller = new ModelInstallManager();

// --- Automatic game mode controller (switches GPU -> cpu-06 E-cores) ---

class GameModeController {
  constructor() {
    this.child = null;
    this.rl = null;
    this.pythonExe = null;
    this.ready = false;
    this.transitioning = false;
    this.userOverrideInGame = false;
    this.autoSwitched = false;
    this.consecutiveHits = 0;
    this.consecutiveMisses = 0;
    this.state = {
      watching: false,
      inGame: false,
      reason: null,
      quns: null,
      autoSwitched: false,
      preGameProfile: "",
      lastCheckedAt: null,
      consecutiveHits: 0,
      consecutiveMisses: 0,
      error: "",
    };
  }

  getSnapshot() {
    const cfg = loadPluginConfig();
    return {
      ...this.state,
      autoSwitched: this.autoSwitched,
      preGameProfile: cfg.preGameProfile || "",
      consecutiveHits: this.consecutiveHits,
      consecutiveMisses: this.consecutiveMisses,
    };
  }

  _send(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(JSON.stringify(obj) + "\n");
    } catch {
      // ignore
    }
  }

  syncConfig() {
    const cfg = loadPluginConfig();
    if (cfg.autoGameMode === false) {
      this.stop();
      this.consecutiveHits = 0;
      this.consecutiveMisses = 0;
      this.state.watching = false;
      this.state.inGame = false;
      this.state.reason = null;
      return;
    }
    this.ensureStarted(cfg);
    if (this.ready) {
      this._send({
        cmd: "config",
        detectFullscreen: cfg.gameDetectFullscreen !== false,
        processes: cfg.gameProcessList,
        intervalMs: GAME_POLL_MS,
      });
    }
  }

  ensureStarted(cfg = loadPluginConfig()) {
    if (cfg.autoGameMode === false) return;
    const desiredPython = getCliPythonPath(cfg);
    if (this.child && this.pythonExe === desiredPython) return;
    if (this.child) this.stop();
    if (!fs.existsSync(desiredPython) || !fs.existsSync(GAME_WATCHER_SCRIPT)) {
      this.state.watching = false;
      this.state.error = "未找到游戏检测脚本或运行环境";
      return;
    }
    this.pythonExe = desiredPython;
    const child = spawn(desiredPython, ["-I", "-B", "-u", "-X", "utf8", GAME_WATCHER_SCRIPT], {
      cwd: __dirname,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.ready = false;
    this.state.watching = true;
    this.state.error = "";

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => {
      const msg = parseJsonSafe(line.trim());
      if (!msg) return;
      if (msg.event === "ready") {
        this.ready = true;
        const latest = loadPluginConfig();
        this._send({
          cmd: "config",
          detectFullscreen: latest.gameDetectFullscreen !== false,
          processes: latest.gameProcessList,
          intervalMs: GAME_POLL_MS,
        });
      } else if (msg.event === "state") {
        void this._onProbeState(msg);
      } else if (msg.event === "error") {
        this.state.error = msg.error || "游戏检测异常";
      }
    });

    child.stdin.on("error", () => {});
    child.stderr.on("data", () => {});
    child.on("close", () => {
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.pythonExe = null;
        this.state.watching = false;
        if (this.rl) {
          try {
            this.rl.close();
          } catch {}
          this.rl = null;
        }
      }
    });
  }

  probeNow() {
    const cfg = loadPluginConfig();
    if (cfg.autoGameMode === false) {
      return;
    }
    this.ensureStarted(cfg);
    if (this.ready) {
      this._send({ cmd: "probe" });
    }
  }

  noteManualProfileSwitch(target) {
    if (target === "cuda-06" || target === "cuda-17") {
      this.autoSwitched = false;
      savePluginConfig({ preGameProfile: "" });
      if (this.state.inGame) {
        this.userOverrideInGame = true;
      }
    }
  }

  async _waitDrainIfBusy(maxWaitMs = 15000) {
    const start = Date.now();
    while (draining && Date.now() - start < maxWaitMs) {
      await sleep(250);
    }
  }

  async _onProbeState(msg) {
    const cfg = loadPluginConfig();
    if (cfg.autoGameMode === false) return;

    const inGame = Boolean(msg.inGame);
    this.state.lastCheckedAt = new Date().toISOString();
    this.state.quns = msg.quns ?? null;
    this.state.reason = inGame ? msg.reason || "game_detected" : null;
    this.state.error = "";

    if (inGame) {
      this.consecutiveHits += 1;
      this.consecutiveMisses = 0;
    } else {
      this.consecutiveMisses += 1;
      this.consecutiveHits = 0;
    }

    if (inGame && this.consecutiveHits >= 2) {
      this.state.inGame = true;
      if (this.transitioning || this.userOverrideInGame || this.autoSwitched) return;
      const serviceSettings = readServiceSettings(cfg);
      const curProfile = serviceSettings.profile || "cuda-06";
      if (curProfile !== "cuda-06" && curProfile !== "cuda-17") return;

      this.transitioning = true;
      try {
        await this._waitDrainIfBusy();
        const latestCfg = loadPluginConfig();
        if (latestCfg.autoGameMode === false) return;
        savePluginConfig({ preGameProfile: curProfile });
        this.autoSwitched = true;
        const running = await isServiceRunning(latestCfg);
        if (running) {
          await handleSwitchProfile(
            { profile: "cpu-06", warmup: latestCfg.warmupOnStart !== false },
            { fromGameMode: true },
          );
        } else {
          const latestSvc = readServiceSettings(latestCfg);
          latestSvc.profile = "cpu-06";
          writeJsonAtomic(getSettingsPath(latestCfg), latestSvc);
        }
      } catch (err) {
        this.state.error = err?.message || String(err);
      } finally {
        this.transitioning = false;
      }
    } else if (!inGame && this.consecutiveMisses >= 3) {
      this.state.inGame = false;
      this.userOverrideInGame = false;
      if (this.transitioning) return;
      if (!this.autoSwitched && !cfg.preGameProfile) return;
      const serviceSettings = readServiceSettings(cfg);
      const curProfile = serviceSettings.profile || "cuda-06";
      const shouldRestore =
        this.autoSwitched || (Boolean(cfg.preGameProfile) && curProfile === "cpu-06");
      if (!shouldRestore) return;

      const restoreTarget =
        cfg.preGameProfile === "cuda-17" || cfg.preGameProfile === "cuda-06"
          ? cfg.preGameProfile
          : "cuda-06";
      this.transitioning = true;
      try {
        await this._waitDrainIfBusy();
        this.autoSwitched = false;
        savePluginConfig({ preGameProfile: "" });
        const latestCfg = loadPluginConfig();
        const running = await isServiceRunning(latestCfg);
        if (running) {
          await handleSwitchProfile(
            { profile: restoreTarget, warmup: latestCfg.warmupOnStart !== false },
            { fromGameMode: true },
          );
        } else {
          const latestSvc = readServiceSettings(latestCfg);
          latestSvc.profile = restoreTarget;
          writeJsonAtomic(getSettingsPath(latestCfg), latestSvc);
        }
      } catch (err) {
        this.state.error = err?.message || String(err);
      } finally {
        this.transitioning = false;
      }
    }
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.pythonExe = null;
    this.state.watching = false;
    if (this.rl) {
      try {
        this.rl.close();
      } catch {}
      this.rl = null;
    }
    if (!child) return;
    try {
      child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
      child.stdin.end();
    } catch {}
    const killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, 400);
    if (typeof killTimer.unref === "function") killTimer.unref();
  }
}

const gameMode = new GameModeController();

// --- Service launch / silent auto-start / self-healing shutdown ---

async function spawnServiceDetached(installRoot, cfg) {
  const serviceSettings = readServiceSettings(cfg);
  const profile = serviceSettings.profile || "cuda-06";
  const runtimePython = getRuntimePythonPath(profile, cfg);
  const launcher = path.join(installRoot, "launcher.py");
  if (!fs.existsSync(launcher)) {
    throw new Error(`未找到 launcher.py：${installRoot}`);
  }
  if (!fs.existsSync(runtimePython)) {
    throw new Error(`未找到运行环境：${runtimePython}`);
  }

  const logPath = getLogPath(cfg);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  try {
    const child = spawn(runtimePython, ["-I", "-Bu", "-X", "utf8", launcher, "serve"], {
      cwd: cfg.voiceHome,
      env: {
        ...process.env,
        VOICE_HOME: cfg.voiceHome,
        VOICE_PORT: String(cfg.voicePort),
        HACHIMIC_PARENT_PID: String(process.pid),
        FOR_DISABLE_CONSOLE_CTRL_HANDLER: "1",
        VOICE_ENABLE_17B_GRAPH: "1",
        VOICE_LOW_VRAM_GRAPH: cfg.lowVramGraph ? "1" : "0",
        VOICE_REUSE_CU128_FOR_CPU: "1",
        VOICE_CPU_THREADS: "4",
        VOICE_CPU_ECORE_ONLY: "1",
        VOICE_CPU_BELOW_NORMAL: "1",
      },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });
    saveManagedPid(child.pid, cfg);
    child.unref();
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore
    }
  }
}

async function waitForServiceReady(cfg, expectedProfile = null, timeoutMs = SWITCH_START_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(300);
    const s = await handleStatus(cfg);
    if (s.running && (!expectedProfile || s.profile === expectedProfile)) {
      return s;
    }
  }
  return null;
}

async function cleanupOrStopOldService(
  cfg,
  { gracefulTimeoutMs = 8000, killTimeoutMs = 5000 } = {},
) {
  const controlPath = getControlPath(cfg);

  // 1. Graceful shutdown if port is open and control token exists.
  const portOpenInitial = await probeTcp(HOST, cfg.voicePort, PROBE_TIMEOUT_MS);
  if (portOpenInitial && fs.existsSync(controlPath)) {
    try {
      await httpRequestJson("shutdown", {}, { sendControl: true, timeoutMs: 2500, cfg });
    } catch {
      // Token may be stale or service unresponsive; fall through to PID cleanup.
    }
    const stopDeadline = Date.now() + gracefulTimeoutMs;
    while (Date.now() < stopDeadline) {
      const portOpen = await probeTcp(HOST, cfg.voicePort, 250);
      if (!portOpen && !fs.existsSync(controlPath)) {
        clearManagedPid();
        return;
      }
      await sleep(150);
    }
  }

  // 2. Terminate tracked HachiMic PIDs (and any python.exe still listening on voicePort).
  const candidatePids = new Set(readManagedPid(cfg));
  const stillListening = await probeTcp(HOST, cfg.voicePort, 250);
  if (stillListening) {
    for (const pid of findListeningPidsOnPort(cfg.voicePort)) {
      if (isPythonPid(pid)) {
        candidatePids.add(pid);
      }
    }
  }
  for (const pid of candidatePids) {
    if (isProcessAlive(pid)) {
      forceKillPidTree(pid);
    }
  }

  const killDeadline = Date.now() + killTimeoutMs;
  while (Date.now() < killDeadline) {
    const portOpen = await probeTcp(HOST, cfg.voicePort, 250);
    if (!portOpen) break;
    await sleep(150);
  }

  if (await probeTcp(HOST, cfg.voicePort, 250)) {
    throw new Error(`端口 ${cfg.voicePort} 仍被占用，无法清理旧服务。`);
  }

  // 3. Port is definitively closed; safely remove zombie control marker & PID file.
  removeControlIfExists(cfg);
  clearManagedPid();
}

function ensureAutoStarted(reason = "plugin_startup", { force = false } = {}) {
  return withServiceLock(async () => {
    const cfg = loadPluginConfig();
    const paths = validatePaths(cfg);
    const at = new Date().toISOString();

    if (!force && !paths.autoStartConfigured) {
      return { ok: true, started: false, skipped: true, reason: "manual_mode" };
    }

    const running = await isServiceRunning(cfg);
    if (running) {
      lastAutoStart = { at, ok: true, started: false, reason, error: "" };
      return lastAutoStart;
    }

    const installRoot = force ? paths.effectiveRoot : paths.autoStartRoot;
    const launcherOk = force ? paths.launcherExists : paths.autoStartLauncherExists;
    if (!launcherOk || !paths.runtimeExists) {
      lastAutoStart = {
        at,
        ok: false,
        started: false,
        reason,
        error: !launcherOk
          ? `未在目录中找到 launcher.py：${installRoot || "(空)"}`
          : "未找到 HachiMic Python 运行环境。",
      };
      return lastAutoStart;
    }

    try {
      // Automatically clean up any stale control marker or leftover process before starting.
      await cleanupOrStopOldService(cfg, { gracefulTimeoutMs: 4000, killTimeoutMs: 5000 });
      await spawnServiceDetached(installRoot, cfg);
      const ready = await waitForServiceReady(cfg, null, SWITCH_START_TIMEOUT_MS);
      if (!ready) {
        lastAutoStart = {
          at,
          ok: false,
          started: false,
          reason,
          error: "拉起 HachiMic 服务后等待就绪超时，请检查 studio.log。",
        };
        return lastAutoStart;
      }
      if (cfg.warmupOnStart !== false) {
        await httpRequestJson("warmup", {}, { timeoutMs: 4000, cfg }).catch(() => {});
      }
      lastAutoStart = { at, ok: true, started: true, reason, error: "" };
      return lastAutoStart;
    } catch (err) {
      lastAutoStart = {
        at,
        ok: false,
        started: false,
        reason,
        error: err?.message || String(err),
      };
      return lastAutoStart;
    }
  });
}

function maybeAutoStart(reason) {
  const cfg = loadPluginConfig();
  if (!cfg.autoStartWithAgy || !resolveInstallRoot(cfg.autoStartPath)) return;
  void ensureAutoStarted(reason, { force: false });
}

// --- Speaking queue (direct HTTP submit + /api/stream/<id> + waveOut) ---

const speakQueue = [];
let draining = false;

async function speakViaStream(item) {
  const cfg = loadPluginConfig();
  const t0 = Date.now();
  let jobId = null;
  let playerStarted = false;
  let firstPcmMs = null;
  let summary = null;
  let chunkCount = 0;

  try {
    const running = await isServiceRunning(cfg);
    if (!running) {
      const paths = validatePaths(cfg);
      if (!paths.autoStartConfigured) {
        return {
          ok: true,
          skipped: true,
          reason: "HachiMic service is not running",
        };
      }
      const startRes = await ensureAutoStarted("speak_brief", { force: false });
      if (!startRes.ok) {
        return {
          ok: false,
          skipped: false,
          error: startRes.error || "Failed to auto-start HachiMic service",
        };
      }
    }

    const playerReadyPromise = streamPlayer.ensureReady(cfg);
    const serviceProfile = readServiceSettings(cfg).profile || "cuda-06";
    const useStream = serviceProfile !== "cpu-06" && cfg.streamingPlayback !== false;
    const job = await httpRequestJson(
      "render",
      {
        voice: item.voice,
        text: item.text,
        speed: 1,
        temporary: true,
        stream_preview: useStream,
        skip_asr: true,
      },
      { cfg },
    );
    jobId = job?.id;
    if (!jobId) {
      throw new Error("HachiMic did not return a job id");
    }

    await playerReadyPromise;
    await streamPlayer.start(jobId, 24000, cfg);
    playerStarted = true;

    await httpStreamNdjson(`stream/${jobId}`, {
      timeoutMs: STREAM_TIMEOUT_MS,
      cfg,
      onLine: async (line) => {
        const obj = parseJsonSafe(line);
        if (!obj) return;
        if (typeof obj.pcm === "string" && obj.pcm.length > 0) {
          if (firstPcmMs === null) {
            firstPcmMs = Date.now() - t0;
          }
          chunkCount += 1;
          streamPlayer.sendChunk(jobId, obj.pcm);
        } else if (obj.state !== undefined) {
          summary = obj;
        }
      },
    });

    if (!summary || summary.state !== "done") {
      await streamPlayer.abort(jobId);
      playerStarted = false;
      throw new Error(
        summary?.error || `Render ended with state: ${summary?.state || "unknown"}`,
      );
    }

    await streamPlayer.end(jobId);
    playerStarted = false;

    const result = summary.result || {};
    const out = {
      ok: true,
      skipped: false,
      kind: item.kind,
      voice: item.voice,
      text: item.text,
      delivery: result.delivery ?? (chunkCount > 1 ? "stream" : "segment"),
      first_pcm_ms: firstPcmMs,
      server_first_ms: result.first_ms ?? null,
      playable_ms: result.playable_ms ?? null,
      infer_ms: result.infer_ms ?? null,
      duration: result.duration ?? null,
      chunks: chunkCount,
      total_ms: Date.now() - t0,
    };
    lastMetrics = {
      at: new Date().toISOString(),
      ...out,
    };
    return out;
  } catch (err) {
    if (jobId) {
      httpRequestJson("cancel", { id: jobId }, { timeoutMs: 2000, cfg }).catch(() => {});
    }
    if (playerStarted && jobId) {
      await streamPlayer.abort(jobId);
    }
    if (err?.code === "ECONNREFUSED" || err?.code === "ENOENT") {
      return {
        ok: true,
        skipped: true,
        reason: "HachiMic service is not running",
      };
    }
    return {
      ok: false,
      skipped: false,
      error: err?.message || String(err),
    };
  }
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    while (speakQueue.length > 0) {
      const item = speakQueue.shift();
      try {
        const result = await speakViaStream(item);
        item.resolve(result);
      } catch (err) {
        item.resolve({
          ok: false,
          skipped: false,
          error: err?.message || String(err),
        });
      }
    }
  } finally {
    draining = false;
  }
}

function enqueueSpeak(item) {
  return new Promise((resolve) => {
    while (speakQueue.length >= MAX_QUEUE_LENGTH) {
      const dropped = speakQueue.shift();
      dropped.resolve({
        ok: true,
        skipped: true,
        reason: "Dropped older queued utterance because queue was full",
      });
    }
    speakQueue.push({ ...item, resolve });
    void drainQueue();
  });
}

async function handleSpeakBrief(args, { ignorePaused = false } = {}) {
  const cfg = loadPluginConfig();
  if (!ignorePaused && cfg.enabled === false) {
    return {
      isError: false,
      payload: {
        ok: true,
        skipped: true,
        reason: "HachiMic plugin is paused",
      },
    };
  }

  const cleanText = sanitizeText(args?.text);
  if (!cleanText) {
    return {
      isError: false,
      payload: { ok: true, skipped: true, reason: "Empty spoken text" },
    };
  }

  const kind =
    args?.kind === "question" || args?.kind === "conclusion"
      ? args.kind
      : "conclusion";
  const requestedVoice = args?.voice;
  if (requestedVoice !== undefined && !isValidVoiceId(requestedVoice)) {
    return {
      isError: true,
      payload: { ok: false, skipped: false, error: "Invalid voice ID format" },
    };
  }
  const voice = requestedVoice || cfg.defaultVoice;
  const wait = args?.wait === true;

  const running = await isServiceRunning(cfg);
  const paths = validatePaths(cfg);
  if (!running && !paths.autoStartConfigured) {
    return {
      isError: false,
      payload: {
        ok: true,
        skipped: true,
        reason: "HachiMic service is not running",
      },
    };
  }

  if (wait) {
    const result = await enqueueSpeak({ text: cleanText, kind, voice });
    return {
      isError: !result.ok,
      payload: result,
    };
  }

  void enqueueSpeak({ text: cleanText, kind, voice });
  return {
    isError: false,
    payload: {
      ok: true,
      skipped: false,
      queued: true,
      autoStartTriggered: !running && paths.autoStartConfigured,
      queueLength: speakQueue.length,
      kind,
      voice,
      text: cleanText,
    },
  };
}

async function handleStatus(cfg = loadPluginConfig()) {
  const serviceSettings = readServiceSettings(cfg);
  const installedProfiles = getInstalledProfiles(serviceSettings, cfg);
  const base = {
    running: false,
    host: HOST,
    port: cfg.voicePort,
    voiceHome: cfg.voiceHome,
    defaultVoice: cfg.defaultVoice,
    profile: serviceSettings.profile ?? null,
    installedProfiles,
    cuda_graph: "off",
    main_graph: "off",
    cuda_preview: false,
    low_vram_graph: Boolean(cfg.lowVramGraph),
    cpu_tuning: null,
    loaded: false,
    delivery: null,
    voices: [],
  };
  const running = await isServiceRunning(cfg);
  if (!running) {
    return base;
  }
  try {
    const status = await httpRequestJson("status", undefined, {
      timeoutMs: 4000,
      cfg,
    });
    if (status?.app !== "voice-studio") {
      return base;
    }
    return {
      ...base,
      running: true,
      profile: status.profile ?? base.profile,
      cuda_graph: status.cuda_graph ?? "off",
      main_graph: status.main_graph ?? "off",
      cuda_preview: Boolean(status.cuda_preview),
      low_vram_graph: Boolean(status.low_vram_graph),
      cpu_tuning: status.cpu_tuning ?? null,
      loaded: Boolean(status.loaded),
      delivery: status.delivery ?? null,
      voices: Array.isArray(status.voices) ? status.voices : [],
    };
  } catch {
    return base;
  }
}

function handleSwitchProfile(args, { fromGameMode = false } = {}) {
  return withServiceLock(async () => {
    const target = args?.profile;
    const warmup = args?.warmup !== false;
    if (!VALID_PROFILES.includes(target)) {
      return {
        isError: true,
        payload: {
          ok: false,
          error: "Invalid profile. Expected 'cuda-06', 'cuda-17', or 'cpu-06'.",
        },
      };
    }

    if (!fromGameMode) {
      gameMode.noteManualProfileSwitch(target);
    }

    const cfg = loadPluginConfig();
    const paths = validatePaths(cfg);
    const serviceSettings = readServiceSettings(cfg);
    const installedProfiles = getInstalledProfiles(serviceSettings, cfg);
    if (!installedProfiles.includes(target)) {
      return {
        isError: true,
        payload: {
          ok: false,
          error: `Profile '${target}' is not installed locally.`,
          installedProfiles,
        },
      };
    }

    const runtimePython = getRuntimePythonPath(target, cfg);
    const installRoot = paths.effectiveRoot;
    const launcher = path.join(installRoot, "launcher.py");
    if (!fs.existsSync(runtimePython) || !fs.existsSync(launcher)) {
      return {
        isError: true,
        payload: {
          ok: false,
          error: `未找到 '${target}' 的运行环境或 launcher.py（${installRoot}）。`,
        },
      };
    }

    const current = await handleStatus(cfg);
    if (current.running && current.profile === target) {
      if (warmup && !current.loaded) {
        await httpRequestJson("warmup", {}, { timeoutMs: 4000, cfg }).catch(() => {});
      }
      lastAutoStart = {
        at: new Date().toISOString(),
        ok: true,
        started: false,
        reason: "switch_profile",
        error: "",
      };
      return {
        isError: false,
        payload: {
          ok: true,
          switched: false,
          warmupRequested: Boolean(warmup && !current.loaded),
          ...(await handleStatus(cfg)),
        },
      };
    }

    try {
      await cleanupOrStopOldService(cfg, { gracefulTimeoutMs: 8000, killTimeoutMs: 5000 });

      const latestSettings = readServiceSettings(cfg);
      latestSettings.profile = target;
      writeJsonAtomic(getSettingsPath(cfg), latestSettings);

      await spawnServiceDetached(installRoot, cfg);

      const readyStatus = await waitForServiceReady(cfg, target, SWITCH_START_TIMEOUT_MS);
      if (!readyStatus) {
        return {
          isError: true,
          payload: {
            ok: false,
            error: `等待 HachiMic '${target}' 启动超时，请查看 studio.log。`,
          },
        };
      }

      let warmupRequested = false;
      if (warmup) {
        try {
          await httpRequestJson("warmup", {}, { timeoutMs: 4000, cfg });
          warmupRequested = true;
        } catch {
          // non-fatal
        }
      }

      lastAutoStart = {
        at: new Date().toISOString(),
        ok: true,
        started: true,
        reason: `switch_profile:${target}`,
        error: "",
      };

      return {
        isError: false,
        payload: {
          ok: true,
          switched: true,
          previousProfile: current.profile ?? null,
          warmupRequested,
          ...(await handleStatus(cfg)),
        },
      };
    } catch (err) {
      lastAutoStart = {
        at: new Date().toISOString(),
        ok: false,
        started: false,
        reason: `switch_profile:${target}`,
        error: err?.message || String(err),
      };
      return {
        isError: true,
        payload: {
          ok: false,
          error: err?.message || String(err),
        },
      };
    }
  });
}

async function getAppState() {
  const config = loadPluginConfig();
  const paths = validatePaths(config);
  const status = await handleStatus(config);
  return {
    config,
    paths,
    status,
    gameState: gameMode.getSnapshot(),
    modelInstall: modelInstaller.getState(),
    lastAutoStart,
    lastMetrics,
  };
}

// --- Tool definitions ---

const TOOLS = [
  {
    name: "hachimic_speak_brief",
    description:
      "Speak a short conversational line locally through HachiMic only when asking the user a question or delivering a final conclusion. Streams PCM directly via HTTP without spawning a CLI process. Silently skips if paused or if HachiMic is not running (unless auto-start path is configured).",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "Brief spoken text (1-2 short natural sentences, no Markdown, code, or URLs).",
        },
        kind: {
          type: "string",
          enum: ["question", "conclusion"],
          description:
            "Whether this spoken line is asking a question or delivering a final conclusion.",
        },
        voice: {
          type: "string",
          description:
            "Optional HachiMic voice ID (defaults to configured defaultVoice or 'kimi').",
        },
        wait: {
          type: "boolean",
          description:
            "When false (default), enqueue asynchronously and return immediately. When true, wait for playback to finish.",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "hachimic_status",
    description:
      "Check whether the local HachiMic voice service is running, its active/installed model profiles, CUDA graph state, and available voices.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "hachimic_switch_profile",
    description:
      "Switch the local HachiMic service between installed model profiles ('cuda-06' for lightweight 0.6B, 'cuda-17' for higher-expressiveness 1.7B, or 'cpu-06' for 0-VRAM E-core 4-thread CPU mode).",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          enum: ["cuda-06", "cuda-17", "cpu-06"],
          description: "Target model profile to activate.",
        },
        warmup: {
          type: "boolean",
          description:
            "Whether to trigger model warmup immediately after restarting (default true).",
        },
      },
      required: ["profile"],
    },
  },
  {
    name: "hachimic_open_settings",
    title: "HachiMic 语音",
    description:
      "Open the HachiMic Voice graphical settings panel to switch between cuda-06 (0.6B) and cuda-17 (1.7B), configure the optional silent auto-start install path, manage service lifecycle, and benchmark streaming latency.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "HachiMic 语音" },
          { type: "global", title: "HachiMic 语音" },
        ],
      },
    },
  },
  // App-only tools (hidden from model)
  {
    name: "app_get_state",
    description: "App-only: get current HachiMic plugin config, path checks, service status, and metrics.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_save_settings",
    description: "App-only: save HachiMic plugin configuration to config.json.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        autoStartWithAgy: { type: "boolean" },
        autoStartPath: { type: "string" },
        voiceHome: { type: "string" },
        voicePort: { type: "number" },
        defaultVoice: { type: "string" },
        warmupOnStart: { type: "boolean" },
        streamingPlayback: { type: "boolean" },
        lowVramGraph: { type: "boolean" },
        autoGameMode: { type: "boolean" },
        gameDetectFullscreen: { type: "boolean" },
        gameProcessList: {
          oneOf: [
            { type: "array", items: { type: "string" } },
            { type: "string" },
          ],
        },
        startIfConfigured: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_probe_game",
    description: "App-only: trigger an immediate game detection probe and return updated app state.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_switch_profile",
    description: "App-only: switch between cuda-06, cuda-17, and cpu-06 and return updated app state.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", enum: ["cuda-06", "cuda-17", "cpu-06"] },
        warmup: { type: "boolean" },
      },
      required: ["profile"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_service_control",
    description: "App-only: manually start, stop, warm up the HachiMic service, or open the HachiMic Web Studio page.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop", "warmup", "open_studio"] },
      },
      required: ["action"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_test_speak",
    description: "App-only: synthesize and play a short test utterance synchronously and record latency metrics.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        voice: { type: "string" },
      },
      required: ["text"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_install_model",
    description: "App-only: invoke upstream HachiMic voice.cmd to download selected model profile(s) asynchronously.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", enum: ["cuda-06", "cuda-17", "both", "cpu-06"] },
        source: { type: "string", enum: ["auto", "modelscope", "huggingface"] },
        installRoot: { type: "string" },
      },
      required: ["model"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_cancel_model_install",
    description: "App-only: cancel an in-progress model download started by app_install_model.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

// --- JSON-RPC stdio server ---

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolReply(isError, payload, textOverride = null) {
  return {
    isError,
    content: [
      {
        type: "text",
        text: textOverride ?? JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
  };
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("close", () => {
  void shutdownAllAndExit(0, true);
});
process.stdin.on("end", () => {
  void shutdownAllAndExit(0, true);
});

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "agy-hachimic-mcp", version: "0.3.0" },
      });
      // Non-blocking: only launches HachiMic if autoStartPath is explicitly configured.
      maybeAutoStart("plugin_startup");
      gameMode.syncConfig();
    } else if (method === "ping") {
      sendResult(id, {});
    } else if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
    } else if (method === "resources/list") {
      sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: "HachiMic 语音设置",
            mimeType: "text/html;profile=mcp-app",
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    } else if (method === "resources/read") {
      if (params?.uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${params?.uri}`);
        return;
      }
      const html = fs.readFileSync(SETTINGS_HTML_PATH, "utf8");
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: "text/html;profile=mcp-app",
            text: html,
          },
        ],
      });
    } else if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};

      if (name === "hachimic_speak_brief") {
        const { isError, payload } = await handleSpeakBrief(args);
        sendResult(id, toolReply(isError, payload));
      } else if (name === "hachimic_status") {
        const payload = await handleStatus();
        sendResult(id, toolReply(false, payload));
      } else if (name === "hachimic_switch_profile") {
        const { isError, payload } = await handleSwitchProfile(args);
        sendResult(id, toolReply(isError, payload));
      } else if (name === "hachimic_open_settings" || name === "app_get_state") {
        const state = await getAppState();
        const mode = state.paths.autoStartConfigured ? "无感自启" : "手动启动";
        const runLabel = state.status.running
          ? `运行中 (${state.status.profile || "unknown"})`
          : "未运行";
        sendResult(
          id,
          toolReply(
            false,
            state,
            `HachiMic 语音 [${state.config.enabled ? "已开启" : "已暂停"}] 服务：${runLabel}，启动模式：${mode}。`,
          ),
        );
      } else if (name === "app_save_settings") {
        const before = loadPluginConfig();
        const saved = savePluginConfig(args);
        gameMode.syncConfig();
        const graphModeChanged = before.lowVramGraph !== saved.lowVramGraph;
        let autoStartResult = null;
        let restartedForGraphMode = false;

        if (graphModeChanged && (await isServiceRunning(saved))) {
          const restartRes = await withServiceLock(async () => {
            const paths = validatePaths(saved);
            if (!paths.launcherExists || !paths.runtimeExists) {
              return { ok: false, error: `未找到启动脚本或运行环境：${paths.effectiveRoot}` };
            }
            await cleanupOrStopOldService(saved, { gracefulTimeoutMs: 8000, killTimeoutMs: 5000 });
            await spawnServiceDetached(paths.effectiveRoot, saved);
            const ready = await waitForServiceReady(saved, null, SWITCH_START_TIMEOUT_MS);
            if (!ready) {
              return { ok: false, error: "切换图捕获模式后重启服务超时，请查看 studio.log。" };
            }
            if (saved.warmupOnStart !== false) {
              await httpRequestJson("warmup", {}, { timeoutMs: 4000, cfg: saved }).catch(() => {});
            }
            lastAutoStart = {
              at: new Date().toISOString(),
              ok: true,
              started: true,
              reason: `graph_mode:${saved.lowVramGraph ? "low_vram" : "full"}`,
              error: "",
            };
            return { ok: true, started: true };
          });
          autoStartResult = restartRes;
          restartedForGraphMode = Boolean(restartRes?.ok);
        } else if (args.startIfConfigured && saved.autoStartWithAgy && saved.autoStartPath) {
          const paths = validatePaths(saved);
          if (paths.autoStartLauncherExists && paths.runtimeExists) {
            const running = await isServiceRunning(saved);
            if (!running) {
              autoStartResult = await ensureAutoStarted("settings_save", { force: false });
            }
          }
        }
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            false,
            { ...state, autoStartResult, restartedForGraphMode },
            restartedForGraphMode
              ? "配置已保存，已重启服务应用图捕获模式。"
              : "HachiMic 配置已保存。",
          ),
        );
      } else if (name === "app_probe_game") {
        gameMode.probeNow();
        await sleep(300);
        const state = await getAppState();
        sendResult(id, toolReply(false, state, "已完成游戏状态检测。"));
      } else if (name === "app_switch_profile") {
        const res = await handleSwitchProfile(args);
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            res.isError,
            { ...state, switchResult: res.payload },
            res.isError ? res.payload.error : `已切换到 ${args.profile}。`,
          ),
        );
      } else if (name === "app_service_control") {
        const action = args.action;
        const cfg = loadPluginConfig();
        let actionResult = { ok: true, action };
        let isError = false;
        try {
          if (action === "start") {
            const res = await ensureAutoStarted("manual_ui_start", { force: true });
            actionResult = { action, ...res };
            isError = !res.ok;
          } else if (action === "stop") {
            await withServiceLock(() =>
              cleanupOrStopOldService(cfg, { gracefulTimeoutMs: 8000, killTimeoutMs: 5000 }),
            );
            actionResult = { action, ok: true };
          } else if (action === "warmup") {
            if (!(await isServiceRunning(cfg))) {
              throw new Error("服务未运行，请先启动服务。");
            }
            const w = await httpRequestJson("warmup", {}, { timeoutMs: 4000, cfg });
            actionResult = { action, ok: true, ...w };
          } else if (action === "open_studio") {
            const studioUrl = `http://${HOST}:${cfg.voicePort}/`;
            let autoStarted = false;
            if (!(await isServiceRunning(cfg))) {
              const startRes = await ensureAutoStarted("open_studio", { force: true });
              if (!startRes.ok) {
                throw new Error(
                  startRes.error || "HachiMic 服务未运行，请先启动服务或填写有效的安装路径。",
                );
              }
              autoStarted = Boolean(startRes.started);
            }
            openUrlInBrowser(studioUrl);
            actionResult = { action, ok: true, url: studioUrl, autoStarted };
          } else {
            throw new Error(`未知操作: ${action}`);
          }
        } catch (err) {
          isError = true;
          actionResult = { action, ok: false, error: err?.message || String(err) };
        }
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            isError,
            { ...state, actionResult },
            isError ? actionResult.error : `操作 ${action} 已完成。`,
          ),
        );
      } else if (name === "app_install_model") {
        const cfg = loadPluginConfig();
        const installResult = modelInstaller.start(
          {
            model: args.model,
            source: args.source || "modelscope",
            installRoot: args.installRoot || "",
          },
          cfg,
        );
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            !installResult.ok,
            { ...state, installResult },
            installResult.ok
              ? `已开始下载模型：${installResult.profiles.join(" -> ")}`
              : installResult.error,
          ),
        );
      } else if (name === "app_cancel_model_install") {
        const cancelResult = modelInstaller.cancel();
        const state = await getAppState();
        sendResult(
          id,
          toolReply(false, { ...state, cancelResult }, "已请求取消模型下载。"),
        );
      } else if (name === "app_test_speak") {
        const speakRes = await handleSpeakBrief(
          { text: args.text, voice: args.voice, kind: "conclusion", wait: true },
          { ignorePaused: true },
        );
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            speakRes.isError,
            { speakResult: speakRes.payload, state },
            speakRes.isError
              ? speakRes.payload.error
              : speakRes.payload.skipped
                ? speakRes.payload.reason
                : `试听完成，首包 ${speakRes.payload.first_pcm_ms ?? "-"} ms。`,
          ),
        );
      } else {
        sendError(id, -32601, `Unknown tool: ${name}`);
      }
    } else {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err?.message || "Internal error");
  }
});
