import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export const REGISTRY_FILENAME = '.antigravity-mods-registry.json';
export const LOCKS_FILENAME = '.antigravity-autopatch-locks.json';
export const ACTIVE_LOCK_FILENAME = '.antigravity-autopatch-active.lock';
export const LOG_FILENAME = '.antigravity-autopatch.log';
export const SILENT_VBS_FILENAME = '.antigravity-silent-launch.vbs';
export const LOGON_TASK_NAME = 'AntigravityModsAutoPatchLogon';
export const MAX_LOG_BYTES = 512 * 1024;
export const DEFAULT_TIMEOUT_MS = 180000;

const SAFE_MOD_NAME_RE = /^[a-z0-9._-]{1,64}$/i;
const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,48}$/;

export function getRegistryPath(homeDir = os.homedir()) {
    return path.join(homeDir, REGISTRY_FILENAME);
}

export function getLocksPath(homeDir = os.homedir()) {
    return path.join(homeDir, LOCKS_FILENAME);
}

export function getActiveLockPath(homeDir = os.homedir()) {
    return path.join(homeDir, ACTIVE_LOCK_FILENAME);
}

export function getLogPath(homeDir = os.homedir()) {
    return path.join(homeDir, LOG_FILENAME);
}

export function getSilentVbsPath(homeDir = os.homedir()) {
    return path.join(homeDir, SILENT_VBS_FILENAME);
}

export function isPathInsideTempDir(targetPath) {
    if (!targetPath || typeof targetPath !== 'string') return false;
    try {
        const tmp = path.resolve(os.tmpdir()).toLowerCase();
        const resolved = path.resolve(targetPath).toLowerCase();
        return resolved === tmp || resolved.startsWith(tmp + path.sep);
    } catch {
        return false;
    }
}

export function computeFileSha256(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeAsarStamp(asarPath) {
    try {
        const st = fs.statSync(asarPath);
        return `${st.size}:${Math.trunc(st.mtimeMs)}`;
    } catch {
        return '';
    }
}

export function isSafeAbsoluteFilePath(p, expectedBasenames = null) {
    if (typeof p !== 'string' || !p.trim() || p.includes('\0') || /[\r\n]/.test(p)) return false;
    if (!path.isAbsolute(p)) return false;
    if (expectedBasenames && expectedBasenames.length > 0) {
        const base = path.basename(p).toLowerCase();
        if (!expectedBasenames.includes(base)) return false;
    }
    return true;
}

function writeJsonAtomic(filePath, obj) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    try {
        fs.renameSync(tmp, filePath);
    } catch {
        fs.copyFileSync(tmp, filePath);
        fs.rmSync(tmp, { force: true });
    }
}

export function appendAutoPatchLog(event, detail = {}, { homeDir = os.homedir() } = {}) {
    try {
        const logPath = getLogPath(homeDir);
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        if (fs.existsSync(logPath)) {
            const st = fs.statSync(logPath);
            if (st.size > MAX_LOG_BYTES) {
                const tail = fs.readFileSync(logPath, 'utf8').slice(-Math.floor(MAX_LOG_BYTES / 2));
                fs.writeFileSync(logPath, tail, 'utf8');
            }
        }
        const line = JSON.stringify({
            ts: new Date().toISOString(),
            pid: process.pid,
            event,
            ...detail
        });
        fs.appendFileSync(logPath, line + '\n', 'utf8');
        return logPath;
    } catch {
        return null;
    }
}

function sanitizeModEntry(name, raw) {
    if (!SAFE_MOD_NAME_RE.test(String(name || '')) || !raw || typeof raw !== 'object') return null;
    if (!isSafeAbsoluteFilePath(raw.patcherPath, ['patcher.mjs'])) return null;
    if (!isSafeAbsoluteFilePath(raw.nodePath, ['node.exe', 'node'])) return null;
    const repatcherPath = isSafeAbsoluteFilePath(raw.repatcherPath, ['post-update-repatch.mjs'])
        ? raw.repatcherPath
        : path.join(path.dirname(raw.patcherPath), 'post-update-repatch.mjs');
    const silentLaunchPath = isSafeAbsoluteFilePath(raw.silentLaunchPath, ['silent-launch.mjs'])
        ? raw.silentLaunchPath
        : path.join(path.dirname(raw.patcherPath), 'silent-launch.mjs');
    const version = (typeof raw.version === 'string' && SAFE_VERSION_RE.test(raw.version)) ? raw.version : '0.0.0';
    const order = Number.isFinite(Number(raw.order)) ? Math.trunc(Number(raw.order)) : 50;
    return {
        name: String(name),
        patcherPath: raw.patcherPath,
        repatcherPath,
        silentLaunchPath,
        nodePath: raw.nodePath,
        version,
        order,
        registeredAt: typeof raw.registeredAt === 'string' ? raw.registeredAt : new Date().toISOString()
    };
}

