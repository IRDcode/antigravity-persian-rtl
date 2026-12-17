import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import {
    DEFAULT_VERSION,
    PACKAGE_VERSION,
    PATCH_MARKER,
    PatchError,
    computeExpectedPayloadHash,
    extractPayloadHash,
    findInjectionAnchor,
    getDefaultAppAsarPath,
    getPatchStatus,
    patchAsar,
    resolveAsarTarget,
    restoreAsar,
    runDoctor
} from '../src/patcher.mjs';
import { computeAsarStamp, getLogPath, readModsRegistry, writeModsRegistry } from '../src/autopatch.mjs';
import { runSilentLaunch } from '../src/silent-launch.mjs';
import {
    UPDATE_TOAST_BODY,
    UPDATE_TOAST_TITLE,
    buildToastPowerShellScript,
    buildUpdateToastXml,
    escapeToastXmlText,
    isUpdaterInstallerProcess,
    isUpdaterInstallerRunningWindows,
    probeUpdaterInstallerWindows,
    runPostUpdateRepatch,
    sendUpdateToastWindows
} from '../src/post-update-repatch.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ag-persian-rtl-'));

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listUnpackedEntries(asarPath) {
    const raw = asar.getRawHeader(asarPath);
    const out = [];
    function walk(node, prefix) {
        for (const [k, v] of Object.entries(node.files || {})) {
            const p = prefix ? `${prefix}/${k}` : k;
            if ('files' in v) walk(v, p);
            else if (v.unpacked) out.push(p);
        }
    }
    walk(raw.header, '');
    return out.sort();
}

async function createSampleAsar(dir, utilsCode, pkgVersion = '2.31.2', { includeFont = false } = {}) {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'antigravity', version: pkgVersion }));
    fs.writeFileSync(path.join(src, 'dist', 'utils.js'), utilsCode);
    if (includeFont) {
        const fontSrc = fileURLToPath(new URL('../src/Vazirmatn-Variable.woff2', import.meta.url));
        fs.copyFileSync(fontSrc, path.join(src, 'dist', 'Vazirmatn-Variable.woff2'));
    }
    const asarPath = path.join(dir, 'app.asar');
    await asar.createPackage(src, asarPath);
    return asarPath;
}

