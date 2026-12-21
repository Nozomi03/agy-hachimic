import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function preferPythonw(scriptsDir) {
  if (process.platform === "win32") {
    const pyw = path.join(scriptsDir, "pythonw.exe");
    if (fs.existsSync(pyw)) return pyw;
    return path.join(scriptsDir, "python.exe");
  }
  const py3 = path.join(scriptsDir, "python3");
  if (fs.existsSync(py3)) return py3;
  return path.join(scriptsDir, "python");
}

export function isWindowsAppsStub(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const norm = filePath.replace(/\//g, "\\").toLowerCase();
  return norm.includes("\\microsoft\\windowsapps\\");
}

function isRunnablePython3(exePath) {
  if (!exePath || isWindowsAppsStub(exePath)) return false;
  try {
    if (!fs.existsSync(exePath) || !fs.statSync(exePath).isFile()) return false;
  } catch {
    return false;
  }
  const res = spawnSync(
    exePath,
    ["-c", "import sys; sys.exit(0 if sys.version_info[0] == 3 else 2)"],
    {
      windowsHide: true,
      stdio: "ignore",
      timeout: 3000,
    },
  );
  return res.status === 0;
}

let _sysCache = null;

export function clearSystemPythonCache() {
  _sysCache = null;
}

function getCacheKey() {
  return `${process.env.PATH || ""}|${process.env.LOCALAPPDATA || ""}`;
}

function pickSiblingGuiOrExe(exePath) {
  if (process.platform === "win32" && exePath) {
    const lower = path.basename(exePath).toLowerCase();
    if (lower === "python.exe") {
      const siblingPyw = path.join(path.dirname(exePath), "pythonw.exe");
      if (isRunnablePython3(siblingPyw)) {
        return { executable: siblingPyw, isGui: true };
      }
    }
  }
  return {
    executable: exePath,
    isGui: process.platform === "win32" && path.basename(exePath).toLowerCase() === "pythonw.exe",
  };
}

function probeSystemPython3() {
  const key = getCacheKey();
  if (_sysCache && _sysCache.key === key) {
    if (!_sysCache.result.executable || fs.existsSync(_sysCache.result.executable)) {
      return _sysCache.result;
    }
  }

  let found = { executable: "", source: "none" };
  const pathEnv = process.env.PATH || "";
  const pathDirs = pathEnv
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  if (process.platform === "win32") {
    // 1. Scan PATH (preferring pythonw.exe, skipping Microsoft Store WindowsApps stubs)
    for (const dir of pathDirs) {
      if (isWindowsAppsStub(dir + path.sep)) continue;
      const pyw = path.join(dir, "pythonw.exe");
      if (isRunnablePython3(pyw)) {
        found = { executable: pyw, source: "system-pythonw" };
        break;
      }
      const py = path.join(dir, "python.exe");
      if (isRunnablePython3(py)) {
        const picked = pickSiblingGuiOrExe(py);
        found = { executable: picked.executable, source: picked.isGui ? "system-pythonw" : "system-python" };
        break;
      }
    }

    // 2. Check Windows Python Launcher (py.exe -3)
    if (!found.executable) {
      const pyLaunchers = [
        path.join(process.env.SystemRoot || "C:\\Windows", "py.exe"),
        ...pathDirs
          .filter((dir) => !isWindowsAppsStub(dir + path.sep))
          .map((dir) => path.join(dir, "py.exe")),
      ];
      for (const launcher of pyLaunchers) {
        if (!fs.existsSync(launcher)) continue;
        const res = spawnSync(launcher, ["-3", "-c", "import sys; print(sys.executable)"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 3000,
        });
        if (res.status === 0) {
          const exe = (res.stdout || "").trim().split(/[\r\n]+/).pop() || "";
          if (exe && !isWindowsAppsStub(exe) && fs.existsSync(exe)) {
            const picked = pickSiblingGuiOrExe(exe);
            found = { executable: picked.executable, source: "system-py" };
            break;
          }
        }
      }
    }

    // 3. Scan per-user %LOCALAPPDATA%\Programs\Python\Python3*
    if (!found.executable) {
      const localApp = (process.env.LOCALAPPDATA || "").trim() || path.join(os.homedir(), "AppData", "Local");
      const baseDir = path.join(localApp, "Programs", "Python");
      if (fs.existsSync(baseDir)) {
        let entries = [];
        try {
          entries = fs
            .readdirSync(baseDir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && /^Python3\d+$/i.test(e.name))
            .map((e) => e.name)
            .sort((a, b) => {
              const na = Number.parseInt(a.replace(/\D+/g, ""), 10) || 0;
              const nb = Number.parseInt(b.replace(/\D+/g, ""), 10) || 0;
              return nb - na;
            });
        } catch {
          entries = [];
        }
        for (const name of entries) {
          const dir = path.join(baseDir, name);
          const pyw = path.join(dir, "pythonw.exe");
          if (isRunnablePython3(pyw)) {
            found = { executable: pyw, source: "system-local" };
            break;
          }
          const py = path.join(dir, "python.exe");
          if (isRunnablePython3(py)) {
            found = { executable: py, source: "system-local" };
            break;
          }
        }
      }
    }
  } else {
    // POSIX: scan PATH for python3
    for (const dir of pathDirs) {
      const py3 = path.join(dir, "python3");
      if (isRunnablePython3(py3)) {
        found = { executable: py3, source: "system-python" };
        break;
      }
    }
  }

  _sysCache = { key, result: found };
  return found;
}

export function resolveHelperPython(cfg, { skipSystemProbe = false } = {}) {
  const voiceHome = cfg && typeof cfg.voiceHome === "string" ? cfg.voiceHome.trim() : "";
  const binDirName = process.platform === "win32" ? "Scripts" : "bin";

  if (voiceHome) {
    const cliExe = preferPythonw(path.join(voiceHome, "tools", "cli", binDirName));
    if (fs.existsSync(cliExe)) {
      return { executable: cliExe, source: "hachimic-cli" };
    }
    const cu128Exe = preferPythonw(path.join(voiceHome, "runtimes", "cu128", binDirName));
    if (fs.existsSync(cu128Exe)) {
      return { executable: cu128Exe, source: "hachimic-cu128" };
    }
    const cpuExe = preferPythonw(path.join(voiceHome, "runtimes", "cpu", binDirName));
    if (fs.existsSync(cpuExe)) {
      return { executable: cpuExe, source: "hachimic-cpu" };
    }
  }

  const envOverride = (process.env.HACHIMIC_HELPER_PYTHON || "").trim();
  if (envOverride && !isWindowsAppsStub(envOverride) && fs.existsSync(envOverride)) {
    return { executable: envOverride, source: "env" };
  }

  if (skipSystemProbe || process.env.HACHIMIC_DISABLE_SYSTEM_PYTHON === "1") {
    return { executable: "", source: "none" };
  }

  return probeSystemPython3();
}
