param(
    [string]$RepoUrl = "https://github.com/Nozomi03/agy-hachimic",
    [string]$Branch = "main",
    [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-hachimic"),
    [string]$HachiMicRoot = "",
    [switch]$ApplyPatch,
    [switch]$SkipTests,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

function Test-NodeVersion {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        throw "Node.js >= 18 is required but 'node' was not found on PATH. Install Node.js LTS from https://nodejs.org/ and retry."
    }
    $raw = (& node -v 2>$null).Trim()
    if ($raw -match '^v?(\d+)\.') {
        $major = [int]$Matches[1]
        if ($major -lt 18) {
            throw "Node.js >= 18 is required, found $raw."
        }
        Write-Host "[OK] Node.js $raw"
    } else {
        Write-Warning "Could not parse Node.js version string '$raw'; continuing anyway."
    }
}

function Copy-CleanPluginTree {
    param(
        [Parameter(Mandatory = $true)][string]$SourceDir,
        [Parameter(Mandatory = $true)][string]$DestDir
    )

    New-Item -ItemType Directory -Force -Path $DestDir | Out-Null

    $rootFiles = @(
        "plugin.json",
        "mcp_config.json",
        "hooks.json",
        "LICENSE",
        "NOTICE",
        "README.md",
        "CHANGELOG.md",
        "INSTALL_FOR_AGENT.md",
        "install.ps1",
        ".gitignore"
    )
    foreach ($file in $rootFiles) {
        $src = Join-Path $SourceDir $file
        if (Test-Path -LiteralPath $src -PathType Leaf) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $DestDir $file) -Force
        }
    }

    $dirs = @("assets", "rules", "resources", "scripts", "patches", "tests")
    $excludedDirNames = @(".git", ".data", "__pycache__", "node_modules")
    $excludedFileExts = @(".pyc", ".pyo", ".tmp", ".log")

    foreach ($dir in $dirs) {
        $srcRoot = Join-Path $SourceDir $dir
        if (-not (Test-Path -LiteralPath $srcRoot -PathType Container)) {
            continue
        }
        $dstRoot = Join-Path $DestDir $dir
        New-Item -ItemType Directory -Force -Path $dstRoot | Out-Null

        Get-ChildItem -LiteralPath $srcRoot -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
            $segments = $rel -split '[\\/]'
            foreach ($seg in $segments) {
                if ($excludedDirNames -contains $seg) {
                    return
                }
            }
            if ($excludedFileExts -contains $_.Extension.ToLowerInvariant()) {
                return
            }
            $dstFile = Join-Path $dstRoot $rel
            $dstParent = Split-Path -Path $dstFile -Parent
            if (-not (Test-Path -LiteralPath $dstParent)) {
                New-Item -ItemType Directory -Force -Path $dstParent | Out-Null
            }
            Copy-Item -LiteralPath $_.FullName -Destination $dstFile -Force
        }
    }
}

# Handle uninstall cleanly without touching HachiMic models or data.
if ($Uninstall) {
    if (Test-Path -LiteralPath $TargetDir) {
        Remove-Item -LiteralPath $TargetDir -Recurse -Force
        Write-Host "[OK] Removed plugin directory: $TargetDir"
        Write-Host "Your HachiMic models, voices, and data directory were NOT touched."
    } else {
        Write-Host "[INFO] Plugin directory not found (nothing to remove): $TargetDir"
    }
    return
}

Test-NodeVersion

$localSource = $false
$sourceDir = ""
$tempDir = ""

