import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import {
    appendAutoPatchLog,
    computeAsarStamp,
    listOrderedRegisteredMods,
    readModsRegistry,
    repairConfiguredShortcuts,
    spawnDetachedExe,
    writeModsRegistry
} from './autopatch.mjs';
import {
    PATCH_MARKER,
    computeExpectedPayloadHash,
    extractPayloadHash
} from './patcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SELF_PATCHER_PATH = path.resolve(path.join(__dirname, 'patcher.mjs'));
const requireMod = createRequire(import.meta.url);

function areRegisteredModsUpToDate(asarPath, mods, homeDir) {
    let utils;
    try {
        asar.uncache(asarPath);
        utils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
    } catch {
        return false;
    }

    for (const mod of mods) {
        const resolvedPatcher = path.resolve(mod.patcherPath);
        let modApi = null;
        if (resolvedPatcher === SELF_PATCHER_PATH) {
            modApi = { PATCH_MARKER, computeExpectedPayloadHash, extractPayloadHash };
        } else {
            try {
                const loaded = requireMod(resolvedPatcher);
                if (loaded && typeof loaded.computeExpectedPayloadHash === 'function' && typeof loaded.extractPayloadHash === 'function') {
                    modApi = loaded;
                }
            } catch {
                modApi = null;
            }
        }

        if (modApi) {
            try {
                const expectedHash = modApi.computeExpectedPayloadHash();
                const installedHash = modApi.extractPayloadHash(utils);
                const markerOk = !modApi.PATCH_MARKER || utils.includes(modApi.PATCH_MARKER);
                if (!markerOk || !expectedHash || !installedHash || installedHash !== expectedHash) {
                    return false;
                }
                continue;
            } catch {
                return false;
            }
        }

        try {
            const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
            const out = execFileSync(mod.nodePath, [mod.patcherPath, 'status', '--path', asarPath, '--json'], {
                encoding: 'utf8',
                timeout: 15000,
                windowsHide: true,
                env
            });
            const st = JSON.parse(out);
            if (!st || st.state !== 'patched' || st.needsUpgrade || !st.expectedPayloadHash || st.payloadHash !== st.expectedPayloadHash) {
                return false;
            }
        } catch {
            return false;
        }
    }
    return true;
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
            { encoding: 'utf8', timeout: 4000, windowsHide: true }
        );
        return out.split(/\r?\n/).map((l) => l.trim().toLowerCase()).some((p) => p === expected);
    } catch {
        return false;
    }
}

export function runSilentLaunch(options = {}) {
    const homeDir = options.homeDir || os.homedir();
    const checkOnly = Boolean(options.checkOnly);
    const launchArgs = Array.isArray(options.launchArgs) ? options.launchArgs : [];
    const checkExeRunning = options.isExeRunning || isTargetExeRunningWindows;
    const launchExe = options.launchExe || ((exe, args) => spawnDetachedExe(exe, args));
    const runPatchMod = options.runPatchMod || ((mod, asarPath) => {
        const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
        return execFileSync(mod.nodePath, [mod.patcherPath, 'patch', '--if-needed', '--path', asarPath, '--json'], {
            encoding: 'utf8',
            timeout: 60000,
            windowsHide: true,
            env
        });
    });

    const reg = readModsRegistry({ homeDir });
    const asarPath = options.asarPath || reg.asarPath;
    const exePath = options.exePath || reg.exePath || (asarPath && process.platform === 'win32'
        ? path.resolve(path.dirname(asarPath), '..', 'Antigravity.exe')
        : '');

    const mods = listOrderedRegisteredMods({ homeDir, requireExists: true });
    let patched = false;
    let fastPath = false;

    if (asarPath && fs.existsSync(asarPath) && mods.length > 0) {
        const currentStamp = computeAsarStamp(asarPath);
        if (
            currentStamp &&
            reg.patchedAsarStamp &&
            currentStamp === reg.patchedAsarStamp &&
            areRegisteredModsUpToDate(asarPath, mods, homeDir)
        ) {
            fastPath = true;
        } else {
            appendAutoPatchLog('SILENT_LAUNCH_DRIFT', {
                checkOnly,
                asarPath,
                expectedStamp: reg.patchedAsarStamp,
                currentStamp
            }, { homeDir });

            const running = exePath ? checkExeRunning(exePath) : false;
            if (!running) {
                for (const mod of mods) {
                    try {
                        runPatchMod(mod, asarPath);
                        patched = true;
                        appendAutoPatchLog('SILENT_LAUNCH_PATCH_OK', { name: mod.name }, { homeDir });
                    } catch (err) {
                        appendAutoPatchLog('SILENT_LAUNCH_PATCH_ERROR', {
                            name: mod.name,
                            error: err && err.message ? err.message : String(err)
                        }, { homeDir });
                    }
                }
                writeModsRegistry({
                    ...readModsRegistry({ homeDir }),
                    asarPath,
                    exePath: exePath || reg.exePath,
                    patchedAsarStamp: computeAsarStamp(asarPath)
                }, { homeDir });
                if (reg.shortcutsEnabled && !options.skipShortcutRepair) {
                    try { repairConfiguredShortcuts({ homeDir }); } catch {}
                }
            } else {
                appendAutoPatchLog('SILENT_LAUNCH_SKIP_RUNNING', { exePath }, { homeDir });
            }
        }
    }

    let launched = false;
    if (!checkOnly && exePath && fs.existsSync(exePath)) {
        launchExe(exePath, launchArgs);
        launched = true;
    }

    return { ok: true, fastPath, patched, launched, checkOnly, exePath, asarPath };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    const argv = process.argv.slice(2);
    const checkOnly = argv.includes('--check-only');
    let homeDir = os.homedir();
    const launchArgs = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--check-only') continue;
        if (argv[i] === '--home') { homeDir = argv[++i] || homeDir; continue; }
        launchArgs.push(argv[i]);
    }
    const res = runSilentLaunch({ checkOnly, homeDir, launchArgs });
    process.exit(res && res.ok ? 0 : 1);
}
