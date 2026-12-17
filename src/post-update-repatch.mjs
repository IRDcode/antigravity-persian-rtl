import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import {
    DEFAULT_TIMEOUT_MS,
    acquireActiveLock,
    appendAutoPatchLog,
    computeAsarStamp,
    computeFileSha256,
    hasVersionLock,
    isProcessAlive,
    listOrderedRegisteredMods,
    makeVersionLockKey,
    readModsRegistry,
    releaseActiveLock,
    repairConfiguredShortcuts,
    spawnDetachedExe,
    writeModsRegistry,
    writeVersionLock
} from './autopatch.mjs';

const DEFAULT_MAX_INSTALLER_QUERY_FAILURES = 3;
const DEFAULT_MAX_ASAR_READ_FAILURES = 5;
const DEFAULT_TOAST_TIMEOUT_MS = 3500;
const UPDATER_DIR_RE = /[\\/]antigravity-updater[\\/]/i;
const UPDATER_INSTALLER_NAME_RE = /^(?:installer|antigravity(?:[^\\/]*setup[^\\/]*|[^\\/]*-(?:x64|arm64|ia32)))\.exe$/i;
const SHELL_HOST_NAME_RE = /^(?:powershell|pwsh|cmd|node|wscript|cscript|conhost)\.exe$/i;

export const UPDATE_TOAST_TITLE = 'Antigravity is updating';
export const UPDATE_TOAST_BODY = 'Re-applying your mods. Antigravity will reopen automatically.';

export function escapeToastXmlText(value) {
    return String(value ?? '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function buildUpdateToastXml({
    title = UPDATE_TOAST_TITLE,
    body = UPDATE_TOAST_BODY
} = {}) {
    return `<toast><visual><binding template="ToastGeneric"><text>${escapeToastXmlText(title)}</text><text>${escapeToastXmlText(body)}</text></binding></visual><audio silent="true"/></toast>`;
}

