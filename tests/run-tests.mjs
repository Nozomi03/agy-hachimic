import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearSystemPythonCache, isWindowsAppsStub, resolveHelperPython } from "../scripts/python-resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "__pycache__") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function runStopHook(hookScript, stdinObj, envOverrides = {}) {
  const res = spawnSync(process.execPath, [hookScript], {
    cwd: REPO_ROOT,
    input: JSON.stringify(stdinObj) + "\n",
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, ...envOverrides },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function main() {
  // 1. Validate JSON manifests
  for (const rel of ["plugin.json", "mcp_config.json", "hooks.json"]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    const parsed = JSON.parse(raw);
    assert(parsed && typeof parsed === "object", `${rel} must be a JSON object`);
  }
  for (const rel of [
    "install.ps1",
    "INSTALL_FOR_AGENT.md",
    "README.en.md",
    "skills/hachimic-voice/SKILL.md",
    "resources/locales/AGENTS.zh-CN.md",
    "resources/locales/AGENTS.en.md",
    "resources/locales/AGENTS.eco.zh-CN.md",
    "resources/locales/AGENTS.eco.en.md",
    "resources/locales/SKILL.zh-CN.md",
    "resources/locales/SKILL.en.md",
  ]) {
    assert(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing expected file: ${rel}`);
  }
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "mcp_config.json"), "utf8"));
  assert(pluginJson.name === "agy-hachimic", "plugin.json name mismatch");
  assert(pluginJson.license === "Apache-2.0", "plugin.json license should be Apache-2.0");
  const serverKey = Object.keys(mcpConfig.mcpServers || {})[0];
  assert(serverKey, "mcp_config.json must define an MCP server");
  const expectedNamespace = `${pluginJson.name}_${serverKey}`;
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, "rules", "AGENTS.md"), "utf8");
  assert(
    agentsMd.includes(`"${expectedNamespace}"`),
    `rules/AGENTS.md must reference MCP ServerName "${expectedNamespace}"`,
  );
  for (const rel of [
    "resources/locales/AGENTS.zh-CN.md",
    "resources/locales/AGENTS.en.md",
    "resources/locales/AGENTS.eco.zh-CN.md",
    "resources/locales/AGENTS.eco.en.md",
  ]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert(
      text.includes(`"${expectedNamespace}"`),
      `${rel} must reference MCP ServerName "${expectedNamespace}"`,
    );
  }
  const slimZhText = fs.readFileSync(path.join(REPO_ROOT, "resources/locales/AGENTS.zh-CN.md"), "utf8");
  assert(slimZhText.length < 700, `AGENTS.zh-CN.md should stay slim (<700 chars), got ${slimZhText.length}`);
  const ecoZhText = fs.readFileSync(path.join(REPO_ROOT, "resources/locales/AGENTS.eco.zh-CN.md"), "utf8");
  assert(ecoZhText.includes("不要主动调用"), "AGENTS.eco.zh-CN.md must instruct not to call hachimic_speak_brief");
  for (const rel of [
    "skills/hachimic-voice/SKILL.md",
    "resources/locales/SKILL.zh-CN.md",
    "resources/locales/SKILL.en.md",
  ]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert(text.includes("name: hachimic-voice"), `${rel} must define name: hachimic-voice`);
  }
  console.log("[PASS] JSON manifests & MCP namespace valid");

  // 1b. Validate PowerShell scripts syntax on Windows
  if (process.platform === "win32") {
    const psFiles = ["install.ps1", "patches/apply-hachimic-enhancements.ps1"];
    for (const rel of psFiles) {
      const full = path.join(REPO_ROOT, rel).replace(/'/g, "''");
      const psChk = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `$e=$null;[System.Management.Automation.Language.Parser]::ParseFile('${full}',[ref]$null,[ref]$e)|Out-Null;if($e -and $e.Count -gt 0){Write-Error ($e|Out-String);exit 1}`,
        ],
        { encoding: "utf8" },
      );
      assert(psChk.status === 0, `PowerShell syntax check failed for ${rel}: ${psChk.stderr}`);
    }
    console.log(`[PASS] PowerShell syntax valid (${psFiles.length} scripts)`);
  }

  // 2. Validate JS syntax
  for (const rel of [
    "scripts/python-resolver.mjs",
    "scripts/hachimic-mcp-server.mjs",
    "scripts/hachimic-stop-hook.mjs",
  ]) {
    const full = path.join(REPO_ROOT, rel);
    const chk = spawnSync(process.execPath, ["--check", full], { encoding: "utf8" });
    assert(chk.status === 0, `node --check failed for ${rel}: ${chk.stderr}`);
  }
  console.log("[PASS] Node.js syntax valid");

  // 3. Validate Python syntax if python is available on PATH
  const pyFiles = [
    "scripts/pcm-stream-player.py",
    "scripts/game-watcher.py",
    "scripts/hachimic-hook-speak.py",
    "patches/hachimic-studio/studio/renders.py",
    "patches/hachimic-studio/studio/cuda_preview.py",
    "patches/hachimic-studio/studio/server.py",
    "patches/hachimic-studio/studio/cuda_predictor.py",
    "patches/hachimic-studio/studio/cuda_talker.py",
    "patches/hachimic-studio/studio/settings.py",
    "patches/hachimic-studio/studio/torch_engine.py",
    "patches/hachimic-studio/studio/service.py",
  ];
  for (const rel of pyFiles) {
    assert(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing expected file: ${rel}`);
  }
  const pyProbe = spawnSync("python", ["-c", "import sys; print(sys.version)"], { encoding: "utf8" });
  if (pyProbe.status === 0) {
    const chk = spawnSync(
      "python",
      [
        "-B",
        "-c",
        "import ast, pathlib, sys; [ast.parse(pathlib.Path(p).read_text('utf-8'), p) for p in sys.argv[1:]]",
        ...pyFiles.map((rel) => path.join(REPO_ROOT, rel)),
      ],
      { encoding: "utf8" },
    );
    assert(chk.status === 0, `Python syntax check failed: ${chk.stderr}`);
    console.log(`[PASS] Python syntax valid (${pyFiles.length} files)`);
  } else {
    console.log(`[SKIP] python not found on PATH; verified ${pyFiles.length} Python files exist`);
  }

  // 4. Scan for personal/hardcoded paths across the entire repo (excluding this test file)
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const forbidden = [
    new RegExp("Users[\\\\/]+" + "No" + "zomi", "i"),
    new RegExp("F:" + "\\\\+" + "HachiMic", "i"),
    new RegExp("HachiMic-main" + "\\\\+" + "studio", "i"),
    new RegExp("scratch" + "\\\\+" + "HachiMic-main", "i"),
    new RegExp("YOUR_" + "USERNAME", "i"),
    new RegExp("YOUR_" + "NAME", "i"),
  ];
  const violations = [];
  for (const file of walkFiles(REPO_ROOT)) {
    if (path.resolve(file) === selfPath) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const re of forbidden) {
      if (re.test(text)) {
        violations.push(`${path.relative(REPO_ROOT, file)} matched ${re}`);
      }
    }
  }
  assert(violations.length === 0, `Forbidden hardcoded paths found:\n${violations.join("\n")}`);
  console.log("[PASS] Zero hardcoded personal paths");

  // 5. Stop hook dry-run test matrix
  const hookScript = path.join(REPO_ROOT, "scripts", "hachimic-stop-hook.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hachimic-oss-test-"));
  try {
    const tmpDataDir = path.join(tmpDir, "data");
    const tmpVoiceHome = path.join(tmpDir, "voicehome");
    fs.mkdirSync(tmpDataDir, { recursive: true });
    fs.mkdirSync(tmpVoiceHome, { recursive: true });
    fs.writeFileSync(path.join(tmpVoiceHome, "control"), "0".repeat(64), "utf8");
    fs.writeFileSync(
      path.join(tmpDataDir, "config.json"),
      JSON.stringify({
        enabled: true,
        voiceHome: tmpVoiceHome,
        voicePort: 8794,
        defaultVoice: "kimi",
        streamingPlayback: true,
      }),
      "utf8",
    );
    const baseEnv = { PLUGIN_DATA: tmpDataDir, HACHIMIC_HOOK_DRY_RUN: "1" };

    // 5a. Anti-double-speak
    const t1 = path.join(tmpDir, "t1.jsonl");
    fs.writeFileSync(
      t1,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hi" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "call_mcp_tool", args: { ToolName: '"hachimic_speak_brief"' } }],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "已播报。" }),
      ].join("\n") + "\n",
    );
    const r1 = runStopHook(hookScript, { conversationId: "c1", transcriptPath: t1, terminationReason: "NO_TOOL_CALL" }, baseEnv);
    assert(r1.status === 0 && r1.stdout.trim() === "{}" && r1.stderr.includes("already spoke"), `5a failed: ${JSON.stringify(r1)}`);

    // 5b. Subagent skip
    const t2 = path.join(tmpDir, "t2.jsonl");
    fs.writeFileSync(
      t2,
      [
        JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "task" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "done" }),
      ].join("\n") + "\n",
    );
    const r2 = runStopHook(hookScript, { conversationId: "c2", transcriptPath: t2, terminationReason: "NO_TOOL_CALL" }, baseEnv);
    assert(r2.status === 0 && r2.stdout.trim() === "{}" && r2.stderr.includes("skip: subagent"), `5b failed: ${JSON.stringify(r2)}`);

    // 5c. Fallback speak + Markdown sanitization + duplicate guard
    const t3 = path.join(tmpDir, "t3.jsonl");
    fs.writeFileSync(
      t3,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "explain" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "### 结论\n\nHTTP **200** 表示成功，见 [文档](https://example.com)。\n```js\n1+1\n```",
        }),
      ].join("\n") + "\n",
    );
    const r3 = runStopHook(hookScript, { conversationId: "c3", transcriptPath: t3, terminationReason: "NO_TOOL_CALL" }, baseEnv);
    assert(
      r3.status === 0 &&
        r3.stdout.trim() === "{}" &&
        r3.stderr.includes("dry-run: would speak") &&
        !r3.stderr.includes("https://") &&
        !r3.stderr.includes("```"),
      `5c failed: ${JSON.stringify(r3)}`,
    );
    const r3Dup = runStopHook(hookScript, { conversationId: "c3", transcriptPath: t3, terminationReason: "NO_TOOL_CALL" }, baseEnv);
    assert(r3Dup.status === 0 && r3Dup.stderr.includes("duplicate step"), `5c-dup failed: ${JSON.stringify(r3Dup)}`);

    // 5d. ask_question boundary: spoke before, forgot after -> triggers fallback
    const t4 = path.join(tmpDir, "t4.jsonl");
    fs.writeFileSync(
      t4,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "archive" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "call_mcp_tool", args: { ToolName: '"hachimic_speak_brief"' } },
            { name: "ask_question", args: { questions: "[]" } },
          ],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", content: "selected" }),
        JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "归档已完成。" }),
      ].join("\n") + "\n",
    );
    const r4 = runStopHook(hookScript, { conversationId: "c4", transcriptPath: t4, terminationReason: "NO_TOOL_CALL" }, baseEnv);
    assert(r4.status === 0 && r4.stderr.includes("dry-run: would speak") && r4.stderr.includes("归档已完成"), `5d failed: ${JSON.stringify(r4)}`);

    // 5e. ask_question boundary: spoke before AND after -> skips
    const t5 = path.join(tmpDir, "t5.jsonl");
    fs.writeFileSync(
      t5,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "archive" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "call_mcp_tool", args: { ToolName: '"hachimic_speak_brief"' } },
            { name: "ask_question", args: { questions: "[]" } },
          ],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", content: "selected" }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "call_mcp_tool", args: { ToolName: '"hachimic_speak_brief"' } }],
        }),
        JSON.stringify({ step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", content: "归档已完成。" }),
      ].join("\n") + "\n",
    );
    const r5 = runStopHook(hookScript, { conversationId: "c5", transcriptPath: t5, terminationReason: "NO_TOOL_CALL" }, baseEnv);
    assert(r5.status === 0 && r5.stderr.includes("already spoke"), `5e failed: ${JSON.stringify(r5)}`);

    // 5f. after_text mode: deferred conclusion speaks AI's brief text instead of markdown excerpt
    const afterDataDir = path.join(tmpDir, "data-after");
    fs.mkdirSync(afterDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(afterDataDir, "config.json"),
      JSON.stringify({
        enabled: true,
        briefingMode: "ai",
        speakTiming: "after_text",
        voiceHome: tmpVoiceHome,
        voicePort: 8794,
        defaultVoice: "kimi",
        streamingPlayback: true,
      }),
      "utf8",
    );
    const afterEnv = { PLUGIN_DATA: afterDataDir, HACHIMIC_HOOK_DRY_RUN: "1" };
    const t6 = path.join(tmpDir, "t6.jsonl");
    fs.writeFileSync(
      t6,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "status" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ToolName: '"hachimic_speak_brief"',
                Arguments: JSON.stringify({ text: "全部检查通过可以发布了", kind: "conclusion", wait: false }),
              },
            },
          ],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "这里是一长段 Markdown 正文结果。" }),
      ].join("\n") + "\n",
    );
    const r6 = runStopHook(hookScript, { conversationId: "c6", transcriptPath: t6, terminationReason: "NO_TOOL_CALL" }, afterEnv);
    assert(
      r6.status === 0 &&
        r6.stderr.includes("using deferred AI brief") &&
        r6.stderr.includes("全部检查通过可以发布了"),
      `5f failed: ${JSON.stringify(r6)}`,
    );

    // 5g. after_text mode: question call still skips to prevent double-speak
    const t7 = path.join(tmpDir, "t7.jsonl");
    fs.writeFileSync(
      t7,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "confirm" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ToolName: '"hachimic_speak_brief"',
                Arguments: JSON.stringify({ text: "请确认是否继续", kind: "question", wait: false }),
              },
            },
          ],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "请问是否继续执行？" }),
      ].join("\n") + "\n",
    );
    const r7 = runStopHook(hookScript, { conversationId: "c7", transcriptPath: t7, terminationReason: "NO_TOOL_CALL" }, afterEnv);
    assert(r7.status === 0 && r7.stderr.includes("already spoke"), `5g failed: ${JSON.stringify(r7)}`);

    // 5h. hook_only eco mode: speaks extracted brief with zero tool calls
    const ecoDataDir = path.join(tmpDir, "data-eco");
    fs.mkdirSync(ecoDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(ecoDataDir, "config.json"),
      JSON.stringify({
        enabled: true,
        briefingMode: "hook_only",
        speakTiming: "async",
        voiceHome: tmpVoiceHome,
        voicePort: 8794,
        defaultVoice: "kimi",
        streamingPlayback: true,
      }),
      "utf8",
    );
    const ecoEnv = { PLUGIN_DATA: ecoDataDir, HACHIMIC_HOOK_DRY_RUN: "1" };
    const t8 = path.join(tmpDir, "t8.jsonl");
    fs.writeFileSync(
      t8,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "summary" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "省流模式测试已完成。" }),
      ].join("\n") + "\n",
    );
    const r8 = runStopHook(hookScript, { conversationId: "c8", transcriptPath: t8, terminationReason: "NO_TOOL_CALL" }, ecoEnv);
    assert(
      r8.status === 0 && r8.stderr.includes("dry-run: would speak") && r8.stderr.includes("省流模式测试已完成"),
      `5h failed: ${JSON.stringify(r8)}`,
    );

    console.log("[PASS] Stop hook test matrix (8/8 scenarios)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Multi-tier Python helper resolver tests
  const pyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "hachimic-pyres-test-"));
  const prevOverride = process.env.HACHIMIC_HELPER_PYTHON;
  const prevDisableSys = process.env.HACHIMIC_DISABLE_SYSTEM_PYTHON;
  try {
    const binDirName = process.platform === "win32" ? "Scripts" : "bin";
    const exeName = process.platform === "win32" ? "pythonw.exe" : "python3";
    const vh = path.join(pyTmp, "vh");
    const cliExe = path.join(vh, "tools", "cli", binDirName, exeName);
    const cu128Exe = path.join(vh, "runtimes", "cu128", binDirName, exeName);
    const cpuExe = path.join(vh, "runtimes", "cpu", binDirName, exeName);
    const dummyEnvExe = path.join(pyTmp, "custom-python.exe");
    fs.writeFileSync(dummyEnvExe, "mock", "utf8");

    // WindowsApps stub detection
    assert(
      isWindowsAppsStub("C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe") === true,
      "Expected Microsoft\\WindowsApps path to be flagged as stub",
    );
    assert(isWindowsAppsStub(dummyEnvExe) === false, "Expected normal path not to be flagged as stub");

    // No runtimes + disabled system probe => none
    delete process.env.HACHIMIC_HELPER_PYTHON;
    process.env.HACHIMIC_DISABLE_SYSTEM_PYTHON = "1";
    clearSystemPythonCache();
    let res = resolveHelperPython({ voiceHome: vh });
    assert(res.executable === "" && res.source === "none", `Expected none, got ${JSON.stringify(res)}`);

    // WindowsApps env override must be ignored
    process.env.HACHIMIC_HELPER_PYTHON = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
    res = resolveHelperPython({ voiceHome: vh });
    assert(res.executable === "" && res.source === "none", `Expected stub override ignored, got ${JSON.stringify(res)}`);

    // Valid env override => env
    process.env.HACHIMIC_HELPER_PYTHON = dummyEnvExe;
    res = resolveHelperPython({ voiceHome: vh });
    assert(res.executable === dummyEnvExe && res.source === "env", `Expected env override, got ${JSON.stringify(res)}`);

    // Tier 2b: cpu runtime beats env override
    fs.mkdirSync(path.dirname(cpuExe), { recursive: true });
    fs.writeFileSync(cpuExe, "mock", "utf8");
    res = resolveHelperPython({ voiceHome: vh });
    assert(res.executable === cpuExe && res.source === "hachimic-cpu", `Expected hachimic-cpu, got ${JSON.stringify(res)}`);

    // Tier 2a: cu128 beats cpu
    fs.mkdirSync(path.dirname(cu128Exe), { recursive: true });
    fs.writeFileSync(cu128Exe, "mock", "utf8");
    res = resolveHelperPython({ voiceHome: vh });
    assert(res.executable === cu128Exe && res.source === "hachimic-cu128", `Expected hachimic-cu128, got ${JSON.stringify(res)}`);

    // Tier 1: cli beats cu128
    fs.mkdirSync(path.dirname(cliExe), { recursive: true });
    fs.writeFileSync(cliExe, "mock", "utf8");
    res = resolveHelperPython({ voiceHome: vh });
    assert(res.executable === cliExe && res.source === "hachimic-cli", `Expected hachimic-cli, got ${JSON.stringify(res)}`);

    console.log("[PASS] Multi-tier Python helper resolver (6/6 assertions)");
  } finally {
    if (prevOverride === undefined) delete process.env.HACHIMIC_HELPER_PYTHON;
    else process.env.HACHIMIC_HELPER_PYTHON = prevOverride;
    if (prevDisableSys === undefined) delete process.env.HACHIMIC_DISABLE_SYSTEM_PYTHON;
    else process.env.HACHIMIC_DISABLE_SYSTEM_PYTHON = prevDisableSys;
    clearSystemPythonCache();
    fs.rmSync(pyTmp, { recursive: true, force: true });
  }

  console.log("\nALL OPEN-SOURCE CHECKS PASSED.");
}

main();