export function readModsRegistry({ homeDir = os.homedir() } = {}) {
    const empty = {
        schemaVersion: 1,
        updatedAt: null,
        asarPath: '',
        exePath: '',
        patchedAsarStamp: '',
        shortcutsEnabled: false,
        shortcutPaths: [],
        logonTaskEnabled: false,
        mods: {}
    };
    const file = getRegistryPath(homeDir);
    if (!fs.existsSync(file)) return empty;
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object') return empty;
        const cleanMods = {};
        if (parsed.mods && typeof parsed.mods === 'object') {
            for (const [k, v] of Object.entries(parsed.mods)) {
                const entry = sanitizeModEntry(k, v);
                if (entry) cleanMods[entry.name] = entry;
            }
        }
        return {
            schemaVersion: 1,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
            asarPath: isSafeAbsoluteFilePath(parsed.asarPath) ? parsed.asarPath : '',
            exePath: isSafeAbsoluteFilePath(parsed.exePath) ? parsed.exePath : '',
            patchedAsarStamp: typeof parsed.patchedAsarStamp === 'string' ? parsed.patchedAsarStamp : '',
            shortcutsEnabled: Boolean(parsed.shortcutsEnabled),
            shortcutPaths: Array.isArray(parsed.shortcutPaths)
                ? parsed.shortcutPaths.filter((p) => isSafeAbsoluteFilePath(p))
                : [],
            logonTaskEnabled: Boolean(parsed.logonTaskEnabled),
            mods: cleanMods
        };
    } catch {
        return empty;
    }
}

export function writeModsRegistry(registry, { homeDir = os.homedir() } = {}) {
    const next = {
        ...readModsRegistry({ homeDir }),
        ...registry,
        schemaVersion: 1,
        updatedAt: new Date().toISOString()
    };
    writeJsonAtomic(getRegistryPath(homeDir), next);
    return next;
}

export function listOrderedRegisteredMods({ homeDir = os.homedir(), requireExists = true } = {}) {
    const reg = readModsRegistry({ homeDir });
    return Object.values(reg.mods)
        .filter((m) => !requireExists || (fs.existsSync(m.patcherPath) && fs.existsSync(m.nodePath)))
        .sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name));
}

export function registerModInRegistry(modInfo, { asarPath = '', homeDir = os.homedir(), forceRegistry = false } = {}) {
    if (!forceRegistry && asarPath && isPathInsideTempDir(asarPath) && path.resolve(homeDir) === path.resolve(os.homedir())) {
        return null;
    }
    const reg = readModsRegistry({ homeDir });
    const entry = sanitizeModEntry(modInfo.name, {
        ...modInfo,
        nodePath: modInfo.nodePath || process.execPath,
        registeredAt: new Date().toISOString()
    });
    if (!entry) return null;
    reg.mods[entry.name] = entry;
    if (asarPath && isSafeAbsoluteFilePath(asarPath)) {
        reg.asarPath = asarPath;
        reg.patchedAsarStamp = computeAsarStamp(asarPath);
        const derivedExe = process.platform === 'win32'
            ? path.resolve(path.dirname(asarPath), '..', 'Antigravity.exe')
            : '';
        if (derivedExe && isSafeAbsoluteFilePath(derivedExe)) {
            reg.exePath = derivedExe;
        }
    }
    return writeModsRegistry(reg, { homeDir });
}

export function unregisterModFromRegistry(modName, { asarPath = '', homeDir = os.homedir(), forceRegistry = false } = {}) {
    if (!forceRegistry && asarPath && isPathInsideTempDir(asarPath) && path.resolve(homeDir) === path.resolve(os.homedir())) {
        return null;
    }
    const file = getRegistryPath(homeDir);
    if (!fs.existsSync(file)) return null;
    const reg = readModsRegistry({ homeDir });
    if (Object.prototype.hasOwnProperty.call(reg.mods, modName)) {
        delete reg.mods[modName];
    }
    if (asarPath && isSafeAbsoluteFilePath(asarPath) && reg.asarPath === asarPath) {
        reg.patchedAsarStamp = computeAsarStamp(asarPath);
    }
    return writeModsRegistry(reg, { homeDir });
}

