import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHelperPython } from "./python-resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SPEAK_SCRIPT = path.join(__dirname, "hachimic-hook-speak.py");
const DRY_RUN = process.env.HACHIMIC_HOOK_DRY_RUN === "1";
const DEBUG = process.env.HACHIMIC_HOOK_DEBUG === "1" || DRY_RUN;
const MAX_BRIEF_CHARS = 42;
const STDIN_TIMEOUT_MS = 1500;

function debugLog(msg) {
  if (DEBUG) {
    process.stderr.write(`[hachimic-stop-hook] ${msg}\n`);
  }
}

function getDataDir() {
  const envDir = (process.env.PLUGIN_DATA || "").trim();
  if (envDir && !envDir.includes("${PLUGIN_DATA}")) {
    return envDir;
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

function loadConfig(dataDir) {
  const defaults = {
    enabled: true,
    briefingMode: "ai",
    speakTiming: "async",
    voiceHome: resolveDefaultVoiceHome(),
    voicePort: parsePort(process.env.VOICE_PORT, 8794),
    defaultVoice: isValidVoiceId(process.env.HACHIMIC_DEFAULT_VOICE)
      ? process.env.HACHIMIC_DEFAULT_VOICE
      : "kimi",
    streamingPlayback: true,
  };
  const cfgPath = path.join(dataDir, "config.json");
  try {
    if (!fs.existsSync(cfgPath)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
      briefingMode: parsed.briefingMode === "hook_only" ? "hook_only" : "ai",
      speakTiming: parsed.speakTiming === "after_text" ? "after_text" : "async",
      voiceHome:
        typeof parsed.voiceHome === "string" && parsed.voiceHome.trim()
          ? parsed.voiceHome.trim()
          : defaults.voiceHome,
      voicePort: parsePort(parsed.voicePort, defaults.voicePort),
      defaultVoice: isValidVoiceId(parsed.defaultVoice)
        ? parsed.defaultVoice
        : defaults.defaultVoice,
      streamingPlayback:
        typeof parsed.streamingPlayback === "boolean"
          ? parsed.streamingPlayback
          : defaults.streamingPlayback,
    };
  } catch {
    return defaults;
  }
}

function readState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(statePath, state) {
  try {
    const dir = path.dirname(statePath);
    fs.mkdirSync(dir, { recursive: true });
    // Keep only the most recent 100 conversations.
    const entries = Object.entries(state);
    const trimmed =
      entries.length > 100 ? Object.fromEntries(entries.slice(entries.length - 100)) : state;
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed) + "\n", "utf8");
    fs.renameSync(tmp, statePath);
  } catch {
    // ignore state persistence errors
  }
}

function readStdinWithTimeout(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const chunks = [];
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(Buffer.concat(chunks).toString("utf8")), timeoutMs);
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => finish(""));
  });
}

function parseTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const steps = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") steps.push(obj);
    } catch {
      // skip malformed line
    }
  }
  return steps;
}

function parseMaybeJson(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function unquoteJsonScalar(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : "";
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractSpeakBriefCall(step) {
  if (!step || step.type !== "PLANNER_RESPONSE") return null;
  const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    const name = String(call.name || "");
    let rawArgs = null;
    if (name.includes("hachimic_speak_brief")) {
      rawArgs = parseMaybeJson(call.args) || parseMaybeJson(call.arguments) || {};
    } else if (name === "call_mcp_tool") {
      const toolName = unquoteJsonScalar(String(call.args?.ToolName ?? call.args?.toolName ?? ""));
      if (!toolName.includes("hachimic_speak_brief")) continue;
      rawArgs = parseMaybeJson(call.args?.Arguments ?? call.args?.arguments) || {};
    } else {
      continue;
    }
    const text = typeof rawArgs.text === "string" ? rawArgs.text.replace(/\s+/g, " ").trim() : "";
    const kind = rawArgs.kind === "question" ? "question" : "conclusion";
    const voice = isValidVoiceId(rawArgs.voice) ? rawArgs.voice : "";
    return { called: true, text, kind, voice };
  }
  return null;
}

function stepCalledAskQuestion(step) {
  if (!step || step.type !== "PLANNER_RESPONSE") return false;
  const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    if (String(call.name || "") === "ask_question") return true;
  }
  return false;
}