try {
    if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot "plugin.json") -PathType Leaf)) {
        $localSource = $true
        $sourceDir = $PSScriptRoot
        Write-Host "[INFO] Installing from local checkout: $sourceDir"
    } else {
        $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-hachimic-install-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force -Path $tempDir | Out-Null

        $gitCmd = Get-Command git -ErrorAction SilentlyContinue
        $cloneTarget = Join-Path $tempDir "repo"
        if ($gitCmd) {
            Write-Host "[INFO] Cloning $RepoUrl (branch: $Branch)..."
            & git clone --depth 1 --branch $Branch "$RepoUrl.git" $cloneTarget
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "git clone failed; falling back to zip archive download."
            } elseif (Test-Path -LiteralPath (Join-Path $cloneTarget "plugin.json") -PathType Leaf) {
                $sourceDir = $cloneTarget
            }
        }

        if (-not $sourceDir) {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            $cleanUrl = $RepoUrl.TrimEnd('/')
            if ($cleanUrl.EndsWith(".git")) {
                $cleanUrl = $cleanUrl.Substring(0, $cleanUrl.Length - 4)
            }
            $zipUrl = "$cleanUrl/archive/refs/heads/$Branch.zip"
            $zipPath = Join-Path $tempDir "source.zip"
            $extractDir = Join-Path $tempDir "extract"
            Write-Host "[INFO] Downloading archive from $zipUrl..."
            Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing
            Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
            $inner = Get-ChildItem -LiteralPath $extractDir -Directory | Select-Object -First 1
            if (-not $inner -or -not (Test-Path -LiteralPath (Join-Path $inner.FullName "plugin.json") -PathType Leaf)) {
                throw "Downloaded archive does not contain plugin.json."
            }
            $sourceDir = $inner.FullName
        }
    }

    if (-not $sourceDir -or -not (Test-Path -LiteralPath (Join-Path $sourceDir "plugin.json") -PathType Leaf)) {
        throw "Could not locate valid agy-hachimic source directory."
    }

    if (Test-Path -LiteralPath (Join-Path $TargetDir ".data")) {
        Write-Host "[INFO] Existing plugin configuration (.data) will be preserved."
    }
    Copy-CleanPluginTree -SourceDir $sourceDir -DestDir $TargetDir
    Write-Host "[OK] Installed agy-hachimic to: $TargetDir"

    if ($ApplyPatch) {
        if (-not $HachiMicRoot) {
            throw "-ApplyPatch requires -HachiMicRoot <path-to-HachiMic>."
        }
        $patchScript = Join-Path $TargetDir "patches\apply-hachimic-enhancements.ps1"
        if (-not (Test-Path -LiteralPath $patchScript -PathType Leaf)) {
            throw "Patch script not found: $patchScript"
        }
        Write-Host "[INFO] Applying optional HachiMic backend enhancement patch..."
        & $patchScript -HachiMicRoot $HachiMicRoot
        if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
            throw "Backend enhancement patch failed with exit code $LASTEXITCODE."
        }
    }

    if (-not $SkipTests) {
        $testScript = Join-Path $TargetDir "tests\run-tests.mjs"
        if (Test-Path -LiteralPath $testScript -PathType Leaf) {
            Write-Host "[INFO] Running self-test suite..."
            & node $testScript
            if ($LASTEXITCODE -ne 0) {
                throw "Self-test failed with exit code $LASTEXITCODE."
            }
        }
    }

    Write-Host ""
    Write-Host "Installation complete!"
    Write-Host "Next steps:"
    Write-Host "  1. Reload plugins or restart Antigravity."
    Write-Host "  2. Click 'HachiMic' in the left sidebar to open the graphical settings panel."
    Write-Host "  3. Fill in HachiMic install path (optional silent auto-start) and VOICE_HOME if customized."
    Write-Host "  4. Download Qwen3-TTS-12Hz-0.6B-Base / Qwen3-TTS-12Hz-1.7B-Base right inside the settings panel using the 'Download Model' button."
    if (-not $ApplyPatch) {
        Write-Host "  (Optional) To unlock Qwen3-TTS-12Hz-1.7B-Base dual CUDA Graph, low-VRAM capture, skip_asr, and cpu-06 E-core reuse:"
        Write-Host "    powershell -ExecutionPolicy Bypass -File `"$TargetDir\patches\apply-hachimic-enhancements.ps1`" -HachiMicRoot `"C:\path\to\HachiMic`""
    }
} finally {
    if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