/* ---- Per-version lock file (prevents any relaunch loop) ---- */

export function makeVersionLockKey(appVersion, asarHash) {
    const ver = (typeof appVersion === 'string' && appVersion.trim()) ? appVersion.trim() : 'unknown';
    const hash12 = (typeof asarHash === 'string' && asarHash.length >= 12) ? asarHash.slice(0, 12).toLowerCase() : 'nohash';
    return `${ver}-${hash12}`;
}

export function readVersionLocks({ homeDir = os.homedir() } = {}) {
    const file = getLocksPath(homeDir);
    if (!fs.existsSync(file)) return { schemaVersion: 1, entries: {} };
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
            return { schemaVersion: 1, entries: parsed.entries };
        }
    } catch {}
    return { schemaVersion: 1, entries: {} };
}

export function hasVersionLock(lockKey, { homeDir = os.homedir() } = {}) {
    const locks = readVersionLocks({ homeDir });
    return Boolean(locks.entries && locks.entries[lockKey]);
}

export function writeVersionLock(lockKey, meta = {}, { homeDir = os.homedir() } = {}) {
    const locks = readVersionLocks({ homeDir });
    const entries = { ...locks.entries };
    entries[lockKey] = {
        key: lockKey,
        timestamp: new Date().toISOString(),
        pid: process.pid,
        ...meta
    };
    // Keep most recent 40 version lock entries
    const keys = Object.keys(entries);
    if (keys.length > 40) {
        keys.sort((a, b) => String(entries[a].timestamp || '').localeCompare(String(entries[b].timestamp || '')));
        for (const oldKey of keys.slice(0, keys.length - 40)) {
            delete entries[oldKey];
        }
    }
    const next = { schemaVersion: 1, entries };
    writeJsonAtomic(getLocksPath(homeDir), next);
    return entries[lockKey];
}

export function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err && err.code === 'EPERM';
    }
}

export function acquireActiveLock({ homeDir = os.homedir(), staleMs = DEFAULT_TIMEOUT_MS + 30000 } = {}) {
    const lockPath = getActiveLockPath(homeDir);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            try {
                fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
            } finally {
                fs.closeSync(fd);
            }
            return true;
        } catch (err) {
            if (!err || err.code !== 'EEXIST') return false;
            try {
                const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                const age = Date.now() - Number(raw.startedAt || 0);
                const alive = raw && Number.isInteger(raw.pid) && isProcessAlive(raw.pid);
                if (!alive || age > staleMs) {
                    fs.rmSync(lockPath, { force: true });
                    continue;
                }
            } catch {
                fs.rmSync(lockPath, { force: true });
                continue;
            }
            return false;
        }
    }
    return false;
}

export function releaseActiveLock({ homeDir = os.homedir() } = {}) {
    const lockPath = getActiveLockPath(homeDir);
    try {
        if (!fs.existsSync(lockPath)) return;
        const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (!raw || raw.pid === process.pid) {
            fs.rmSync(lockPath, { force: true });
        }
    } catch {
        try { fs.rmSync(lockPath, { force: true }); } catch {}
    }
}

/* ---- Windows Shortcut & Opt-In AtLogon Scheduled Task Helpers ---- */