export function buildToastPowerShellScript({
    title = UPDATE_TOAST_TITLE,
    body = UPDATE_TOAST_BODY
} = {}) {
    const xmlLiteral = buildUpdateToastXml({ title, body }).replace(/'/g, "''");
    return [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        "$hostRe = '(?i)(?:powershell|pwsh|cmd|wscript|cscript|node|conhost|terminal)'",
        "$candidates = New-Object System.Collections.Generic.List[string]",
        "function Add-AgCandidate([string]$id) {",
        "  if ([string]::IsNullOrWhiteSpace($id)) { return }",
        "  $clean = $id.Trim()",
        "  if ($clean -match $hostRe) { return }",
        "  if (-not $candidates.Contains($clean)) { $candidates.Add($clean) }",
        "}",
        "try {",
        "  $apps = @(Get-StartApps -ErrorAction Stop | Where-Object {",
        "    ($_.Name -ieq 'Antigravity') -or ($_.AppID -ieq 'electron.app.Antigravity') -or ($_.AppID -like '*Antigravity*')",
        "  })",
        "  foreach ($a in $apps) { Add-AgCandidate ([string]$a.AppID) }",
        "} catch {}",
        "foreach ($regPath in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications\\Backup')) {",
        "  try {",
        "    if (Test-Path $regPath) {",
        "      Get-ChildItem $regPath -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -like '*Antigravity*' } | ForEach-Object { Add-AgCandidate ([string]$_.PSChildName) }",
        "    }",
        "  } catch {}",
        "}",
        "foreach ($aumidRoot in @('HKCU:\\Software\\Classes\\AppUserModelId', 'HKLM:\\Software\\Classes\\AppUserModelId')) {",
        "  try {",
        "    if (Test-Path $aumidRoot) {",
        "      Get-ChildItem $aumidRoot -ErrorAction SilentlyContinue | Where-Object {",
        "        $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue",
        "        ($_.PSChildName -like '*Antigravity*') -or ($p -and $p.DisplayName -ieq 'Antigravity')",
        "      } | ForEach-Object { Add-AgCandidate ([string]$_.PSChildName) }",
        "    }",
        "  } catch {}",
        "}",
        "if ($candidates.Count -eq 0) {",
        "  [pscustomobject]@{ ok = $false; skipped = $true; aumid = ''; reason = 'no_antigravity_aumid' } | ConvertTo-Json -Compress",
        "  exit 0",
        "}",
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
        `$toastXml = '${xmlLiteral}'`,
        "$lastReason = ''",
        "$lastError = ''",
        "$lastAumid = ''",
        "foreach ($aumid in $candidates) {",
        "  $lastAumid = $aumid",
        "  try {",
        "    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid)",
        "    if ($notifier.Setting -ne [Windows.UI.Notifications.NotificationSetting]::Enabled) {",
        "      $lastReason = 'notifier_' + [string]$notifier.Setting",
        "      continue",
        "    }",
        "    $doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
        "    $doc.LoadXml($toastXml)",
        "    $toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
        "    $toast.Tag = 'ag-mods-repatch'",
        "    $toast.Group = 'ag-mods-repatch'",
        "    $notifier.Show($toast)",
        "    [pscustomobject]@{ ok = $true; aumid = $aumid } | ConvertTo-Json -Compress",
        "    exit 0",
        "  } catch {",
        "    $lastError = $_.Exception.Message",
        "  }",
        "}",
        "if ($lastReason -and -not $lastError) {",
        "  [pscustomobject]@{ ok = $false; skipped = $true; aumid = $lastAumid; reason = $lastReason } | ConvertTo-Json -Compress",
        "} else {",
        "  [pscustomobject]@{ ok = $false; aumid = $lastAumid; error = $(if ($lastError) { $lastError } elseif ($lastReason) { $lastReason } else { 'toast_failed' }) } | ConvertTo-Json -Compress",
        "}"
    ].join('\n');
}

export function sendUpdateToastWindows({
    title = UPDATE_TOAST_TITLE,
    body = UPDATE_TOAST_BODY,
    timeoutMs = DEFAULT_TOAST_TIMEOUT_MS,
    platform = process.platform,
    spawnFn = spawn
} = {}) {
    if (platform !== 'win32') {
        return Promise.resolve({ ok: false, skipped: true, reason: 'unsupported_platform', aumid: '' });
    }
    const boundedMs = Math.max(200, Number(timeoutMs) || DEFAULT_TOAST_TIMEOUT_MS);
    const script = buildToastPowerShellScript({ title, body });
    const encoded = Buffer.from(script, 'utf16le').toString('base64');

    return new Promise((resolve) => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        let child = null;

        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };

        const timer = setTimeout(() => {
            try { child?.stdout?.destroy(); } catch {}
            try { child?.stderr?.destroy(); } catch {}
            try { child?.unref?.(); } catch {}
            finish({ ok: false, timedOut: true, reason: 'toast_timeout', aumid: '' });
        }, boundedMs);

        try {
            child = spawnFn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
                { detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
            );
        } catch (err) {
            finish({ ok: false, error: err && err.message ? err.message : String(err), aumid: '' });
            return;
        }

        if (!child) {
            finish({ ok: false, error: 'spawn_returned_null', aumid: '' });
            return;
        }
        if (child.stdout && typeof child.stdout.on === 'function') {
            child.stdout.on('data', (chunk) => {
                if (stdout.length < 16384) stdout += String(chunk);
            });
        }
        if (child.stderr && typeof child.stderr.on === 'function') {
            child.stderr.on('data', (chunk) => {
                if (stderr.length < 16384) stderr += String(chunk);
            });
        }
        if (typeof child.on === 'function') {
            child.on('error', (err) => {
                finish({ ok: false, error: err && err.message ? err.message : String(err), aumid: '' });
            });
            child.on('close', (code) => {
                const lines = stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                for (let i = lines.length - 1; i >= 0; i--) {
                    const candidate = lines[i].startsWith('{') ? lines[i] : (lines[i].match(/(\{.*\})\s*$/)?.[1] || '');
                    if (!candidate) continue;
                    try {
                        const parsed = JSON.parse(candidate);
                        if (parsed && typeof parsed === 'object') {
                            finish(parsed);
                            return;
                        }
                    } catch {}
                }
                const errMsg = stderr.trim() || `exit_code_${code ?? 'unknown'}`;
                finish({ ok: false, error: errMsg || 'invalid_toast_output', aumid: '' });
            });
        }
    });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function readAsarPackageVersion(asarPath) {
    try {
        asar.uncache(asarPath);
        const pkg = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
        return typeof pkg.version === 'string' ? pkg.version : 'unknown';
    } catch {
        return 'unknown';
    }
}

