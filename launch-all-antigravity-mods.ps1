param(
    [ValidateSet('launch', 'restore', 'doctor', 'enable-autopatch', 'disable-autopatch')]
    [string]$Action = 'launch',
    [string]$AsarPath = '',
    [switch]$AutoClose,
    [switch]$WithLogonTask,
    [switch]$NoLaunch,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$PassThruArgs = @()
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

# Normalize CLI-style flags forwarded from .bat wrappers (e.g. --with-logon-task, --path "...")
for ($i = 0; $i -lt $PassThruArgs.Count; $i++) {
    $arg = $PassThruArgs[$i]
    if ($arg -eq '--with-logon-task' -or $arg -eq '-WithLogonTask') {
        $WithLogonTask = $true
    } elseif ($arg -eq '--auto-close' -or $arg -eq '-AutoClose') {
        $AutoClose = $true
    } elseif ($arg -eq '--no-launch' -or $arg -eq '-NoLaunch') {
        $NoLaunch = $true
    } elseif (($arg -eq '--path' -or $arg -eq '-AsarPath') -and ($i + 1) -lt $PassThruArgs.Count) {
        $AsarPath = $PassThruArgs[$i + 1]
        $i++
    }
}

function Write-Failure {
    param(
        [string]$Code,
        [string]$Message,
        [string]$Cause,
        [string]$Fix
    )
    Write-Host ""
    Write-Host "[antigravity-mods] ERROR ($Code): $Message" -ForegroundColor Red
    if ($Cause) { Write-Host "  Cause: $Cause" -ForegroundColor DarkGray }
    if ($Fix)   { Write-Host "  Fix:   $Fix" -ForegroundColor Yellow }
    Write-Host ""
}

function Resolve-NodeExe {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }
    $fallbacks = @()
    if ($env:ProgramFiles)        { $fallbacks += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $fallbacks += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
    if ($env:LOCALAPPDATA)        { $fallbacks += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
    foreach ($candidate in $fallbacks) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    return $null
}

function Ensure-NodeRuntime {
    $nodeExe = Resolve-NodeExe
    if (-not $nodeExe) {
        Write-Failure -Code 'NODE_NOT_FOUND' `
            -Message 'Node.js is not installed or not in PATH.' `
            -Cause 'Antigravity mod patchers require Node.js 20 or newer.' `
            -Fix 'Install Node.js LTS from https://nodejs.org/ or run: winget install OpenJS.NodeJS.LTS'
        exit 1
    }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $nodeExe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)" 2>$null
        $verExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($verExit -ne 0) {
        $prevEap2 = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $ver = (& $nodeExe -v 2>$null)
        } finally {
            $ErrorActionPreference = $prevEap2
        }
        Write-Failure -Code 'NODE_TOO_OLD' `
            -Message "Detected Node.js $ver, but Node.js 20.0.0 or newer is required." `
            -Cause 'Older Node.js versions lack required ESM and crypto helpers.' `
            -Fix 'Update Node.js LTS from https://nodejs.org/ or run: winget upgrade OpenJS.NodeJS.LTS'
        exit 1
    }
    return $nodeExe
}

function Ensure-AsarDependencyForMod {
    param(
        [string]$NodeExe,
        [string]$ModDir
    )
    $depMarker = Join-Path $ModDir 'node_modules\@electron\asar\package.json'
    if (Test-Path -LiteralPath $depMarker -PathType Leaf) {
        return
    }
    $nodeDir = Split-Path -Parent $NodeExe
    $npmCmd = Join-Path $nodeDir 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npmCmd -PathType Leaf)) {
        $npmFromPath = Get-Command npm -ErrorAction SilentlyContinue
        if ($npmFromPath -and $npmFromPath.Source -and (Test-Path -LiteralPath $npmFromPath.Source -PathType Leaf)) {
            $npmCmd = $npmFromPath.Source
        } else {
            $npmCmd = $null
        }
    }
    if (-not $npmCmd -or -not (Test-Path -LiteralPath $npmCmd -PathType Leaf)) {
        Write-Failure -Code 'NPM_NOT_FOUND' `
            -Message "Missing @electron/asar in $ModDir and npm was not found." `
            -Cause 'Each standalone mod repository keeps its own @electron/asar dependency.' `
            -Fix "Install Node.js LTS (with npm) from https://nodejs.org/ and run 'npm install --omit=dev' in `"$ModDir`"."
        exit 1
    }
    Write-Host "[antigravity-mods] Installing @electron/asar in $(Split-Path -Leaf $ModDir)..." -ForegroundColor Cyan
    Push-Location $ModDir
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $npmCmd install --omit=dev --no-audit --no-fund
        $npmExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }
    if ($npmExit -ne 0 -or -not (Test-Path -LiteralPath $depMarker -PathType Leaf)) {
        Write-Failure -Code 'DEPS_INSTALL_FAILED' `
            -Message "Could not install @electron/asar in $ModDir." `
            -Cause 'npm failed (offline state, proxy/network block, or folder permissions).' `
            -Fix "Open terminal in `"$ModDir`" and run: npm install --omit=dev"
        exit 1
    }
}