export function getDefaultWindowsShortcutPaths({ homeDir = os.homedir(), appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming') } = {}) {
    return [
        path.join(homeDir, 'Desktop', 'Antigravity.lnk'),
        path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity.lnk')
    ];
}

function escapePsSingle(s) {
    return String(s).replace(/'/g, "''");
}

function escapeVbsString(s) {
    return String(s).replace(/"/g, '""');
}

export function writeSilentLaunchVbs({ nodePath, silentLaunchPath, homeDir = os.homedir() }) {
    const vbsPath = getSilentVbsPath(homeDir);
    const cmd = `""${escapeVbsString(nodePath)}"" ""${escapeVbsString(silentLaunchPath)}""`;
    const content = [
        'Option Explicit',
        'Dim sh, extraArgs, i',
        'Set sh = CreateObject("WScript.Shell")',
        'extraArgs = ""',
        'For i = 0 To WScript.Arguments.Count - 1',
        '    extraArgs = extraArgs & " """ & Replace(WScript.Arguments(i), """", """""") & """"',
        'Next',
        `sh.Run "${cmd}" & extraArgs, 0, False`,
        ''
    ].join('\r\n');
    fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
    fs.writeFileSync(vbsPath, content, 'utf8');
    return vbsPath;
}

export function setWindowsShortcuts({
    shortcutPaths,
    targetPath,
    argumentsStr = '',
    workingDirectory = '',
    iconLocation = '',
    description = 'Antigravity'
}) {
    if (process.platform !== 'win32') {
        return { supported: false, updated: [] };
    }
    const updated = [];
    const wscriptExe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'wscript.exe');
    const resolvedTarget = targetPath === 'wscript' ? wscriptExe : targetPath;
    for (const lnkPath of shortcutPaths) {
        if (!lnkPath) continue;
        fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
        const ps = [
            '$sh = New-Object -ComObject WScript.Shell',
            `$s = $sh.CreateShortcut('${escapePsSingle(lnkPath)}')`,
            `$s.TargetPath = '${escapePsSingle(resolvedTarget)}'`,
            `$s.Arguments = '${escapePsSingle(argumentsStr)}'`,
            workingDirectory ? `$s.WorkingDirectory = '${escapePsSingle(workingDirectory)}'` : '',
            iconLocation ? `$s.IconLocation = '${escapePsSingle(iconLocation)}'` : '',
            `$s.Description = '${escapePsSingle(description)}'`,
            '$s.Save()'
        ].filter(Boolean).join('; ');
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
            encoding: 'utf8',
            timeout: 10000,
            windowsHide: true
        });
        updated.push(lnkPath);
    }
    return { supported: true, updated };
}

export function configureLogonScheduledTask({ enable = false, vbsPath = '', taskName = LOGON_TASK_NAME } = {}) {
    if (process.platform !== 'win32') {
        return { supported: false, enabled: false };
    }
    if (!enable) {
        try {
            execFileSync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
                encoding: 'utf8',
                timeout: 10000,
                windowsHide: true,
                stdio: 'pipe'
            });
        } catch {}
        return { supported: true, enabled: false, taskName };
    }
    const wscriptExe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'wscript.exe');
    const tr = `"${wscriptExe}" //B //Nologo "${vbsPath}" --check-only`;
    execFileSync('schtasks.exe', ['/Create', '/TN', taskName, '/TR', tr, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        stdio: 'pipe'
    });
    return { supported: true, enabled: true, taskName };
}

export function isLogonTaskInstalled(taskName = LOGON_TASK_NAME) {
    if (process.platform !== 'win32') return false;
    try {
        execFileSync('schtasks.exe', ['/Query', '/TN', taskName], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true,
            stdio: 'pipe'
        });
        return true;
    } catch {
        return false;
    }
}

export function enableAutoPatchSetup({
    asarPath,
    nodePath = process.execPath,
    silentLaunchPath,
    shortcutPaths = null,
    withLogonTask = false,
    homeDir = os.homedir()
}) {
    const exePath = process.platform === 'win32'
        ? path.resolve(path.dirname(asarPath), '..', 'Antigravity.exe')
        : '';
    const vbsPath = writeSilentLaunchVbs({ nodePath, silentLaunchPath, homeDir });
    const targets = shortcutPaths && shortcutPaths.length > 0
        ? shortcutPaths
        : getDefaultWindowsShortcutPaths({ homeDir });
    const shortcutRes = setWindowsShortcuts({
        shortcutPaths: targets,
        targetPath: 'wscript',
        argumentsStr: `//B //Nologo "${vbsPath}"`,
        workingDirectory: exePath ? path.dirname(exePath) : '',
        iconLocation: exePath ? `${exePath},0` : '',
        description: 'Antigravity (Auto-Patch Silent Launcher)'
    });
    const taskRes = withLogonTask
        ? configureLogonScheduledTask({ enable: true, vbsPath })
        : { supported: process.platform === 'win32', enabled: false, taskName: LOGON_TASK_NAME };

    const reg = readModsRegistry({ homeDir });
    const nextReg = writeModsRegistry({
        ...reg,
        asarPath: asarPath || reg.asarPath,
        exePath: exePath || reg.exePath,
        shortcutsEnabled: Boolean(shortcutRes.supported),
        shortcutPaths: shortcutRes.updated,
        logonTaskEnabled: Boolean(taskRes.enabled)
    }, { homeDir });

    appendAutoPatchLog('AUTOPATCH_ENABLED', {
        vbsPath,
        shortcuts: shortcutRes.updated,
        withLogonTask: Boolean(withLogonTask)
    }, { homeDir });

    return {
        enabled: true,
        vbsPath,
        shortcuts: shortcutRes.updated,
        logonTaskEnabled: Boolean(taskRes.enabled),
        registryPath: getRegistryPath(homeDir),
        registry: nextReg
    };
}

