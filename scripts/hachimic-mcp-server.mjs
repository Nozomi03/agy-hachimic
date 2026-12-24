import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const PLUGIN_MANIFEST_PATH = path.join(PLUGIN_ROOT, "plugin.json");
const NATIVE_BIN = path.join(PLUGIN_ROOT, "bin", "hachimic-native.exe");
const SETTINGS_HTML_PATH = path.join(PLUGIN_ROOT, "resources", "settings.html");
const APP_URI = "ui://agy-hachimic/settings.html";

function preferPythonw(scriptsDir) {
  const pythonw = path.join(scriptsDir, "pythonw.exe");
  if (fs.existsSync(pythonw)) return pythonw;
  return path.join(scriptsDir, "python.exe");
}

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
const UPDATE_META_FILE = path.join(DATA_DIR, "update-meta.json");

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

function parseIdleUnloadMinutes(raw, fallback = 0) {
  const num = Number.parseInt(String(raw ?? ""), 10);
  if (Number.isInteger(num) && num >= 0 && num <= 1440) return num;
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

function isPathSameOrInside(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  try {
    let cand = path.resolve(String(candidatePath)).replace(/[\\/]+$/, "");
    let root = path.resolve(String(rootPath)).replace(/[\\/]+$/, "");
    if (process.platform === "win32") {
      cand = cand.toLowerCase();
      root = root.toLowerCase();
    }
    return cand === root || cand.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

const VALID_LANGUAGES = ["zh-CN", "en"];
const VALID_BRIEFING_MODES = ["ai", "hook_only"];
const VALID_SPEAK_TIMINGS = ["async", "after_text"];

function normalizeLanguage(value) {
  return value === "en" ? "en" : "zh-CN";
}

function normalizeBriefingMode(value) {
  return value === "hook_only" ? "hook_only" : "ai";
}

function normalizeSpeakTiming(value) {
  return value === "after_text" ? "after_text" : "async";
}

function defaultPluginConfig() {
  const defaultRoot = resolveInstallRoot(ENV_HACHIMIC_ROOT);
  const safeVoiceHome =
    defaultRoot && isPathSameOrInside(ENV_VOICE_HOME, defaultRoot)
      ? `${defaultRoot.replace(/[\\/]+$/, "")}-Data`
      : ENV_VOICE_HOME;
  return {
    enabled: true,
    language: "zh-CN",
    briefingMode: "ai",
    speakTiming: "async",
    autoStartWithAgy: false,
    autoStartPath: defaultRoot,
    voiceHome: safeVoiceHome,
    voicePort: ENV_VOICE_PORT,
    defaultVoice: ENV_DEFAULT_VOICE,
    warmupOnStart: true,
    streamingPlayback: true,
    lowVramGraph: true,
    idleUnloadMinutes: 0,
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
      language: VALID_LANGUAGES.includes(parsed.language) ? parsed.language : defaults.language,
      briefingMode: VALID_BRIEFING_MODES.includes(parsed.briefingMode)
        ? parsed.briefingMode
        : defaults.briefingMode,
      speakTiming: VALID_SPEAK_TIMINGS.includes(parsed.speakTiming)
        ? parsed.speakTiming
        : defaults.speakTiming,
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
      idleUnloadMinutes:
        parsed.idleUnloadMinutes !== undefined
          ? parseIdleUnloadMinutes(parsed.idleUnloadMinutes, defaults.idleUnloadMinutes)
          : defaults.idleUnloadMinutes,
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
    language:
      patch.language !== undefined && VALID_LANGUAGES.includes(patch.language)
        ? normalizeLanguage(patch.language)
        : current.language,
    briefingMode:
      patch.briefingMode !== undefined && VALID_BRIEFING_MODES.includes(patch.briefingMode)
        ? normalizeBriefingMode(patch.briefingMode)
        : current.briefingMode,
    speakTiming:
      patch.speakTiming !== undefined && VALID_SPEAK_TIMINGS.includes(patch.speakTiming)
        ? normalizeSpeakTiming(patch.speakTiming)
        : current.speakTiming,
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
    idleUnloadMinutes:
      patch.idleUnloadMinutes !== undefined
        ? parseIdleUnloadMinutes(patch.idleUnloadMinutes, current.idleUnloadMinutes)
        : current.idleUnloadMinutes,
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

  const launcherExists = effectiveRoot
    ? fs.existsSync(path.join(effectiveRoot, "launcher.py"))
    : false;
  const autoStartLauncherExists = autoStartRoot
    ? fs.existsSync(path.join(autoStartRoot, "launcher.py"))
    : false;
  const voiceHomeConflictsWithRoot = Boolean(
    effectiveRoot && cfg.voiceHome && isPathSameOrInside(cfg.voiceHome, effectiveRoot),
  );

  return {
    autoStartConfigured,
    autoStartRoot,
    autoStartLauncherExists,
    detectedRoot,
    effectiveRoot,
    launcherExists,
    voiceHomeConflictsWithRoot,
    runtimeExists: fs.existsSync(runtimePython),
    nativeBinaryExists: fs.existsSync(NATIVE_BIN),
    nativeBinaryPath: NATIVE_BIN,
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
    this.readyPromise = null;
    this.waiters = new Map();
    this.closed = false;
  }

  ensureReady() {
    if (this.closed) {
      return Promise.reject(new Error("Stream player is shutting down"));
    }
    if (this.child && this.readyPromise) {
      return this.readyPromise;
    }
    if (!fs.existsSync(NATIVE_BIN)) {
      return Promise.reject(new Error("未找到原生组件 bin/hachimic-native.exe，请先编译或下载发布包"));
    }

    const child = spawn(NATIVE_BIN, ["player"], {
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
      idleVram.stop();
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
  idleVram.stop();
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

  start({ model, source = "modelscope", installRoot = "", voiceHome = "" }, cfg = loadPluginConfig()) {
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
    const effectiveVoiceHome = String(voiceHome || "").trim() || cfg.voiceHome;
    if (isPathSameOrInside(effectiveVoiceHome, resolvedRoot)) {
      return {
        ok: false,
        error:
          "数据目录（VOICE_HOME）不能与 HachiMic 程序目录相同或位于其内部，请把数据目录改为独立路径（例如在原路径后加 -Data 或使用默认 %LOCALAPPDATA%\\HachiMic）并保存后再下载。",
      };
    }
    const runCfg = { ...cfg, voiceHome: effectiveVoiceHome };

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

    void this._runQueue(entryPath, resolvedRoot, profiles, cleanSource, runCfg);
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

// --- Plugin check-for-updates & hot-update manager ---

const DEFAULT_REPO_SLUG = "Nozomi03/agy-hachimic";
const DEFAULT_UPDATE_BRANCH = "main";
const MAX_UPDATE_LOG_LINES = 20;
const UPDATE_ROOT_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "LICENSE",
  "NOTICE",
  "README.md",
  "README.en.md",
  "CHANGELOG.md",
  "INSTALL_FOR_AGENT.md",
  "install.ps1",
  ".gitignore",
];
const UPDATE_DIRS = ["assets", "bin", "rules", "skills", "resources", "scripts", "patches", "tests"];
const UPDATE_EXCLUDED_DIR_NAMES = new Set([".git", ".data", "__pycache__", "node_modules"]);
const UPDATE_EXCLUDED_EXTS = new Set([".pyc", ".pyo", ".tmp", ".log"]);

function parseGitHubRepoSlug(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const match = /github\.com[/:]([^/\s]+\/[^/\s#?]+)/i.exec(rawUrl.trim());
  if (!match) return "";
  return match[1].replace(/\.git$/i, "").replace(/\/+$/, "");
}

function readLocalPluginInfo() {
  const fallback = {
    name: "agy-hachimic",
    version: "0.4.1",
    repoSlug: DEFAULT_REPO_SLUG,
    repoUrl: `https://github.com/${DEFAULT_REPO_SLUG}`,
    branch: DEFAULT_UPDATE_BRANCH,
  };
  try {
    const manifest = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_PATH, "utf8"));
    const repoCandidate = manifest?.repository?.url || manifest?.homepage || "";
    const repoSlug = parseGitHubRepoSlug(repoCandidate) || fallback.repoSlug;
    return {
      name: typeof manifest?.name === "string" && manifest.name.trim() ? manifest.name.trim() : fallback.name,
      version:
        typeof manifest?.version === "string" && manifest.version.trim()
          ? manifest.version.trim()
          : fallback.version,
      repoSlug,
      repoUrl: `https://github.com/${repoSlug}`,
      branch: DEFAULT_UPDATE_BRANCH,
    };
  } catch {
    return fallback;
  }
}

function readUpdateMeta() {
  try {
    if (!fs.existsSync(UPDATE_META_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(UPDATE_META_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function compareSemver(a, b) {
  const parse = (v) => {
    const cleaned = String(v || "").trim().replace(/^v/i, "");
    const [core, pre = ""] = cleaned.split("-", 2);
    const nums = core.split(".").map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] > pb.nums[i]) return 1;
    if (pa.nums[i] < pb.nums[i]) return -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function parseLatestChangelogSection(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return "";
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const startIdx = lines.findIndex((line) => /^##\s+/.test(line.trim()));
  if (startIdx === -1) {
    return lines.slice(0, 18).join("\n").trim().slice(0, 1200);
  }
  const collected = [];
  for (let i = startIdx; i < lines.length; i++) {
    if (i > startIdx && /^##\s+/.test(lines[i].trim())) break;
    collected.push(lines[i]);
    if (collected.filter((l) => l.trim().length > 0).length >= 24) break;
  }
  const out = collected.join("\n").trim();
  return out.length > 1200 ? out.slice(0, 1200) + "\n…" : out;
}

function buildUpdateUrls(localInfo) {
  const override = (process.env.HACHIMIC_UPDATE_BASE_URL || "").trim().replace(/\/+$/, "");
  if (override) {
    return {
      manifestUrl: `${override}/plugin.json`,
      commitUrl: `${override}/commits`,
      changelogUrl: `${override}/CHANGELOG.md`,
      zipUrl: `${override}/archive.zip`,
    };
  }
  const { repoSlug, branch } = localInfo;
  return {
    manifestUrl: `https://raw.githubusercontent.com/${repoSlug}/${branch}/plugin.json`,
    commitUrl: `https://api.github.com/repos/${repoSlug}/commits/${branch}`,
    changelogUrl: `https://raw.githubusercontent.com/${repoSlug}/${branch}/CHANGELOG.md`,
    zipUrl: `https://codeload.github.com/${repoSlug}/zip/refs/heads/${branch}`,
  };
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function requestWithRedirects(urlStr, { timeoutMs = 12000, headers = {}, maxRedirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const lib = parsed.protocol === "http:" ? http : https;
    const req = lib.request(
      parsed,
      {
        method: "GET",
        headers: {
          "User-Agent": `agy-hachimic-updater/${readLocalPluginInfo().version}`,
          Accept: "*/*",
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc) {
          res.resume();
          if (maxRedirects <= 0) {
            reject(new Error("重定向次数过多"));
            return;
          }
          const nextUrl = new URL(loc, parsed).toString();
          resolve(requestWithRedirects(nextUrl, { timeoutMs, headers, maxRedirects: maxRedirects - 1 }));
          return;
        }
        resolve(res);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
    });
    req.on("error", reject);
    req.end();
  });
}

async function fetchText(urlStr, { timeoutMs = 12000, headers = {} } = {}) {
  const res = await requestWithRedirects(urlStr, { timeoutMs, headers });
  const status = res.statusCode || 0;
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("error", reject);
    res.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (status < 200 || status >= 300) {
        reject(new Error(`HTTP ${status}`));
        return;
      }
      resolve(body);
    });
  });
}

async function downloadFileWithProgress(urlStr, destPath, onProgress, { timeoutMs = 60000, maxRedirects = 5 } = {}) {
  const res = await requestWithRedirects(urlStr, { timeoutMs, maxRedirects });
  const status = res.statusCode || 0;
  if (status < 200 || status >= 300) {
    res.resume();
    throw new Error(`下载压缩包失败 (HTTP ${status})`);
  }
  const totalBytes = Number.parseInt(String(res.headers["content-length"] || "0"), 10) || 0;
  let receivedBytes = 0;
  let lastEmit = 0;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    const fail = (err) => {
      res.destroy();
      out.destroy();
      reject(err);
    };
    res.on("data", (chunk) => {
      receivedBytes += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastEmit >= 80 || (totalBytes > 0 && receivedBytes >= totalBytes))) {
        lastEmit = now;
        onProgress({ receivedBytes, totalBytes });
      }
    });
    res.on("error", fail);
    out.on("error", fail);
    out.on("finish", () => {
      if (onProgress) onProgress({ receivedBytes, totalBytes });
      resolve({ receivedBytes, totalBytes });
    });
    res.pipe(out);
  });
}

function collectCleanPluginFiles(sourceDir) {
  const entries = [];
  for (const rel of UPDATE_ROOT_FILES) {
    const src = path.join(sourceDir, rel);
    try {
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        entries.push({ src, rel });
      }
    } catch {
      // ignore
    }
  }
  const walk = (absDir, relDir) => {
    let items;
    try {
      items = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (UPDATE_EXCLUDED_DIR_NAMES.has(item.name)) continue;
      const absChild = path.join(absDir, item.name);
      const relChild = path.join(relDir, item.name);
      if (item.isDirectory()) {
        walk(absChild, relChild);
      } else if (item.isFile()) {
        const ext = path.extname(item.name).toLowerCase();
        if (UPDATE_EXCLUDED_EXTS.has(ext)) continue;
        entries.push({ src: absChild, rel: relChild });
      }
    }
  };
  for (const dir of UPDATE_DIRS) {
    const absDir = path.join(sourceDir, dir);
    try {
      if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
        walk(absDir, dir);
      }
    } catch {
      // ignore
    }
  }
  return entries;
}

function findExtractedPluginRoot(extractDir) {
  const direct = path.join(extractDir, "plugin.json");
  if (fs.existsSync(direct)) return extractDir;
  let items = [];
  try {
    items = fs.readdirSync(extractDir, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const item of items) {
    if (!item.isDirectory()) continue;
    const candidate = path.join(extractDir, item.name);
    if (fs.existsSync(path.join(candidate, "plugin.json"))) {
      return candidate;
    }
  }
  return "";
}

function extractZipArchive(zipPath, extractDir) {
  fs.mkdirSync(extractDir, { recursive: true });
  if (process.platform === "win32") {
    const esc = (s) => String(s).replace(/'/g, "''");
    const cmd = `Expand-Archive -LiteralPath '${esc(zipPath)}' -DestinationPath '${esc(extractDir)}' -Force`;
    const res = spawnSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd],
      { encoding: "utf8", windowsHide: true, timeout: 60000 },
    );
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || "").trim().split(/[\r\n]+/).pop() || `exit ${res.status}`;
      throw new Error(`解压更新包失败：${detail}`);
    }
    return;
  }
  const res = spawnSync("unzip", ["-oq", zipPath, "-d", extractDir], {
    encoding: "utf8",
    timeout: 60000,
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim() || `exit ${res.status}`;
    throw new Error(`解压更新包失败：${detail}`);
  }
}

function copyFileAtomicSafe(src, dst) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(dst)}.${process.pid}.${Date.now()}.upd`);
  try {
    fs.copyFileSync(src, tmpPath);
    fs.renameSync(tmpPath, dst);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    fs.copyFileSync(src, dst);
  }
}

function syncPluginLanguageFiles(lang, briefingMode = loadPluginConfig().briefingMode) {
  const normalized = normalizeLanguage(lang);
  const mode = normalizeBriefingMode(briefingMode);
  const localesDir = path.join(PLUGIN_ROOT, "resources", "locales");
  const agentsFile = mode === "hook_only" ? `AGENTS.eco.${normalized}.md` : `AGENTS.${normalized}.md`;
  const agentsSrc = path.join(localesDir, agentsFile);
  const skillSrc = path.join(localesDir, `SKILL.${normalized}.md`);
  const agentsDst = path.join(PLUGIN_ROOT, "rules", "AGENTS.md");
  const skillDst = path.join(PLUGIN_ROOT, "skills", "hachimic-voice", "SKILL.md");

  if (!fs.existsSync(agentsSrc) || !fs.existsSync(skillSrc)) {
    return {
      ok: false,
      language: normalized,
      briefingMode: mode,
      error: `Missing locale template files for '${normalized}' (${mode}) under resources/locales.`,
    };
  }
  try {
    copyFileAtomicSafe(agentsSrc, agentsDst);
    copyFileAtomicSafe(skillSrc, skillDst);
    return {
      ok: true,
      language: normalized,
      briefingMode: mode,
      updatedFiles: ["rules/AGENTS.md", "skills/hachimic-voice/SKILL.md"],
    };
  } catch (err) {
    return {
      ok: false,
      language: normalized,
      briefingMode: mode,
      error: err?.message || String(err),
    };
  }
}

function sha256FileHex(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex").toLowerCase();
}

function removeRetiredLegacyScripts(destRoot, pushLog) {
  const scriptsDir = path.join(destRoot, "scripts");
  if (!fs.existsSync(scriptsDir)) return;
  const legacy = [
    "pcm-stream-player.py",
    "game-watcher.py",
    "hachimic-hook-speak.py",
    "hachimic-stop-hook.mjs",
    "python-resolver.mjs",
  ];
  for (const name of legacy) {
    const p = path.join(scriptsDir, name);
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
        if (pushLog) pushLog(`[清理] 已移除旧版脚本 scripts/${name}`);
      } catch {
        // ignore
      }
    }
  }
}

async function downloadNativeBinaryForUpdate(repoUrl, targetVersion, tempDir, pushLog) {
  const cleanRepo = String(repoUrl || "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!cleanRepo) {
    throw new Error("缺少仓库地址，无法下载 hachimic-native.exe。");
  }
  const vClean = String(targetVersion || "").trim().replace(/^v/i, "");
  const candidates = [];
  if (vClean) {
    candidates.push(`${cleanRepo}/releases/download/v${vClean}`);
  }
  candidates.push(`${cleanRepo}/releases/latest/download`);

  const binDir = path.join(PLUGIN_ROOT, "bin");
  const destExe = path.join(binDir, "hachimic-native.exe");
  let lastErr = "";

  for (const base of candidates) {
    try {
      const sumsTmp = path.join(tempDir, "SHA256SUMS.txt");
      const exeTmp = path.join(tempDir, "hachimic-native.exe");
      pushLog(`[原生组件] 正在读取校验文件 ${base}/SHA256SUMS.txt…`);
      await downloadFileWithProgress(`${base}/SHA256SUMS.txt`, sumsTmp, null, { timeoutMs: 25000 });
      const sumsText = fs.readFileSync(sumsTmp, "utf8");
      let expected = "";
      for (const line of sumsText.split(/\r?\n/)) {
        const m = line.match(/^\s*([0-9a-fA-F]{64})\s+\*?hachimic-native\.exe\s*$/);
        if (m) {
          expected = m[1].toLowerCase();
          break;
        }
      }
      if (!expected) {
        throw new Error("SHA256SUMS.txt 中未找到 hachimic-native.exe 校验值");
      }
      if (fs.existsSync(destExe) && sha256FileHex(destExe) === expected) {
        pushLog("[原生组件] bin/hachimic-native.exe 校验一致，无需重复下载。");
        return;
      }
      pushLog(`[原生组件] 正在下载 ${base}/hachimic-native.exe…`);
      await downloadFileWithProgress(`${base}/hachimic-native.exe`, exeTmp, null, { timeoutMs: 60000 });
      const actual = sha256FileHex(exeTmp);
      if (actual !== expected) {
        throw new Error(`SHA-256 校验不匹配（期望 ${expected}，实际 ${actual}）`);
      }
      fs.mkdirSync(binDir, { recursive: true });
      try {
        fs.copyFileSync(exeTmp, destExe);
      } catch {
        const oldExe = path.join(binDir, "hachimic-native.exe.old");
        try {
          if (fs.existsSync(oldExe)) fs.unlinkSync(oldExe);
        } catch {
          // ignore
        }
        fs.renameSync(destExe, oldExe);
        fs.copyFileSync(exeTmp, destExe);
      }
      pushLog(`[原生组件] 已下载并通过 SHA-256 校验：${actual.slice(0, 12)}…`);
      return;
    } catch (err) {
      lastErr = err?.message || String(err);
      pushLog(`[原生组件] 尝试 ${base} 失败：${lastErr}`);
    }
  }
  throw new Error(`无法从 GitHub Releases 下载并校验 hachimic-native.exe：${lastErr}`);
}

class PluginUpdateManager {
  constructor() {
    const info = readLocalPluginInfo();
    const meta = readUpdateMeta();
    if (meta && meta.pendingRestartVerification === true) {
      try {
        writeJsonAtomic(UPDATE_META_FILE, {
          ...meta,
          pendingRestartVerification: false,
          verifiedVersion: info.version,
          verifiedAt: new Date().toISOString(),
        });
      } catch {
        // ignore write failure on read-only path
      }
    }
    this.state = {
      checking: false,
      updating: false,
      status: "idle",
      stageLabel: "",
      progress: 0,
      currentVersion: info.version,
      remoteVersion: "",
      remoteSha: "",
      remoteCommitMessage: "",
      remoteCommitDate: "",
      localSha: typeof meta.installedSha === "string" ? meta.installedSha : "",
      hasUpdate: false,
      hasVersionUpdate: false,
      hasCommitUpdate: false,
      changelog: "",
      repoUrl: info.repoUrl,
      checkedAt: null,
      startedAt: null,
      finishedAt: null,
      requiresRestart: false,
      stoppedService: false,
      updatedToVersion: "",
      filesUpdated: 0,
      error: "",
      logs: [],
    };
  }

  getState() {
    return {
      ...this.state,
      logs: [...this.state.logs],
    };
  }

  _pushLog(line) {
    const clean = String(line || "").trim();
    if (!clean) return;
    this.state.logs.push(clean.slice(0, 220));
    if (this.state.logs.length > MAX_UPDATE_LOG_LINES) {
      this.state.logs.splice(0, this.state.logs.length - MAX_UPDATE_LOG_LINES);
    }
  }

  async check() {
    if (this.state.checking || this.state.updating) {
      return { ok: true, busy: true, ...this.getState() };
    }
    const localInfo = readLocalPluginInfo();
    const meta = readUpdateMeta();
    const urls = buildUpdateUrls(localInfo);
    const keepRestart = this.state.requiresRestart;
    const keepUpdatedTo = this.state.updatedToVersion;

    this.state.checking = true;
    this.state.status = "checking";
    this.state.stageLabel = "正在检查最新版本…";
    this.state.currentVersion = localInfo.version;
    this.state.localSha = typeof meta.installedSha === "string" ? meta.installedSha : "";
    this.state.repoUrl = localInfo.repoUrl;
    this.state.error = "";
    this.state.progress = 0;

    try {
      const [manifestRes, commitRes, changelogRes] = await Promise.allSettled([
        fetchText(urls.manifestUrl, { timeoutMs: 12000 }),
        fetchText(urls.commitUrl, {
          timeoutMs: 12000,
          headers: { Accept: "application/vnd.github+json" },
        }),
        fetchText(urls.changelogUrl, { timeoutMs: 12000 }),
      ]);

      if (manifestRes.status !== "fulfilled") {
        const reason = manifestRes.reason?.message || String(manifestRes.reason || "网络错误");
        this.state.status = "error";
        this.state.stageLabel = "检查更新失败";
        this.state.error = `检查更新失败：无法连接 GitHub（${reason}）`;
        this.state.checkedAt = new Date().toISOString();
        return { ok: false, error: this.state.error, ...this.getState() };
      }

      let remoteManifest;
      try {
        remoteManifest = JSON.parse(manifestRes.value);
      } catch {
        this.state.status = "error";
        this.state.stageLabel = "检查更新失败";
        this.state.error = "检查更新失败：远端 plugin.json 格式无效。";
        this.state.checkedAt = new Date().toISOString();
        return { ok: false, error: this.state.error, ...this.getState() };
      }

      const remoteVersion = String(remoteManifest?.version || "").trim();
      if (!remoteVersion) {
        this.state.status = "error";
        this.state.stageLabel = "检查更新失败";
        this.state.error = "检查更新失败：远端 plugin.json 缺少 version 字段。";
        this.state.checkedAt = new Date().toISOString();
        return { ok: false, error: this.state.error, ...this.getState() };
      }

      let remoteSha = "";
      let remoteCommitMessage = "";
      let remoteCommitDate = "";
      if (commitRes.status === "fulfilled") {
        const commitObj = parseJsonSafe(commitRes.value);
        if (commitObj && typeof commitObj === "object") {
          remoteSha = typeof commitObj.sha === "string" ? commitObj.sha.trim() : "";
          const rawMsg = commitObj.commit?.message || "";
          remoteCommitMessage = String(rawMsg).split(/[\r\n]+/)[0].trim().slice(0, 120);
          remoteCommitDate = String(commitObj.commit?.committer?.date || commitObj.commit?.author?.date || "").trim();
        }
      }

      const changelog =
        changelogRes.status === "fulfilled"
          ? parseLatestChangelogSection(changelogRes.value)
          : "";

      const hasVersionUpdate = compareSemver(remoteVersion, localInfo.version) > 0;
      const hasCommitUpdate = Boolean(this.state.localSha && remoteSha && this.state.localSha !== remoteSha);
      const hasUpdate = hasVersionUpdate || hasCommitUpdate;

      this.state.remoteVersion = remoteVersion;
      this.state.remoteSha = remoteSha;
      this.state.remoteCommitMessage = remoteCommitMessage;
      this.state.remoteCommitDate = remoteCommitDate;
      this.state.changelog = changelog;
      this.state.hasVersionUpdate = hasVersionUpdate;
      this.state.hasCommitUpdate = hasCommitUpdate;
      this.state.hasUpdate = hasUpdate;
      this.state.checkedAt = new Date().toISOString();
      this.state.requiresRestart = keepRestart;
      this.state.updatedToVersion = keepUpdatedTo;
      this.state.status = hasUpdate ? "available" : "up_to_date";
      this.state.stageLabel = hasUpdate
        ? hasVersionUpdate
          ? `发现新版本 v${remoteVersion}`
          : "发现新的仓库提交"
        : "当前已是最新版本";
      this.state.error = "";

      return { ok: true, ...this.getState() };
    } catch (err) {
      const msg = err?.message || String(err);
      this.state.status = "error";
      this.state.stageLabel = "检查更新失败";
      this.state.error = `检查更新失败：${msg}`;
      this.state.checkedAt = new Date().toISOString();
      return { ok: false, error: this.state.error, ...this.getState() };
    } finally {
      this.state.checking = false;
    }
  }

  startUpdate({ force = false } = {}) {
    if (this.state.updating) {
      return { ok: false, error: "热更新正在进行中，请稍候。" };
    }
    this.state.updating = true;
    this.state.status = "downloading";
    this.state.stageLabel = "准备热更新…";
    this.state.progress = 5;
    this.state.startedAt = new Date().toISOString();
    this.state.finishedAt = null;
    this.state.stoppedService = false;
    this.state.filesUpdated = 0;
    this.state.error = "";
    this.state.logs = [];
    this._pushLog(force ? "[启动] 开始强制重新同步插件文件…" : "[启动] 开始热更新 agy-hachimic…");

    void this._runUpdate({ force });
    return { ok: true, started: true };
  }

  async _runUpdate({ force }) {
    let tempDir = "";
    try {
      const localInfo = readLocalPluginInfo();
      const urls = buildUpdateUrls(localInfo);

      if (!this.state.remoteVersion) {
        this.state.stageLabel = "正在获取远端版本信息…";
        this.state.progress = 5;
        try {
          const manifestText = await fetchText(urls.manifestUrl, { timeoutMs: 12000 });
          const manifestObj = JSON.parse(manifestText);
          if (manifestObj?.version) {
            this.state.remoteVersion = String(manifestObj.version).trim();
          }
          if (!this.state.remoteSha) {
            const commitText = await fetchText(urls.commitUrl, {
              timeoutMs: 10000,
              headers: { Accept: "application/vnd.github+json" },
            }).catch(() => "");
            const commitObj = parseJsonSafe(commitText);
            if (commitObj?.sha) {
              this.state.remoteSha = String(commitObj.sha).trim();
            }
          }
        } catch (err) {
          throw new Error(`获取远端版本信息失败：${err?.message || String(err)}`);
        }
      }

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hachimic-update-"));
      const zipPath = path.join(tempDir, "source.zip");
      const extractDir = path.join(tempDir, "extract");

      // Stage 2: Download archive
      this.state.status = "downloading";
      this.state.progress = 10;
      this.state.stageLabel = "正在下载更新包…";
      this._pushLog(`[下载] ${urls.zipUrl}`);

      const dl = await downloadFileWithProgress(urls.zipUrl, zipPath, ({ receivedBytes, totalBytes }) => {
        if (totalBytes > 0) {
          const ratio = Math.min(1, receivedBytes / totalBytes);
          this.state.progress = 10 + Math.round(ratio * 50);
          this.state.stageLabel = `正在下载更新包… ${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)}`;
        } else {
          const smooth = Math.min(48, Math.round(48 * (1 - Math.exp(-receivedBytes / (200 * 1024)))));
          this.state.progress = 10 + smooth;
          this.state.stageLabel = `正在下载更新包… ${formatBytes(receivedBytes)}`;
        }
      });
      this._pushLog(`[下载] 完成 (${formatBytes(dl.receivedBytes)})`);

      // Stage 3: Extract & validate archive
      this.state.status = "extracting";
      this.state.progress = 65;
      this.state.stageLabel = "正在解压并校验更新包…";
      this._pushLog("[解压] 正在解压缩更新包…");
      extractZipArchive(zipPath, extractDir);

      const srcRoot = findExtractedPluginRoot(extractDir);
      if (!srcRoot) {
        throw new Error("更新包结构无效：未找到 plugin.json。");
      }
      const newPluginManifest = parseJsonSafe(fs.readFileSync(path.join(srcRoot, "plugin.json"), "utf8"));
      if (!newPluginManifest || newPluginManifest.name !== "agy-hachimic") {
        throw new Error("更新包校验失败：plugin.json 名称不是 agy-hachimic。");
      }
      for (const reqRel of [
        path.join("scripts", "hachimic-mcp-server.mjs"),
        path.join("resources", "settings.html"),
        "mcp_config.json",
      ]) {
        if (!fs.existsSync(path.join(srcRoot, reqRel))) {
          throw new Error(`更新包缺少关键文件：${reqRel}`);
        }
      }
      this._pushLog(`[校验] 目标版本 v${newPluginManifest.version || this.state.remoteVersion}`);

      // Stage 3.5: Stop running HachiMic service & helper workers BEFORE overwriting files
      this.state.status = "stopping";
      this.state.progress = 70;
      this.state.stageLabel = "正在停止当前运行的 HachiMic 服务与后台辅助进程…";
      modelInstaller.cancel();
      gameMode.stop();
      idleVram.stop();
      streamPlayer.shutdown();

      const stopCfg = loadPluginConfig();
      const wasRunning =
        (await isServiceRunning(stopCfg)) ||
        fs.existsSync(getControlPath(stopCfg)) ||
        readManagedPid(stopCfg).length > 0;
      try {
        await withServiceLock(() =>
          cleanupOrStopOldService(stopCfg, { gracefulTimeoutMs: 8000, killTimeoutMs: 5000 }),
        );
      } catch (stopErr) {
        if (wasRunning) {
          throw new Error(`热更新前停止旧服务失败：${stopErr?.message || String(stopErr)}`);
        }
      }
      this.state.stoppedService = wasRunning;
      this._pushLog(
        wasRunning
          ? "[停止] 已停止当前运行中的 HachiMic 服务与后台辅助进程。"
          : "[停止] 当前无运行中的 HachiMic 服务，已清理后台辅助进程。",
      );

      // Stage 4: Apply files atomically while preserving user mcp_config env and .data
      this.state.status = "applying";
      this.state.progress = 75;
      this.state.stageLabel = "正在写入新版插件文件（保留本机配置）…";

      let preservedEnv = null;
      const localMcpPath = path.join(PLUGIN_ROOT, "mcp_config.json");
      if (fs.existsSync(localMcpPath)) {
        const oldMcp = parseJsonSafe(fs.readFileSync(localMcpPath, "utf8"));
        const oldEnv = oldMcp?.mcpServers?.hachimic_voice?.env;
        if (oldEnv && typeof oldEnv === "object" && !Array.isArray(oldEnv)) {
          preservedEnv = { ...oldEnv };
        }
      }

      const files = collectCleanPluginFiles(srcRoot);
      if (files.length === 0) {
        throw new Error("更新包中没有可写入的插件文件。");
      }
      this._pushLog(`[更新] 准备覆盖 ${files.length} 个文件（保留 .data 与本机环境变量）…`);

      let copied = 0;
      for (const item of files) {
        const dst = path.join(PLUGIN_ROOT, item.rel);
        copyFileAtomicSafe(item.src, dst);
        copied += 1;
        this.state.filesUpdated = copied;
        this.state.progress = 75 + Math.round((copied / files.length) * 15);
      }

      if (preservedEnv && fs.existsSync(localMcpPath)) {
        const nextMcp = parseJsonSafe(fs.readFileSync(localMcpPath, "utf8"));
        if (nextMcp?.mcpServers?.hachimic_voice) {
          const nextEnv =
            nextMcp.mcpServers.hachimic_voice.env &&
            typeof nextMcp.mcpServers.hachimic_voice.env === "object" &&
            !Array.isArray(nextMcp.mcpServers.hachimic_voice.env)
              ? nextMcp.mcpServers.hachimic_voice.env
              : {};
          nextMcp.mcpServers.hachimic_voice.env = { ...nextEnv, ...preservedEnv };
          writeJsonAtomic(localMcpPath, nextMcp);
          this._pushLog("[配置] 已保留本机 mcp_config.json 中的自定义路径与环境变量。");
        }
      }

      const postCfg = loadPluginConfig();
      if (postCfg.language === "en" || postCfg.briefingMode === "hook_only") {
        const langRes = syncPluginLanguageFiles(postCfg.language, postCfg.briefingMode);
        if (langRes.ok) {
          this._pushLog(`[规则] 已保留当前语言(${postCfg.language})与播报模式(${postCfg.briefingMode})对应的 rules/AGENTS.md 与 SKILL.md。`);
        }
      }

      const targetVersion = String(newPluginManifest.version || this.state.remoteVersion || localInfo.version).trim();
      removeRetiredLegacyScripts(PLUGIN_ROOT, (l) => this._pushLog(l));
      this.state.progress = 92;
      this.state.stageLabel = "正在下载并校验原生组件 hachimic-native.exe…";
      await downloadNativeBinaryForUpdate(localInfo.repoUrl, targetVersion, tempDir, (l) => this._pushLog(l));

      // Stage 5: Verify syntax & manifests
      this.state.status = "verifying";
      this.state.progress = 95;
      this.state.stageLabel = "正在校验新版本文件完整性…";
      for (const rel of ["plugin.json", "mcp_config.json", "hooks.json"]) {
        const p = path.join(PLUGIN_ROOT, rel);
        if (fs.existsSync(p)) {
          JSON.parse(fs.readFileSync(p, "utf8"));
        }
      }
      const syntaxChk = spawnSync(
        process.execPath,
        ["--check", path.join(PLUGIN_ROOT, "scripts", "hachimic-mcp-server.mjs")],
        { encoding: "utf8", windowsHide: true, timeout: 15000 },
      );
      if (syntaxChk.status !== 0) {
        throw new Error(`新版本脚本语法校验失败：${(syntaxChk.stderr || "").trim()}`);
      }

      writeJsonAtomic(UPDATE_META_FILE, {
        installedVersion: targetVersion,
        installedSha: this.state.remoteSha || "",
        updatedAt: new Date().toISOString(),
        filesUpdated: copied,
        pendingRestartVerification: true,
      });

      // Stage 6: Complete — prompt user to restart Antigravity
      this.state.status = "completed";
      this.state.progress = 100;
      this.state.currentVersion = targetVersion;
      this.state.remoteVersion = targetVersion;
      this.state.localSha = this.state.remoteSha || this.state.localSha;
      this.state.hasUpdate = false;
      this.state.hasVersionUpdate = false;
      this.state.hasCommitUpdate = false;
      this.state.requiresRestart = true;
      this.state.updatedToVersion = targetVersion;
      this.state.stageLabel = "热更新完成，请重启 Antigravity 客户端生效";
      this.state.error = "";
      this._pushLog(`[完成] 已更新 ${copied} 个文件到 v${targetVersion}，请重启 Antigravity 客户端。`);
    } catch (err) {
      const msg = err?.message || String(err);
      this.state.status = "error";
      this.state.stageLabel = "热更新失败";
      this.state.error = msg;
      this._pushLog(`[错误] ${msg}`);
    } finally {
      this.state.updating = false;
      this.state.finishedAt = new Date().toISOString();
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

const pluginUpdater = new PluginUpdateManager();

// --- Automatic game mode controller (switches GPU -> cpu-06 E-cores) ---

class GameModeController {
  constructor() {
    this.child = null;
    this.rl = null;
    this.ready = false;
    this.transitioning = false;
    this.userOverrideInGame = false;
    this.autoSwitched = false;
    this.lastFailedSwitchAt = 0;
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
    if (pluginUpdater.state.updating || pluginUpdater.state.requiresRestart) {
      this.stop();
      return;
    }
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
    if (pluginUpdater.state.updating || pluginUpdater.state.requiresRestart) {
      this.stop();
      return;
    }
    if (cfg.autoGameMode === false) return;
    if (this.child) return;
    if (!fs.existsSync(NATIVE_BIN)) {
      this.state.watching = false;
      this.state.error = "未找到原生组件 bin/hachimic-native.exe";
      return;
    }
    const child = spawn(NATIVE_BIN, ["game-watcher"], {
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
    this.lastFailedSwitchAt = 0;
    this.state.error = "";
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
      if (this.lastFailedSwitchAt && Date.now() - this.lastFailedSwitchAt < 30000) return;
      const serviceSettings = readServiceSettings(cfg);
      const curProfile = serviceSettings.profile || "cuda-06";
      if (curProfile !== "cuda-06" && curProfile !== "cuda-17") return;

      this.transitioning = true;
      try {
        await this._waitDrainIfBusy();
        const latestCfg = loadPluginConfig();
        if (latestCfg.autoGameMode === false) return;
        savePluginConfig({ preGameProfile: curProfile });
        const running = await isServiceRunning(latestCfg);
        if (running) {
          const sw = await handleSwitchProfile(
            { profile: "cpu-06", warmup: latestCfg.warmupOnStart !== false },
            { fromGameMode: true },
          );
          if (sw?.isError) {
            this.state.error = sw.payload?.error || "自动切换到 cpu-06 失败";
            this.lastFailedSwitchAt = Date.now();
            this.autoSwitched = false;
            savePluginConfig({ preGameProfile: "" });
          } else {
            this.autoSwitched = true;
            this.state.error = "";
            this.lastFailedSwitchAt = 0;
          }
        } else {
          const latestSvc = readServiceSettings(latestCfg);
          latestSvc.profile = "cpu-06";
          writeJsonAtomic(getSettingsPath(latestCfg), latestSvc);
          this.autoSwitched = true;
          this.state.error = "";
          this.lastFailedSwitchAt = 0;
        }
      } catch (err) {
        this.autoSwitched = false;
        savePluginConfig({ preGameProfile: "" });
        this.lastFailedSwitchAt = Date.now();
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
      if (this.lastFailedSwitchAt && Date.now() - this.lastFailedSwitchAt < 30000) return;

      const restoreTarget =
        cfg.preGameProfile === "cuda-17" || cfg.preGameProfile === "cuda-06"
          ? cfg.preGameProfile
          : "cuda-06";
      this.transitioning = true;
      try {
        await this._waitDrainIfBusy();
        const latestCfg = loadPluginConfig();
        const running = await isServiceRunning(latestCfg);
        if (running) {
          const sw = await handleSwitchProfile(
            { profile: restoreTarget, warmup: latestCfg.warmupOnStart !== false },
            { fromGameMode: true },
          );
          if (sw?.isError) {
            this.state.error = sw.payload?.error || ("自动恢复 " + restoreTarget + " 失败");
            this.lastFailedSwitchAt = Date.now();
            this.autoSwitched = true;
            savePluginConfig({ preGameProfile: restoreTarget });
          } else {
            this.autoSwitched = false;
            savePluginConfig({ preGameProfile: "" });
            this.state.error = "";
            this.lastFailedSwitchAt = 0;
          }
        } else {
          const latestSvc = readServiceSettings(latestCfg);
          latestSvc.profile = restoreTarget;
          writeJsonAtomic(getSettingsPath(latestCfg), latestSvc);
          this.autoSwitched = false;
          savePluginConfig({ preGameProfile: "" });
          this.state.error = "";
          this.lastFailedSwitchAt = 0;
        }
      } catch (err) {
        this.autoSwitched = true;
        savePluginConfig({ preGameProfile: restoreTarget });
        this.lastFailedSwitchAt = Date.now();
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

// --- Idle GPU VRAM auto-release controller ---

class IdleVramController {
  constructor() {
    this.lastActivityAt = Date.now();
    this.unloadedByIdle = false;
    this.lastUnloadAt = null;
    this.timer = null;
    this.checking = false;
  }

  noteActivity({ clearUnloaded = true } = {}) {
    this.lastActivityAt = Date.now();
    if (clearUnloaded) {
      this.unloadedByIdle = false;
    }
  }

  noteManualStop() {
    this.unloadedByIdle = false;
  }

  getSnapshot() {
    return {
      unloadedByIdle: this.unloadedByIdle,
      lastUnloadAt: this.lastUnloadAt,
      lastActivityAt: new Date(this.lastActivityAt).toISOString(),
    };
  }

  syncConfig() {
    const cfg = loadPluginConfig();
    if (cfg.idleUnloadMinutes > 0) {
      if (!this.timer) {
        this.timer = setInterval(() => {
          void this.check();
        }, 30000);
        if (typeof this.timer.unref === "function") this.timer.unref();
      }
    } else {
      this.stop();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async check() {
    if (
      this.checking ||
      draining ||
      gameMode.transitioning ||
      pluginUpdater.state.updating ||
      modelInstaller.state.running
    ) {
      return;
    }
    const cfg = loadPluginConfig();
    if (!(cfg.idleUnloadMinutes > 0)) return;
    if (Date.now() - this.lastActivityAt < cfg.idleUnloadMinutes * 60 * 1000) return;
    if (!(await isServiceRunning(cfg))) return;
    const svc = readServiceSettings(cfg);
    if (svc.profile !== "cuda-06" && svc.profile !== "cuda-17") return;

    this.checking = true;
    try {
      await withServiceLock(async () => {
        const latestCfg = loadPluginConfig();
        if (!(latestCfg.idleUnloadMinutes > 0)) return;
        if (Date.now() - this.lastActivityAt < latestCfg.idleUnloadMinutes * 60 * 1000) return;
        if (!(await isServiceRunning(latestCfg))) return;
        const latestSvc = readServiceSettings(latestCfg);
        if (latestSvc.profile !== "cuda-06" && latestSvc.profile !== "cuda-17") return;
        await cleanupOrStopOldService(latestCfg, {
          gracefulTimeoutMs: 6000,
          killTimeoutMs: 4000,
        });
        this.unloadedByIdle = true;
        this.lastUnloadAt = new Date().toISOString();
      });
    } catch {
      // retry on next interval
    } finally {
      this.checking = false;
    }
  }
}

const idleVram = new IdleVramController();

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
        PYTORCH_CUDA_ALLOC_CONF:
          process.env.PYTORCH_CUDA_ALLOC_CONF ||
          "max_split_size_mb:128,garbage_collection_threshold:0.6",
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

    if (pluginUpdater.state.updating) {
      return {
        ok: false,
        started: false,
        reason,
        error: "插件正在热更新中，请等待完成并重启 Antigravity 后再启动服务。",
      };
    }
    if (!force && pluginUpdater.state.requiresRestart) {
      return { ok: true, started: false, skipped: true, reason: "update_pending_restart" };
    }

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
    if (paths.voiceHomeConflictsWithRoot) {
      lastAutoStart = {
        at,
        ok: false,
        started: false,
        reason,
        error:
          "数据目录（VOICE_HOME）不能与 HachiMic 程序目录相同或位于其内部，请改成独立目录（例如在原路径后加 -Data 或使用默认 %LOCALAPPDATA%\\HachiMic）。",
      };
      return lastAutoStart;
    }
    if (!launcherOk || !paths.runtimeExists) {
      lastAutoStart = {
        at,
        ok: false,
        started: false,
        reason,
        error: !launcherOk
          ? `未在目录中找到 launcher.py：${installRoot || "(空)"}`
          : "未找到 HachiMic Python 运行环境，请先在上方点击「下载模型」完成首次环境与模型安装。",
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
      if (!paths.autoStartConfigured && !idleVram.unloadedByIdle) {
        return {
          ok: true,
          skipped: true,
          reason: "HachiMic service is not running",
        };
      }
      const startRes = await ensureAutoStarted("speak_brief", { force: idleVram.unloadedByIdle });
      if (!startRes.ok) {
        return {
          ok: false,
          skipped: false,
          error: startRes.error || "Failed to auto-start HachiMic service",
        };
      }
    }
    idleVram.noteActivity({ clearUnloaded: true });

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

async function handleSpeakBrief(args, { ignorePaused = false, isAppTest = false } = {}) {
  const fullReply = isAppTest || args?.wait === true;
  if (pluginUpdater.state.updating || pluginUpdater.state.requiresRestart) {
    return {
      isError: false,
      payload: fullReply
        ? {
            ok: true,
            skipped: true,
            reason: "Plugin update in progress or pending Antigravity restart",
          }
        : { ok: true, skipped: true },
    };
  }
  const cfg = loadPluginConfig();
  if (!ignorePaused && cfg.enabled === false) {
    return {
      isError: false,
      payload: fullReply
        ? {
            ok: true,
            skipped: true,
            reason: "HachiMic plugin is paused",
          }
        : { ok: true, skipped: true },
    };
  }

  const cleanText = sanitizeText(args?.text);
  if (!cleanText) {
    return {
      isError: false,
      payload: fullReply
        ? { ok: true, skipped: true, reason: "Empty spoken text" }
        : { ok: true, skipped: true },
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
  if (!running && !paths.autoStartConfigured && !idleVram.unloadedByIdle) {
    return {
      isError: false,
      payload: fullReply
        ? {
            ok: true,
            skipped: true,
            reason: "HachiMic service is not running",
          }
        : { ok: true, skipped: true },
    };
  }
  idleVram.noteActivity({ clearUnloaded: false });

  if (wait) {
    const result = await enqueueSpeak({ text: cleanText, kind, voice });
    return {
      isError: !result.ok,
      payload: result,
    };
  }

  if (
    !isAppTest &&
    kind === "conclusion" &&
    (cfg.briefingMode === "hook_only" || cfg.speakTiming === "after_text")
  ) {
    if (!running && (paths.autoStartConfigured || idleVram.unloadedByIdle)) {
      void ensureAutoStarted("speak_defer", { force: idleVram.unloadedByIdle }).then((r) => {
        if (r?.ok && !r.skipped) idleVram.noteActivity({ clearUnloaded: true });
      });
    }
    return {
      isError: false,
      payload: { ok: true, deferred: true },
    };
  }

  void enqueueSpeak({ text: cleanText, kind, voice });
  return {
    isError: false,
    payload: { ok: true },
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
    idleVram.noteActivity({ clearUnloaded: true });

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
    pluginVersion: readLocalPluginInfo().version,
    pluginUpdate: pluginUpdater.getState(),
    gameState: gameMode.getSnapshot(),
    idleVram: idleVram.getSnapshot(),
    defaultGameProcessList: DEFAULT_GAME_PROCESS_LIST,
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
        language: { type: "string", enum: ["zh-CN", "en"] },
        briefingMode: { type: "string", enum: ["ai", "hook_only"] },
        speakTiming: { type: "string", enum: ["async", "after_text"] },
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
        voiceHome: { type: "string" },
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
  {
    name: "app_check_update",
    description: "App-only: check GitHub for a newer version or commit of agy-hachimic.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "app_apply_update",
    description: "App-only: download and hot-update agy-hachimic plugin files in place while preserving user config.",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean" },
      },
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
        serverInfo: { name: "agy-hachimic-mcp", version: readLocalPluginInfo().version },
      });
      const initCfg = loadPluginConfig();
      if (initCfg.language === "en" || initCfg.briefingMode === "hook_only") {
        syncPluginLanguageFiles(initCfg.language, initCfg.briefingMode);
      }
      // Non-blocking: only launches HachiMic if autoStartPath is explicitly configured.
      maybeAutoStart("plugin_startup");
      gameMode.syncConfig();
      idleVram.syncConfig();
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
        const languageSync =
          args.language !== undefined || args.briefingMode !== undefined
            ? syncPluginLanguageFiles(saved.language, saved.briefingMode)
            : null;
        gameMode.syncConfig();
        if (before.idleUnloadMinutes !== saved.idleUnloadMinutes) {
          idleVram.noteActivity({ clearUnloaded: false });
        }
        idleVram.syncConfig();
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
            { ...state, autoStartResult, restartedForGraphMode, languageSync },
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
            if (res.ok) idleVram.noteActivity({ clearUnloaded: true });
            actionResult = { action, ...res };
            isError = !res.ok;
          } else if (action === "stop") {
            await withServiceLock(() =>
              cleanupOrStopOldService(cfg, { gracefulTimeoutMs: 8000, killTimeoutMs: 5000 }),
            );
            idleVram.noteManualStop();
            actionResult = { action, ok: true };
          } else if (action === "warmup") {
            if (!(await isServiceRunning(cfg))) {
              throw new Error("服务未运行，请先启动服务。");
            }
            const w = await httpRequestJson("warmup", {}, { timeoutMs: 4000, cfg });
            idleVram.noteActivity({ clearUnloaded: true });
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
            voiceHome: args.voiceHome || "",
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
      } else if (name === "app_check_update") {
        const updateCheck = await pluginUpdater.check();
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            !updateCheck.ok,
            { ...state, updateCheck },
            updateCheck.ok
              ? updateCheck.hasUpdate
                ? `发现新版本 v${updateCheck.remoteVersion}`
                : `当前已是最新版本 (v${updateCheck.currentVersion})`
              : updateCheck.error,
          ),
        );
      } else if (name === "app_apply_update") {
        const updateStart = pluginUpdater.startUpdate({ force: Boolean(args?.force) });
        const state = await getAppState();
        sendResult(
          id,
          toolReply(
            !updateStart.ok,
            { ...state, updateStart },
            updateStart.ok ? "已开始热更新插件…" : updateStart.error,
          ),
        );
      } else if (name === "app_test_speak") {
        const speakRes = await handleSpeakBrief(
          { text: args.text, voice: args.voice, kind: "conclusion", wait: true },
          { ignorePaused: true, isAppTest: true },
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