function Get-ModMetadata {
    param(
        [string]$ModDir
    )
    $fullPath = [System.IO.Path]::GetFullPath($ModDir).TrimEnd('\', '/')
    $folderName = Split-Path -Leaf $fullPath
    $patcherPath = Join-Path $fullPath 'src\patcher.mjs'
    $modName = ''
    $order = $null

    if (Test-Path -LiteralPath $patcherPath -PathType Leaf) {
        try {
            $head = (Get-Content -LiteralPath $patcherPath -TotalCount 60 -ErrorAction SilentlyContinue) -join "`n"
            if ($head -match "MOD_NAME\s*=\s*['""]([^'""]+)['""]") {
                $modName = $Matches[1].Trim()
            }
            if ($head -match "MOD_ORDER\s*=\s*(\d+)") {
                $order = [int]$Matches[1]
            }
        } catch {}
    }

    if (-not $modName) {
        $pkgPath = Join-Path $fullPath 'package.json'
        if (Test-Path -LiteralPath $pkgPath -PathType Leaf) {
            try {
                $pkg = Get-Content -LiteralPath $pkgPath -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
                if ($pkg -and $pkg.name) {
                    $modName = [string]$pkg.name
                }
            } catch {}
        }
    }

    if (-not $modName) {
        $modName = $folderName
    }

    $canonicalKey = $modName.ToLowerInvariant()
    if ($canonicalKey -eq 'antigravity-persian-rtl') {
        $canonicalKey = 'antigravity-rtl'
    }

    if ($null -eq $order) {
        switch ($canonicalKey) {
            'antigravity-rtl'             { $order = 10 }
            'antigravity-context-monitor' { $order = 20 }
            default                       { $order = 100 }
        }
    }

    return [PSCustomObject]@{
        Name         = $folderName
        ModName      = $modName
        CanonicalKey = $canonicalKey
        Order        = $order
        FullName     = $fullPath
        Patcher      = $patcherPath
    }
}

function Discover-AntigravityMods {
    param(
        [string]$CurrentRepoRoot
    )
    $selfFull = [System.IO.Path]::GetFullPath($CurrentRepoRoot).TrimEnd('\', '/')
    $selfPatcher = Join-Path $selfFull 'src\patcher.mjs'
    $candidates = @()

    if (Test-Path -LiteralPath $selfPatcher -PathType Leaf) {
        $candidates += (Get-ModMetadata -ModDir $selfFull)
    }

    $siblingContainer = Split-Path -Parent $selfFull
    if ($siblingContainer -and (Test-Path -LiteralPath $siblingContainer -PathType Container)) {
        $preferredNames = @('antigravity-rtl', 'antigravity-persian-rtl', 'antigravity-context-monitor')
        $siblingDirs = @(Get-ChildItem -LiteralPath $siblingContainer -Directory -Filter 'antigravity-*' -ErrorAction SilentlyContinue | Sort-Object @{
            Expression = {
                $idx = [Array]::IndexOf($preferredNames, $_.Name.ToLowerInvariant())
                if ($idx -ge 0) { $idx } else { 1000 }
            }
        }, Name)

        foreach ($dir in $siblingDirs) {
            $dirFull = [System.IO.Path]::GetFullPath($dir.FullName).TrimEnd('\', '/')
            if ($dirFull.Equals($selfFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                continue
            }
            $candidatePatcher = Join-Path $dirFull 'src\patcher.mjs'
            if (Test-Path -LiteralPath $candidatePatcher -PathType Leaf) {
                $candidates += (Get-ModMetadata -ModDir $dirFull)
            }
        }
    }

    $byKey = @{}
    foreach ($item in $candidates) {
        if (-not $byKey.ContainsKey($item.CanonicalKey)) {
            $byKey[$item.CanonicalKey] = $item
        }
    }

    $ordered = @($byKey.Values | Sort-Object @{ Expression = { $_.Order } }, @{ Expression = { $_.CanonicalKey } }, @{ Expression = { $_.FullName } })
    return $ordered
}

function Stop-RunningAntigravity {
    param(
        [string]$PromptText,
        [switch]$ForceAuto
    )
    if (-not $ForceAuto) {
        Write-Host ""
        Write-Host "[antigravity-mods] Antigravity Desktop is currently running (check System Tray)." -ForegroundColor Yellow
        $ans = Read-Host "$PromptText (Y/N)"
        if ($ans -notmatch '^[Yy]') {
            Write-Host "Cancelled. Close Antigravity manually and try again." -ForegroundColor Gray
            exit 0
        }
    }
    Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | ForEach-Object {
        try { $_.CloseMainWindow() | Out-Null } catch {}
    }
    $deadline = (Get-Date).AddSeconds(6)
    while ((Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
        Start-Sleep -Milliseconds 250
    }
    if (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) {
        Stop-Process -Name 'Antigravity' -Force -ErrorAction SilentlyContinue
        $forceDeadline = (Get-Date).AddSeconds(5)
        while ((Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $forceDeadline)) {
            Start-Sleep -Milliseconds 200
        }
    }
    if (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue) {
        Write-Failure -Code 'ANTIGRAVITY_STILL_RUNNING' `
            -Message 'Antigravity.exe did not close cleanly.' `
            -Cause 'A helper process remained locked.' `
            -Fix 'Open Task Manager, end all Antigravity processes, and retry.'
        exit 2
    }
}

$nodeExe = Ensure-NodeRuntime
$mods = @(Discover-AntigravityMods -CurrentRepoRoot $repoRoot)
if ($mods.Count -eq 0) {
    Write-Failure -Code 'NO_MODS_FOUND' `
        -Message "No Antigravity mod patcher found in $repoRoot." `
        -Cause 'Expected src\patcher.mjs inside this repository.' `
        -Fix 'Re-clone or re-download the complete repository before launching.'
    exit 1
}

foreach ($mod in $mods) {
    Ensure-AsarDependencyForMod -NodeExe $nodeExe -ModDir $mod.FullName
}

$pathArgs = @()
if ($AsarPath) {
    $pathArgs = @('--path', $AsarPath)
}

$modDisplayNames = ($mods | ForEach-Object { $_.ModName }) -join ', '

if ($Action -eq 'enable-autopatch') {
    Write-Host "[antigravity-mods] Registering $($mods.Count) mod(s) for Auto-Patch: $modDisplayNames" -ForegroundColor Cyan
    foreach ($mod in $mods) {
        & $nodeExe $mod.Patcher autopatch register @pathArgs
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    }
    $enableArgs = @('autopatch', 'enable') + $pathArgs
    if ($WithLogonTask) {
        $enableArgs += '--with-logon-task'
    }
    & $nodeExe $mods[0].Patcher @enableArgs
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
    Write-Host "[antigravity-mods] Auto-patch enabled for $($mods.Count) discovered mod(s): $modDisplayNames (AtLogon task is OFF unless --with-logon-task was passed)." -ForegroundColor Green
    exit 0
}

if ($Action -eq 'disable-autopatch') {
    & $nodeExe $mods[0].Patcher autopatch disable @pathArgs
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
    Write-Host "[antigravity-mods] Auto-patch shortcuts and AtLogon task disabled cleanly for $($mods.Count) discovered mod(s): $modDisplayNames." -ForegroundColor Green
    exit 0
}

if ($Action -eq 'doctor') {
    $overallCode = 0
    Write-Host "[antigravity-mods] Discovered $($mods.Count) mod(s): $modDisplayNames" -ForegroundColor Cyan
    foreach ($mod in $mods) {
        Write-Host ""
        Write-Host "=== $($mod.ModName) ($($mod.Name)) ===" -ForegroundColor White
        & $nodeExe $mod.Patcher doctor @pathArgs
        if ($LASTEXITCODE -ne 0) {
            $overallCode = 1
        }
    }
    exit $overallCode
}

$statuses = @()
foreach ($mod in $mods) {
    $raw = & $nodeExe $mod.Patcher status --json @pathArgs
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
    $st = ($raw -join "`n") | ConvertFrom-Json
    $statuses += [PSCustomObject]@{
        Mod     = $mod
        Patcher = $mod.Patcher
        Status  = $st
    }
}

$primaryStatus = $statuses[0].Status
if (-not $primaryStatus.exists) {
    Write-Failure -Code 'ASAR_NOT_FOUND' `
        -Message 'Antigravity Desktop app.asar not found.' `
        -Cause 'Antigravity Desktop was not detected in standard installation directories.' `
        -Fix 'Install Antigravity Desktop or pass -AsarPath "C:\path\to\resources\app.asar".'
    exit 1
}

if ($Action -eq 'restore') {
    if ($primaryStatus.running) {
        Stop-RunningAntigravity -PromptText "Close Antigravity Desktop and restore $($statuses.Count) mod(s) to stock?" -ForceAuto:$AutoClose
    }
    $reversed = @($statuses)
    [array]::Reverse($reversed)
    foreach ($entry in $reversed) {
        Write-Host "[antigravity-mods] Restoring $($entry.Mod.ModName)..." -ForegroundColor Cyan
        & $nodeExe $entry.Patcher restore @pathArgs
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    }
    Write-Host "[antigravity-mods] All $($statuses.Count) mod(s) removed cleanly." -ForegroundColor Green
    exit 0
}

$exePath = Join-Path (Split-Path (Split-Path $primaryStatus.asarPath -Parent) -Parent) 'Antigravity.exe'
if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
    Write-Failure -Code 'EXE_NOT_FOUND' `
        -Message "Antigravity.exe not found at $exePath" `
        -Cause 'The application binary alongside resources\app.asar is missing.' `
        -Fix 'Repair or reinstall Antigravity Desktop.'
    exit 1
}

if ($primaryStatus.state -eq 'corrupt') {
    if ($primaryStatus.backupState -eq 'clean') {
        Write-Host "[antigravity-mods] Detected damaged app.asar with clean backup; restoring first..." -ForegroundColor Yellow
        if ($primaryStatus.running) {
            Stop-RunningAntigravity -PromptText 'Close Antigravity and restore from clean backup before re-patching?' -ForceAuto:$AutoClose
        }
        & $nodeExe $statuses[0].Patcher restore @pathArgs
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        $statuses = @()
        foreach ($mod in $mods) {
            $raw = & $nodeExe $mod.Patcher status --json @pathArgs
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            $st = ($raw -join "`n") | ConvertFrom-Json
            $statuses += [PSCustomObject]@{ Mod = $mod; Patcher = $mod.Patcher; Status = $st }
        }
        $primaryStatus = $statuses[0].Status
    } else {
        Write-Failure -Code 'CORRUPT_ASAR' `
            -Message 'Antigravity app.asar appears damaged and has no clean backup.' `
            -Cause ($primaryStatus.corruptReason) `
            -Fix 'Reinstall Antigravity Desktop.'
        exit 1
    }
}

$needsAsarMutation = $false
$needsSidecarSync = $false
foreach ($entry in $statuses) {
    $modNeedsUpgrade = ($null -ne $entry.Status.PSObject.Properties['needsUpgrade'] -and [bool]$entry.Status.needsUpgrade)
    if ($entry.Status.state -ne 'patched' -or $modNeedsUpgrade) {
        $needsAsarMutation = $true
    }
    if ($null -ne $entry.Status.PSObject.Properties['sidecarInstalled'] -and (-not $entry.Status.sidecarInstalled)) {
        $needsSidecarSync = $true
    }
}

if ($needsAsarMutation -and $primaryStatus.running) {
    $pendingNames = ($statuses | Where-Object {
        $u = ($null -ne $_.Status.PSObject.Properties['needsUpgrade'] -and [bool]$_.Status.needsUpgrade)
        $_.Status.state -ne 'patched' -or $u
    } | ForEach-Object { $_.Mod.ModName }) -join ', '
    Stop-RunningAntigravity -PromptText "Close Antigravity, apply/refresh mod(s) [$pendingNames], and relaunch?" -ForceAuto:$AutoClose
}

if ($needsAsarMutation -or $needsSidecarSync) {
    foreach ($entry in $statuses) {
        $modNeedsUpgrade = ($null -ne $entry.Status.PSObject.Properties['needsUpgrade'] -and [bool]$entry.Status.needsUpgrade)
        $hasPendingSidecar = ($null -ne $entry.Status.PSObject.Properties['sidecarInstalled'] -and (-not $entry.Status.sidecarInstalled))
        if ($entry.Status.state -ne 'patched' -or $modNeedsUpgrade -or $hasPendingSidecar) {
            Write-Host "[antigravity-mods] Applying $($entry.Mod.ModName)..." -ForegroundColor Cyan
            & $nodeExe $entry.Patcher patch --if-needed @pathArgs
            if ($LASTEXITCODE -ne 0) {
                exit $LASTEXITCODE
            }
        }
    }
} else {
    Write-Host "[antigravity-mods] All $($statuses.Count) mod(s) already active on v$($primaryStatus.appVersion)." -ForegroundColor Green
}

if (-not $NoLaunch) {
    Start-Process -FilePath $exePath -WorkingDirectory (Split-Path $exePath -Parent)
}
