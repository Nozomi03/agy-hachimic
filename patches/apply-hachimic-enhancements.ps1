param(
    [Parameter(Mandatory = $true)]
    [string]$HachiMicRoot,

    [switch]$Revert
)

$ErrorActionPreference = "Stop"

$resolvedRoot = (Resolve-Path -Path $HachiMicRoot -ErrorAction Stop).Path
$launcher = Join-Path $resolvedRoot "launcher.py"
$targetStudio = Join-Path $resolvedRoot "studio"
$patchStudio = Join-Path $PSScriptRoot "hachimic-studio\studio"

if (-not (Test-Path -LiteralPath $launcher) -or -not (Test-Path -LiteralPath $targetStudio)) {
    throw "Invalid HachiMic root: '$resolvedRoot'. Expected both launcher.py and studio\ directory."
}

$files = @(
    "renders.py",
    "cuda_preview.py",
    "server.py",
    "cuda_predictor.py",
    "cuda_talker.py",
    "settings.py",
    "torch_engine.py",
    "service.py"
)

if ($Revert) {
    $restored = 0
    foreach ($name in $files) {
        $dst = Join-Path $targetStudio $name
        $bak = "$dst.orig.bak"
        if (Test-Path -LiteralPath $bak) {
            Copy-Item -LiteralPath $bak -Destination $dst -Force
            Write-Host "[RESTORED] studio\$name"
            $restored++
        } else {
            Write-Host "[SKIP] No backup found for studio\$name ($bak)"
        }
    }
    Write-Host "Done. Restored $restored file(s)."
    exit 0
}

foreach ($name in $files) {
    $src = Join-Path $patchStudio $name
    if (-not (Test-Path -LiteralPath $src)) {
        throw "Missing patch file: $src"
    }
}

foreach ($name in $files) {
    $src = Join-Path $patchStudio $name
    $dst = Join-Path $targetStudio $name
    $bak = "$dst.orig.bak"

    if ((Test-Path -LiteralPath $dst) -and -not (Test-Path -LiteralPath $bak)) {
        Copy-Item -LiteralPath $dst -Destination $bak -Force
        Write-Host "[BACKUP]   studio\$name.orig.bak"
    }
    Copy-Item -LiteralPath $src -Destination $dst -Force
    Write-Host "[APPLIED]  studio\$name"
}

Write-Host "Done. Applied $($files.Count) enhancement files to $targetStudio."
Write-Host "To revert later, re-run with -Revert."