export function isUpdaterInstallerProcess(proc, { excludePids = [] } = {}) {
    if (!proc || typeof proc !== 'object') return false;
    const pid = Number(proc.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (excludePids.includes(pid)) return false;

    const name = typeof proc.Name === 'string' ? proc.Name.trim() : '';
    const exePath = typeof proc.ExecutablePath === 'string' ? proc.ExecutablePath.trim() : '';
    const cmdLine = typeof proc.CommandLine === 'string' ? proc.CommandLine.trim() : '';

    if (exePath && UPDATER_DIR_RE.test(exePath) && /\.exe$/i.test(exePath)) {
        return true;
    }
    if (name.toLowerCase() === 'installer.exe' && /(?:^|\s)--updated(?:\s|$)/i.test(cmdLine)) {
        return true;
    }
    if (!SHELL_HOST_NAME_RE.test(name) && UPDATER_INSTALLER_NAME_RE.test(name) && UPDATER_DIR_RE.test(cmdLine)) {
        return true;
    }
    return false;
}

export function probeUpdaterInstallerWindows({
    execFileSyncFn = execFileSync,
    platform = process.platform,
    excludePids = [process.pid]
} = {}) {
    if (platform !== 'win32') {
        return { ok: true, running: false, pids: [], error: '' };
    }
    const cleanExcludePids = Array.from(
        new Set(
            (Array.isArray(excludePids) ? excludePids : [process.pid])
                .map((n) => Number(n))
                .filter((n) => Number.isInteger(n) && n > 0)
        )
    );
    const extraExclude = cleanExcludePids.length > 0 ? `, ${cleanExcludePids.join(', ')}` : '';
    try {
        const ps = [
            `$exclude = @($PID${extraExclude});`,
            "$procs = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {",
            "  ($exclude -notcontains $_.ProcessId) -and (",
            "    ($_.ExecutablePath -and ($_.ExecutablePath -like '*\\antigravity-updater\\*.exe' -or $_.ExecutablePath -like '*/antigravity-updater/*.exe')) -or",
            "    ($_.Name -ieq 'installer.exe' -and $_.CommandLine -and $_.CommandLine -like '*--updated*') -or",
            "    ($_.Name -and $_.Name -imatch '^(?:installer|antigravity(?:[^\\\\/]*setup[^\\\\/]*|[^\\\\/]*-(?:x64|arm64|ia32)))\\.exe$' -and $_.CommandLine -and ($_.CommandLine -like '*\\antigravity-updater\\*' -or $_.CommandLine -like '*/antigravity-updater/*'))",
            "  )",
            "} | Select-Object ProcessId, Name, ExecutablePath, CommandLine);",
            "if ($procs.Count -gt 0) { $procs | ConvertTo-Json -Compress }"
        ].join(' ');
        const raw = execFileSyncFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true
        });
        const trimmed = String(raw || '').trim();
        if (!trimmed) {
            return { ok: true, running: false, pids: [], error: '' };
        }
        const parsed = JSON.parse(trimmed);
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        const matchedPids = rows
            .filter((proc) => isUpdaterInstallerProcess(proc, { excludePids: cleanExcludePids }))
            .map((proc) => Number(proc.ProcessId));
        return { ok: true, running: matchedPids.length > 0, pids: matchedPids, error: '' };
    } catch (err) {
        return {
            ok: false,
            running: false,
            pids: [],
            error: err && err.message ? err.message : String(err)
        };
    }
}