export function disableAutoPatchSetup({
    asarPath = '',
    shortcutPaths = null,
    homeDir = os.homedir()
} = {}) {
    const reg = readModsRegistry({ homeDir });
    const resolvedAsar = asarPath || reg.asarPath;
    const exePath = reg.exePath || (resolvedAsar && process.platform === 'win32'
        ? path.resolve(path.dirname(resolvedAsar), '..', 'Antigravity.exe')
        : '');
    const targets = (shortcutPaths && shortcutPaths.length > 0)
        ? shortcutPaths
        : (reg.shortcutPaths && reg.shortcutPaths.length > 0 ? reg.shortcutPaths : getDefaultWindowsShortcutPaths({ homeDir }));

    const restoredShortcuts = [];
    if (process.platform === 'win32' && exePath) {
        const existingTargets = targets.filter((p) => fs.existsSync(p));
        if (existingTargets.length > 0) {
            const res = setWindowsShortcuts({
                shortcutPaths: existingTargets,
                targetPath: exePath,
                argumentsStr: '',
                workingDirectory: path.dirname(exePath),
                iconLocation: `${exePath},0`,
                description: 'Antigravity'
            });
            restoredShortcuts.push(...res.updated);
        }
    }

    configureLogonScheduledTask({ enable: false });
    const vbsPath = getSilentVbsPath(homeDir);
    try { fs.rmSync(vbsPath, { force: true }); } catch {}

    writeModsRegistry({
        ...reg,
        shortcutsEnabled: false,
        shortcutPaths: [],
        logonTaskEnabled: false
    }, { homeDir });

    appendAutoPatchLog('AUTOPATCH_DISABLED', { restoredShortcuts }, { homeDir });

    return {
        disabled: true,
        restoredShortcuts,
        vbsRemoved: !fs.existsSync(vbsPath),
        logonTaskEnabled: false
    };
}

export function repairConfiguredShortcuts({ homeDir = os.homedir() } = {}) {
    const reg = readModsRegistry({ homeDir });
    if (!reg.shortcutsEnabled || process.platform !== 'win32') {
        return { repaired: false, reason: 'disabled_or_unsupported', updated: [] };
    }
    const mods = listOrderedRegisteredMods({ homeDir, requireExists: true });
    if (mods.length === 0) {
        return { repaired: false, reason: 'no_registered_mods', updated: [] };
    }
    const runner = mods.find((m) => fs.existsSync(m.silentLaunchPath)) || mods[0];
    if (!runner || !fs.existsSync(runner.silentLaunchPath)) {
        return { repaired: false, reason: 'missing_silent_launcher', updated: [] };
    }
    const vbsPath = writeSilentLaunchVbs({
        nodePath: runner.nodePath,
        silentLaunchPath: runner.silentLaunchPath,
        homeDir
    });
    const targets = reg.shortcutPaths && reg.shortcutPaths.length > 0
        ? reg.shortcutPaths
        : getDefaultWindowsShortcutPaths({ homeDir });
    const res = setWindowsShortcuts({
        shortcutPaths: targets,
        targetPath: 'wscript',
        argumentsStr: `//B //Nologo "${vbsPath}"`,
        workingDirectory: reg.exePath ? path.dirname(reg.exePath) : '',
        iconLocation: reg.exePath ? `${reg.exePath},0` : '',
        description: 'Antigravity (Auto-Patch Silent Launcher)'
    });
    appendAutoPatchLog('SHORTCUTS_REPAIRED', { updated: res.updated }, { homeDir });
    return { repaired: true, updated: res.updated };
}

export function spawnDetachedExe(exePath, args = []) {
    const child = spawn(exePath, args, {
        cwd: path.dirname(exePath),
        detached: true,
        stdio: 'ignore',
        windowsHide: false
    });
    if (child && typeof child.unref === 'function') {
        child.unref();
    }
    return child;
}