function extractSpokenBrief(markdown) {
  if (typeof markdown !== "string") return "";
  let s = markdown;
  // Remove fenced code blocks.
  s = s.replace(/```[\s\S]*?```/g, " ");
  // Convert Markdown links [label](url) -> label.
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/\/|sidecar:\/\/|conversation:\/\/)[^)]+\)/g, "$1");
  // Remove bare URLs.
  s = s.replace(/(?:https?:\/\/|file:\/\/\/|sidecar:\/\/|conversation:\/\/)\S+/g, " ");
  // Remove inline code backticks (keep inner plain text or drop path-like code).
  s = s.replace(/`([^`]*)`/g, (_, inner) => {
    if (/[\\/:]/.test(inner) || inner.length > 24) return " ";
    return inner;
  });
  // Remove Markdown horizontal rules & table separators.
  s = s.replace(/^\s*[-*_]{3,}\s*$/gm, " ");
  s = s.replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, " ");
  // Remove headings, bullets, blockquote markers, pipes, emphasis chars.
  s = s.replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, "");
  s = s.replace(/[*_~|#>]+/g, " ");
  // Collapse whitespace within lines while preserving newlines for sentence splitting.
  s = s.replace(/[ \t\r]+/g, " ").trim();

  const rawParts = s.split(/[。！？!?；;\n]+/);
  const sentences = rawParts
    .map((p) => p.replace(/^[\s:：,，、.。]+|[\s:：,，、]+$/g, "").trim())
    .filter((p) => Array.from(p).length >= 2 && /[\u4e00-\u9fa5a-zA-Z0-9]/.test(p));

  if (sentences.length === 0) return "";
  let brief = sentences[0];
  const cjkCount = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  const latinCount = (s.match(/[a-zA-Z]/g) || []).length;
  const isEnglish = latinCount > cjkCount;
  const maxChars = isEnglish ? 140 : MAX_BRIEF_CHARS;
  const joiner = isEnglish ? ", " : "，";
  const period = isEnglish ? "." : "。";
  if (Array.from(brief).length < (isEnglish ? 28 : 14) && sentences.length >= 2) {
    brief = `${brief}${joiner}${sentences[1]}`;
  }
  const chars = Array.from(brief);
  if (chars.length > maxChars) {
    brief = chars.slice(0, maxChars).join("").replace(/[，,、\s]+$/g, "") + period;
  } else if (!/[。！？!?.]$/.test(brief)) {
    brief += period;
  }
  return Array.from(brief).length >= 2 ? brief : "";
}

function finish() {
  process.stdout.write("{}\n");
}

async function main() {
  const rawInput = await readStdinWithTimeout(STDIN_TIMEOUT_MS);
  if (!rawInput.trim()) {
    debugLog("skip: empty stdin");
    return finish();
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    debugLog("skip: invalid stdin JSON");
    return finish();
  }

  const reason = payload.terminationReason;
  if (reason && reason !== "NO_TOOL_CALL") {
    debugLog(`skip: terminationReason=${reason}`);
    return finish();
  }

  const dataDir = getDataDir();
  const cfg = loadConfig(dataDir);
  if (cfg.enabled === false) {
    debugLog("skip: plugin disabled in config.json");
    return finish();
  }

  const controlPath = path.join(cfg.voiceHome, "control");
  if (!fs.existsSync(controlPath)) {
    debugLog("skip: HachiMic control file missing");
    return finish();
  }

  const transcriptPath = payload.transcriptPath;
  const steps = parseTranscript(transcriptPath);
  if (steps.length === 0) {
    debugLog("skip: empty or missing transcript");
    return finish();
  }

  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    const st = steps[i];
    if (st.type === "USER_INPUT" || st.source === "USER_EXPLICIT") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) {
    debugLog("skip: subagent");
    return finish();
  }

  let segmentStartIdx = lastUserIdx;
  for (let i = lastUserIdx + 1; i < steps.length; i++) {
    if (stepCalledAskQuestion(steps[i])) {
      segmentStartIdx = i;
    }
  }

  const deferConclusion = cfg.briefingMode === "hook_only" || cfg.speakTiming === "after_text";
  let deferredSpeak = null;
  let lastReply = null;
  for (let i = segmentStartIdx + 1; i < steps.length; i++) {
    const st = steps[i];
    const speakCall = extractSpeakBriefCall(st);
    if (speakCall) {
      if (!deferConclusion || speakCall.kind === "question") {
        debugLog("skip: already spoke via hachimic_speak_brief");
        return finish();
      }
      deferredSpeak = speakCall;
    }
    if (st.type === "PLANNER_RESPONSE" && typeof st.content === "string" && st.content.trim()) {
      lastReply = st;
    }
  }

  if (!lastReply) {
    debugLog("skip: no assistant text reply after last user input");
    return finish();
  }

  const convId = String(payload.conversationId || transcriptPath || "unknown");
  const stepKey = String(lastReply.step_index ?? lastReply.created_at ?? lastReply.content.length);
  const statePath = path.join(dataDir, "stop-hook-state.json");
  const state = readState(statePath);
  if (state[convId] === stepKey) {
    debugLog(`skip: duplicate step ${convId}:${stepKey}`);
    return finish();
  }

  let brief = "";
  let voice = cfg.defaultVoice;
  if (deferredSpeak && deferredSpeak.text) {
    brief = deferredSpeak.text;
    voice = deferredSpeak.voice || cfg.defaultVoice;
    debugLog(`using deferred AI brief: voice=${voice} text=${brief}`);
  } else {
    brief = extractSpokenBrief(lastReply.content);
  }
  if (!brief) {
    debugLog("skip: extracted brief too short");
    return finish();
  }

  state[convId] = stepKey;
  writeState(statePath, state);

  if (DRY_RUN) {
    debugLog(`dry-run: would speak voice=${voice} text=${brief}`);
    return finish();
  }

  const { executable: pythonExe } = resolveHelperPython(cfg);
  if (!pythonExe || !fs.existsSync(pythonExe) || !fs.existsSync(HOOK_SPEAK_SCRIPT)) {
    debugLog("skip: no usable Python 3 runtime or hook speak script missing");
    return finish();
  }

  const speakPayload = {
    text: brief,
    voice,
    voiceHome: cfg.voiceHome,
    voicePort: cfg.voicePort,
    streamingPlayback: cfg.streamingPlayback,
  };
  if (process.env.HACHIMIC_HOOK_DEBUG_LOG) {
    speakPayload.debugLog = process.env.HACHIMIC_HOOK_DEBUG_LOG;
  }
  const payloadB64 = Buffer.from(JSON.stringify(speakPayload), "utf8").toString("base64");

  const child = spawn(
    pythonExe,
    ["-I", "-B", "-X", "utf8", HOOK_SPEAK_SCRIPT],
    {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...process.env,
        HACHIMIC_HOOK_PAYLOAD_B64: payloadB64,
      },
    },
  );
  child.unref();
  debugLog(`spawned: pid=${child.pid} text=${brief}`);
  return finish();
}

main().catch((err) => {
  debugLog(`error: ${err?.message || err}`);
  finish();
});