export function isUpdaterInstallerRunningWindows(options = {}) {
    const res = probeUpdaterInstallerWindows(options);
    return Boolean(res.ok && res.running);
}

function isTargetExeRunningWindows(exePath) {
    if (process.platform !== 'win32' || !exePath) return false;
    const expected = path.resolve(exePath).toLowerCase();
    try {
        const out = execFileSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                "Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path"
            ],
            { encoding: 'utf8', timeout: 5000, windowsHide: true }
        );
        return out.split(/\r?\n/).map((l) => l.trim().toLowerCase()).some((p) => p === expected);
    } catch {
        return false;
    }
}

async function stopTargetExeGracefullyWindows(exePath, { maxWaitMs = 11000 } = {}) {
    if (process.platform !== 'win32' || !exePath) return true;
    const expected = path.resolve(exePath).replace(/'/g, "''");
    try {
        const psClose = [
            `$target = '${expected}'`,
            "Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path -ieq $target) } | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }"
        ].join('; ');
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psClose], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true
        });
    } catch {}

    const softDeadline = Date.now() + Math.min(6000, maxWaitMs);
    while (Date.now() < softDeadline) {
        if (!isTargetExeRunningWindows(exePath)) return true;
        await sleep(300);
    }

    try {
        const psForce = [
            `$target = '${expected}'`,
            "Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path -ieq $target) } | Stop-Process -Force -ErrorAction SilentlyContinue"
        ].join('; ');
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psForce], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true
        });
    } catch {}

    const hardDeadline = Date.now() + 5000;
    while (Date.now() < hardDeadline) {
        if (!isTargetExeRunningWindows(exePath)) return true;
        await sleep(250);
    }
    return !isTargetExeRunningWindows(exePath);
}

export function parseRepatchArgs(argv) {
    const opts = {
        parentPid: 0,
        asarPath: '',
        prevHash: '',
        prevVersion: '',
        exePath: '',
        reason: 'manual',
        homeDir: os.homedir(),
        timeoutMs: DEFAULT_TIMEOUT_MS,
        pollIntervalMs: 500,
        settleMs: 1500,
        skipRelaunch: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--parent-pid') opts.parentPid = Number(argv[++i]) || 0;
        else if (arg === '--asar') opts.asarPath = argv[++i] || '';
        else if (arg === '--prev-hash') opts.prevHash = argv[++i] || '';
        else if (arg === '--prev-version') opts.prevVersion = argv[++i] || '';
        else if (arg === '--exe') opts.exePath = argv[++i] || '';
        else if (arg === '--reason') opts.reason = argv[++i] || 'manual';
        else if (arg === '--home') opts.homeDir = argv[++i] || os.homedir();
        else if (arg === '--timeout-ms') opts.timeoutMs = Math.max(1000, Number(argv[++i]) || DEFAULT_TIMEOUT_MS);
        else if (arg === '--poll-ms') opts.pollIntervalMs = Math.max(20, Number(argv[++i]) || 500);
        else if (arg === '--settle-ms') opts.settleMs = Math.max(0, Number(argv[++i]) || 1500);
        else if (arg === '--skip-relaunch') opts.skipRelaunch = true;
    }
    return opts;
}