test('synthetic ASAR: patch, idempotent --if-needed, update repatch, and exact_backup restore', async () => {
    const root = tmpDir();
    try {
        const v1Dir = path.join(root, 'v1');
        fs.mkdirSync(v1Dir);
        const asarPath = await createSampleAsar(
            v1Dir,
            'module.exports = (win, url) => {\n    void win.loadURL(url);\n    return win;\n};\n'
        );

        assert.equal(getPatchStatus(asarPath).state, 'unpatched');
        assert.equal(getPatchStatus(asarPath).appVersion, '2.31.2');

        const r1 = patchAsar(asarPath, { ifNeeded: true });
        assert.equal(r1.changed, true);
        assert.equal(getPatchStatus(asarPath).state, 'patched');
        assert.equal(getPatchStatus(asarPath).backupState, 'clean');

        const r2 = patchAsar(asarPath, { ifNeeded: true });
        assert.equal(r2.changed, false);
        assert.equal(r2.status, 'already_patched');

        // Simulate Antigravity auto-update overwriting app.asar while v1 backup exists.
        const v2Src = path.join(root, 'v2src');
        fs.mkdirSync(path.join(v2Src, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(v2Src, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.32.0' }));
        fs.writeFileSync(
            path.join(v2Src, 'dist', 'utils.js'),
            'module.exports = (win, url) => {\n    /* v2 */\n    void win.loadURL(url);\n    return win;\n};\n'
        );
        await asar.createPackage(v2Src, asarPath);
        const v2Hash = sha256File(asarPath);

        assert.equal(getPatchStatus(asarPath).state, 'unpatched');
        const r3 = patchAsar(asarPath, { ifNeeded: true });
        assert.equal(r3.changed, true);
        assert.ok(asar.extractFile(asarPath, 'dist/utils.js').toString('utf8').includes('/* v2 */'));

        const res = restoreAsar(asarPath);
        assert.equal(res.restored, true);
        assert.equal(res.mode, 'exact_backup');
        assert.equal(sha256File(asarPath), v2Hash);
        assert.equal(fs.existsSync(`${asarPath}.bak`), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('recovery fallback: strip_fallback works without .bak and restore is idempotent when already original', async () => {
    const root = tmpDir();
    try {
        const cleanUtils = 'module.exports = (win, url) => {\n    void win.loadURL(url);\n    return win;\n};\n';
        const asarPath = await createSampleAsar(root, cleanUtils);

        patchAsar(asarPath);
        // Simulate missing .bak file.
        fs.rmSync(`${asarPath}.bak`, { force: true });
        assert.equal(getPatchStatus(asarPath).hasBackup, false);

        // Strict backup mode must fail clearly when .bak is absent.
        assert.throws(
            () => restoreAsar(asarPath, { strictBackup: true }),
            err => err instanceof PatchError && err.code === 'NO_BACKUP' && err.fix.length > 0
        );

        // Default self-healing fallback cleanly strips injected payload & font.
        const fallbackRes = restoreAsar(asarPath);
        assert.equal(fallbackRes.restored, true);
        assert.equal(fallbackRes.mode, 'strip_fallback');
        assert.equal(getPatchStatus(asarPath).state, 'unpatched');
        assert.equal(getPatchStatus(asarPath).hasFont, false);
        assert.equal(asar.extractFile(asarPath, 'dist/utils.js').toString('utf8'), cleanUtils);

        // Running restore again returns idempotent already_original.
        const secondRes = restoreAsar(asarPath);
        assert.equal(secondRes.restored, false);
        assert.equal(secondRes.mode, 'already_original');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('error diagnostics: ASAR_NOT_FOUND, ANCHOR_NOT_FOUND, CORRUPT_ASAR, directory --path resolution, and doctor', async () => {
    const root = tmpDir();
    try {
        assert.throws(
            () => patchAsar(path.join(root, 'does-not-exist.asar')),
            err => err instanceof PatchError && err.code === 'ASAR_NOT_FOUND' && err.fix.length > 0
        );

        // Anchor mismatch must abort BEFORE creating .bak or modifying app.asar.
        const noAnchorDir = path.join(root, 'no-anchor');
        fs.mkdirSync(noAnchorDir);
        const noAnchorAsar = await createSampleAsar(noAnchorDir, 'module.exports = () => "changed hook";\n');
        const beforeHash = sha256File(noAnchorAsar);
        assert.throws(
            () => patchAsar(noAnchorAsar),
            err => err instanceof PatchError && err.code === 'ANCHOR_NOT_FOUND' && err.fix.length > 0
        );
        assert.equal(sha256File(noAnchorAsar), beforeHash);
        assert.equal(fs.existsSync(`${noAnchorAsar}.bak`), false);

        // Directory target resolution (<dir>/resources/app.asar).
        const installRoot = path.join(root, 'AntigravityDir');
        const resDir = path.join(installRoot, 'resources');
        fs.mkdirSync(resDir, { recursive: true });
        const dirAsar = await createSampleAsar(resDir, 'module.exports = (win, url) => {\n    void win.loadURL(url);\n    return win;\n};\n');
        assert.equal(resolveAsarTarget(installRoot), dirAsar);

        // Corrupt ASAR detection without throwing inside status/doctor.
        const badAsar = path.join(root, 'corrupt.asar');
        fs.writeFileSync(badAsar, 'not-an-asar-header');
        assert.equal(getPatchStatus(badAsar).state, 'corrupt');
        assert.throws(
            () => patchAsar(badAsar),
            err => err instanceof PatchError && err.code === 'CORRUPT_ASAR'
        );

        // Doctor healthy pass & CLI structured error output.
        const docPass = runDoctor(dirAsar);
        assert.equal(docPass.healthy, true);
        assert.equal(docPass.overall, 'PASS');

        const docFail = runDoctor(path.join(root, 'missing.asar'));
        assert.equal(docFail.healthy, false);
        assert.equal(docFail.overall, 'FAIL');

        let cliOut = '';
        try {
            execFileSync(process.execPath, [fileURLToPath(new URL('../src/patcher.mjs', import.meta.url)), 'bogus', '--json'], { encoding: 'utf8', stdio: 'pipe' });
            assert.fail('Expected invalid command to fail');
        } catch (cliErr) {
            cliOut = cliErr.stderr || cliErr.stdout || '';
        }
        const parsed = JSON.parse(cliOut);
        assert.equal(parsed.code, 'INVALID_COMMAND');
        assert.ok(parsed.fix.length > 0);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('security audit: origin guard, config sanitization, zero network/openExternal, valid client JS', async () => {
    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    try {
        const asarPath = await createSampleAsar(
            root,
            'module.exports = (win, url) => {\n    void win.loadURL(url);\n    return win;\n};\n'
        );
        patchAsar(asarPath);

        const utilsCode = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        assert.ok(!utilsCode.includes('api.github.com'));
        assert.ok(!utilsCode.includes('openExternal'));
        assert.ok(!/\bfetch\s*\(/.test(utilsCode));

        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const cfgPath = path.join(root, '.antigravity-rtl.json');
        fs.writeFileSync(cfgPath, JSON.stringify({
            faFont: '"><img src=x onerror=alert(1)>',
            enFont: 'Inter',
            lh: '99',
            fs: '200',
            evilKey: 'drop'
        }));

        const handlers = {};
        let currentUrl = 'https://evil.example/page';
        let injectedScript = null;
        const win = {
            loadURL() {},
            webContents: {
                on: (ev, fn) => { handlers[ev] = fn; },
                getURL: () => currentUrl,
                executeJavaScript: (code) => { injectedScript = code; return Promise.resolve(); }
            }
        };

        const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
        const mod = { exports: {} };
        new Function('module', 'require', '__dirname', utilsCode)(mod, createRequire(import.meta.url), srcDir);
        mod.exports(win, 'http://127.0.0.1:4000/');

        // 1. Untrusted origin must NOT trigger injection or console config write.
        handlers['dom-ready']();
        assert.equal(injectedScript, null);
        handlers['console-message']({}, 0, 'AG_RTL_SAVE|{"enFont":"HackFont"}');
        handlers['console-message']({ message: 'AG_RTL_SAVE|{"enFont":"HackFont"}' });
        assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).enFont, 'Inter');

        // 2. Local origin triggers injection with sanitized config.
        currentUrl = 'http://127.0.0.1:4000/';
        handlers['dom-ready']();
        assert.ok(injectedScript);
        assert.doesNotThrow(() => new vm.Script(injectedScript), 'Client script must parse cleanly');
        assert.ok(injectedScript.includes('"enFont":"Inter"'));
        assert.ok(injectedScript.includes('"lh":"1.6"'));
        assert.ok(injectedScript.includes('"fs":"16"'));
        assert.ok(injectedScript.includes('[data-ag-rtl-managed="1"][dir="rtl"]'));
        assert.ok(injectedScript.includes('unicode-bidi: isolate !important;'));
        assert.ok(!injectedScript.includes('onerror=alert'));
        assert.ok(!injectedScript.includes('evilKey'));

        // 3. Local origin console-message sanitizes incoming config & drops unknown keys (legacy & object forms).
        handlers['console-message']({}, 0, 'AG_RTL_SAVE|{"fs":"18","faFont":"Vazirmatn","bad":"x","lh":"9.9"}');
        let saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.equal(saved.fs, '18');
        assert.equal(saved.faFont, 'Vazirmatn');
        assert.equal(saved.lh, '1.6');
        assert.equal(saved.bad, undefined);

        handlers['console-message']({ message: 'AG_RTL_SAVE|{"fs":"20","forceRTL":true}' });
        saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.equal(saved.fs, '20');
        assert.equal(saved.forceRTL, true);

        // 4. Antigravity v2.32+ BaseWindow + WebContentsView (hubContents without win.webContents).
        const hubRoot = path.join(root, 'basewindow');
        fs.mkdirSync(hubRoot);
        const hubAsar = await createSampleAsar(
            hubRoot,
            'module.exports = (win, url, hubContents) => {\n    void win.loadURL(url);\n    return win;\n};\n'
        );
        patchAsar(hubAsar);
        const hubUtilsCode = asar.extractFile(hubAsar, 'dist/utils.js').toString('utf8');
        const hubHandlers = {};
        let hubUrl = 'https://evil.example/hub';
        let hubInjected = null;
        const hubWin = { loadURL() {} };
        const hubContents = {
            on: (ev, fn) => { hubHandlers[ev] = fn; },
            getURL: () => hubUrl,
            executeJavaScript: (code) => { hubInjected = code; return Promise.resolve(); }
        };
        const hubMod = { exports: {} };
        new Function('module', 'require', '__dirname', hubUtilsCode)(hubMod, createRequire(import.meta.url), srcDir);
        hubMod.exports(hubWin, 'http://127.0.0.1:4001/', hubContents);
        hubHandlers['dom-ready']();
        assert.equal(hubInjected, null);
        hubUrl = 'http://127.0.0.1:4001/';
        hubHandlers['dom-ready']();
        assert.ok(hubInjected);
        assert.doesNotThrow(() => new vm.Script(hubInjected));

        // 5. Antigravity v2.34+ loadHubWindowUrl(win, url, { skipBootstrapMint }) + Electron 44 console-message object.
        const v234Root = path.join(root, 'v234');
        fs.mkdirSync(v234Root);
        const v234CleanUtils = [
            'function loadHubWindowUrl(win, url) { win.loadedUrl = url; return Promise.resolve(); }',
            'module.exports = (win, url, hubContents, options) => {',
            '    const skipBootstrapMint = Boolean(options?.partition || options?.navigationPolicy);',
            '    void loadHubWindowUrl(win, url, { skipBootstrapMint });',
            '    return win;',
            '};',
            ''
        ].join('\n');
        assert.equal(findInjectionAnchor(v234CleanUtils), 'void loadHubWindowUrl(win, url, { skipBootstrapMint });');
        const v234Asar = await createSampleAsar(v234Root, v234CleanUtils, '2.34.0');
        patchAsar(v234Asar);
        const v234Utils = asar.extractFile(v234Asar, 'dist/utils.js').toString('utf8');
        const v234Handlers = {};
        let v234Url = 'https://127.0.0.1:54321/#t=bootstrap-token';
        let v234Injected = null;
        const v234Contents = {
            on: (ev, fn) => { v234Handlers[ev] = fn; },
            getURL: () => v234Url,
            executeJavaScript: (code) => { v234Injected = code; return Promise.resolve(); }
        };
        const v234Win = {};
        Object.defineProperty(v234Win, 'webContents', { get: () => v234Contents, configurable: true });
        const v234Mod = { exports: {} };
        new Function('module', 'require', '__dirname', v234Utils)(v234Mod, createRequire(import.meta.url), srcDir);
        v234Mod.exports(v234Win, v234Url, v234Contents, {});
        assert.equal(v234Win.loadedUrl, v234Url);
        v234Handlers['dom-ready']();
        assert.ok(v234Injected);
        assert.doesNotThrow(() => new vm.Script(v234Injected));
        v234Handlers['console-message']({ message: 'AG_RTL_SAVE|{"fs":"19","isRTL":true}' }, 'extraArg');
        assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).fs, '19');

        fs.rmSync(`${v234Asar}.bak`, { force: true });
        const v234Restored = restoreAsar(v234Asar);
        assert.equal(v234Restored.mode, 'strip_fallback');
        assert.equal(asar.extractFile(v234Asar, 'dist/utils.js').toString('utf8'), v234CleanUtils);
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevUserProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('bidi-engine clean-room controller: inline-code-start Persian -> RTL, URL skip, non-destructive restoreAll', () => {
    const engineCode = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');

    const makeText = (value) => ({ nodeType: 3, nodeValue: value });
    const makeEl = (tag, childrenOrText, { closestMatch = null, initialDir = null, matchesSel = '' } = {}) => {
        const attrs = new Map();
        if (initialDir !== null) attrs.set('dir', initialDir);
        const childNodes = Array.isArray(childrenOrText)
            ? childrenOrText
            : [makeText(childrenOrText)];
        const collectText = (nodes) => nodes.map(n => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join('');
        return {
            nodeType: 1,
            tagName: tag,
            childNodes,
            get textContent() { return collectText(childNodes); },
            set textContent(v) { childNodes.splice(0, childNodes.length, makeText(v)); },
            value: typeof childrenOrText === 'string' ? childrenOrText : collectText(childNodes),
            getAttribute: (k) => attrs.get(k) ?? null,
            setAttribute: (k, v) => attrs.set(k, v),
            hasAttribute: (k) => attrs.has(k),
            removeAttribute: (k) => attrs.delete(k),
            matches: (sel) => {
                const parts = sel.split(',').map(s => s.trim());
                if (parts.includes(tag.toLowerCase())) return true;
                return matchesSel ? parts.includes(matchesSel) || sel.includes(matchesSel) : false;
            },
            closest: (sel) => (closestMatch && sel.includes(closestMatch) ? {} : null)
        };
    };

    const pFa = makeEl('P', 'این یک متن فارسی با API انگلیسی است.');
    const pInlineCodeStartFa = makeEl('P', [
        makeEl('CODE', 'src/patcher.mjs'),
        makeText(' رو بررسی کردم و خطای '),
        makeEl('CODE', 'EBUSY'),
        makeText(' برطرف شد.')
    ]);
    const pUrlStartFa = makeEl('P', [
        makeEl('A', 'https://github.com/IRDcode'),
        makeText(' این مخزن متن‌باز فارسی است.')
    ]);
    const pRelPathStartFa = makeEl('P', 'src/patcher.mjs را بررسی کردم و خطای EBUSY برطرف شد.');
    const pNumPathFa = makeEl('P', '1. src/patcher.mjs را بررسی کن');
    const pNumUrlFa = makeEl('P', '2) https://example.com/a/b را باز کن');
    const pNumEn = makeEl('P', '1. Check src/patcher.mjs first');
    const pMonoSpanFa = makeEl('P', [
        makeEl('SPAN', 'src/patcher.mjs', { matchesSel: '.font-mono' }),
        makeText(' باز شد.')
    ]);
    const pEn = makeEl('P', 'This is an English paragraph with فارسی inside.');
    const pNativeLtr = makeEl('P', 'تست بازگشت غیرمخرب', { initialDir: 'ltr' });
    const codeEl = makeEl('CODE', 'const فارسی = 1;');
    const kbdEl = makeEl('KBD', 'کلید فارسی');
    const sampEl = makeEl('SAMP', 'خروجی فارسی');
    const monoDivEl = makeEl('DIV', 'متن فارسی داخل مونو', { matchesSel: '.font-mono' });
    const xtermChildEl = makeEl('P', 'خروجی ترمینال فارسی', { closestMatch: '.xterm' });
    const cursorEditChildEl = makeEl('P', 'کد فارسی', { closestMatch: '.cursor-edit' });
    const monacoEl = makeEl('P', 'سلام', { closestMatch: '.monaco-editor' });
    const inputFa = makeEl('P', 'سلام دنیا');
    const inputEmpty = makeEl('P', '   ', { initialDir: 'rtl' });

    const allBlocks = [
        pFa, pInlineCodeStartFa, pUrlStartFa, pRelPathStartFa, pNumPathFa, pNumUrlFa, pNumEn,
        pMonoSpanFa, pEn, pNativeLtr, codeEl, kbdEl, sampEl, monoDivEl, xtermChildEl, cursorEditChildEl, monacoEl
    ];
    const allInputs = [inputFa, inputEmpty];

    const sandbox = {
        window: {},
        document: {
            body: { addEventListener() {}, removeEventListener() {} },
            addEventListener() {},
            querySelectorAll: (sel) => {
                if (sel.includes('data-ag-rtl-managed')) {
                    return [...allBlocks, ...allInputs].filter(el => el.hasAttribute('data-ag-rtl-managed'));
                }
                if (sel.includes('contenteditable')) return allInputs;
                return allBlocks;
            }
        },
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (fn) => setTimeout(fn, 0)
    };
    vm.runInNewContext(engineCode, sandbox);
    const engine = sandbox.window.__agPersianBidi;

    engine.updateAll(false);
    assert.equal(pFa.getAttribute('dir'), 'rtl');
    assert.equal(pInlineCodeStartFa.getAttribute('dir'), 'rtl', 'Inline code at start must NOT force LTR');
    assert.equal(pUrlStartFa.getAttribute('dir'), 'rtl', 'Leading URL must NOT force LTR');
    assert.equal(pRelPathStartFa.getAttribute('dir'), 'rtl', 'Leading relative path must NOT force LTR');
    assert.equal(pNumPathFa.getAttribute('dir'), 'rtl', 'B5: Numbered leading path + Persian must be RTL');
    assert.equal(pNumUrlFa.getAttribute('dir'), 'rtl', 'B5: Numbered leading URL + Persian must be RTL');
    assert.equal(pNumEn.getAttribute('dir'), 'ltr', 'B5: Numbered English paragraph must remain LTR');
    assert.equal(pMonoSpanFa.getAttribute('dir'), 'rtl', '.font-mono token at start must NOT force LTR');
    assert.equal(pEn.getAttribute('dir'), 'ltr');
    assert.equal(pNativeLtr.getAttribute('dir'), 'rtl');
    assert.equal(codeEl.getAttribute('dir'), null);
    assert.equal(kbdEl.getAttribute('dir'), null, 'B5: KBD must be skipped');
    assert.equal(sampEl.getAttribute('dir'), null, 'B5: SAMP must be skipped');
    assert.equal(monoDivEl.getAttribute('dir'), null, 'B5: .font-mono block must be skipped');
    assert.equal(xtermChildEl.getAttribute('dir'), null, 'B5: .xterm descendant must be skipped');
    assert.equal(cursorEditChildEl.getAttribute('dir'), null, 'B5: .cursor-edit descendant must be skipped');
    assert.equal(monacoEl.getAttribute('dir'), null);
    assert.equal(inputFa.getAttribute('dir'), 'rtl');
    assert.equal(inputEmpty.getAttribute('dir'), null);

    // B4: Streaming Persian text into a child <span> inside a <p> must walk up and update the containing <p>.
    const streamSpan = makeEl('SPAN', '');
    const pStream = makeEl('P', [makeEl('CODE', 'src/app.js'), streamSpan], { matchesSel: '.prose > *' });
    streamSpan.parentElement = pStream;
    streamSpan.isConnected = true;
    pStream.isConnected = true;
    streamSpan.querySelectorAll = () => [];
    streamSpan.closest = (sel) => (sel.includes('.prose') ? pStream : null);
    pStream.querySelectorAll = () => [];
    engine.updateAll(false, pStream);
    assert.equal(pStream.getAttribute('dir'), 'ltr', 'Before Persian stream, code-only <p> falls back to ltr');
    streamSpan.textContent = ' فایل اصلی پروژه است';
    engine.updateAll(false, streamSpan);
    assert.equal(pStream.getAttribute('dir'), 'rtl', 'B4: updateAll(span) must walk up to containing <p> and switch to rtl');

    // Non-destructive toggle-off must restore pre-existing native dir attributes and strip managed attrs.
    engine.restoreAll();
    assert.equal(pFa.getAttribute('dir'), null);
    assert.equal(pNativeLtr.getAttribute('dir'), 'ltr');
    assert.equal(pNativeLtr.hasAttribute('data-ag-rtl-managed'), false);
    assert.equal(inputEmpty.getAttribute('dir'), 'rtl');

    // Force RTL overrides prose to rtl while leaving code untouched.
    engine.updateAll(true);
    assert.equal(pEn.getAttribute('dir'), 'rtl');
    assert.equal(codeEl.getAttribute('dir'), null);
});

test('auto-upgrade: legacy v1.0 HARDENED, v1.1, and v1.2 clean-room blocks upgrade cleanly to current via --if-needed', async () => {
    const root = tmpDir();
    try {
        const legacyPayload = [
            'module.exports = (win, url) => {',
            '    /* ANTIGRAVITY RTL HARDENED v1.0 */',
            '    /* simulated older version */',
            '    void win.loadURL(url);',
            '    /* END ANTIGRAVITY RTL HARDENED */',
            '    return win;',
            '};'
        ].join('\n');
        const legacyDir = path.join(root, 'v10');
        fs.mkdirSync(legacyDir);
        const asarPath = await createSampleAsar(legacyDir, legacyPayload);
        assert.equal(getPatchStatus(asarPath).state, 'legacy_or_stale');

        const upgrade = patchAsar(asarPath, { ifNeeded: true });
        assert.equal(upgrade.changed, true);
        assert.equal(getPatchStatus(asarPath).state, 'patched');

        const utils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        assert.ok(utils.includes(PATCH_MARKER));
        assert.ok(!utils.includes('ANTIGRAVITY RTL HARDENED'));

        const res = restoreAsar(asarPath);
        assert.equal(res.restored, true);
        assert.equal(getPatchStatus(asarPath).state, 'unpatched');

        for (const [label, oldMarker] of [['v11', 'ANTIGRAVITY PERSIAN RTL v1.1'], ['v12', 'ANTIGRAVITY PERSIAN RTL v1.2'], ['v13', 'ANTIGRAVITY PERSIAN RTL v1.3'], ['v14', 'ANTIGRAVITY PERSIAN RTL v1.4']]) {
            const oldPayload = [
                'module.exports = (win, url) => {',
                `    /* ${oldMarker} */`,
                '    /* simulated older clean-room runtime */',
                '    void win.loadURL(url);',
                '    /* END ANTIGRAVITY PERSIAN RTL */',
                '    return win;',
                '};'
            ].join('\n');
            const oldDir = path.join(root, label);
            fs.mkdirSync(oldDir);
            const oldAsar = await createSampleAsar(oldDir, oldPayload);
            assert.equal(getPatchStatus(oldAsar).state, 'legacy_or_stale');
            const up = patchAsar(oldAsar, { ifNeeded: true });
            assert.equal(up.changed, true);
            assert.equal(getPatchStatus(oldAsar).state, 'patched');
            const upgradedUtils = asar.extractFile(oldAsar, 'dist/utils.js').toString('utf8');
            assert.ok(upgradedUtils.includes(PATCH_MARKER));
            assert.ok(!upgradedUtils.includes(oldMarker));
            const stripped = restoreAsar(oldAsar);
            assert.equal(stripped.restored, true);
            assert.ok(asar.extractFile(oldAsar, 'dist/utils.js').toString('utf8').includes('void win.loadURL(url);'));
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('installed Antigravity app.asar copy (when present): preserves unpacked entries and restores cleanly', () => {
    const liveAsar = process.env.ANTIGRAVITY_ASAR_PATH || getDefaultAppAsarPath();
    if (!liveAsar || !fs.existsSync(liveAsar)) return;

    const root = tmpDir();
    try {
        const copyAsar = path.join(root, 'app.asar');
        fs.copyFileSync(liveAsar, copyAsar);
        const st = getPatchStatus(copyAsar);
        if (st.state !== 'unpatched') {
            // Even when live app.asar is already patched, verify strip_fallback -> clean -> patch cycle preserves unpacked entries.
            const origUnpacked = listUnpackedEntries(copyAsar);
            const res0 = restoreAsar(copyAsar);
            assert.equal(res0.restored, true);
            assert.equal(getPatchStatus(copyAsar).state, 'unpatched');
            const unpatchedHash = sha256File(copyAsar);
            const p = patchAsar(copyAsar, { ifNeeded: true });
            assert.equal(p.changed, true);
            assert.deepEqual(listUnpackedEntries(copyAsar), origUnpacked);
            restoreAsar(copyAsar);
            assert.equal(sha256File(copyAsar), unpatchedHash);
            return;
        }

        const origHash = sha256File(copyAsar);
        const origUnpacked = listUnpackedEntries(copyAsar);
        assert.ok(origUnpacked.length > 0, 'Expected unpacked entries in Antigravity app.asar');

        const patchRes = patchAsar(copyAsar, { ifNeeded: true });
        assert.equal(patchRes.changed, true);

        const patchedUtils = asar.extractFile(copyAsar, 'dist/utils.js').toString('utf8');
        assert.ok(patchedUtils.includes(PATCH_MARKER));
        assert.doesNotThrow(() => new vm.Script(patchedUtils));

        assert.deepEqual(listUnpackedEntries(copyAsar), origUnpacked);
        assert.equal(patchAsar(copyAsar, { ifNeeded: true }).changed, false);

        restoreAsar(copyAsar);
        assert.equal(sha256File(copyAsar), origHash);

        // Also verify strip_fallback (without .bak) restores dist/utils.js byte-for-byte on real app.asar.
        const origUtils = asar.extractFile(copyAsar, 'dist/utils.js').toString('utf8');
        patchAsar(copyAsar, { ifNeeded: true });
        fs.rmSync(`${copyAsar}.bak`, { force: true });
        const stripRes = restoreAsar(copyAsar);
        assert.equal(stripRes.mode, 'strip_fallback');
        assert.equal(asar.extractFile(copyAsar, 'dist/utils.js').toString('utf8'), origUtils);
        assert.equal(getPatchStatus(copyAsar).hasFont, false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('sibling mod coexistence: preserves Context Monitor block on patch & restore', async () => {
    const root = tmpDir();
    try {
        const siblingHeader = '/* ANTIGRAVITY CONTEXT MONITOR v1.0 */\n(() => {})(win);\n/* END ANTIGRAVITY CONTEXT MONITOR */\n';
        const withSibling = `module.exports = (win, url) => {\n${siblingHeader}void loadHubWindowUrl(win, url, { skipBootstrapMint });\n    return win;\n};\n`;
        const asarPath = await createSampleAsar(root, withSibling, '2.34.0');

        const p = patchAsar(asarPath, { ifNeeded: true });
        assert.equal(p.changed, true);
        const st = getPatchStatus(asarPath);
        assert.equal(st.state, 'patched');
        assert.equal(st.contextMonitorPresent, true);
        assert.equal(st.backupState, 'clean');

        const patchedUtils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        assert.ok(patchedUtils.includes(PATCH_MARKER));
        assert.ok(patchedUtils.includes('/* ANTIGRAVITY CONTEXT MONITOR v1.0 */'));
        assert.doesNotThrow(() => new vm.Script(patchedUtils));

        const res = restoreAsar(asarPath);
        assert.equal(res.restored, true);
        assert.equal(res.mode, 'strip_preserve_sibling');
        assert.equal(getPatchStatus(asarPath).state, 'unpatched');
        assert.equal(getPatchStatus(asarPath).contextMonitorPresent, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Option A mutual exclusion: capture pointerdown, shared ag-mod-drawer-open event, and Alt+R / Alt+Shift+R shortcuts', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');

    assert.ok(runtime.includes("new CustomEvent('ag-mod-drawer-open', { detail: { id: 'rtl' } })"));
    assert.ok(runtime.includes("window.addEventListener('ag-mod-drawer-open'"));
    assert.ok(runtime.includes("document.addEventListener('pointerdown'"));
    assert.ok(runtime.includes('}, true);'));
    assert.ok(!runtime.includes("document.addEventListener('click', (e) => {\n                        if (drawer.classList.contains('open')"));
    assert.ok(!runtime.includes('ag-rtl-dot'), 'Green status dot must be removed from RTL titlebar pill');
    assert.ok(runtime.includes('#ag-rtl-toolbar-btn.ag-rtl-on'));
    assert.ok(runtime.includes('#34D399') && runtime.includes('drop-shadow(0 0 8px rgba(52, 211, 153, 0.45))'));
    assert.ok(runtime.includes('rgba(52, 211, 153, 0.08)') && runtime.includes('rgba(52, 211, 153, 0.25)'));
    assert.ok(runtime.includes('450ms cubic-bezier(0.4, 0, 0.2, 1)'));
    assert.ok(!/@keyframes/i.test(runtime), 'Lamp-glow transition must not pulse, blink, or loop');

    // Verify bidi-engine bindShortcut distinguishes Alt+R (drawer) and Alt+Shift+R (RTL toggle)
    const listeners = [];
    const sandbox = {
        window: {},
        document: {
            body: { addEventListener() {}, removeEventListener() {} },
            addEventListener: (ev, fn, cap) => listeners.push({ ev, fn, cap }),
            querySelectorAll: () => []
        },
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (fn) => setTimeout(fn, 0)
    };
    vm.runInNewContext(bidi, sandbox);
    let drawerCalls = 0;
    let toggleCalls = 0;
    sandbox.window.__agPersianBidi.bindShortcut(() => { drawerCalls++; });
    sandbox.window.__agPersianBidi.bindShortcut(() => { toggleCalls++; }, { shiftKey: true });

    const keyListeners = listeners.filter((l) => l.ev === 'keydown');
    assert.equal(keyListeners.length, 2);
    assert.equal(keyListeners.every((l) => l.cap === true), true);

    for (const l of keyListeners) {
        l.fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyR', preventDefault() {} });
    }
    assert.equal(drawerCalls, 1);
    assert.equal(toggleCalls, 0);

    for (const l of keyListeners) {
        l.fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, code: 'KeyR', preventDefault() {} });
    }
    assert.equal(drawerCalls, 1);
    assert.equal(toggleCalls, 1);
});

test('Phase 3 auto-patch: antigravity-rtl registers on patch, unregisters on restore, and embeds before-quit-for-update hook', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    try {
        const asarPath = await createSampleAsar(
            root,
            'function loadHubWindowUrl() {}\nmodule.exports = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n',
            '2.38.0'
        );
        patchAsar(asarPath, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true });
        const reg1 = readModsRegistry({ homeDir: fakeHome });
        assert.ok(reg1.mods['antigravity-rtl']);
        assert.equal(reg1.mods['antigravity-rtl'].order, 10);

        const utils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        assert.ok(utils.includes('before-quit-for-update'));
        assert.ok(utils.includes('will-quit'));
        assert.ok(utils.includes('windowsHide: true'));

        restoreAsar(asarPath, { homeDir: fakeHome, forceRegistry: true });
        const reg2 = readModsRegistry({ homeDir: fakeHome });
        assert.equal(reg2.mods['antigravity-rtl'], undefined);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('payload SHA-256 stale detection: unhashed or stale same-marker RTL block upgrades cleanly under patch --if-needed', async () => {
    const root = tmpDir();
    try {
        // 1. Simulate live v1.4 block WITHOUT AG_RTL_PAYLOAD_SHA256 stamp
        const unhashedDir = path.join(root, 'unhashed');
        fs.mkdirSync(unhashedDir);
        const unhashedUtils = [
            'function loadHubWindowUrl() {}',
            'module.exports = (win, url, hubContents) => {',
            `    ${PATCH_MARKER}`,
            '    /* old v1.4 payload without sha256 stamp */',
            '    /* END ANTIGRAVITY PERSIAN RTL */',
            '    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });',
            '    return win;',
            '};'
        ].join('\n');
        const asar1 = await createSampleAsar(unhashedDir, unhashedUtils, '2.39.0', { includeFont: true });
        const st1 = getPatchStatus(asar1);
        assert.equal(st1.hasFont, true, 'Font must be present so SHA-256 hash comparison is exercised');
        assert.equal(st1.state, 'legacy_or_stale');
        assert.equal(st1.needsUpgrade, true);
        assert.equal(st1.payloadHash, null);

        const up1 = patchAsar(asar1, { ifNeeded: true });
        assert.equal(up1.changed, true);
        assert.equal(up1.upgraded, true);
        assert.equal(up1.payloadHash, computeExpectedPayloadHash());

        const stAfter = getPatchStatus(asar1);
        assert.equal(stAfter.state, 'patched');
        assert.equal(stAfter.needsUpgrade, false);
        assert.equal(stAfter.payloadHash, computeExpectedPayloadHash());
        assert.equal(patchAsar(asar1, { ifNeeded: true }).changed, false);

        // 2. Simulate stale AG_RTL_PAYLOAD_SHA256 mismatch WITH font present -> must hit hash check and upgrade
        const patchedUtils = asar.extractFile(asar1, 'dist/utils.js').toString('utf8');
        const staleUtils = patchedUtils.replace(/AG_RTL_PAYLOAD_SHA256:\s*[0-9a-f]+/i, 'AG_RTL_PAYLOAD_SHA256: 0000000000000000');
        assert.notEqual(extractPayloadHash(staleUtils), computeExpectedPayloadHash());
        const staleDir = path.join(root, 'stale');
        fs.mkdirSync(staleDir);
        const asar2 = await createSampleAsar(staleDir, staleUtils, '2.39.0', { includeFont: true });
        const st2 = getPatchStatus(asar2);
        assert.equal(st2.hasFont, true, 'Font must be present so stale SHA-256 hash is evaluated rather than bypassed by !hasFont');
        assert.equal(st2.state, 'legacy_or_stale');
        assert.equal(st2.needsUpgrade, true);
        assert.equal(st2.payloadHash, '0000000000000000');

        const up2 = patchAsar(asar2, { ifNeeded: true });
        assert.equal(up2.changed, true);
        assert.equal(up2.upgraded, true);
        assert.equal(getPatchStatus(asar2).state, 'patched');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('cold-start mount fix (behavioral): decoupled uiObserver while RTL disabled, toolbar cluster mount, auth guard, and SPA route hooks', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;

        function extractClientScript(savedCfg = null) {
            const cfgPath = path.join(root, '.antigravity-rtl.json');
            if (savedCfg) fs.writeFileSync(cfgPath, JSON.stringify(savedCfg));
            else try { fs.rmSync(cfgPath, { force: true }); } catch {}
            const handlers = {};
            const execCalls = [];
            let currentUrl = 'http://127.0.0.1:4555/workspace';
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                getURL: () => currentUrl,
                executeJavaScript: (code) => { execCalls.push(code); return Promise.resolve(); }
            };
            new Function('win', 'hubContents', 'require', '__dirname', rendered)(
                { loadURL() {} }, hub, createRequire(import.meta.url), srcDir
            );
            handlers['dom-ready']();
            return { clientScript: execCalls[0], handlers, execCalls, setUrl: (u) => { currentUrl = u; } };
        }

        function runRtlClient({ pathname = '/workspace', hasCluster = true, hasAuthScreen = false, isRtlEnabled = true, forceRtl = false } = {}) {
            const { clientScript } = extractClientScript({ isRTL: isRtlEnabled, forceRTL: forceRtl });
            const created = [];
            const observers = [];
            const timeouts = [];
            const makeEl = (tag) => {
                const classes = new Set();
                const el = {
                    tagName: tag.toUpperCase(),
                    id: '',
                    className: '',
                    style: {},
                    textContent: '',
                    value: '',
                    children: [],
                    parentElement: null,
                    isConnected: false,
                    classList: {
                        add: (...c) => c.forEach((x) => classes.add(x)),
                        remove: (...c) => c.forEach((x) => classes.delete(x)),
                        toggle: (c, f) => { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
                        contains: (c) => classes.has(c)
                    },
                    setAttribute() {},
                    getAttribute: () => null,
                    addEventListener() {},
                    removeEventListener() {},
                    closest: () => null,
                    matches: () => false,
                    getBoundingClientRect: () => ({ bottom: 32, right: 900 }),
                    querySelector(sel) {
                        if (sel.startsWith('#')) {
                            const id = sel.slice(1);
                            const found = this.children.find((c) => c.id === id);
                            if (found) return found;
                        }
                        return makeEl('span');
                    },
                    querySelectorAll: () => [],
                    appendChild(child) {
                        if (child.parentElement) {
                            const idx = child.parentElement.children.indexOf(child);
                            if (idx >= 0) child.parentElement.children.splice(idx, 1);
                        }
                        child.parentElement = this;
                        child.isConnected = true;
                        this.children.push(child);
                        return child;
                    },
                    removeChild(child) {
                        const idx = this.children.indexOf(child);
                        if (idx >= 0) this.children.splice(idx, 1);
                        child.parentElement = null;
                        child.isConnected = false;
                    },
                    set innerHTML(_) {},
                    get innerHTML() { return ''; }
                };
                return el;
            };

            const head = makeEl('head');
            const body = makeEl('body');
            const cluster = makeEl('div');
            cluster.id = 'tb-cluster';
            const moreBtn = makeEl('button');
            cluster.appendChild(moreBtn);
            let clusterVisible = hasCluster;
            let authVisible = hasAuthScreen;
            const navEl = makeEl('nav');
            const rootEl = { children: [navEl] };
            const authNode = {
                tagName: 'DIV',
                closest: () => null,
                matches: (s) => s.includes('[data-auth-screen]')
            };

            const win = {
                location: { href: `http://127.0.0.1:4555${pathname}`, pathname, hash: '' },
                addEventListener() {},
                dispatchEvent() {},
                innerWidth: 1280,
                innerHeight: 800
            };
            const historyObj = {
                pushState(_s, _t, nextUrl) {
                    win.location.pathname = nextUrl;
                    win.location.href = `http://127.0.0.1:4555${nextUrl}`;
                },
                replaceState() {}
            };

            const sandbox = {
                window: win,
                document: {
                    head,
                    body,
                    documentElement: {},
                    addEventListener() {},
                    createElement: (t) => { const el = makeEl(t); created.push(el); return el; },
                    getElementById: (id) => {
                        if (id === 'root') return rootEl;
                        if (id === 'ag-rtl-drawer') return body.children.find((c) => c.id === 'ag-rtl-drawer') || null;
                        return null;
                    },
                    querySelector: (sel) => {
                        if (sel === '[data-testid="titlebar-more-actions"]') return clusterVisible ? moreBtn : null;
                        if (sel === '[role="navigation"]') return navEl;
                        return null;
                    },
                    querySelectorAll: (sel) => {
                        if (sel.includes('[data-auth-screen]')) return authVisible ? [authNode] : [];
                        return [];
                    }
                },
                console: { log() {}, error() {} },
                MutationObserver: class {
                    constructor(cb) { this.cb = cb; observers.push(this); }
                    observe(target) { this.target = target; }
                    disconnect() { this.disconnected = true; }
                },
                CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
                setInterval: () => 1,
                clearInterval() {},
                setTimeout: (fn) => { timeouts.push(fn); return timeouts.length; },
                clearTimeout() {},
                requestAnimationFrame: (fn) => fn(),
                navigator: { userAgent: 'test', platform: 'Win32' },
                history: historyObj
            };

            vm.runInNewContext(clientScript, sandbox);
            return {
                clientScript,
                created,
                cluster,
                body,
                observers,
                historyObj,
                setClusterVisible: (v) => { clusterVisible = v; },
                setAuthVisible: (v) => { authVisible = v; },
                fireObservers: () => {
                    for (const o of observers) {
                        if (!o.disconnected) o.cb([]);
                    }
                },
                flushTimeouts: () => {
                    while (timeouts.length) {
                        const fn = timeouts.shift();
                        fn();
                    }
                }
            };
        }

        // 1. Auth screen must NEVER mount RTL UI (catches flipping `if (isAuthScreen()) return true`)
        const authRun = runRtlClient({ pathname: '/login', hasCluster: true, hasAuthScreen: true, isRtlEnabled: true });
        assert.equal(authRun.cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), false, 'Auth screen must not mount RTL toolbar button');
        assert.equal(authRun.body.children.some((c) => c.id === 'ag-rtl-drawer'), false, 'Auth screen must not mount RTL drawer');

        // 2. Authenticated workspace with toolbar cluster mounts button INTO cluster (catches `findToolbarCluster() { return null; }`)
        const authedRun = runRtlClient({ pathname: '/workspace', hasCluster: true, hasAuthScreen: false, isRtlEnabled: true });
        assert.equal(authedRun.cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), true, 'RTL button must mount inside toolbar cluster');

        // 3. Decoupled uiObserver: with RTL DISABLED (state.enabled === false) and delayed cluster, MutationObserver MUST attach button
        const disabledCold = runRtlClient({ pathname: '/workspace', hasCluster: false, hasAuthScreen: false, isRtlEnabled: false });
        assert.equal(disabledCold.cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), false, 'Before cluster exists, button is not in cluster');
        disabledCold.setClusterVisible(true);
        disabledCold.fireObservers();
        assert.equal(disabledCold.cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), true, 'uiObserver must attach RTL button even when RTL is disabled');

        // 4. SPA pushState to /login reactively hides RTL UI
        authedRun.historyObj.pushState({}, '', '/login');
        authedRun.flushTimeouts();
        assert.equal(authedRun.cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), false, 'Sign-out route transition must unmount RTL button');
        assert.equal(authedRun.body.children.some((c) => c.id === 'ag-rtl-drawer'), false, 'Sign-out route transition must unmount RTL drawer');

        // 5. Verify did-navigate-in-page enforces 127.0.0.1 origin guard
        const navCheck = extractClientScript();
        navCheck.execCalls.length = 0;
        navCheck.setUrl('https://evil.example/');
        navCheck.handlers['did-navigate-in-page']({}, 'https://evil.example/chat');
        assert.equal(navCheck.execCalls.length, 0);
        navCheck.setUrl('http://127.0.0.1:4555/');
        navCheck.handlers['did-navigate-in-page']({}, 'http://127.0.0.1:4555/chat');
        assert.equal(navCheck.execCalls.length, 1);
        assert.ok(navCheck.execCalls[0].includes('window.__agRtlCheckRoute'));

        // 6. Phase 4: drawer control inventory (presence, kinds, no stock dropdowns, token-only styling, lamp-glow intact)
        const forceRun = runRtlClient({ pathname: '/workspace', hasCluster: true, hasAuthScreen: false, isRtlEnabled: true, forceRtl: true });
        const clientSrc = forceRun.clientScript;
        for (const id of ['ag-rtl-status-txt', 'ag-rtl-enable-sw', 'ag-rtl-force-row', 'ag-rtl-force-sw', 'ag-rtl-controls',
            'ag-rtl-fa-in', 'ag-rtl-en-in', 'ag-rtl-code-in', 'ag-rtl-lh-in', 'ag-rtl-lh-val', 'ag-rtl-lh-rst',
            'ag-rtl-fs-in', 'ag-rtl-fs-val', 'ag-rtl-fs-rst']) {
            assert.equal(clientSrc.split(`id="${id}"`).length, 2, `drawer control #${id} must exist exactly once`);
        }
        assert.equal((clientSrc.match(/role="switch"/g) || []).length, 2, 'drawer has exactly two switches (Auto-BiDi, Force RTL)');
        assert.equal((clientSrc.match(/class="ag-rtl-input" type="text"/g) || []).length, 3, 'drawer has exactly three font text inputs');
        assert.equal((clientSrc.match(/class="ag-rtl-range" type="range"/g) || []).length, 2, 'drawer has exactly two sliders');
        assert.equal((clientSrc.match(/class="ag-rtl-reset"/g) || []).length, 2, 'both sliders keep a reset button');
        assert.ok(!/<select|<datalist|role="combobox"/i.test(clientSrc), 'RTL drawer must not introduce dropdown controls');
        assert.ok(!/accent-color|#2563eb|#3b82f6/i.test(clientSrc), 'sliders/switches must use the locked token set, not stock blue');
        assert.ok(clientSrc.includes('data-theme="dark"') && clientSrc.includes('--rt-surface') && clientSrc.includes("getPropertyValue('--background')"), 'drawer must derive tokens from host scheme');
        assert.ok(clientSrc.includes('fill: #34D399;') && clientSrc.includes('filter: drop-shadow(0 0 8px rgba(52, 211, 153, 0.45));') && clientSrc.includes('filter 450ms cubic-bezier(0.4, 0, 0.2, 1)'), 'approved lamp-glow must stay byte-exact');

        // 7. Phase 4: Force RTL code-container edge. Every force selector must structurally exclude ANY descendant of a code container
        //    (a specificity race against `.font-mono *` is not acceptable), and that exclusion list must equal the code-exception rule.
        const css = forceRun.created.find((el) => el.id === 'ag-rtl-content-css').textContent;
        const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
        const splitTop = (s) => {
            const out = []; let depth = 0; let cur = '';
            for (const ch of s) {
                if (ch === '(' || ch === '[') depth++;
                if (ch === ')' || ch === ']') depth--;
                if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
            }
            if (cur.trim()) out.push(cur.trim());
            return out;
        };
        const forceRule = rules.find((r) => /direction:\s*rtl\s*!important/.test(r.body) && r.sel.includes('[contenteditable="true"]'));
        const codeRule = rules.find((r) => /direction:\s*ltr\s*!important/.test(r.body) && r.sel.includes('.font-mono'));
        assert.ok(forceRule && codeRule, 'Force RTL rule and code-exception rule must both be emitted');
        const codeBases = splitTop(codeRule.sel).filter((s) => !s.endsWith(' *')).sort();
        assert.ok(codeBases.includes('.font-mono') && codeBases.includes('pre'), 'code-exception base list parsed');
        const composerSelectors = splitTop(forceRule.sel).filter((s) => s.includes('[contenteditable="true"]'));
        assert.ok(composerSelectors.length >= 2, 'composer selectors (container and its <p>) must be present');
        for (const sel of splitTop(forceRule.sel).filter((s) => s.includes(':not(.font-mono)'))) {
            const m = /:not\(:is\(([^)]*)\) \*\)/.exec(sel);
            assert.ok(m, `force selector must exclude descendants of code containers: ${sel}`);
            assert.deepEqual(m[1].split(',').map((s) => s.trim()).sort(), codeBases, 'descendant-exclusion list must equal the code-exception list');
        }
        assert.ok(composerSelectors.every((s) => /:not\(:is\(/.test(s)), 'composer <p> inside <div contenteditable class="font-mono"> must be excluded from Force RTL');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('S1 security regression: origin guard rejects userinfo and suffix spoofing via URL parsing', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const cfgPath = path.join(root, '.antigravity-rtl.json');

        const maliciousUrls = [
            'http://127.0.0.1:80@evil.com/',
            'https://127.0.0.1:443@attacker.tld/login',
            'http://127.0.0.1:8080.evil.com/',
            'http://user:pass@127.0.0.1:4555/',
            'javascript://127.0.0.1:4555/%0aalert(1)'
        ];

        for (const badUrl of maliciousUrls) {
            try { fs.rmSync(cfgPath, { force: true }); } catch (_) {}
            const handlers = {};
            const execCalls = [];
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                getURL: () => badUrl,
                executeJavaScript: (code) => { execCalls.push(code); return Promise.resolve(); }
            };
            new Function('win', 'hubContents', 'require', '__dirname', rendered)(
                { loadURL() {} }, hub, createRequire(import.meta.url), srcDir
            );

            handlers['dom-ready']();
            handlers['console-message']({ message: 'AG_RTL_SAVE|{"enFont":"EvilFont"}' });
            handlers['did-navigate-in-page']({}, badUrl);

            assert.equal(execCalls.length, 0, `Must reject script injection for ${badUrl}`);
            assert.equal(fs.existsSync(cfgPath), false, `Must reject config write for ${badUrl}`);
        }

        // Legitimate 127.0.0.1 URLs must continue to work
        for (const goodUrl of ['http://127.0.0.1:4555/', 'https://127.0.0.1:54321/#t=tok']) {
            const handlers = {};
            const execCalls = [];
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                getURL: () => goodUrl,
                executeJavaScript: (code) => { execCalls.push(code); return Promise.resolve(); }
            };
            new Function('win', 'hubContents', 'require', '__dirname', rendered)(
                { loadURL() {} }, hub, createRequire(import.meta.url), srcDir
            );
            handlers['dom-ready']();
            assert.equal(execCalls.length, 1, `Must allow legitimate local URL ${goodUrl}`);
        }
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('S3 security regression: login page on / with <nav role="navigation"> must never mount RTL UI', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const handlers = {};
        let clientScript = '';
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            getURL: () => 'http://127.0.0.1:4555/',
            executeJavaScript: (code) => { clientScript = code; return Promise.resolve(); }
        };
        new Function('win', 'hubContents', 'require', '__dirname', rendered)(
            { loadURL() {} }, hub, createRequire(import.meta.url), srcDir
        );
        handlers['dom-ready']();
        assert.ok(clientScript.length > 0);

        function runAuthDomScenario(authNodes) {
            const appendedToBody = [];
            const makeEl = (tag) => ({
                tagName: tag.toUpperCase(),
                id: '',
                className: '',
                style: {},
                textContent: '',
                value: '',
                children: [],
                parentElement: null,
                isConnected: false,
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                setAttribute() {},
                getAttribute: () => null,
                addEventListener() {},
                querySelector: () => makeEl('span'),
                querySelectorAll: () => [],
                appendChild(child) {
                    child.parentElement = this;
                    child.isConnected = true;
                    this.children.push(child);
                    if (this === body) appendedToBody.push(child);
                    return child;
                },
                removeChild(child) {
                    child.parentElement = null;
                    child.isConnected = false;
                },
                set innerHTML(_) {},
                get innerHTML() { return ''; }
            });

            const head = makeEl('head');
            const body = makeEl('body');
            const rootEl = { children: [{ tagName: 'NAV' }, { tagName: 'FORM' }] };
            const navEl = { tagName: 'NAV', closest: () => null, matches: () => false };

            const win = {
                location: { href: 'http://127.0.0.1:4555/', pathname: '/', hash: '' },
                addEventListener() {},
                innerWidth: 1280,
                innerHeight: 800
            };
            const sandbox = {
                window: win,
                document: {
                    head,
                    body,
                    documentElement: {},
                    addEventListener() {},
                    createElement: (t) => makeEl(t),
                    getElementById: (id) => (id === 'root' ? rootEl : null),
                    querySelector: (sel) => (sel === '[role="navigation"]' ? navEl : null),
                    querySelectorAll: (sel) => {
                        if (sel.includes('form[action*="login"') || sel.includes('input[type="password"')) {
                            return authNodes;
                        }
                        return [];
                    }
                },
                console: { log() {}, error() {} },
                MutationObserver: class { observe() {} disconnect() {} },
                setInterval: () => 1,
                clearInterval() {},
                setTimeout: () => 1,
                requestAnimationFrame: (f) => f(),
                navigator: { userAgent: 'test', platform: 'Win32' },
                history: {}
            };

            vm.runInNewContext(clientScript, sandbox);
            return { appendedIds: appendedToBody.map((n) => n.id) };
        }

        const loginFormNode = {
            tagName: 'FORM',
            closest: () => null,
            matches: (sel) => /form\[action\*="login"/i.test(sel)
        };
        const pwInputNode = {
            tagName: 'INPUT',
            closest: () => null,
            matches: (sel) => /input\[type="password"/i.test(sel)
        };

        const resBoth = runAuthDomScenario([loginFormNode, pwInputNode]);
        assert.deepEqual(resBoth.appendedIds, [], 'Login form + password input with <nav> must not mount RTL UI');

        const resPwOnly = runAuthDomScenario([pwInputNode]);
        assert.deepEqual(resPwOnly.appendedIds, [], 'SPA password input with <nav> must not mount RTL UI');

        const resFormOnly = runAuthDomScenario([loginFormNode]);
        assert.deepEqual(resFormOnly.appendedIds, [], 'Login form without password input + <nav> must not mount RTL UI');

        const resWorkspace = runAuthDomScenario([]);
        assert.ok(resWorkspace.appendedIds.includes('ag-rtl-drawer'), 'Authenticated workspace with <nav> and no auth form must mount RTL drawer');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B7 regression: silent-launch skips fastPath and upgrades stale RTL payload hash even when patchedAsarStamp matches', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    try {
        const baseUtils = 'function loadHubWindowUrl() {}\nmodule.exports = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
        const asarPath = await createSampleAsar(root, baseUtils, '2.39.0');
        patchAsar(asarPath, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true });

        // Tamper installed RTL payload hash to simulate stale source after git pull, while keeping patchedAsarStamp matching
        const staleDir = path.join(root, 'stale-src');
        asar.extractAll(asarPath, staleDir);
        const utilsFile = path.join(staleDir, 'dist', 'utils.js');
        const staleUtils = fs.readFileSync(utilsFile, 'utf8').replace(/AG_RTL_PAYLOAD_SHA256:\s*[0-9a-f]+/i, 'AG_RTL_PAYLOAD_SHA256: 0000000000000000');
        fs.writeFileSync(utilsFile, staleUtils);
        await asar.createPackage(staleDir, asarPath);

        const reg = readModsRegistry({ homeDir: fakeHome });
        reg.asarPath = asarPath;
        reg.patchedAsarStamp = computeAsarStamp(asarPath);
        writeModsRegistry(reg, { homeDir: fakeHome });

        assert.equal(getPatchStatus(asarPath).state, 'legacy_or_stale');

        const res = runSilentLaunch({
            checkOnly: true,
            homeDir: fakeHome,
            asarPath,
            isExeRunning: () => false,
            runPatchMod: (_mod, target) => JSON.stringify(patchAsar(target, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true }))
        });
        assert.equal(res.fastPath, false, 'Stale mod source hash must NOT take fastPath');
        assert.equal(res.patched, true, 'Stale mod source hash must trigger upgrade');
        assert.equal(getPatchStatus(asarPath).state, 'patched');

        const res2 = runSilentLaunch({ checkOnly: true, homeDir: fakeHome, asarPath, isExeRunning: () => false });
        assert.equal(res2.fastPath, true, 'Up-to-date mod source hash must take fastPath');
        assert.equal(res2.patched, false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Follow-up 2 regression: authenticated /workspace with settings <input type="password"> keeps RTL UI mounted', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const handlers = {};
        let clientScript = '';
        const hub = {
            on: (ev, fn) => { handlers[ev] = fn; },
            getURL: () => 'http://127.0.0.1:4555/workspace',
            executeJavaScript: (code) => { clientScript = code; return Promise.resolve(); }
        };
        new Function('win', 'hubContents', 'require', '__dirname', rendered)(
            { loadURL() {} }, hub, createRequire(import.meta.url), srcDir
        );
        handlers['dom-ready']();

        const makeEl = (tag) => {
            const el = {
                tagName: tag.toUpperCase(), id: '', className: '', style: {}, textContent: '', value: '',
                children: [], parentElement: null, isConnected: false,
                classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
                setAttribute() {}, getAttribute: () => null, addEventListener() {},
                closest: () => null, matches: () => false,
                querySelector: () => makeEl('span'), querySelectorAll: () => [],
                appendChild(c) { c.parentElement = this; c.isConnected = true; this.children.push(c); return c; },
                removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; c.isConnected = false; },
                set innerHTML(_) {}, get innerHTML() { return ''; }
            };
            return el;
        };

        const head = makeEl('head');
        const body = makeEl('body');
        const cluster = makeEl('div');
        const moreBtn = makeEl('button');
        cluster.appendChild(moreBtn);
        const navEl = makeEl('nav');
        const pwSettingsNode = {
            tagName: 'INPUT',
            closest: () => null,
            matches: (sel) => /input\[type="password"/i.test(sel)
        };
        const loginFormNode = {
            tagName: 'FORM',
            closest: () => null,
            matches: (sel) => /form\[action\*="login"/i.test(sel)
        };
        let authNodes = [pwSettingsNode];

        const win = { location: { href: 'http://127.0.0.1:4555/workspace', pathname: '/workspace', hash: '' }, addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
        const sandbox = {
            window: win,
            document: {
                head, body, documentElement: {}, addEventListener() {},
                createElement: (t) => makeEl(t),
                getElementById: (id) => (id === 'root' ? { children: [navEl] } : (id === 'ag-rtl-drawer' ? body.children.find((c) => c.id === 'ag-rtl-drawer') || null : null)),
                querySelector: (sel) => {
                    if (sel === '[data-testid="titlebar-more-actions"]') return moreBtn;
                    if (sel === '[role="navigation"]') return navEl;
                    return null;
                },
                querySelectorAll: (sel) => (sel.includes('input[type="password"') ? authNodes : [])
            },
            console: { log() {}, error() {} },
            MutationObserver: class { observe() {} disconnect() {} },
            setInterval: () => 1, clearInterval() {}, setTimeout: () => 1,
            requestAnimationFrame: (f) => f(), navigator: { userAgent: 'test', platform: 'Win32' }, history: {}
        };

        vm.runInNewContext(clientScript, sandbox);
        assert.equal(cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), true, 'Password input in settings modal on authenticated /workspace must NOT hide RTL button');

        authNodes = [loginFormNode, pwSettingsNode];
        win.__agRtlCheckRoute();
        assert.equal(cluster.children.some((c) => c.id === 'ag-rtl-toolbar-wrap'), false, 'Explicit login form on /workspace must still hide RTL button');
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Auto-patch hook regression: Electron ASAR EISDIR on fs.readFileSync(asarPath) never blocks spawn and errors are logged', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    const resourcesDir = path.join(root, 'AntigravityApp', 'resources');
    const localAppData = path.join(root, 'localappdata');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });

    const baseUtils = 'function loadHubWindowUrl() {}\nmodule.exports = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    const prevLocal = process.env.LOCALAPPDATA;

    try {
        const asarPath = await createSampleAsar(resourcesDir, baseUtils, '2.39.0');
        patchAsar(asarPath, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true });
        const patchedUtils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');
        const expectedHash = sha256File(asarPath);

        process.env.HOME = fakeHome;
        process.env.USERPROFILE = fakeHome;
        process.env.LOCALAPPDATA = localAppData;

        const runAsarHookCase = async ({
            provideOriginalFs = true,
            honorNoAsar = true,
            withPendingFile = true,
            triggerEvent = 'before-quit-for-update',
            spawnThrows = false,
            emitAsyncSpawnError = false
        }) => {
            delete globalThis.__agAutoPatchHookInstalled;
            delete globalThis.__agAutoPatchSpawned;
            delete process.noAsar;

            const logPath = getLogPath(fakeHome);
            try { fs.rmSync(logPath, { force: true }); } catch {}

            const pendingDir = path.join(localAppData, 'antigravity-updater', 'pending');
            fs.rmSync(pendingDir, { recursive: true, force: true });
            if (withPendingFile) {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), 'fake-installer');
            }

            const appHandlers = {};
            const updaterHandlers = {};
            const spawns = [];
            const consoleErrors = [];
            const realReq = createRequire(import.meta.url);
            const realFs = realReq('fs');
            const asarWrappedFs = new Proxy(realFs, {
                get(target, prop, receiver) {
                    if (prop === 'readFileSync') {
                        return (p, ...rest) => {
                            if (/\.asar$/i.test(String(p)) && !(honorNoAsar && process.noAsar)) {
                                const err = new Error(`EISDIR: illegal operation on a directory, read '${p}'`);
                                err.code = 'EISDIR';
                                throw err;
                            }
                            return target.readFileSync(p, ...rest);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                }
            });

            const mockReq = (id) => {
                if (id === 'fs') return asarWrappedFs;
                if (id === 'original-fs') {
                    if (provideOriginalFs) return realFs;
                    const err = new Error("Cannot find module 'original-fs'");
                    err.code = 'MODULE_NOT_FOUND';
                    throw err;
                }
                if (id === 'electron') {
                    return {
                        app: {
                            isPackaged: true,
                            getVersion: () => '2.39.0',
                            on: (ev, fn) => { (appHandlers[ev] = appHandlers[ev] || []).push(fn); }
                        },
                        autoUpdater: {
                            on: (ev, fn) => { (updaterHandlers[ev] = updaterHandlers[ev] || []).push(fn); }
                        }
                    };
                }
                if (id === 'child_process') {
                    return {
                        spawn: (cmd, args, opts) => {
                            if (spawnThrows) {
                                const err = new Error('spawn ENOENT');
                                err.code = 'ENOENT';
                                throw err;
                            }
                            const listeners = {};
                            const rec = { cmd, args, opts, unrefCalled: false };
                            spawns.push(rec);
                            const child = {
                                unref: () => { rec.unrefCalled = true; },
                                on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }
                            };
                            if (emitAsyncSpawnError) {
                                queueMicrotask(() => {
                                    const err = new Error('spawn EACCES');
                                    err.code = 'EACCES';
                                    for (const fn of listeners.error || []) fn(err);
                                });
                            }
                            return child;
                        }
                    };
                }
                return realReq(id);
            };

            const origConsoleError = console.error;
            console.error = (...a) => { consoleErrors.push(a.map(String).join(' ')); };
            try {
                const mod = { exports: {} };
                const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
                new Function('module', 'exports', 'require', '__dirname', patchedUtils)(mod, mod.exports, mockReq, srcDir);
                const wc = { on() {}, getURL: () => 'http://127.0.0.1:4555/', executeJavaScript: () => Promise.resolve() };
                mod.exports({ loadURL() {} }, 'http://127.0.0.1:4555/', wc);

                if (triggerEvent === 'before-quit-for-update') {
                    for (const fn of updaterHandlers['before-quit-for-update'] || []) fn();
                    for (const fn of appHandlers['will-quit'] || []) fn();
                } else {
                    for (const fn of appHandlers['will-quit'] || []) fn();
                }
                if (emitAsyncSpawnError) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
            } finally {
                console.error = origConsoleError;
            }

            return {
                spawns,
                consoleErrors,
                logText: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '',
                noAsarAfter: process.noAsar
            };
        };

        // 1. Packaged Electron simulation: fs.readFileSync(asarPath) throws EISDIR, original-fs available
        const c1 = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, triggerEvent: 'before-quit-for-update' });
        assert.equal(c1.spawns.length, 1, 'Must spawn repatcher via original-fs even when fs.readFileSync throws EISDIR');
        assert.equal(c1.spawns[0].opts.detached, true);
        assert.equal(c1.spawns[0].opts.windowsHide, true);
        assert.equal(c1.spawns[0].opts.stdio, 'ignore');
        assert.equal(c1.spawns[0].unrefCalled, true);
        assert.equal(c1.spawns[0].args[c1.spawns[0].args.indexOf('--prev-hash') + 1], expectedHash);
        assert.equal(c1.spawns[0].args[c1.spawns[0].args.indexOf('--prev-version') + 1], '2.39.0');
        assert.equal(c1.spawns[0].args[c1.spawns[0].args.indexOf('--reason') + 1], 'before-quit-for-update');
        assert.equal(c1.noAsarAfter, undefined);
        assert.ok(c1.logText.includes('"event":"HOOK_SPAWNED"'));

        // 2. Fallback without original-fs: process.noAsar is toggled around readFileSync and restored
        const c2 = await runAsarHookCase({ provideOriginalFs: false, honorNoAsar: true, triggerEvent: 'will-quit', withPendingFile: true });
        assert.equal(c2.spawns.length, 1, 'Must spawn repatcher via process.noAsar fallback on will-quit-pending');
        assert.equal(c2.spawns[0].args[c2.spawns[0].args.indexOf('--prev-hash') + 1], expectedHash);
        assert.equal(c2.spawns[0].args[c2.spawns[0].args.indexOf('--reason') + 1], 'will-quit-pending');
        assert.equal(c2.noAsarAfter, undefined, 'process.noAsar must be restored after read');

        // 2b. Normal will-quit without pending installer still does not spawn
        const c2b = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, triggerEvent: 'will-quit', withPendingFile: false });
        assert.equal(c2b.spawns.length, 0, 'Normal will-quit without pending files must not spawn');

        // 3. Worst-case unconditional EISDIR (no original-fs and noAsar ignored): hash failure is logged and NEVER blocks spawn
        const c3 = await runAsarHookCase({ provideOriginalFs: false, honorNoAsar: false, triggerEvent: 'before-quit-for-update' });
        assert.equal(c3.spawns.length, 1, 'Hash read EISDIR failure must NEVER block childProcess.spawn');
        assert.equal(c3.spawns[0].args[c3.spawns[0].args.indexOf('--prev-hash') + 1], '');
        assert.equal(c3.spawns[0].args[c3.spawns[0].args.indexOf('--prev-version') + 1], '2.39.0');
        assert.equal(c3.noAsarAfter, undefined, 'process.noAsar must still be restored when readFileSync throws');
        assert.ok(c3.logText.includes('"event":"HOOK_HASH_ERROR"') && c3.logText.includes('EISDIR'));
        assert.ok(c3.logText.includes('"event":"HOOK_SPAWNED"'));
        assert.ok(c3.consoleErrors.some((m) => m.includes('HOOK_HASH_ERROR') && m.includes('EISDIR')));

        // 4. Synchronous spawn failure must be logged (never silently swallowed) and must not crash quit
        const c4 = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, spawnThrows: true, triggerEvent: 'before-quit-for-update' });
        assert.equal(c4.spawns.length, 0);
        assert.ok(c4.logText.includes('"event":"HOOK_TRIGGER_ERROR"') && c4.logText.includes('ENOENT'));
        assert.ok(c4.consoleErrors.some((m) => m.includes('HOOK_TRIGGER_ERROR') && m.includes('ENOENT')));

        // 5. Async child 'error' event must be logged without throwing uncaught error
        const c5 = await runAsarHookCase({ provideOriginalFs: true, honorNoAsar: true, emitAsyncSpawnError: true, triggerEvent: 'before-quit-for-update' });
        assert.equal(c5.spawns.length, 1);
        assert.ok(c5.logText.includes('"event":"HOOK_SPAWN_ERROR"') && c5.logText.includes('EACCES'));
        assert.ok(c5.consoleErrors.some((m) => m.includes('HOOK_SPAWN_ERROR') && m.includes('EACCES')));
    } finally {
        delete globalThis.__agAutoPatchHookInstalled;
        delete globalThis.__agAutoPatchSpawned;
        delete process.noAsar;
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        process.env.LOCALAPPDATA = prevLocal;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B8 regression: RTL drawer closes on header removal and re-anchors coordinates on header remount', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    let clientScript = '';
    const handlers = {};
    const hub = {
        on: (ev, fn) => { handlers[ev] = fn; },
        getURL: () => 'http://127.0.0.1:4555/workspace',
        executeJavaScript: (code) => { if (!clientScript) clientScript = code; return Promise.resolve(); }
    };
    new Function('win', 'hubContents', 'require', '__dirname', rendered)({}, hub, createRequire(import.meta.url), srcDir);
    handlers['dom-ready']();

    let btnRect = { bottom: 50, right: 1220, top: 22, left: 1160, width: 60 };
    const mutCallbacks = [];
    const makeEl = (tag) => {
        const attrs = new Map();
        const classes = new Set();
        const listeners = new Map();
        const children = [];
        const el = {
            tagName: tag.toUpperCase(),
            nodeType: 1,
            id: '',
            style: {},
            value: '',
            textContent: '',
            innerHTML: '',
            children,
            parentElement: null,
            parentNode: null,
            classList: {
                add: (...c) => c.forEach((x) => classes.add(x)),
                remove: (...c) => c.forEach((x) => classes.delete(x)),
                toggle: (c, f) => (f === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (f ? (classes.add(c), true) : (classes.delete(c), false))),
                contains: (c) => classes.has(c)
            },
            get isConnected() {
                let cur = el;
                while (cur) {
                    if (cur === docRoot) return true;
                    cur = cur.parentElement;
                }
                return false;
            },
            setAttribute: (k, v) => { attrs.set(k, String(v)); if (k === 'id') el.id = String(v); },
            getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
            hasAttribute: (k) => attrs.has(k),
            removeAttribute: (k) => attrs.delete(k),
            appendChild: (c) => {
                if (c.parentElement) {
                    const idx = c.parentElement.children.indexOf(c);
                    if (idx !== -1) c.parentElement.children.splice(idx, 1);
                }
                c.parentElement = el;
                c.parentNode = el;
                children.push(c);
                return c;
            },
            removeChild: (c) => {
                const idx = children.indexOf(c);
                if (idx !== -1) children.splice(idx, 1);
                c.parentElement = null;
                c.parentNode = null;
                return c;
            },
            addEventListener: (ev, fn) => { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
            removeEventListener: () => {},
            dispatch: (ev, eObj = {}) => { for (const fn of (listeners.get(ev) || [])) fn(eObj); },
            querySelector: (sel) => {
                if (sel === '#ag-rtl-toolbar-btn') return btnEl;
                return subRefs.get(sel) || subRefs.set(sel, makeEl('div')).get(sel);
            },
            querySelectorAll: () => [],
            closest: () => null,
            contains: (t) => t === el,
            focus: () => {},
            getBoundingClientRect: () => btnRect
        };
        return el;
    };

    const docRoot = makeEl('html');
    const head = makeEl('head');
    const body = makeEl('body');
    const rootEl = makeEl('div');
    rootEl.id = 'root';
    docRoot.appendChild(head);
    docRoot.appendChild(body);
    body.appendChild(rootEl);

    const subRefs = new Map();
    const btnEl = makeEl('button');
    btnEl.id = 'ag-rtl-toolbar-btn';
    let cluster = makeEl('div');
    let moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    const convView = makeEl('div');
    rootEl.appendChild(convView);

    let clusterPresent = true;
    const winObj = {
        location: { href: 'http://127.0.0.1:4555/workspace', pathname: '/workspace', hash: '' },
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {}
    };
    const sandbox = {
        window: winObj,
        document: {
            documentElement: docRoot,
            head,
            body,
            createElement: (t) => makeEl(t),
            addEventListener() {},
            removeEventListener() {},
            getElementById: (id) => {
                if (id === 'root') return rootEl;
                if (id === 'ag-rtl-drawer') return body.children.find((c) => c.id === 'ag-rtl-drawer') || null;
                if (id === 'ag-rtl-ui-css') return head.children.find((c) => c.id === 'ag-rtl-ui-css') || null;
                return null;
            },
            querySelector: (sel) => {
                if (sel === '[data-testid="titlebar-more-actions"]') return clusterPresent ? moreBtn : null;
                if (sel === '[data-testid="conversation-view"]') return convView;
                return null;
            },
            querySelectorAll: () => []
        },
        console: { log() {}, error() {} },
        MutationObserver: class {
            constructor(cb) { this.cb = cb; }
            observe() { mutCallbacks.push(this.cb); }
            disconnect() {}
        },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        setInterval: () => 1,
        clearInterval() {},
        setTimeout: () => 1,
        clearTimeout() {},
        requestAnimationFrame: (fn) => fn(),
        navigator: { userAgent: 'test', platform: 'Win32' },
        history: { pushState() {}, replaceState() {} }
    };

    vm.runInNewContext(clientScript, sandbox);
    const drawer = body.children.find((c) => c.id === 'ag-rtl-drawer');
    const wrap = cluster.children.find((c) => c.id === 'ag-rtl-toolbar-wrap');
    assert.ok(drawer && wrap);

    btnEl.dispatch('click', { stopPropagation() {} });
    assert.equal(drawer.classList.contains('open'), true);
    assert.equal(drawer.style.top, '56px');

    // Remove header -> drawer closes
    rootEl.removeChild(cluster);
    clusterPresent = false;
    for (const cb of mutCallbacks) cb([]);
    assert.equal(drawer.classList.contains('open'), false, 'RTL drawer must close when header is removed');

    // Remount header, open drawer, swap header synchronously -> drawer re-anchors
    cluster = makeEl('div');
    moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    clusterPresent = true;
    btnRect = { bottom: 160, right: 1100, top: 132, left: 1040, width: 60 };
    for (const cb of mutCallbacks) cb([]);
    btnEl.dispatch('click', { stopPropagation() {} });
    assert.equal(drawer.style.top, '166px');

    rootEl.removeChild(cluster);
    cluster = makeEl('div');
    moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    btnRect = { bottom: 60, right: 980, top: 32, left: 920, width: 60 };
    for (const cb of mutCallbacks) cb([]);
    assert.equal(drawer.classList.contains('open'), true);
    assert.equal(drawer.style.top, '66px', 'RTL drawer top must re-anchor after header remount');
    assert.equal(drawer.style.right, '300px', 'RTL drawer right must re-anchor after header remount');
});

test('B9 regression: sign-out removes #ag-rtl-content-css, stops MutationObserver, and never hijacks Alt+R / Alt+Shift+R on login; sign-in restores', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    let clientScript = '';
    const handlers = {};
    const hub = {
        on: (ev, fn) => { handlers[ev] = fn; },
        getURL: () => 'http://127.0.0.1:4555/workspace',
        executeJavaScript: (code) => { if (!clientScript) clientScript = code; return Promise.resolve(); }
    };
    new Function('win', 'hubContents', 'require', '__dirname', rendered)({}, hub, createRequire(import.meta.url), srcDir);
    handlers['dom-ready']();

    const observerInstances = [];
    const docKeyListeners = [];
    const makeEl = (tag) => {
        const attrs = new Map();
        const classes = new Set();
        const children = [];
        const el = {
            tagName: tag.toUpperCase(),
            nodeType: 1,
            id: '',
            style: {},
            value: '',
            textContent: '',
            innerHTML: '',
            children,
            parentElement: null,
            parentNode: null,
            classList: {
                add: (...c) => c.forEach((x) => classes.add(x)),
                remove: (...c) => c.forEach((x) => classes.delete(x)),
                toggle: (c, f) => (f === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (f ? (classes.add(c), true) : (classes.delete(c), false))),
                contains: (c) => classes.has(c)
            },
            get isConnected() {
                let cur = el;
                while (cur) {
                    if (cur === docRoot) return true;
                    cur = cur.parentElement;
                }
                return false;
            },
            setAttribute: (k, v) => { attrs.set(k, String(v)); if (k === 'id') el.id = String(v); },
            getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
            hasAttribute: (k) => attrs.has(k),
            removeAttribute: (k) => attrs.delete(k),
            appendChild: (c) => {
                if (c.parentElement) {
                    const idx = c.parentElement.children.indexOf(c);
                    if (idx !== -1) c.parentElement.children.splice(idx, 1);
                }
                c.parentElement = el;
                c.parentNode = el;
                children.push(c);
                return c;
            },
            removeChild: (c) => {
                const idx = children.indexOf(c);
                if (idx !== -1) children.splice(idx, 1);
                c.parentElement = null;
                c.parentNode = null;
                return c;
            },
            addEventListener() {},
            removeEventListener() {},
            querySelector: (sel) => subRefs.get(sel) || subRefs.set(sel, makeEl('div')).get(sel),
            querySelectorAll: () => [],
            closest: () => null,
            contains: () => false,
            focus: () => {},
            getBoundingClientRect: () => ({ bottom: 40, right: 1200 })
        };
        return el;
    };

    const docRoot = makeEl('html');
    const head = makeEl('head');
    const body = makeEl('body');
    const rootEl = makeEl('div');
    rootEl.id = 'root';
    docRoot.appendChild(head);
    docRoot.appendChild(body);
    body.appendChild(rootEl);

    const subRefs = new Map();
    const cluster = makeEl('div');
    const moreBtn = makeEl('button');
    cluster.appendChild(moreBtn);
    rootEl.appendChild(cluster);
    const convView = makeEl('div');
    rootEl.appendChild(convView);

    let onLogin = false;
    const winObj = {
        location: {
            get pathname() { return onLogin ? '/login' : '/workspace'; },
            hash: ''
        },
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {}
    };
    const sandbox = {
        window: winObj,
        document: {
            documentElement: docRoot,
            head,
            body,
            createElement: (t) => makeEl(t),
            addEventListener: (ev, fn) => { if (ev === 'keydown') docKeyListeners.push(fn); },
            removeEventListener() {},
            getElementById: (id) => {
                if (id === 'root') return rootEl;
                if (id === 'ag-rtl-drawer') return body.children.find((c) => c.id === 'ag-rtl-drawer') || null;
                if (id === 'ag-rtl-ui-css') return head.children.find((c) => c.id === 'ag-rtl-ui-css') || null;
                if (id === 'ag-rtl-content-css') return head.children.find((c) => c.id === 'ag-rtl-content-css') || null;
                return null;
            },
            querySelector: (sel) => {
                if (sel === '[data-testid="titlebar-more-actions"]') return onLogin ? null : moreBtn;
                if (sel === '[data-testid="conversation-view"]') return onLogin ? null : convView;
                return null;
            },
            querySelectorAll: () => []
        },
        console: { log() {}, error() {} },
        MutationObserver: class {
            constructor(cb) {
                this.cb = cb;
                this.connected = false;
                observerInstances.push(this);
            }
            observe(_t, opts) { this.opts = opts; this.connected = true; }
            disconnect() { this.connected = false; }
        },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        setInterval: () => 1,
        clearInterval() {},
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout() {},
        requestAnimationFrame: (fn) => fn(),
        navigator: { userAgent: 'test', platform: 'Win32' },
        history: { pushState() {}, replaceState() {} }
    };

    vm.runInNewContext(clientScript, sandbox);
    assert.ok(head.children.some((c) => c.id === 'ag-rtl-content-css'), 'Content CSS must be active on authenticated workspace');
    const bidiObs1 = observerInstances.find((o) => o.opts && o.opts.characterData === true);
    assert.ok(bidiObs1 && bidiObs1.connected, 'BiDi MutationObserver must be active on workspace');

    // Sign-out to /login
    onLogin = true;
    winObj.__agRtlCheckRoute();
    assert.equal(head.children.some((c) => c.id === 'ag-rtl-content-css'), false, 'Sign-out must remove #ag-rtl-content-css');
    assert.equal(bidiObs1.connected, false, 'Sign-out must disconnect BiDi MutationObserver');

    // Alt+R and Alt+Shift+R must NOT call preventDefault() on /login
    let altRPrevented = false;
    let altShiftRPrevented = false;
    for (const fn of docKeyListeners) {
        fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyR', preventDefault: () => { altRPrevented = true; } });
        fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, code: 'KeyR', preventDefault: () => { altShiftRPrevented = true; } });
    }
    assert.equal(altRPrevented, false, 'Alt+R must NOT be hijacked on /login');
    assert.equal(altShiftRPrevented, false, 'Alt+Shift+R must NOT be hijacked on /login');

    // Sign-in back to /workspace -> restores CSS, observer, and shortcuts
    onLogin = false;
    winObj.__agRtlCheckRoute();
    assert.equal(head.children.some((c) => c.id === 'ag-rtl-content-css'), true, 'Sign-in must restore #ag-rtl-content-css');
    const activeBidiObs = observerInstances.filter((o) => o.opts && o.opts.characterData === true && o.connected);
    assert.equal(activeBidiObs.length, 1, 'Sign-in must restart BiDi MutationObserver once');

    let altShiftRWorkPrevented = false;
    for (const fn of docKeyListeners) {
        fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, code: 'KeyR', preventDefault: () => { altShiftRWorkPrevented = true; } });
    }
    assert.equal(altShiftRWorkPrevented, true, 'Alt+Shift+R must work again after sign-in');
});

test('B11 regression: WeakSet guard prevents duplicate listener registration on double injection', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    const counts = { 'dom-ready': 0, 'console-message': 0, 'did-navigate-in-page': 0 };
    const hub = {
        getURL: () => 'http://127.0.0.1:4555/workspace',
        on: (ev) => { counts[ev] = (counts[ev] || 0) + 1; },
        executeJavaScript: () => Promise.resolve()
    };
    const ctx = vm.createContext({
        win: { webContents: hub },
        hubContents: hub,
        __dirname: srcDir,
        require: (id) => (id === 'electron' ? {} : createRequire(import.meta.url)(id)),
        console,
        process,
        Buffer,
        URL
    });
    vm.runInContext(rendered, ctx);
    vm.runInContext(rendered, ctx);

    assert.equal(counts['dom-ready'], 1, 'dom-ready must register only once on double injection');
    assert.equal(counts['console-message'], 1, 'console-message must register only once on double injection');
    assert.equal(counts['did-navigate-in-page'], 1, 'did-navigate-in-page must register only once on double injection');
});

test('B12 regression: Force RTL forces composer RTL while keeping code exceptions (.font-mono, KBD, SAMP, .xterm, .cursor-edit) LTR', () => {
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');

    const makeNode = ({ tag = 'DIV', text = '', value = '', classes = [], attrs = {} }) => {
        const attrMap = new Map(Object.entries(attrs));
        const node = {
            nodeType: 1,
            tagName: tag.toUpperCase(),
            textContent: text,
            value,
            childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
            getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
            setAttribute: (k, v) => attrMap.set(k, String(v)),
            hasAttribute: (k) => attrMap.has(k),
            removeAttribute: (k) => attrMap.delete(k),
            matches: (sel) => {
                if (sel.includes('.font-mono') && classes.includes('font-mono')) return true;
                if (sel.includes('.cursor-edit') && classes.includes('cursor-edit')) return true;
                if (sel.includes('.xterm') && classes.includes('xterm')) return true;
                if (sel.includes('kbd') && tag.toUpperCase() === 'KBD') return true;
                if (sel.includes('samp') && tag.toUpperCase() === 'SAMP') return true;
                return false;
            },
            closest: (sel) => (node.matches(sel) ? node : null)
        };
        return node;
    };

    const composer = makeNode({ tag: 'DIV', text: 'Hello English composer', attrs: { contenteditable: 'true' } });
    const composerP = makeNode({ tag: 'P', text: 'English paragraph inside composer' });
    const writein = makeNode({ tag: 'TEXTAREA', value: 'English writein', attrs: { 'data-testid': 'ask-question-writein' } });
    const proseP = makeNode({ tag: 'P', text: 'English prose' });
    const monoDiv = makeNode({ tag: 'DIV', text: 'const x = 1;', classes: ['font-mono'] });
    const cursorEdit = makeNode({ tag: 'DIV', text: 'edit block', classes: ['cursor-edit'] });
    const kbdEl = makeNode({ tag: 'KBD', text: 'Ctrl+C' });
    const sampEl = makeNode({ tag: 'SAMP', text: 'stdout' });
    const xtermEl = makeNode({ tag: 'DIV', text: 'shell', classes: ['xterm'] });

    const sandbox = {
        window: {},
        document: {
            body: { addEventListener() {}, removeEventListener() {} },
            addEventListener() {},
            querySelectorAll: (sel) => {
                if (sel.includes('[contenteditable="true"]')) return [composer, composerP, writein];
                if (sel.includes('.prose')) return [proseP, monoDiv, cursorEdit, kbdEl, sampEl, xtermEl];
                return [];
            }
        },
        MutationObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame: (fn) => fn()
    };
    vm.runInNewContext(bidi, sandbox);

    // Auto-BiDi (forceRtl = false): English composer stays LTR
    sandbox.window.__agPersianBidi.updateAll(false, null);
    assert.equal(composer.getAttribute('dir'), 'ltr');
    assert.equal(writein.getAttribute('dir'), 'ltr');

    // Force RTL (forceRtl = true): composer and prose become RTL; code exceptions remain skipped (no rtl dir)
    sandbox.window.__agPersianBidi.updateAll(true, null);
    assert.equal(proseP.getAttribute('dir'), 'rtl');
    assert.equal(composer.getAttribute('dir'), 'rtl', 'Force RTL must set composer dir="rtl"');
    assert.equal(composerP.getAttribute('dir'), 'rtl', 'Force RTL must set composer <p> dir="rtl"');
    assert.equal(writein.getAttribute('dir'), 'rtl', 'Force RTL must set writein textarea dir="rtl"');
    for (const codeNode of [monoDiv, cursorEdit, kbdEl, sampEl, xtermEl]) {
        assert.equal(codeNode.getAttribute('dir'), null, `Code exception ${codeNode.tagName} must never be forced RTL`);
    }

    // CSS contract: forceBlock excludes .font-mono, .cursor-edit, .xterm, .terminal, .monaco-editor and includes composer
    assert.ok(runtime.includes(':not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)'));
    assert.ok(runtime.includes('[contenteditable="true"]:not(.monaco-editor)'));
    assert.ok(runtime.includes('.font-mono, .font-mono *'));
    assert.ok(runtime.includes('.cursor-edit, .cursor-edit *'));
});

test('B13 regression: console-message parser handles details-only, details+extra-arg, and legacy multi-arg forms', () => {
    const runtime = fs.readFileSync(new URL('../src/runtime-patch.js', import.meta.url), 'utf8');
    const bidi = fs.readFileSync(new URL('../src/bidi-engine.js', import.meta.url), 'utf8');
    const rendered = runtime.replace('__BIDI_ENGINE__', () => JSON.stringify(bidi));
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

    const root = tmpDir();
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    try {
        process.env.HOME = root;
        process.env.USERPROFILE = root;
        const cfgPath = path.join(root, '.antigravity-rtl.json');

        const cases = [
            ['details_only', '17', (msg) => [{ message: msg }]],
            ['details_plus_extra', '19', (msg) => [{ message: msg }, 'extra_electron_arg']],
            ['legacy_multi_arg', '21', (msg) => [{}, 1, msg, 99, 'renderer.js']]
        ];

        for (const [label, fontSize, makeArgs] of cases) {
            fs.rmSync(cfgPath, { force: true });
            const handlers = {};
            const hub = {
                on: (ev, fn) => { handlers[ev] = fn; },
                getURL: () => 'http://127.0.0.1:4555/workspace',
                executeJavaScript: () => Promise.resolve()
            };
            new Function('win', 'hubContents', 'require', '__dirname', rendered)({}, hub, createRequire(import.meta.url), srcDir);
            handlers['console-message'](...makeArgs(`AG_RTL_SAVE|${JSON.stringify({ fs: fontSize })}`));
            assert.equal(fs.existsSync(cfgPath), true, `${label}: AG_RTL_SAVE must persist config`);
            const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            assert.equal(saved.fs, fontSize, `${label}: saved font size must match`);
        }
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('B14 & B15 regression: pre-write snapshot rollback preserves sibling Context Monitor on write failure, unified version 1.5.1, and cleaned launchers', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const origCopy = fs.copyFileSync;
    try {
        // 1. Unified RTL version consistency (package.json, DEFAULT_VERSION, PACKAGE_VERSION, PATCH_MARKER, registry)
        const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
        const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
        assert.equal(pkg.version, '1.5.1');
        assert.equal(DEFAULT_VERSION, '1.5.1');
        assert.equal(PACKAGE_VERSION, '1.5.1');
        assert.equal(PATCH_MARKER, '/* ANTIGRAVITY PERSIAN RTL v1.5 */');

        // 2. Write fails midway with Context Monitor sibling present -> rollback from pre-write snapshot MUST preserve Context Monitor (NOT overwrite with clean .bak)
        const ctxSibling = '/* ANTIGRAVITY CONTEXT MONITOR v2.1 */\n(() => {})(win);\n/* END ANTIGRAVITY CONTEXT MONITOR */\n';
        const withCtx = `module.exports = (win, url) => {\n${ctxSibling}void loadHubWindowUrl(win, url, { skipBootstrapMint });\n};\n`;
        const asarPath = await createSampleAsar(root, withCtx, '2.40.0');

        let armed = true;
        fs.copyFileSync = function (src, dest, ...rest) {
            if (armed && path.resolve(dest) === path.resolve(asarPath) && path.basename(src).includes('.tmp-')) {
                armed = false;
                fs.writeFileSync(dest, 'PARTIAL_CORRUPT_WRITE');
                const e = new Error('Simulated EIO partial write');
                e.code = 'EIO';
                throw e;
            }
            return origCopy.call(this, src, dest, ...rest);
        };

        let caught1 = null;
        try {
            patchAsar(asarPath, { homeDir: fakeHome, forceRegistry: true });
        } catch (err) {
            caught1 = err;
        } finally {
            fs.copyFileSync = origCopy;
        }

        assert.ok(caught1 instanceof PatchError);
        assert.ok(caught1.causeText.includes('pre-write snapshot') && caught1.causeText.includes('sibling mod preserved'));
        const stAfter1 = getPatchStatus(asarPath);
        assert.equal(stAfter1.state, 'unpatched', 'RTL must remain unpatched after rollback');
        assert.equal(stAfter1.contextMonitorPresent, true, 'Sibling Context Monitor MUST be preserved (not wiped by clean .bak)');

        // 3. Both write AND rollback fail -> CRITICAL message referencing preserved pre-write snapshot
        fs.copyFileSync = function (src, dest, ...rest) {
            if (path.resolve(dest) === path.resolve(asarPath) && (path.basename(src).includes('.tmp-') || path.basename(src).includes('.prewrite-'))) {
                const e = new Error('Simulated persistent EIO');
                e.code = 'EIO';
                throw e;
            }
            return origCopy.call(this, src, dest, ...rest);
        };

        let caught2 = null;
        try {
            patchAsar(asarPath, { homeDir: fakeHome, forceRegistry: true });
        } catch (err) {
            caught2 = err;
        } finally {
            fs.copyFileSync = origCopy;
        }
        assert.ok(caught2 instanceof PatchError);
        assert.ok(caught2.fix.includes('CRITICAL:'));
        assert.ok(caught2.fix.includes('.prewrite-'));

        // 4. Successful patch records unified 1.5.1 version in registry
        const okAsar = await createSampleAsar(path.join(root, 'ok'), withCtx, '2.40.0');
        patchAsar(okAsar, { homeDir: fakeHome, forceRegistry: true });
        const reg = readModsRegistry({ homeDir: fakeHome });
        assert.equal(reg.mods['antigravity-rtl'].version, '1.5.1');

        // 5. Verify settled 6-file public launcher inventory (no old single-mod names, no parent-folder delegation)
        const settledLaunchers = [
            'Launch-All-Antigravity-Mods.bat',
            'Diagnose-All-Antigravity-Mods.bat',
            'Restore-All-Antigravity-Mods.bat',
            'Enable-AutoPatch.bat',
            'Disable-AutoPatch.bat',
            'launch-all-antigravity-mods.ps1'
        ];
        for (const file of settledLaunchers) {
            assert.equal(fs.existsSync(path.join(repoRoot, file)), true, `Expected launcher ${file}`);
        }
        const staleLaunchers = [
            'Launch-Antigravity-Context.bat',
            'Diagnose-Antigravity-Context.bat',
            'Restore-Antigravity-Context.bat',
            'Enable-AutoPatch-Context.bat',
            'Disable-AutoPatch-Context.bat',
            'launch-antigravity-context.ps1',
            'Launch-Antigravity-RTL.bat',
            'Diagnose-Antigravity-RTL.bat',
            'Restore-Antigravity-Original.bat',
            'Enable-AutoPatch-RTL.bat',
            'Disable-AutoPatch-RTL.bat',
            'launch-antigravity.ps1',
            'launch-all-mods.ps1'
        ];
        for (const file of staleLaunchers) {
            assert.equal(fs.existsSync(path.join(repoRoot, file)), false, `Stale launcher ${file} must be removed`);
        }
        const ps1Src = fs.readFileSync(path.join(repoRoot, 'launch-all-antigravity-mods.ps1'), 'utf8');
        assert.equal(/parentLauncher|[A-Z]:(?:\\|\/)+Users(?:\\|\/)+[^\s\\/'"]+/i.test(ps1Src), false, 'Launcher must not delegate to parent folder or hardcode user-profile paths');

        // 6. Executable PowerShell regression tests for sibling discovery, standalone mode, both-mod order, and Node/@electron/asar checks
        if (process.platform === 'win32') {
            const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            const launcherSrc = path.join(repoRoot, 'launch-all-antigravity-mods.ps1');

            const makeStubMod = (dir, { modName, order, logFile, stateFile, hasAsar = true, withLauncher = true }) => {
                fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: modName, version: '1.0.0' }));
                if (hasAsar) {
                    fs.mkdirSync(path.join(dir, 'node_modules', '@electron', 'asar'), { recursive: true });
                    fs.writeFileSync(path.join(dir, 'node_modules', '@electron', 'asar', 'package.json'), '{"name":"@electron/asar"}');
                }
                if (withLauncher) {
                    fs.copyFileSync(launcherSrc, path.join(dir, 'launch-all-antigravity-mods.ps1'));
                }
                const stubCode = [
                    `import fs from 'node:fs';`,
                    `export const MOD_NAME = ${JSON.stringify(modName)};`,
                    `export const MOD_ORDER = ${Number(order)};`,
                    `const logFile = ${JSON.stringify(logFile)};`,
                    `const stateFile = ${JSON.stringify(stateFile)};`,
                    `const args = process.argv.slice(2);`,
                    `const cmd = args[0] || '';`,
                    `const pathIdx = args.indexOf('--path');`,
                    `const asarPath = pathIdx >= 0 ? args[pathIdx + 1] : '';`,
                    `const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {});`,
                    `const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));`,
                    `const record = (action) => fs.appendFileSync(logFile, JSON.stringify({ mod: MOD_NAME, order: MOD_ORDER, action, args }) + '\\n');`,
                    `if (cmd === 'status') {`,
                    `  const st = readState();`,
                    `  const cur = st[MOD_NAME] || { state: 'unpatched', needsUpgrade: false };`,
                    `  console.log(JSON.stringify({ exists: Boolean(asarPath && fs.existsSync(asarPath)), asarPath, appVersion: '2.40.0', state: cur.state, needsUpgrade: Boolean(cur.needsUpgrade), backupState: 'clean', running: false }));`,
                    `  process.exit(0);`,
                    `}`,
                    `if (cmd === 'doctor') { record('doctor'); console.log('DOCTOR_OK ' + MOD_NAME); process.exit(0); }`,
                    `if (cmd === 'patch') { const st = readState(); st[MOD_NAME] = { state: 'patched', needsUpgrade: false }; writeState(st); record('patch'); process.exit(0); }`,
                    `if (cmd === 'restore') { const st = readState(); st[MOD_NAME] = { state: 'unpatched', needsUpgrade: false }; writeState(st); record('restore'); process.exit(0); }`,
                    `if (cmd === 'autopatch') { record('autopatch:' + (args[1] || '')); process.exit(0); }`,
                    `process.exit(0);`
                ].join('\n');
                fs.writeFileSync(path.join(dir, 'src', 'patcher.mjs'), stubCode, 'utf8');
            };

            const runPs = (scriptPath, extraArgs = [], envOverrides = null) => {
                let env = process.env;
                if (envOverrides) {
                    env = { ...process.env };
                    for (const [k, v] of Object.entries(envOverrides)) {
                        for (const existing of Object.keys(env)) {
                            if (existing.toLowerCase() === k.toLowerCase()) delete env[existing];
                        }
                        env[k] = v;
                    }
                }
                return spawnSync(
                    psExe,
                    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...extraArgs],
                    { encoding: 'utf8', env }
                );
            };

            const readCalls = (logFile) => (
                fs.existsSync(logFile)
                    ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
                    : []
            );

            const installDir = path.join(root, 'fake-ag');
            fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
            const fakeAsar = path.join(installDir, 'resources', 'app.asar');
            fs.writeFileSync(fakeAsar, 'stub-asar');
            fs.writeFileSync(path.join(installDir, 'Antigravity.exe'), 'stub-exe');

            // 6a. Standalone (no sibling): all 5 actions operate strictly on RTL
            const soloRoot = path.join(root, 'solo');
            const soloRtl = path.join(soloRoot, 'antigravity-rtl');
            const soloLog = path.join(soloRoot, 'calls.jsonl');
            const soloState = path.join(soloRoot, 'state.json');
            makeStubMod(soloRtl, { modName: 'antigravity-rtl', order: 10, logFile: soloLog, stateFile: soloState });
            const soloPs1 = path.join(soloRtl, 'launch-all-antigravity-mods.ps1');

            for (const args of [
                ['-Action', 'doctor', '-AsarPath', fakeAsar],
                ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch'],
                ['-Action', 'enable-autopatch', '-AsarPath', fakeAsar, '--with-logon-task'],
                ['-Action', 'disable-autopatch', '-AsarPath', fakeAsar],
                ['-Action', 'restore', '-AsarPath', fakeAsar]
            ]) {
                const res = runPs(soloPs1, args);
                assert.equal(res.status, 0, `Standalone ${args.join(' ')} failed: ${res.stdout}\n${res.stderr}`);
            }
            const soloCalls = readCalls(soloLog);
            assert.deepEqual(
                soloCalls.map((c) => `${c.mod}:${c.action}`),
                [
                    'antigravity-rtl:doctor',
                    'antigravity-rtl:patch',
                    'antigravity-rtl:autopatch:register',
                    'antigravity-rtl:autopatch:enable',
                    'antigravity-rtl:autopatch:disable',
                    'antigravity-rtl:restore'
                ]
            );
            assert.ok(soloCalls[3].args.includes('--with-logon-task'), '--with-logon-task must forward to autopatch enable');

            // 6b. Empty sibling directory without src/patcher.mjs must NOT count as present
            fs.mkdirSync(path.join(soloRoot, 'antigravity-context-monitor'), { recursive: true });
            fs.rmSync(soloLog, { force: true });
            const emptySibRes = runPs(soloPs1, ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch']);
            assert.equal(emptySibRes.status, 0, `Empty sibling launch failed: ${emptySibRes.stdout}\n${emptySibRes.stderr}`);
            assert.deepEqual(readCalls(soloLog).map((c) => `${c.mod}:${c.action}`), ['antigravity-rtl:patch']);

            // 6c. Both-mod sibling discovery in BOTH directions (RTL -> CTX and CTX -> RTL)
            const suiteRoot = path.join(root, 'both');
            const suiteRtl = path.join(suiteRoot, 'antigravity-rtl');
            const suiteCtx = path.join(suiteRoot, 'antigravity-context-monitor');
            const suiteLog = path.join(suiteRoot, 'calls.jsonl');
            const suiteState = path.join(suiteRoot, 'state.json');
            makeStubMod(suiteRtl, { modName: 'antigravity-rtl', order: 10, logFile: suiteLog, stateFile: suiteState });
            makeStubMod(suiteCtx, { modName: 'antigravity-context-monitor', order: 20, logFile: suiteLog, stateFile: suiteState });
            const suiteRtlPs1 = path.join(suiteRtl, 'launch-all-antigravity-mods.ps1');
            const suiteCtxPs1 = path.join(suiteCtx, 'launch-all-antigravity-mods.ps1');

            // Stale sibling never left behind when launching from already-patched RTL
            fs.writeFileSync(suiteState, JSON.stringify({
                'antigravity-rtl': { state: 'patched', needsUpgrade: false },
                'antigravity-context-monitor': { state: 'legacy_or_stale', needsUpgrade: true }
            }));
            const staleSibRes = runPs(suiteRtlPs1, ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch']);
            assert.equal(staleSibRes.status, 0, `Stale sibling launch failed: ${staleSibRes.stdout}\n${staleSibRes.stderr}`);
            assert.deepEqual(readCalls(suiteLog).map((c) => `${c.mod}:${c.action}`), ['antigravity-context-monitor:patch']);

            // Full both-mod cycle from RTL, then from CTX
            for (const [label, ps1Path] of [['RTL->CTX', suiteRtlPs1], ['CTX->RTL', suiteCtxPs1]]) {
                fs.rmSync(suiteLog, { force: true });
                fs.writeFileSync(suiteState, JSON.stringify({}));
                for (const args of [
                    ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch'],
                    ['-Action', 'doctor', '-AsarPath', fakeAsar],
                    ['-Action', 'enable-autopatch', '-AsarPath', fakeAsar],
                    ['-Action', 'disable-autopatch', '-AsarPath', fakeAsar],
                    ['-Action', 'restore', '-AsarPath', fakeAsar]
                ]) {
                    const res = runPs(ps1Path, args);
                    assert.equal(res.status, 0, `${label} ${args.join(' ')} failed: ${res.stdout}\n${res.stderr}`);
                }
                assert.deepEqual(
                    readCalls(suiteLog).map((c) => `${c.mod}:${c.action}`),
                    [
                        'antigravity-rtl:patch',
                        'antigravity-context-monitor:patch',
                        'antigravity-rtl:doctor',
                        'antigravity-context-monitor:doctor',
                        'antigravity-rtl:autopatch:register',
                        'antigravity-context-monitor:autopatch:register',
                        'antigravity-rtl:autopatch:enable',
                        'antigravity-rtl:autopatch:disable',
                        'antigravity-context-monitor:restore',
                        'antigravity-rtl:restore'
                    ],
                    `${label} must execute in registry order (10->20) and restore in reverse (20->10)`
                );
            }

            // 6d. Durability: GitHub clone name (antigravity-persian-rtl) + 3rd mod (order 30)
            const multiRoot = path.join(root, 'multi');
            const multiLog = path.join(multiRoot, 'calls.jsonl');
            const multiState = path.join(multiRoot, 'state.json');
            makeStubMod(path.join(multiRoot, 'antigravity-persian-rtl'), { modName: 'antigravity-rtl', order: 10, logFile: multiLog, stateFile: multiState });
            makeStubMod(path.join(multiRoot, 'antigravity-context-monitor'), { modName: 'antigravity-context-monitor', order: 20, logFile: multiLog, stateFile: multiState });
            makeStubMod(path.join(multiRoot, 'antigravity-extra'), { modName: 'antigravity-extra', order: 30, logFile: multiLog, stateFile: multiState });
            const multiRes = runPs(path.join(multiRoot, 'antigravity-persian-rtl', 'launch-all-antigravity-mods.ps1'), ['-Action', 'launch', '-AsarPath', fakeAsar, '-NoLaunch']);
            assert.equal(multiRes.status, 0, `Multi-mod launch failed: ${multiRes.stdout}\n${multiRes.stderr}`);
            assert.deepEqual(
                readCalls(multiLog).map((c) => `${c.mod}:${c.order}:${c.action}`),
                [
                    'antigravity-rtl:10:patch',
                    'antigravity-context-monitor:20:patch',
                    'antigravity-extra:30:patch'
                ]
            );

            // 6e. Checked Node >= 20 and @electron/asar handling
            const oldNodeBin = path.join(root, 'old-node-bin');
            fs.mkdirSync(oldNodeBin, { recursive: true });
            fs.writeFileSync(path.join(oldNodeBin, 'node.cmd'), '@echo off\r\nif "%~1"=="-v" (echo v18.19.0 & exit /b 0)\r\nexit /b 1\r\n');
            const oldNodeRes = runPs(soloPs1, ['-Action', 'doctor', '-AsarPath', fakeAsar], { PATH: `${oldNodeBin};${process.env.PATH || ''}` });
            assert.notEqual(oldNodeRes.status, 0, 'Node < 20 must fail');
            assert.ok(oldNodeRes.stdout.includes('NODE_TOO_OLD'), `Expected NODE_TOO_OLD, got: ${oldNodeRes.stdout}`);

            const emptyDir = path.join(root, 'empty-env');
            fs.mkdirSync(emptyDir, { recursive: true });
            const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
            const missingNodeRes = spawnSync(
                psExe,
                [
                    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
                    `$env:PATH=${psQuote(emptyDir)}; $env:ProgramFiles=${psQuote(emptyDir)}; \${env:ProgramFiles(x86)}=${psQuote(emptyDir)}; $env:LOCALAPPDATA=${psQuote(emptyDir)}; & ${psQuote(soloPs1)} -Action doctor -AsarPath ${psQuote(fakeAsar)}; exit $LASTEXITCODE`
                ],
                { encoding: 'utf8' }
            );
            assert.notEqual(missingNodeRes.status, 0, 'Missing Node must fail');
            assert.ok(missingNodeRes.stdout.includes('NODE_NOT_FOUND'), `Expected NODE_NOT_FOUND, got: ${missingNodeRes.stdout}`);

            // Missing @electron/asar without npm -> NPM_NOT_FOUND
            const noAsarRoot = path.join(root, 'no-asar');
            const noAsarMod = path.join(noAsarRoot, 'antigravity-rtl');
            const noAsarLog = path.join(noAsarRoot, 'calls.jsonl');
            const noAsarState = path.join(noAsarRoot, 'state.json');
            makeStubMod(noAsarMod, { modName: 'antigravity-rtl', order: 10, logFile: noAsarLog, stateFile: noAsarState, hasAsar: false });
            const shimBin = path.join(root, 'node-shim-bin');
            fs.mkdirSync(shimBin, { recursive: true });
            fs.writeFileSync(path.join(shimBin, 'node.cmd'), `@echo off\r\nif "%~1"=="-e" exit /b 0\r\n"${process.execPath}" %*\r\n`);
            const noNpmRes = runPs(path.join(noAsarMod, 'launch-all-antigravity-mods.ps1'), ['-Action', 'doctor', '-AsarPath', fakeAsar], {
                PATH: shimBin,
                ProgramFiles: emptyDir,
                'ProgramFiles(x86)': emptyDir,
                LOCALAPPDATA: emptyDir
            });
            assert.notEqual(noNpmRes.status, 0, 'Missing @electron/asar with no npm must fail');
            assert.ok(noNpmRes.stdout.includes('NPM_NOT_FOUND'), `Expected NPM_NOT_FOUND, got: ${noNpmRes.stdout}`);

            // Missing @electron/asar with npm -> auto-installs @electron/asar and runs doctor
            const npmCallLog = path.join(noAsarRoot, 'npm.log');
            fs.writeFileSync(
                path.join(shimBin, 'npm.cmd'),
                `@echo off\r\nmkdir "node_modules\\@electron\\asar" 2>nul\r\n>"node_modules\\@electron\\asar\\package.json" echo {"name":"@electron/asar"}\r\n>>"${npmCallLog}" echo %*\r\nexit /b 0\r\n`
            );
            const autoAsarRes = runPs(path.join(noAsarMod, 'launch-all-antigravity-mods.ps1'), ['-Action', 'doctor', '-AsarPath', fakeAsar], {
                PATH: shimBin,
                ProgramFiles: emptyDir,
                'ProgramFiles(x86)': emptyDir,
                LOCALAPPDATA: emptyDir
            });
            assert.equal(autoAsarRes.status, 0, `Auto-install @electron/asar failed: ${autoAsarRes.stdout}\n${autoAsarRes.stderr}`);
            assert.equal(fs.existsSync(path.join(noAsarMod, 'node_modules', '@electron', 'asar', 'package.json')), true);
            assert.ok(fs.readFileSync(npmCallLog, 'utf8').includes('install --omit=dev'));
            assert.deepEqual(readCalls(noAsarLog).map((c) => `${c.mod}:${c.action}`), ['antigravity-rtl:doctor']);
        }
    } finally {
        fs.copyFileSync = origCopy;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function createMinimalVersionedPe(major, minor, patch, build = 0) {
    const buf = Buffer.alloc(768, 0);
    buf.writeUInt16LE(0x5a4d, 0);
    buf.writeUInt32LE(64, 60);
    buf.writeUInt32LE(0x00004550, 64);
    buf.writeUInt16LE(1, 64 + 6);
    buf.writeUInt16LE(240, 64 + 20);
    const optOff = 64 + 24;
    buf.writeUInt16LE(0x020b, optOff);
    buf.writeUInt32LE(0x1000, optOff + 128);
    buf.writeUInt32LE(256, optOff + 132);
    const secOff = optOff + 240;
    buf.write('.rsrc', secOff, 'ascii');
    buf.writeUInt32LE(256, secOff + 8);
    buf.writeUInt32LE(0x1000, secOff + 12);
    buf.writeUInt32LE(256, secOff + 16);
    buf.writeUInt32LE(512, secOff + 20);
    const rsrc = 512;
    buf.writeUInt16LE(1, rsrc + 14);
    buf.writeUInt32LE(16, rsrc + 16);
    buf.writeUInt32LE((0x80000000 | 24) >>> 0, rsrc + 20);
    buf.writeUInt16LE(1, rsrc + 24 + 14);
    buf.writeUInt32LE(1, rsrc + 24 + 16);
    buf.writeUInt32LE((0x80000000 | 48) >>> 0, rsrc + 24 + 20);
    buf.writeUInt16LE(1, rsrc + 48 + 14);
    buf.writeUInt32LE(1033, rsrc + 48 + 16);
    buf.writeUInt32LE(72, rsrc + 48 + 20);
    buf.writeUInt32LE(0x1000 + 96, rsrc + 72);
    buf.writeUInt32LE(64, rsrc + 76);
    const ffi = rsrc + 96;
    buf.writeUInt32LE(0xfeef04bd, ffi);
    const ms = (((major & 0xffff) << 16) | (minor & 0xffff)) >>> 0;
    const ls = (((patch & 0xffff) << 16) | (build & 0xffff)) >>> 0;
    buf.writeUInt32LE(ms, ffi + 8);
    buf.writeUInt32LE(ls, ffi + 12);
    buf.writeUInt32LE(ms, ffi + 16);
    buf.writeUInt32LE(ls, ffi + 20);
    return buf;
}

test('Auto-patch repatcher regression: installer query never self-matches, detects real simulated installer, and bounds query/read failures', async () => {
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 4242,
        Name: 'powershell.exe',
        ExecutablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        CommandLine: 'powershell.exe -Command "Get-CimInstance Win32_Process | Where { $_.CommandLine -like \'*antigravity-updater*\' }"'
    }, { excludePids: [4242] }), false, 'Self PID powershell must never match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 5555,
        Name: 'powershell.exe',
        ExecutablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        CommandLine: 'powershell.exe -Command "ls C:\\Users\\me\\AppData\\Local\\antigravity-updater\\pending"'
    }, { excludePids: [process.pid] }), false, 'Unrelated powershell with antigravity-updater in CommandLine must not match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 5556,
        Name: 'Antigravity.exe',
        ExecutablePath: 'C:\\Users\\me\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
        CommandLine: '"C:\\Users\\me\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe"'
    }, { excludePids: [process.pid] }), false, 'Installed Antigravity.exe must not match as installer');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 7777,
        Name: 'installer.exe',
        ExecutablePath: 'C:\\Users\\me\\AppData\\Local\\antigravity-updater\\installer.exe',
        CommandLine: '"C:\\Users\\me\\AppData\\Local\\antigravity-updater\\installer.exe" /S --force-run'
    }, { excludePids: [process.pid] }), true, 'Real antigravity-updater\\installer.exe must match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 7778,
        Name: 'Antigravity-x64.exe',
        ExecutablePath: 'C:\\Users\\me\\AppData\\Local\\antigravity-updater\\pending\\Antigravity-x64.exe',
        CommandLine: ''
    }, { excludePids: [process.pid] }), true, 'Pending Antigravity-x64.exe must match');
    assert.equal(isUpdaterInstallerProcess({
        ProcessId: 7779,
        Name: 'installer.exe',
        ExecutablePath: '',
        CommandLine: 'installer.exe --updated'
    }, { excludePids: [process.pid] }), true, 'installer.exe --updated must match even without ExecutablePath');

    const root = tmpDir();
    const stopChild = async (child) => {
        if (!child || child.exitCode !== null) return;
        await new Promise((resolve) => {
            const t = setTimeout(resolve, 2000);
            child.once('exit', () => { clearTimeout(t); resolve(); });
            try { child.kill(); } catch {}
        });
    };

    try {
        if (process.platform === 'win32') {
            const cleanProbe = probeUpdaterInstallerWindows();
            assert.equal(cleanProbe.ok, true, `probeUpdaterInstallerWindows must succeed (got error: ${cleanProbe.error})`);
            assert.equal(cleanProbe.running, false, 'Real Windows query must NOT self-match when no installer is running');
            assert.equal(isUpdaterInstallerRunningWindows(), false);

            const unrelatedPs = spawn(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', "$null = 'antigravity-updater'; Start-Sleep -Seconds 15"],
                { stdio: 'ignore', windowsHide: true }
            );
            try {
                await new Promise((r) => setTimeout(r, 300));
                const psProbe = probeUpdaterInstallerWindows();
                assert.equal(psProbe.ok, true);
                assert.equal(psProbe.running, false, 'Unrelated powershell.exe mentioning antigravity-updater must not report installer running');
            } finally {
                await stopChild(unrelatedPs);
            }

            const simDir = path.join(root, 'antigravity-updater');
            fs.mkdirSync(simDir, { recursive: true });
            const simExe = path.join(simDir, 'installer.exe');
            const sourceBin = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'findstr.exe');
            fs.copyFileSync(sourceBin, simExe);
            const simProc = spawn(simExe, ['^$'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
            try {
                await new Promise((r) => setTimeout(r, 250));
                const detected = probeUpdaterInstallerWindows();
                assert.equal(detected.ok, true);
                assert.equal(detected.running, true, 'Simulated real installer inside antigravity-updater\\ must be detected');
                assert.ok(detected.pids.includes(simProc.pid), `Expected detected pids ${JSON.stringify(detected.pids)} to include ${simProc.pid}`);
                assert.equal(isUpdaterInstallerRunningWindows(), true);
            } finally {
                try { simProc.stdin?.end(); } catch {}
                await stopChild(simProc);
            }
            assert.equal(isUpdaterInstallerRunningWindows(), false, 'After simulated installer exits, query must report false');
        }

        const fakeHome = path.join(root, 'home');
        const fakeAsar = path.join(root, 'app.asar');
        fs.mkdirSync(fakeHome, { recursive: true });
        fs.writeFileSync(fakeAsar, 'updated-asar-bytes');

        let queryAttempts = 0;
        const t0 = Date.now();
        const fallbackRes = await runPostUpdateRepatch({
            homeDir: fakeHome,
            asarPath: fakeAsar,
            prevHash: '0'.repeat(64),
            prevVersion: '2.39.0',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            skipRelaunch: true,
            maxInstallerQueryFailures: 3,
            isInstallerRunning: () => {
                queryAttempts += 1;
                throw new Error('Simulated WMI CIM failure');
            },
            isExeRunning: () => false
        });
        const elapsedMs = Date.now() - t0;
        assert.equal(queryAttempts, 3, 'Broken installer query must stop after bounded maxInstallerQueryFailures');
        assert.equal(fallbackRes.outcome, 'no_registered_mods', 'Broken installer query must fall back and proceed instead of timing out');
        assert.ok(elapsedMs < 5000, `Bounded fallback must exit quickly instead of waiting for 10s timeout (took ${elapsedMs}ms)`);
        const log1 = fs.readFileSync(getLogPath(fakeHome), 'utf8');
        assert.ok(log1.includes('"event":"INSTALLER_QUERY_ERROR"'));
        assert.ok(log1.includes('"event":"INSTALLER_QUERY_FALLBACK"'));
        assert.equal(log1.includes('"event":"TIMEOUT_INSTALLER_RUNNING"'), false);

        const fakeHome2 = path.join(root, 'home2');
        fs.mkdirSync(fakeHome2, { recursive: true });
        let readAttempts = 0;
        const t1 = Date.now();
        const readFailRes = await runPostUpdateRepatch({
            homeDir: fakeHome2,
            asarPath: fakeAsar,
            prevHash: '1'.repeat(64),
            prevVersion: '2.40.0',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            skipRelaunch: true,
            maxAsarReadFailures: 3,
            computeAsarHash: () => {
                readAttempts += 1;
                throw new Error('Simulated EACCES read error');
            },
            readAsarVersion: () => '2.40.0',
            isInstallerRunning: () => false,
            isExeRunning: () => false
        });
        assert.equal(readAttempts, 3, 'Broken ASAR hash read must stop after bounded maxAsarReadFailures');
        assert.equal(readFailRes.outcome, 'asar_read_failed');
        assert.ok((Date.now() - t1) < 5000, 'Bounded ASAR read abort must not hang until timeout');
        const log2 = fs.readFileSync(getLogPath(fakeHome2), 'utf8');
        assert.ok(log2.includes('"event":"ASAR_READ_ERROR"') && log2.includes('"event":"ASAR_READ_FALLBACK_ABORT"'));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Auto-patch hook regression: stale equal-version pending does not spawn on will-quit, newer pending spawns, and before-quit-for-update always spawns', async () => {
    const root = tmpDir();
    const fakeHome = path.join(root, 'home');
    const resourcesDir = path.join(root, 'AntigravityApp', 'resources');
    const localAppData = path.join(root, 'localappdata');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });

    const baseUtils = 'function loadHubWindowUrl() {}\nmodule.exports = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    const prevLocal = process.env.LOCALAPPDATA;

    try {
        const asarPath = await createSampleAsar(resourcesDir, baseUtils, '2.40.0');
        patchAsar(asarPath, { ifNeeded: true, homeDir: fakeHome, forceRegistry: true });
        const patchedUtils = asar.extractFile(asarPath, 'dist/utils.js').toString('utf8');

        process.env.HOME = fakeHome;
        process.env.USERPROFILE = fakeHome;
        process.env.LOCALAPPDATA = localAppData;

        const runPendingCase = ({ runningVersion = '2.40.0', setupPending, triggerEvent = 'will-quit', emitWillQuitTwice = false }) => {
            delete globalThis.__agAutoPatchHookInstalled;
            delete globalThis.__agAutoPatchSpawned;
            delete globalThis.__agAutoPatchSkipLogged;

            const logPath = getLogPath(fakeHome);
            try { fs.rmSync(logPath, { force: true }); } catch {}

            const updaterDir = path.join(localAppData, 'antigravity-updater');
            const pendingDir = path.join(updaterDir, 'pending');
            fs.rmSync(updaterDir, { recursive: true, force: true });
            if (setupPending) setupPending({ updaterDir, pendingDir, asarPath });

            const appHandlers = {};
            const updaterHandlers = {};
            const spawns = [];
            const realReq = createRequire(import.meta.url);
            const mockReq = (id) => {
                if (id === 'electron') {
                    return {
                        app: {
                            isPackaged: true,
                            getVersion: () => runningVersion,
                            on: (ev, fn) => { (appHandlers[ev] = appHandlers[ev] || []).push(fn); }
                        },
                        autoUpdater: {
                            on: (ev, fn) => { (updaterHandlers[ev] = updaterHandlers[ev] || []).push(fn); }
                        }
                    };
                }
                if (id === 'child_process') {
                    return {
                        spawn: (cmd, args, opts) => {
                            spawns.push({ cmd, args, opts });
                            return { on() {}, unref() {} };
                        }
                    };
                }
                return realReq(id);
            };

            const mod = { exports: {} };
            const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
            new Function('module', 'exports', 'require', '__dirname', patchedUtils)(mod, mod.exports, mockReq, srcDir);
            const wc = { on() {}, getURL: () => 'http://127.0.0.1:4555/', executeJavaScript: () => Promise.resolve() };
            mod.exports({ loadURL() {} }, 'http://127.0.0.1:4555/', wc);

            if (triggerEvent === 'before-quit-for-update') {
                for (const fn of updaterHandlers['before-quit-for-update'] || []) fn();
                for (const fn of appHandlers['will-quit'] || []) fn();
            } else {
                for (const fn of appHandlers['will-quit'] || []) fn();
                if (emitWillQuitTwice) {
                    for (const fn of appHandlers['will-quit'] || []) fn();
                }
            }

            const logLines = fs.existsSync(logPath)
                ? fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
                : [];
            return { spawns, logLines };
        };

        const staleEqualPe = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            emitWillQuitTwice: true,
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 40, 0, 0));
                fs.writeFileSync(path.join(pendingDir, 'update-info.json'), JSON.stringify({ fileName: 'Antigravity-x64.exe', sha512: 'abc', isAdminRightsRequired: false }));
            }
        });
        assert.equal(staleEqualPe.spawns.length, 0, 'Equal-version stale PE pending must NOT spawn on will-quit');
        const skipLines = staleEqualPe.logLines.filter((e) => e.event === 'HOOK_SKIP_STALE_PENDING');
        assert.equal(skipLines.length, 1, 'Stale pending ignore must log exactly one clear skip line without spamming');
        assert.equal(skipLines[0].reason, 'stale_equal_version');
        assert.equal(skipLines[0].pendingVersion, '2.40.0');
        assert.equal(skipLines[0].runningVersion, '2.40.0');
        assert.equal(skipLines[0].source, 'pe-version');

        const staleOlderPe = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 39, 0, 0));
            }
        });
        assert.equal(staleOlderPe.spawns.length, 0, 'Older-version stale PE pending must NOT spawn on will-quit');
        assert.equal(staleOlderPe.logLines.find((e) => e.event === 'HOOK_SKIP_STALE_PENDING')?.reason, 'stale_older_version');

        const newerPe = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 41, 0, 0));
                fs.writeFileSync(path.join(pendingDir, 'update-info.json'), JSON.stringify({ fileName: 'Antigravity-x64.exe', sha512: 'def' }));
            }
        });
        assert.equal(newerPe.spawns.length, 1, 'Newer PE pending (2.41.0 > 2.40.0) MUST spawn on will-quit');
        assert.equal(newerPe.spawns[0].args[newerPe.spawns[0].args.indexOf('--reason') + 1], 'will-quit-pending');

        const numericSemver = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 100, 0, 0));
            }
        });
        assert.equal(numericSemver.spawns.length, 1, '2.100.0 pending must be recognized as newer than 2.40.0');

        const equalFn = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'AntigravitySetup-2.40.0.exe'), 'non-pe-placeholder');
            }
        });
        assert.equal(equalFn.spawns.length, 0, 'Equal-version filename must not spawn');
        assert.equal(equalFn.logLines[0]?.reason, 'stale_equal_version');

        const newerJson = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'will-quit',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), 'non-pe-placeholder');
                fs.writeFileSync(path.join(pendingDir, 'update-info.json'), JSON.stringify({ fileName: 'Antigravity-x64.exe', version: '2.41.0' }));
            }
        });
        assert.equal(newerJson.spawns.length, 1, 'Newer update-info.json version must spawn');

        const normalQuit = runPendingCase({ runningVersion: '2.40.0', triggerEvent: 'will-quit', setupPending: null });
        assert.equal(normalQuit.spawns.length, 0);
        assert.equal(normalQuit.logLines.length, 0, 'Normal quit without pending files must produce zero log lines');

        const explicitWithStale = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'before-quit-for-update',
            setupPending: ({ pendingDir }) => {
                fs.mkdirSync(pendingDir, { recursive: true });
                fs.writeFileSync(path.join(pendingDir, 'Antigravity-x64.exe'), createMinimalVersionedPe(2, 40, 0, 0));
            }
        });
        assert.equal(explicitWithStale.spawns.length, 1, 'before-quit-for-update must ALWAYS spawn even when pending has equal version');
        assert.equal(explicitWithStale.spawns[0].args[explicitWithStale.spawns[0].args.indexOf('--reason') + 1], 'before-quit-for-update');
        assert.equal(explicitWithStale.logLines.some((e) => e.event === 'HOOK_SKIP_STALE_PENDING'), false, 'before-quit-for-update must not emit stale skip log on follow-up will-quit');

        const explicitEmpty = runPendingCase({
            runningVersion: '2.40.0',
            triggerEvent: 'before-quit-for-update',
            setupPending: null
        });
        assert.equal(explicitEmpty.spawns.length, 1, 'before-quit-for-update must ALWAYS spawn even with empty pending');
    } finally {
        delete globalThis.__agAutoPatchHookInstalled;
        delete globalThis.__agAutoPatchSpawned;
        delete globalThis.__agAutoPatchSkipLogged;
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        process.env.LOCALAPPDATA = prevLocal;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Auto-patch toast regression: fires once at fresh-instance close (or before patching if none), never at start or manual/stale paths, escapes XML safely, and completes cycle on failure', async () => {
    const root = tmpDir();
    try {
        // 1. Exact settled text, XML escaping, and silent audio
        assert.equal(UPDATE_TOAST_TITLE, 'Antigravity is updating');
        assert.equal(UPDATE_TOAST_BODY, 'Re-applying your mods. Antigravity will reopen automatically.');
        const escaped = escapeToastXmlText('A & B <tag> "q" \'s\'\u0007');
        assert.equal(escaped, 'A &amp; B &lt;tag&gt; &quot;q&quot; &apos;s&apos;');
        const xml = buildUpdateToastXml({ title: 'T & <1>', body: 'B > "2" \'3\'' });
        assert.ok(xml.includes('<text>T &amp; &lt;1&gt;</text>'));
        assert.ok(xml.includes('<text>B &gt; &quot;2&quot; &apos;3&apos;</text>'));
        assert.ok(xml.includes('<audio silent="true"/>'));

        const psScript = buildToastPowerShellScript();
        assert.ok(psScript.includes('Get-StartApps'));
        assert.ok(psScript.includes('electron.app.Antigravity'));
        assert.ok(psScript.includes('powershell|pwsh|cmd|wscript|cscript|node|conhost|terminal'));
        assert.ok(psScript.includes('no_antigravity_aumid'));

        // 2. Non-Windows skip and Windows bounded timeout safety on sendUpdateToastWindows
        const nonWin = await sendUpdateToastWindows({ platform: 'linux', spawnFn: () => { throw new Error('must not spawn'); } });
        assert.equal(nonWin.ok, false);
        assert.equal(nonWin.skipped, true);
        assert.equal(nonWin.reason, 'unsupported_platform');

        let unrefCalled = false;
        let stdoutDestroyed = false;
        let stderrDestroyed = false;
        let capturedSpawnOpts = null;
        const tHang0 = Date.now();
        const timedOut = await sendUpdateToastWindows({
            platform: 'win32',
            timeoutMs: 200,
            spawnFn: (_cmd, _args, opts) => {
                capturedSpawnOpts = opts;
                return {
                    stdout: { on() {}, destroy() { stdoutDestroyed = true; } },
                    stderr: { on() {}, destroy() { stderrDestroyed = true; } },
                    on() {},
                    unref() { unrefCalled = true; }
                };
            }
        });
        assert.equal(capturedSpawnOpts.detached, false);
        assert.equal(capturedSpawnOpts.windowsHide, true);
        assert.equal(timedOut.ok, false);
        assert.equal(timedOut.timedOut, true);
        assert.equal(unrefCalled, true);
        assert.equal(stdoutDestroyed, true);
        assert.equal(stderrDestroyed, true);
        assert.ok((Date.now() - tHang0) < 2000, 'Toast timeout must remain bounded');

        // 3. Fires ONCE at fresh-instance close (never at repatcher start) and never delays close/patch/relaunch
        const baseUtils = 'function loadHubWindowUrl() {}\nmodule.exports = (win, url, hubContents) => {\n    void loadHubWindowUrl(win, url, { skipBootstrapMint: false });\n    return win;\n};\n';
        const home1 = path.join(root, 'h1');
        const install1 = path.join(root, 'app1');
        const resources1 = path.join(install1, 'resources');
        fs.mkdirSync(home1, { recursive: true });
        fs.mkdirSync(resources1, { recursive: true });
        const fakeExe1 = path.join(install1, 'Antigravity.exe');
        fs.writeFileSync(fakeExe1, 'fake');
        const asar1 = await createSampleAsar(resources1, baseUtils, '2.40.0');
        patchAsar(asar1, { ifNeeded: true, homeDir: home1, forceRegistry: true });
        const prevHash1 = sha256File(asar1);
        const stagedV241 = await createSampleAsar(path.join(root, 'stage1'), baseUtils + '// 2.41.0\n', '2.41.0');

        const toastEvents1 = [];
        const relaunched1 = [];
        const timeline1 = [];
        let ticks1 = 0;
        let installerTicks1 = 0;
        let newExeRunning1 = true;
        let toastSettled1 = false;
        let resolveToast1 = null;
        const res1 = await runPostUpdateRepatch({
            homeDir: home1,
            parentPid: 111,
            asarPath: asar1,
            prevHash: prevHash1,
            prevVersion: '2.40.0',
            exePath: fakeExe1,
            reason: 'before-quit-for-update',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            isParentAlive: () => {
                ticks1 += 1;
                if (ticks1 === 1) timeline1.push('wait_parent');
                if (ticks1 === 2) fs.copyFileSync(stagedV241, asar1);
                return ticks1 < 2;
            },
            isInstallerRunning: () => {
                installerTicks1 += 1;
                if (installerTicks1 === 1) {
                    timeline1.push('wait_installer');
                    assert.equal(toastEvents1.length, 0, 'Toast must NOT fire at repatcher start');
                    return true;
                }
                timeline1.push('installer_done');
                return false;
            },
            isExeRunning: () => {
                if (newExeRunning1) timeline1.push('detected_new_instance');
                return newExeRunning1;
            },
            stopExe: async () => {
                timeline1.push('stop_new_instance');
                newExeRunning1 = false;
                return true;
            },
            launchExe: (exe) => {
                timeline1.push('relaunch');
                assert.equal(toastSettled1, false, 'Close, patch, and relaunch must not wait for toast completion');
                relaunched1.push(exe);
                setTimeout(() => {
                    toastSettled1 = true;
                    resolveToast1({ ok: true, aumid: 'electron.app.Antigravity' });
                }, 25);
            },
            runPatchMod: (_mod, target) => {
                timeline1.push('patch_mod');
                return JSON.stringify(patchAsar(target, { ifNeeded: true, homeDir: home1, forceRegistry: true }));
            },
            notifyToast: (payload) => {
                timeline1.push('toast');
                toastEvents1.push(payload);
                return new Promise((resolve) => { resolveToast1 = resolve; });
            }
        });
        assert.equal(res1.ok, true);
        assert.equal(res1.outcome, 'patched');
        assert.equal(toastEvents1.length, 1);
        assert.equal(toastEvents1[0].title, UPDATE_TOAST_TITLE);
        assert.equal(toastEvents1[0].body, UPDATE_TOAST_BODY);
        assert.equal(relaunched1.length, 1);
        assert.equal(toastSettled1, true);
        assert.deepEqual(timeline1, [
            'wait_parent',
            'wait_installer',
            'installer_done',
            'detected_new_instance',
            'toast',
            'stop_new_instance',
            'patch_mod',
            'relaunch'
        ]);
        const log1 = fs.readFileSync(getLogPath(home1), 'utf8');
        assert.ok(log1.includes('"event":"CLOSE_NEW_INSTANCE"'));
        assert.ok(log1.includes('"event":"UPDATE_TOAST_OK"'));
        assert.ok(log1.includes('"event":"DONE"'));
        assert.ok(log1.indexOf('"event":"CLOSE_NEW_INSTANCE"') < log1.indexOf('"event":"PATCH_MOD_OK"'));

        // 4. Fires ONCE after installer wait completes and BEFORE patching when NO fresh instance appears
        const home2 = path.join(root, 'h2');
        const install2 = path.join(root, 'app2');
        const resources2 = path.join(install2, 'resources');
        fs.mkdirSync(home2, { recursive: true });
        fs.mkdirSync(resources2, { recursive: true });
        const fakeExe2 = path.join(install2, 'Antigravity.exe');
        fs.writeFileSync(fakeExe2, 'fake');
        const asar2 = await createSampleAsar(resources2, baseUtils, '2.40.0');
        patchAsar(asar2, { ifNeeded: true, homeDir: home2, forceRegistry: true });
        const prevHash2 = sha256File(asar2);
        const stagedV242 = await createSampleAsar(path.join(root, 'stage2'), baseUtils + '// 2.42.0\n', '2.42.0');

        const toastEvents2 = [];
        const relaunched2 = [];
        const timeline2 = [];
        let ticks2 = 0;
        let installerTicks2 = 0;
        const res2 = await runPostUpdateRepatch({
            homeDir: home2,
            parentPid: 112,
            asarPath: asar2,
            prevHash: prevHash2,
            prevVersion: '2.40.0',
            exePath: fakeExe2,
            reason: 'before-quit-for-update',
            timeoutMs: 10000,
            pollIntervalMs: 25,
            settleMs: 10,
            isParentAlive: () => {
                ticks2 += 1;
                if (ticks2 === 1) timeline2.push('wait_parent');
                if (ticks2 === 2) fs.copyFileSync(stagedV242, asar2);
                return ticks2 < 2;
            },
            isInstallerRunning: () => {
                installerTicks2 += 1;
                if (installerTicks2 === 1) {
                    timeline2.push('wait_installer');
                    assert.equal(toastEvents2.length, 0, 'Toast must NOT fire at repatcher start');
                    return true;
                }
                timeline2.push('installer_done');
                return false;
            },
            isExeRunning: () => false,
            launchExe: (exe) => {
                timeline2.push('relaunch');
                relaunched2.push(exe);
            },
            runPatchMod: (_mod, target) => {
                timeline2.push('patch_mod');
                return JSON.stringify(patchAsar(target, { ifNeeded: true, homeDir: home2, forceRegistry: true }));
            },
            notifyToast: (payload) => {
                timeline2.push('toast');
                toastEvents2.push(payload);
                return { ok: true, aumid: 'electron.app.Antigravity' };
            }
        });
        assert.equal(res2.ok, true);
        assert.equal(res2.outcome, 'patched');
        assert.equal(toastEvents2.length, 1);
        assert.equal(relaunched2.length, 1);
        assert.deepEqual(timeline2, [
            'wait_parent',
            'wait_installer',
            'installer_done',
            'toast',
            'patch_mod',
            'relaunch'
        ]);
        const log2 = fs.readFileSync(getLogPath(home2), 'utf8');
        assert.equal(log2.includes('"event":"CLOSE_NEW_INSTANCE"'), false);
        assert.ok(log2.includes('"event":"UPDATE_TOAST_OK"'));
        assert.ok(log2.includes('"event":"DONE"'));

        // 5. Never fires for manual, will-quit-pending, stale/version-locked, or early-abort paths
        for (const nonUpdateReason of ['manual', 'will-quit-pending', 'unknown']) {
            const homeSkip = path.join(root, `h_${nonUpdateReason}`);
            const installSkip = path.join(root, `app_${nonUpdateReason}`);
            const resourcesSkip = path.join(installSkip, 'resources');
            fs.mkdirSync(homeSkip, { recursive: true });
            fs.mkdirSync(resourcesSkip, { recursive: true });
            const fakeExeSkip = path.join(installSkip, 'Antigravity.exe');
            fs.writeFileSync(fakeExeSkip, 'fake');
            const asarSkip = await createSampleAsar(resourcesSkip, baseUtils, '2.40.0');
            patchAsar(asarSkip, { ifNeeded: true, homeDir: homeSkip, forceRegistry: true });
            const prevHashSkip = sha256File(asarSkip);
            const stagedSkip = await createSampleAsar(path.join(root, `stage_${nonUpdateReason}`), baseUtils + `// ${nonUpdateReason}\n`, '2.41.0');
            fs.copyFileSync(stagedSkip, asarSkip);

            let exeSkipRunning = true;
            const skipCalls = [];
            const skipRes = await runPostUpdateRepatch({
                homeDir: homeSkip,
                asarPath: asarSkip,
                prevHash: prevHashSkip,
                prevVersion: '2.40.0',
                exePath: fakeExeSkip,
                reason: nonUpdateReason,
                timeoutMs: 5000,
                pollIntervalMs: 20,
                settleMs: 10,
                skipRelaunch: true,
                isInstallerRunning: () => false,
                isExeRunning: () => exeSkipRunning,
                stopExe: async () => { exeSkipRunning = false; return true; },
                runPatchMod: (_mod, target) => JSON.stringify(patchAsar(target, { ifNeeded: true, homeDir: homeSkip, forceRegistry: true })),
                notifyToast: (p) => { skipCalls.push(p); return { ok: true }; }
            });
            assert.equal(skipRes.outcome, 'patched');
            assert.equal(skipCalls.length, 0, `Toast must NOT fire for reason=${nonUpdateReason}`);
            const skipLog = fs.readFileSync(getLogPath(homeSkip), 'utf8');
            assert.equal(skipLog.includes('UPDATE_TOAST_'), false);
        }

        // Duplicate version-locked update run must also emit zero toasts
        fs.copyFileSync(stagedV241, asar1);
        const lockedToastCalls = [];
        const lockedRes = await runPostUpdateRepatch({
            homeDir: home1,
            asarPath: asar1,
            prevHash: prevHash1,
            prevVersion: '2.40.0',
            exePath: fakeExe1,
            reason: 'before-quit-for-update',
            timeoutMs: 5000,
            pollIntervalMs: 20,
            settleMs: 10,
            isInstallerRunning: () => false,
            isExeRunning: () => true,
            notifyToast: (p) => { lockedToastCalls.push(p); return { ok: true }; }
        });
        assert.equal(lockedRes.outcome, 'skipped_version_locked');
        assert.equal(lockedToastCalls.length, 0);

        // Early abort when ASAR never changes must emit zero toasts (proves no toast at repatcher start)
        const homeAbort = path.join(root, 'h_abort');
        fs.mkdirSync(homeAbort, { recursive: true });
        const abortToastCalls = [];
        const abortRes = await runPostUpdateRepatch({
            homeDir: homeAbort,
            asarPath: asar1,
            prevHash: sha256File(asar1),
            prevVersion: '2.41.0',
            exePath: fakeExe1,
            reason: 'before-quit-for-update',
            timeoutMs: 80,
            pollIntervalMs: 20,
            settleMs: 10,
            isInstallerRunning: () => false,
            isExeRunning: () => false,
            notifyToast: (p) => { abortToastCalls.push(p); return { ok: true }; }
        });
        assert.equal(abortRes.outcome, 'timeout_asar_unchanged');
        assert.equal(abortToastCalls.length, 0);

        // 6. Notification failure (sync throw or async reject) NEVER blocks or fails the repatch cycle
        for (const mode of ['sync_throw', 'async_reject']) {
            const homeErr = path.join(root, `h_${mode}`);
            const installErr = path.join(root, `app_${mode}`);
            const resourcesErr = path.join(installErr, 'resources');
            fs.mkdirSync(homeErr, { recursive: true });
            fs.mkdirSync(resourcesErr, { recursive: true });
            const fakeExeErr = path.join(installErr, 'Antigravity.exe');
            fs.writeFileSync(fakeExeErr, 'fake');
            const asarErr = await createSampleAsar(resourcesErr, baseUtils, '2.40.0');
            patchAsar(asarErr, { ifNeeded: true, homeDir: homeErr, forceRegistry: true });
            const prevHashErr = sha256File(asarErr);
            const stagedErr = await createSampleAsar(path.join(root, `stage_${mode}`), baseUtils + `// ${mode}\n`, '2.41.0');

            let ticksErr = 0;
            let exeErrRunning = mode === 'sync_throw';
            const relaunchedErr = [];
            const resErr = await runPostUpdateRepatch({
                homeDir: homeErr,
                parentPid: 222,
                asarPath: asarErr,
                prevHash: prevHashErr,
                prevVersion: '2.40.0',
                exePath: fakeExeErr,
                reason: 'before-quit-for-update',
                timeoutMs: 10000,
                pollIntervalMs: 25,
                settleMs: 10,
                isParentAlive: () => {
                    ticksErr += 1;
                    if (ticksErr === 2) fs.copyFileSync(stagedErr, asarErr);
                    return ticksErr < 2;
                },
                isInstallerRunning: () => false,
                isExeRunning: () => exeErrRunning,
                stopExe: async () => { exeErrRunning = false; return true; },
                launchExe: (exe) => relaunchedErr.push(exe),
                runPatchMod: (_mod, target) => JSON.stringify(patchAsar(target, { ifNeeded: true, homeDir: homeErr, forceRegistry: true })),
                notifyToast: () => {
                    if (mode === 'sync_throw') throw new Error('Simulated sync toast crash');
                    return Promise.reject(new Error('Simulated async toast rejection'));
                }
            });
            assert.equal(resErr.ok, true, `Cycle must succeed even on ${mode}`);
            assert.equal(resErr.outcome, 'patched');
            assert.equal(relaunchedErr.length, 1);
            assert.equal(getPatchStatus(asarErr).state, 'patched');
            const errLog = fs.readFileSync(getLogPath(homeErr), 'utf8');
            assert.ok(errLog.includes('"event":"UPDATE_TOAST_ERROR"'));
            assert.ok(errLog.includes('"event":"DONE"'));
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
