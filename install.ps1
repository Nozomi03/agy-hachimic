param(
    [string]$RepoUrl = "https://github.com/Nozomi03/agy-hachimic",
    [string]$Branch = "main",
    [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-hachimic"),
    [string]$HachiMicRoot = "",
    [string]$VoiceHome = "",
    [switch]$CreateVoiceHome,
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
        "README.en.md",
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

    $dirs = @("assets", "bin", "rules", "skills", "resources", "scripts", "patches", "tests")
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

function Remove-RetiredLegacyScripts {
    param(
        [Parameter(Mandatory = $true)][string]$DestDir
    )
    $scriptsDir = Join-Path $DestDir "scripts"
    if (-not (Test-Path -LiteralPath $scriptsDir -PathType Container)) {
        return
    }
    $legacy = @(
        "pcm-stream-player.py",
        "game-watcher.py",
        "hachimic-hook-speak.py",
        "hachimic-stop-hook.mjs",
        "python-resolver.mjs"
    )
    foreach ($name in $legacy) {
        $p = Join-Path $scriptsDir $name
        if (Test-Path -LiteralPath $p -PathType Leaf) {
            Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
            Write-Host "[INFO] Removed retired legacy script: scripts\$name"
        }
    }
}

function Install-NativeBinaryFromRelease {
    param(
        [Parameter(Mandatory = $true)][string]$RepoUrl,
        [Parameter(Mandatory = $true)][string]$TargetDir,
        [string]$Version = ""
    )

    $binDir = Join-Path $TargetDir "bin"
    $destExe = Join-Path $binDir "hachimic-native.exe"
    if (Test-Path -LiteralPath $destExe -PathType Leaf) {
        Write-Host "[OK] Native binary already present: $destExe"
        return
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $cleanUrl = $RepoUrl.TrimEnd('/')
    if ($cleanUrl.EndsWith(".git")) {
        $cleanUrl = $cleanUrl.Substring(0, $cleanUrl.Length - 4)
    }

    $candidates = @()
    if ($Version -and $Version.Trim()) {
        $vClean = $Version.Trim().TrimStart('v')
        $candidates += "$cleanUrl/releases/download/v$vClean"
    }
    $candidates += "$cleanUrl/releases/latest/download"

    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $dlTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-hachimic-native-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $dlTmp | Out-Null
    try {
        $lastErr = ""
        foreach ($base in $candidates) {
            try {
                $sumsUrl = "$base/SHA256SUMS.txt"
                $exeUrl = "$base/hachimic-native.exe"
                $sumsTmp = Join-Path $dlTmp "SHA256SUMS.txt"
                $exeTmp = Join-Path $dlTmp "hachimic-native.exe"
                Write-Host "[INFO] Fetching native binary checksum from $sumsUrl..."
                Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsTmp -UseBasicParsing
                $sumsText = Get-Content -LiteralPath $sumsTmp -Raw -Encoding UTF8
                $expected = ""
                foreach ($line in ($sumsText -split '\r?\n')) {
                    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?hachimic-native\.exe\s*$') {
                        $expected = $Matches[1].ToLowerInvariant()
                        break
                    }
                }
                if (-not $expected) {
                    throw "SHA256SUMS.txt does not contain a valid SHA-256 entry for hachimic-native.exe."
                }
                Write-Host "[INFO] Downloading hachimic-native.exe from $exeUrl..."
                Invoke-WebRequest -Uri $exeUrl -OutFile $exeTmp -UseBasicParsing
                $actual = (Get-FileHash -LiteralPath $exeTmp -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($actual -ne $expected) {
                    throw "SHA-256 mismatch for hachimic-native.exe (expected $expected, got $actual)."
                }
                if (Test-Path -LiteralPath $destExe -PathType Leaf) {
                    try {
                        Copy-Item -LiteralPath $exeTmp -Destination $destExe -Force -ErrorAction Stop
                    } catch {
                        $oldExe = Join-Path $binDir "hachimic-native.exe.old"
                        if (Test-Path -LiteralPath $oldExe) {
                            Remove-Item -LiteralPath $oldExe -Force -ErrorAction SilentlyContinue
                        }
                        Rename-Item -LiteralPath $destExe -NewName "hachimic-native.exe.old" -Force
                        Copy-Item -LiteralPath $exeTmp -Destination $destExe -Force
                    }
                } else {
                    Copy-Item -LiteralPath $exeTmp -Destination $destExe -Force
                }
                Write-Host "[OK] Downloaded and verified hachimic-native.exe (SHA-256: $actual)"
                return
            } catch {
                $lastErr = $_.Exception.Message
                Write-Warning "Release fetch failed from '$base': $lastErr"
            }
        }
        throw "Could not download verified hachimic-native.exe from GitHub Releases ($lastErr). Check network access or build locally with: cmake -S native -B native/build -A x64 && cmake --build native/build --config Release"
    } finally {
        if (Test-Path -LiteralPath $dlTmp) {
            Remove-Item -LiteralPath $dlTmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Test-PathSameOrInside {
    param(
        [Parameter(Mandatory = $true)][string]$Candidate,
        [Parameter(Mandatory = $true)][string]$Root
    )
    $c = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\', '/')
    $r = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    if ($c.Equals($r, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }
    $prefix = $r + [System.IO.Path]::DirectorySeparatorChar
    return $c.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
}

function Resolve-UpstreamPaths {
    param(
        [string]$RawRoot,
        [string]$RawVoiceHome
    )
    $root = ""
    if ($RawRoot -and $RawRoot.Trim()) {
        $candidate = $RawRoot.Trim().Trim('"', "'")
        if ((Test-Path -LiteralPath $candidate -PathType Leaf)) {
            $candidate = Split-Path -Path $candidate -Parent
        }
        $candidate = [System.IO.Path]::GetFullPath($candidate).TrimEnd('\', '/')
        $hasLauncher = Test-Path -LiteralPath (Join-Path $candidate "launcher.py") -PathType Leaf
        $hasVoiceCmd = Test-Path -LiteralPath (Join-Path $candidate "voice.cmd") -PathType Leaf
        if ($hasLauncher -or $hasVoiceCmd) {
            $root = $candidate
        } else {
            Write-Warning "HachiMicRoot '$candidate' does not contain launcher.py or voice.cmd; skipping HACHIMIC_ROOT pre-fill."
        }
    }

    $homeDir = ""
    $reason = "default"
    $localApp = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE "AppData\Local" }
    if ($RawVoiceHome -and $RawVoiceHome.Trim()) {
        $homeDir = [System.IO.Path]::GetFullPath($RawVoiceHome.Trim().Trim('"', "'")).TrimEnd('\', '/')
        $reason = "explicit"
    } elseif ($env:VOICE_HOME -and $env:VOICE_HOME.Trim()) {
        $homeDir = [System.IO.Path]::GetFullPath($env:VOICE_HOME.Trim()).TrimEnd('\', '/')
        $reason = "env"
    } else {
        $legacyDir = Join-Path $localApp "Voice Studio"
        $defaultDir = Join-Path $localApp "HachiMic"
        $legacyFound = (Test-Path -LiteralPath (Join-Path $legacyDir "settings.json") -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $legacyDir "voices") -PathType Container)
        $defaultFound = (Test-Path -LiteralPath (Join-Path $defaultDir "settings.json") -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $defaultDir "models") -PathType Container) -or (Test-Path -LiteralPath (Join-Path $defaultDir "runtimes") -PathType Container)

        if ($legacyFound) {
            $homeDir = [System.IO.Path]::GetFullPath($legacyDir).TrimEnd('\', '/')
            $reason = "existing-legacy"
        } elseif ($defaultFound) {
            $homeDir = [System.IO.Path]::GetFullPath($defaultDir).TrimEnd('\', '/')
            $reason = "existing-default"
        } elseif ($root) {
            $rootDrive = [System.IO.Path]::GetPathRoot($root).TrimEnd('\', '/')
            $sysDrive = if ($env:SystemDrive) { $env:SystemDrive.TrimEnd('\', '/') } else { "C:" }
            if ($rootDrive -and -not $rootDrive.Equals($sysDrive, [System.StringComparison]::OrdinalIgnoreCase)) {
                $homeDir = "$root-Data"
                $reason = "sibling-fallback"
            } else {
                $homeDir = [System.IO.Path]::GetFullPath($defaultDir).TrimEnd('\', '/')
                $reason = "default"
            }
        } else {
            $homeDir = [System.IO.Path]::GetFullPath($defaultDir).TrimEnd('\', '/')
            $reason = "default"
        }
    }

    if ($root -and $homeDir -and (Test-PathSameOrInside -Candidate $homeDir -Root $root)) {
        $adjusted = "$root-Data"
        Write-Warning "VOICE_HOME '$homeDir' cannot be the same as or inside HachiMicRoot '$root'. Auto-adjusted VOICE_HOME to '$adjusted'."
        $homeDir = $adjusted
        $reason = "conflict-fallback"
    }

    return @{
        HachiMicRoot = $root
        VoiceHome = $homeDir
        Reason = $reason
        LocalApp = $localApp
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
    Remove-RetiredLegacyScripts -DestDir $TargetDir
    $pluginVersion = ""
    $manifestPath = Join-Path $TargetDir "plugin.json"
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        try {
            $pluginVersion = [string]((Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json).version)
        } catch {
            $pluginVersion = ""
        }
    }
    Install-NativeBinaryFromRelease -RepoUrl $RepoUrl -TargetDir $TargetDir -Version $pluginVersion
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

    $prefilledRoot = ""
    $prefilledHome = ""
    if ($HachiMicRoot -or $VoiceHome) {
        $resolved = Resolve-UpstreamPaths -RawRoot $HachiMicRoot -RawVoiceHome $VoiceHome
        $prefilledRoot = $resolved.HachiMicRoot
        $prefilledHome = $resolved.VoiceHome

        if ($prefilledHome -and -not (Test-Path -LiteralPath $prefilledHome -PathType Container)) {
            $isInteractive = try {
                [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
            } catch {
                $false
            }
            if ($CreateVoiceHome) {
                New-Item -ItemType Directory -Force -Path $prefilledHome | Out-Null
                Write-Host "[OK] Created VOICE_HOME directory: $prefilledHome"
            } elseif ($isInteractive -and $resolved.Reason -in @("sibling-fallback", "conflict-fallback")) {
                $defaultFallback = [System.IO.Path]::GetFullPath((Join-Path $resolved.LocalApp "HachiMic")).TrimEnd('\', '/')
                Write-Host "[INFO] Recommended VOICE_HOME '$prefilledHome' does not exist yet."
                Write-Host "       Enter 'Y' to create it, 'default' to use '$defaultFallback', or 'n' to keep path without creating."
                $reply = (Read-Host "VOICE_HOME '$prefilledHome' does not exist. Create it now? [Y/n/default]").Trim().ToLowerInvariant()
                if ($reply -eq "" -or $reply -eq "y" -or $reply -eq "yes") {
                    New-Item -ItemType Directory -Force -Path $prefilledHome | Out-Null
                    Write-Host "[OK] Created VOICE_HOME directory: $prefilledHome"
                } elseif ($reply -eq "default" -or $reply -eq "d") {
                    $prefilledHome = $defaultFallback
                    Write-Host "[INFO] Switched VOICE_HOME to default: $prefilledHome"
                } else {
                    Write-Host "[INFO] Skipped creating directory; pre-filled path only."
                }
            } else {
                Write-Host "[INFO] VOICE_HOME '$prefilledHome' does not exist yet (not created automatically; re-run with -CreateVoiceHome or create it manually after user confirmation)."
            }
        }

        $mcpConfigPath = Join-Path $TargetDir "mcp_config.json"
        if (Test-Path -LiteralPath $mcpConfigPath -PathType Leaf) {
            $mcpObj = Get-Content -LiteralPath $mcpConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if (-not $mcpObj.mcpServers.hachimic_voice.env) {
                $mcpObj.mcpServers.hachimic_voice | Add-Member -MemberType NoteProperty -Name "env" -Value ([PSCustomObject]@{})
            }
            $envObj = $mcpObj.mcpServers.hachimic_voice.env
            if ($prefilledRoot) {
                if ($envObj.PSObject.Properties["HACHIMIC_ROOT"]) {
                    $envObj.HACHIMIC_ROOT = $prefilledRoot
                } else {
                    $envObj | Add-Member -MemberType NoteProperty -Name "HACHIMIC_ROOT" -Value $prefilledRoot
                }
            }
            if ($prefilledHome) {
                if ($envObj.PSObject.Properties["VOICE_HOME"]) {
                    $envObj.VOICE_HOME = $prefilledHome
                } else {
                    $envObj | Add-Member -MemberType NoteProperty -Name "VOICE_HOME" -Value $prefilledHome
                }
            }
            $jsonOut = ($mcpObj | ConvertTo-Json -Depth 10) + "`n"
            [System.IO.File]::WriteAllText($mcpConfigPath, $jsonOut, [System.Text.UTF8Encoding]::new($false))
            $null = Get-Content -LiteralPath $mcpConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            Write-Host "[OK] Pre-filled installed mcp_config.json: HACHIMIC_ROOT=$prefilledRoot | VOICE_HOME=$prefilledHome"
        }
    }

    Write-Host ""
    Write-Host "Installation complete!"
    Write-Host "Next steps:"
    Write-Host "  1. Reload plugins or restart Antigravity."
    Write-Host "  2. Click 'HachiMic' in the left sidebar to open the graphical settings panel."
    if ($prefilledRoot) {
        Write-Host "  3. Paths have been pre-filled (HACHIMIC_ROOT='$prefilledRoot', VOICE_HOME='$prefilledHome'). Verify them in the panel."
    } else {
        Write-Host "  3. Fill in HachiMic install path (optional silent auto-start) and VOICE_HOME if customized."
    }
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