export async function runPostUpdateRepatch(options = {}) {
    const homeDir = options.homeDir || os.homedir();
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const pollMs = Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : 500;
    const settleMs = options.settleMs !== undefined ? Math.max(0, Number(options.settleMs)) : 1500;
    const deadline = Date.now() + timeoutMs;

    const checkParentAlive = options.isParentAlive || isProcessAlive;
    const rawCheckInstaller = options.isInstallerRunning || probeUpdaterInstallerWindows;
    const checkExeRunning = options.isExeRunning || isTargetExeRunningWindows;
    const stopExe = options.stopExe || stopTargetExeGracefullyWindows;
    const launchExe = options.launchExe || ((exe) => spawnDetachedExe(exe));
    const computeAsarHash = options.computeAsarHash || computeFileSha256;
    const readAsarVersion = options.readAsarVersion || readAsarPackageVersion;
    const notifyToast = options.notifyToast || sendUpdateToastWindows;
    const toastTimeoutMs = Number(options.toastTimeoutMs) > 0 ? Number(options.toastTimeoutMs) : DEFAULT_TOAST_TIMEOUT_MS;
    const maxInstallerQueryFailures = Math.max(1, Number(options.maxInstallerQueryFailures) || DEFAULT_MAX_INSTALLER_QUERY_FAILURES);
    const maxAsarReadFailures = Math.max(1, Number(options.maxAsarReadFailures) || DEFAULT_MAX_ASAR_READ_FAILURES);
    const pollInstallerStatus = () => {
        try {
            const res = rawCheckInstaller();
            if (typeof res === 'boolean') {
                return { ok: true, running: res, pids: [], error: '' };
            }
            if (res && typeof res === 'object') {
                return {
                    ok: res.ok !== false,
                    running: Boolean(res.running),
                    pids: Array.isArray(res.pids) ? res.pids : [],
                    error: res.error ? String(res.error) : ''
                };
            }
            return { ok: true, running: Boolean(res), pids: [], error: '' };
        } catch (err) {
            return {
                ok: false,
                running: false,
                pids: [],
                error: err && err.message ? err.message : String(err)
            };
        }
    };
    const runPatchMod = options.runPatchMod || ((mod, asarPath) => {
        const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
        return execFileSync(mod.nodePath, [mod.patcherPath, 'patch', '--if-needed', '--path', asarPath, '--json'], {
            encoding: 'utf8',
            timeout: 60000,
            windowsHide: true,
            env
        });
    });

    const reg0 = readModsRegistry({ homeDir });
    const asarPath = options.asarPath || reg0.asarPath;
    const exePath = options.exePath || reg0.exePath || (asarPath && process.platform === 'win32'
        ? path.resolve(path.dirname(asarPath), '..', 'Antigravity.exe')
        : '');
    const parentPid = Number(options.parentPid) || 0;
    const prevHash = (options.prevHash || '').toLowerCase();
    const prevVersion = options.prevVersion || '';
    const reason = options.reason || 'unknown';

    appendAutoPatchLog('START', { reason, parentPid, asarPath, prevVersion, prevHash: prevHash.slice(0, 12), timeoutMs }, { homeDir });

    if (!asarPath) {
        appendAutoPatchLog('ABORT_NO_ASAR', {}, { homeDir });
        return { ok: false, outcome: 'no_asar_path' };
    }

    if (!acquireActiveLock({ homeDir, staleMs: timeoutMs + 30000 })) {
        appendAutoPatchLog('SKIP_ACTIVE_LOCK', { reason }, { homeDir });
        return { ok: true, outcome: 'skipped_active_lock' };
    }

    let toastTriggered = false;
    let toastPromise = null;
    const triggerUpdateToast = () => {
        if (reason !== 'before-quit-for-update' || options.skipToast || toastTriggered) return;
        toastTriggered = true;
        try {
            toastPromise = Promise.resolve(notifyToast({
                title: UPDATE_TOAST_TITLE,
                body: UPDATE_TOAST_BODY,
                timeoutMs: toastTimeoutMs,
                platform: options.platform
            }))
                .then((res) => {
                    const out = res && typeof res === 'object' ? res : { ok: Boolean(res) };
                    if (out.ok) {
                        appendAutoPatchLog('UPDATE_TOAST_OK', { aumid: out.aumid || '' }, { homeDir });
                    } else if (out.timedOut) {
                        appendAutoPatchLog('UPDATE_TOAST_TIMEOUT', { timeoutMs: toastTimeoutMs }, { homeDir });
                    } else if (out.skipped) {
                        appendAutoPatchLog('UPDATE_TOAST_SKIPPED', { reason: out.reason || 'skipped', aumid: out.aumid || '' }, { homeDir });
                    } else {
                        appendAutoPatchLog('UPDATE_TOAST_ERROR', { error: out.error || 'toast_failed', aumid: out.aumid || '' }, { homeDir });
                    }
                    return out;
                })
                .catch((err) => {
                    const msg = err && err.message ? err.message : String(err);
                    appendAutoPatchLog('UPDATE_TOAST_ERROR', { error: msg }, { homeDir });
                    return { ok: false, error: msg };
                });
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            appendAutoPatchLog('UPDATE_TOAST_ERROR', { error: msg }, { homeDir });
            toastPromise = Promise.resolve({ ok: false, error: msg });
        }
    };
    const flushToast = async () => {
        if (!toastPromise) return;
        const p = toastPromise;
        toastPromise = null;
        await p.catch(() => {});
    };

    try {
        // 1. Wait for current Antigravity parent PID to exit
        if (parentPid > 0) {
            appendAutoPatchLog('WAIT_PARENT', { parentPid }, { homeDir });
            while (Date.now() < deadline && checkParentAlive(parentPid)) {
                await sleep(pollMs);
            }
            if (checkParentAlive(parentPid)) {
                appendAutoPatchLog('TIMEOUT_PARENT_ALIVE', { parentPid }, { homeDir });
                return { ok: false, outcome: 'timeout_parent_alive' };
            }
        }

        // 2. Wait for app.asar hash or version to change (meaning NSIS wrote the updated archive)
        appendAutoPatchLog('WAIT_ASAR_CHANGE', { prevVersion, prevHash: prevHash.slice(0, 12) }, { homeDir });
        let newHash = '';
        let newVersion = '';
        let asarChanged = false;
        let lastStableStamp = '';
        let stableCount = 0;
        let consecutiveReadFailures = 0;
        let lastReadError = '';

        while (Date.now() < deadline) {
            if (fs.existsSync(asarPath)) {
                const stamp = computeAsarStamp(asarPath);
                if (stamp && stamp === lastStableStamp) {
                    stableCount += 1;
                } else {
                    lastStableStamp = stamp;
                    stableCount = 0;
                }
                if (stableCount >= 1) {
                    let curHash = '';
                    let hashFailed = false;
                    try {
                        curHash = String(computeAsarHash(asarPath) || '').toLowerCase();
                        consecutiveReadFailures = 0;
                    } catch (err) {
                        hashFailed = true;
                        consecutiveReadFailures += 1;
                        lastReadError = err && err.message ? err.message : String(err);
                        appendAutoPatchLog('ASAR_READ_ERROR', {
                            attempt: consecutiveReadFailures,
                            maxAttempts: maxAsarReadFailures,
                            error: lastReadError
                        }, { homeDir });
                    }
                    const curVersion = readAsarVersion(asarPath);
                    const hashChanged = Boolean(prevHash) && Boolean(curHash) && curHash !== prevHash;
                    const versionChanged = Boolean(prevVersion) && curVersion !== 'unknown' && curVersion !== prevVersion;
                    const noBaseline = !prevHash && !prevVersion;
                    if (hashChanged || versionChanged || (!hashFailed && noBaseline)) {
                        newHash = curHash;
                        newVersion = curVersion;
                        asarChanged = true;
                        if (hashFailed) {
                            appendAutoPatchLog('ASAR_HASH_FALLBACK', {
                                reason: 'version_changed_hash_failed',
                                newVersion,
                                error: lastReadError
                            }, { homeDir });
                        }
                        break;
                    }
                    if (hashFailed && consecutiveReadFailures >= maxAsarReadFailures) {
                        if (stamp && reg0.patchedAsarStamp && stamp !== reg0.patchedAsarStamp) {
                            newHash = '';
                            newVersion = curVersion || 'unknown';
                            asarChanged = true;
                            appendAutoPatchLog('ASAR_HASH_FALLBACK', {
                                reason: 'stamp_changed_hash_failed',
                                stamp,
                                newVersion,
                                failures: consecutiveReadFailures,
                                error: lastReadError
                            }, { homeDir });
                            break;
                        }
                        appendAutoPatchLog('ASAR_READ_FALLBACK_ABORT', {
                            failures: consecutiveReadFailures,
                            error: lastReadError
                        }, { homeDir });
                        return { ok: false, outcome: 'asar_read_failed', error: lastReadError };
                    }
                }
            }
            await sleep(pollMs);
        }

        if (!asarChanged) {
            appendAutoPatchLog('TIMEOUT_ASAR_UNCHANGED', { prevVersion, prevHash: prevHash.slice(0, 12) }, { homeDir });
            return { ok: false, outcome: 'timeout_asar_unchanged' };
        }

        // 3. Wait for NSIS installer.exe to finish (bounded fallback on query failure)
        appendAutoPatchLog('WAIT_INSTALLER', { newVersion, newHash: newHash.slice(0, 12) }, { homeDir });
        let consecutiveQueryFailures = 0;
        let lastQueryError = '';
        let installerRunning = false;
        let queryFallback = false;

        while (Date.now() < deadline) {
            const probe = pollInstallerStatus();
            if (!probe.ok) {
                consecutiveQueryFailures += 1;
                lastQueryError = probe.error || 'installer_query_failed';
                appendAutoPatchLog('INSTALLER_QUERY_ERROR', {
                    attempt: consecutiveQueryFailures,
                    maxAttempts: maxInstallerQueryFailures,
                    error: lastQueryError
                }, { homeDir });
                if (consecutiveQueryFailures >= maxInstallerQueryFailures) {
                    queryFallback = true;
                    installerRunning = false;
                    appendAutoPatchLog('INSTALLER_QUERY_FALLBACK', {
                        reason: 'consecutive_query_failures',
                        failures: consecutiveQueryFailures,
                        error: lastQueryError
                    }, { homeDir });
                    break;
                }
                await sleep(pollMs);
                continue;
            }
            consecutiveQueryFailures = 0;
            installerRunning = probe.running;
            if (!installerRunning) {
                break;
            }
            await sleep(pollMs);
        }
        if (!queryFallback && installerRunning) {
            appendAutoPatchLog('TIMEOUT_INSTALLER_RUNNING', { newVersion }, { homeDir });
            return { ok: false, outcome: 'timeout_installer_running' };
        }
        if (!queryFallback && consecutiveQueryFailures > 0) {
            appendAutoPatchLog('INSTALLER_QUERY_FALLBACK', {
                reason: 'deadline_on_query_errors',
                failures: consecutiveQueryFailures,
                error: lastQueryError
            }, { homeDir });
        }
        if (settleMs > 0) {
            await sleep(settleMs);
        }

        // Re-read final pre-patch hash & version after installer settled
        if (fs.existsSync(asarPath)) {
            try {
                const finalHash = String(computeAsarHash(asarPath) || '').toLowerCase();
                if (finalHash) newHash = finalHash;
            } catch (err) {
                appendAutoPatchLog('ASAR_REREAD_ERROR', { error: err && err.message ? err.message : String(err) }, { homeDir });
            }
            const finalVersion = readAsarVersion(asarPath);
            if (finalVersion && finalVersion !== 'unknown') {
                newVersion = finalVersion;
            }
        }

        // 4. Per-version lock check (prevents any relaunch loop)
        const lockKey = makeVersionLockKey(newVersion, newHash);
        if (hasVersionLock(lockKey, { homeDir })) {
            appendAutoPatchLog('SKIP_VERSION_LOCKED', { lockKey, newVersion, newHash: newHash.slice(0, 12) }, { homeDir });
            return { ok: true, outcome: 'skipped_version_locked', lockKey };
        }

        // 5. Check registered mods
        const mods = listOrderedRegisteredMods({ homeDir, requireExists: true });
        if (mods.length === 0) {
            appendAutoPatchLog('SKIP_NO_REGISTERED_MODS', { lockKey }, { homeDir });
            writeVersionLock(lockKey, { version: newVersion, hash: newHash, status: 'no_mods' }, { homeDir });
            return { ok: true, outcome: 'no_registered_mods', lockKey };
        }

        // Acquire per-version lock BEFORE closing/patching/relaunching
        writeVersionLock(lockKey, {
            version: newVersion,
            hash: newHash,
            status: 'in_progress',
            mods: mods.map((m) => m.name)
        }, { homeDir });

        // 6. Close freshly-launched stock Antigravity.exe if NSIS --force-run started it
        let closedNewInstance = false;
        if (exePath && checkExeRunning(exePath)) {
            appendAutoPatchLog('CLOSE_NEW_INSTANCE', { exePath }, { homeDir });
            triggerUpdateToast();
            const stopped = await stopExe(exePath);
            closedNewInstance = stopped;
            if (!stopped) {
                writeVersionLock(lockKey, { version: newVersion, hash: newHash, status: 'failed_close' }, { homeDir });
                appendAutoPatchLog('ERROR_CLOSE_FAILED', { exePath }, { homeDir });
                return { ok: false, outcome: 'failed_to_close_new_instance', lockKey };
            }
        }

        // 7. Patch every registered mod in canonical order
        triggerUpdateToast();
        const modResults = [];
        let anySucceeded = false;
        for (const mod of mods) {
            try {
                const rawOut = runPatchMod(mod, asarPath);
                let parsed = null;
                try { parsed = JSON.parse(String(rawOut || '').trim()); } catch {}
                anySucceeded = true;
                modResults.push({ name: mod.name, ok: true, result: parsed || String(rawOut || '').trim() });
                appendAutoPatchLog('PATCH_MOD_OK', { name: mod.name, status: parsed && parsed.status }, { homeDir });
            } catch (err) {
                const msg = err && err.message ? err.message : String(err);
                modResults.push({ name: mod.name, ok: false, error: msg });
                appendAutoPatchLog('PATCH_MOD_ERROR', { name: mod.name, error: msg }, { homeDir });
            }
        }

        // Refresh registry stamp after patching
        const regNow = readModsRegistry({ homeDir });
        writeModsRegistry({
            ...regNow,
            asarPath,
            exePath: exePath || regNow.exePath,
            patchedAsarStamp: computeAsarStamp(asarPath)
        }, { homeDir });

        // 8. Repair shortcuts if backup layer is enabled
        let shortcutRepair = { repaired: false };
        if (regNow.shortcutsEnabled && !options.skipShortcutRepair) {
            try {
                shortcutRepair = repairConfiguredShortcuts({ homeDir });
            } catch (err) {
                appendAutoPatchLog('SHORTCUT_REPAIR_ERROR', { error: err.message }, { homeDir });
            }
        }

        writeVersionLock(lockKey, {
            version: newVersion,
            hash: newHash,
            status: anySucceeded ? 'completed' : 'failed_patch',
            modResults: modResults.map((r) => ({ name: r.name, ok: r.ok }))
        }, { homeDir });

        // 9. Relaunch patched Antigravity.exe ONCE
        let relaunched = false;
        if (!options.skipRelaunch && exePath && fs.existsSync(exePath)) {
            launchExe(exePath);
            relaunched = true;
            appendAutoPatchLog('RELAUNCHED', { exePath, lockKey, closedNewInstance }, { homeDir });
        }

        await flushToast();
        appendAutoPatchLog('DONE', { lockKey, anySucceeded, relaunched, shortcutRepaired: Boolean(shortcutRepair.repaired) }, { homeDir });
        return {
            ok: anySucceeded,
            outcome: 'patched',
            lockKey,
            newVersion,
            newHash,
            modResults,
            shortcutRepair,
            relaunched
        };
    } catch (err) {
        appendAutoPatchLog('ERROR_UNEXPECTED', { error: err && err.message ? err.message : String(err) }, { homeDir });
        return { ok: false, outcome: 'error', error: err && err.message ? err.message : String(err) };
    } finally {
        await flushToast();
        releaseActiveLock({ homeDir });
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    const opts = parseRepatchArgs(process.argv.slice(2));
    runPostUpdateRepatch(opts)
        .then((res) => process.exit(res && res.ok ? 0 : 1))
        .catch(() => process.exit(1));
}
