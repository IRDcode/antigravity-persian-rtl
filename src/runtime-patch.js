/* ANTIGRAVITY PERSIAN RTL v1.5 */
((win) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const SAFE_FONT_TOKEN_RE = /^[\p{L}\p{N} ._-]{0,64}$/u;
    const SAVE_PREFIX = 'AG_RTL_SAVE|';
    let cachedFontB64 = null;

    const BASE_CONFIG = {
        faFont: '',
        enFont: '',
        codeFont: '',
        lh: '1.6',
        fs: '16',
        isRTL: true,
        forceRTL: false
    };

    function sanitizeSettings(raw) {
        const clean = {};
        if (!raw || typeof raw !== 'object') return clean;
        for (const key of ['faFont', 'enFont', 'codeFont']) {
            if (typeof raw[key] === 'string' && SAFE_FONT_TOKEN_RE.test(raw[key])) {
                clean[key] = raw[key];
            }
        }
        if (raw.lh !== undefined) {
            const n = Number(raw.lh);
            if (Number.isFinite(n) && n >= 1.0 && n <= 3.0) {
                clean.lh = String(Number(n.toFixed(1)));
            }
        }
        if (raw.fs !== undefined) {
            const n = Number(raw.fs);
            if (Number.isInteger(n) && n >= 10 && n <= 28) {
                clean.fs = String(n);
            }
        }
        if (typeof raw.isRTL === 'boolean') clean.isRTL = raw.isRTL;
        if (typeof raw.forceRTL === 'boolean') clean.forceRTL = raw.forceRTL;
        return clean;
    }

    function settingsFilePath() {
        return path.join(os.homedir(), '.antigravity-rtl.json');
    }

    function readSettings() {
        let merged = { ...BASE_CONFIG };
        try {
            const file = settingsFilePath();
            if (fs.existsSync(file)) {
                const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
                merged = { ...merged, ...sanitizeSettings(parsed) };
            }
        } catch (_) {}
        return merged;
    }

    function isLocalAppUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return false;
        try {
            const u = new URL(rawUrl);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
            if (u.username || u.password) return false;
            return u.hostname === '127.0.0.1';
        } catch (_) {
            return false;
        }
    }

    function extractConsoleMessage(eventOrDetails, args) {
        if (eventOrDetails && typeof eventOrDetails === 'object' && typeof eventOrDetails.message === 'string') {
            return eventOrDetails.message;
        }
        if (Array.isArray(args) && typeof args[1] === 'string') {
            return args[1];
        }
        return '';
    }

    const targetContents = (typeof hubContents !== 'undefined' && hubContents)
        ? hubContents
        : (win && win.webContents);

    const attachedTargets = globalThis.__agRtlAttachedTargets instanceof WeakSet
        ? globalThis.__agRtlAttachedTargets
        : (globalThis.__agRtlAttachedTargets = new WeakSet());

    if (targetContents && typeof targetContents.on === 'function' && !attachedTargets.has(targetContents)) {
        attachedTargets.add(targetContents);
        targetContents.on('console-message', (eventOrDetails, ...args) => {
            if (!isLocalAppUrl(targetContents.getURL())) return;
            const msg = extractConsoleMessage(eventOrDetails, args);
            if (typeof msg !== 'string' || !msg.startsWith(SAVE_PREFIX)) return;

            try {
                const patch = sanitizeSettings(JSON.parse(msg.slice(SAVE_PREFIX.length)));
                const file = settingsFilePath();
                let current = {};
                if (fs.existsSync(file)) {
                    try {
                        current = sanitizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
                    } catch (_) {}
                }
                const next = { ...BASE_CONFIG, ...current, ...patch };
                fs.writeFileSync(file, JSON.stringify(next, null, 2));
            } catch (_) {}
        });

        targetContents.on('did-navigate-in-page', (_ev, navUrl) => {
            const urlStr = typeof navUrl === 'string' ? navUrl : targetContents.getURL();
            if (!isLocalAppUrl(urlStr)) return;
            targetContents.executeJavaScript('window.__agRtlCheckRoute && window.__agRtlCheckRoute();').catch(() => {});
        });

        targetContents.on('dom-ready', () => {
            if (!isLocalAppUrl(targetContents.getURL())) return;
            try {
                if (cachedFontB64 === null) {
                    const fontFile = path.join(__dirname, 'Vazirmatn-Variable.woff2');
                    cachedFontB64 = fs.readFileSync(fontFile).toString('base64');
                }
                const fontB64 = cachedFontB64;
                const initialCfg = readSettings();

                targetContents.executeJavaScript(__BIDI_ENGINE__ + `(() => {
                if (window.__agPersianRtlMounted) return;
                window.__agPersianRtlMounted = true;

                const FONT_DATA = '${fontB64}';
                const START_CFG = ${JSON.stringify(initialCfg)};

                const AUTH_ROUTE_RE = /(?:^|\\/)(?:login|sign-?in|auth|oauth|sso|onboarding)(?:\\/|$|\\?|#)/i;
                const AUTH_STRUCTURAL_SELECTOR = [
                    '[data-testid*="login" i]',
                    '[data-testid*="signin" i]',
                    '[data-testid*="sign-in" i]',
                    '[data-testid*="auth" i]',
                    '[data-testid*="onboarding" i]',
                    '[data-auth-screen]',
                    '[data-page="login"]',
                    '[data-page="signin"]',
                    '[data-page="auth"]',
                    'form[action*="login" i]',
                    'form[action*="signin" i]',
                    'form[action*="sign-in" i]',
                    'form[action*="auth" i]',
                    'input[type="password" i]',
                    'a[href*="accounts.google.com" i]',
                    'a[href*="/oauth" i]',
                    'a[href*="/signin" i]',
                    'a[href*="/login" i]'
                ].join(', ');
                const AUTH_EXPLICIT_PAGE_SELECTOR = [
                    '[data-auth-screen]',
                    '[data-page="login"]',
                    '[data-page="signin"]',
                    '[data-page="auth"]',
                    '[data-testid*="login-screen" i]',
                    '[data-testid*="auth-screen" i]',
                    '[data-testid*="sign-in-screen" i]',
                    '[data-testid*="signin-screen" i]',
                    'form[action*="login" i]',
                    'form[action*="signin" i]',
                    'form[action*="sign-in" i]',
                    'form[action*="auth" i]'
                ].join(', ');
                const PASSWORD_INPUT_SELECTOR = 'input[type="password" i]';
                const LOGIN_FORM_SELECTOR = 'form[action*="login" i], form[action*="signin" i], form[action*="sign-in" i], form[action*="auth" i]';
                const AUTH_ACTION_TEXT_RE = /\\b(?:continue with google|sign in|log in|use business account|having trouble signing in)\\b/i;

                function findToolbarCluster() {
                    try {
                        const ctxWrap = document.querySelector('#ag-ctx-toolbar-wrap');
                        const ctxCluster = (ctxWrap && !ctxWrap.classList.contains('ag-ctx-floating') && ctxWrap.parentElement !== document.body)
                            ? ctxWrap.parentElement
                            : null;
                        return (
                            document.querySelector('[data-testid="titlebar-more-actions"]')?.parentElement ||
                            document.querySelector('[data-testid="install-editor"]')?.parentElement ||
                            ctxCluster ||
                            document.querySelector('[data-testid*="titlebar-actions"]')
                        );
                    } catch (_) {
                        return null;
                    }
                }

                function hasStrongWorkspaceChrome() {
                    try {
                        if (findToolbarCluster()) return true;
                        if (document.querySelector('[data-testid="conversation-view"]')) return true;
                        const editables = document.querySelectorAll('[contenteditable="true"]');
                        for (const el of editables) {
                            if (!el.closest || !el.closest('[data-ag-rtl-ui]')) return true;
                        }
                    } catch (_) {}
                    return false;
                }

                function hasWorkspaceChrome() {
                    try {
                        if (hasStrongWorkspaceChrome()) return true;
                        if (document.querySelector('[role="navigation"]')) return true;
                    } catch (_) {}
                    return false;
                }

                function isLoginPasswordField(el, hasStrongChrome) {
                    if (!el || typeof el.matches !== 'function' || !el.matches(PASSWORD_INPUT_SELECTOR)) return false;
                    if (!hasStrongChrome) return true;
                    if (el.closest && el.closest(LOGIN_FORM_SELECTOR)) return true;
                    const form = el.closest ? el.closest('form') : null;
                    if (form && typeof form.querySelectorAll === 'function') {
                        const btns = form.querySelectorAll('button, input[type="submit"], [role="button"]');
                        for (const b of btns) {
                            const aria = b.getAttribute ? (b.getAttribute('aria-label') || '') : '';
                            const label = (aria + ' ' + (b.textContent || b.value || '')).replace(/\\s+/g, ' ').trim();
                            if (label && AUTH_ACTION_TEXT_RE.test(label)) return true;
                        }
                    }
                    return false;
                }

                function isAuthScreen() {
                    try {
                        const loc = (window.location.pathname || '') + (window.location.hash || '');
                        if (AUTH_ROUTE_RE.test(loc)) return true;

                        const hasStrongChrome = hasStrongWorkspaceChrome();
                        const hasChrome = hasStrongChrome || Boolean(document.querySelector('[role="navigation"]'));

                        const structNodes = document.querySelectorAll(AUTH_STRUCTURAL_SELECTOR);
                        for (const el of structNodes) {
                            if (el.closest && el.closest('[data-ag-rtl-ui]')) continue;
                            if (!hasChrome) return true;
                            if (typeof el.matches === 'function' && el.matches(AUTH_EXPLICIT_PAGE_SELECTOR)) {
                                return true;
                            }
                            if (isLoginPasswordField(el, hasStrongChrome)) {
                                return true;
                            }
                        }

                        if (!hasChrome) {
                            const actionNodes = document.querySelectorAll('button, a, [role="button"]');
                            for (const el of actionNodes) {
                                if (el.closest && el.closest('[data-ag-rtl-ui]')) continue;
                                const aria = el.getAttribute ? (el.getAttribute('aria-label') || '') : '';
                                const label = (aria + ' ' + (el.textContent || '')).replace(/\\s+/g, ' ').trim();
                                if (label && AUTH_ACTION_TEXT_RE.test(label)) return true;
                            }
                        }
                    } catch (_) {}
                    return false;
                }

                function hasAuthenticatedWorkspace() {
                    try {
                        const root = document.getElementById('root');
                        if (!root || root.children.length === 0 || !document.body) return false;
                        if (isAuthScreen()) return false;
                        return hasWorkspaceChrome();
                    } catch (_) {
                        return false;
                    }
                }

                function sanitizeFont(v) {
                    return (typeof v === 'string' && /^[\\p{L}\\p{N} ._-]{0,64}$/u.test(v)) ? v : '';
                }

                function mountUi() {
                    const state = {
                        enabled: START_CFG.isRTL !== false,
                        forceRtl: Boolean(START_CFG.forceRTL),
                        faFont: START_CFG.faFont || '',
                        enFont: START_CFG.enFont || '',
                        codeFont: START_CFG.codeFont || '',
                        lh: START_CFG.lh || '1.6',
                        fs: START_CFG.fs || '16'
                    };

                    if (!document.getElementById('ag-rtl-ui-css')) {
                        const uiCss = document.createElement('style');
                        uiCss.id = 'ag-rtl-ui-css';
                        uiCss.textContent = \`
                            #ag-rtl-toolbar-wrap {
                                position: relative;
                                display: inline-flex;
                                align-items: center;
                                -webkit-app-region: no-drag;
                            }
                            #ag-rtl-toolbar-btn {
                                display: inline-flex;
                                align-items: center;
                                gap: 6px;
                                height: 28px;
                                padding: 0 10px;
                                border-radius: 6px;
                                border: 1px solid var(--border, rgba(255,255,255,0.14));
                                background-color: transparent;
                                color: var(--secondary-foreground, var(--foreground, #e4e4e7));
                                font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
                                font-size: 12.5px;
                                font-weight: 500;
                                line-height: 1;
                                cursor: pointer;
                                user-select: none;
                                -webkit-app-region: no-drag;
                                transition: fill 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            color 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            filter 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            background-color 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            border-color 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            opacity 450ms cubic-bezier(0.4, 0, 0.2, 1);
                            }
                            #ag-rtl-toolbar-btn:hover {
                                background-color: var(--secondary, rgba(255,255,255,0.08));
                                color: var(--foreground, #ffffff);
                            }
                            #ag-rtl-toolbar-btn.ag-rtl-on {
                                background-color: rgba(52, 211, 153, 0.08);
                                border-color: rgba(52, 211, 153, 0.25);
                            }
                            #ag-rtl-toolbar-btn.ag-rtl-on:hover {
                                background-color: rgba(52, 211, 153, 0.14);
                                border-color: rgba(52, 211, 153, 0.35);
                            }
                            #ag-rtl-toolbar-btn svg {
                                color: var(--muted-foreground, var(--secondary-foreground, #9ca3af));
                                fill: rgba(52, 211, 153, 0);
                                filter: drop-shadow(0 0 0px rgba(52, 211, 153, 0));
                                opacity: 0.72;
                                transition: fill 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            color 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            filter 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            background-color 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            border-color 450ms cubic-bezier(0.4, 0, 0.2, 1),
                                            opacity 450ms cubic-bezier(0.4, 0, 0.2, 1);
                            }
                            #ag-rtl-toolbar-btn svg rect {
                                fill: inherit;
                                stroke: currentColor;
                            }
                            #ag-rtl-toolbar-btn svg path {
                                fill: transparent;
                                stroke: var(--muted-foreground, var(--secondary-foreground, #9ca3af));
                                transition: stroke 450ms cubic-bezier(0.4, 0, 0.2, 1);
                            }
                            #ag-rtl-toolbar-btn.ag-rtl-on svg {
                                color: #34D399;
                                fill: #34D399;
                                filter: drop-shadow(0 0 8px rgba(52, 211, 153, 0.45));
                                opacity: 1;
                            }
                            #ag-rtl-toolbar-btn.ag-rtl-on svg path {
                                stroke: var(--background, #141418);
                            }
                            @media (prefers-reduced-motion: reduce) {
                                #ag-rtl-toolbar-btn,
                                #ag-rtl-toolbar-btn svg,
                                #ag-rtl-toolbar-btn svg path {
                                    transition: none !important;
                                }
                            }
                            #ag-rtl-drawer {
                                color-scheme: light;
                                --rt-surface: var(--card, #fbfbfc);
                                --rt-fg: var(--foreground, #1d1f21);
                                --rt-fg2: var(--secondary-foreground, #3d4348);
                                --rt-muted: var(--muted-foreground, #5d676f);
                                --rt-faint: var(--placeholder, #8d959b);
                                --rt-border: var(--card-border, var(--border, rgba(29, 31, 33, 0.14)));
                                --rt-primary: var(--primary, #007acc);
                                --rt-hover: color-mix(in srgb, var(--rt-fg) 5%, transparent);
                                --rt-press: color-mix(in srgb, var(--rt-fg) 9%, transparent);
                                --rt-fill: color-mix(in srgb, var(--rt-fg) 6%, transparent);
                                --rt-field: color-mix(in srgb, var(--rt-fg) 4.5%, transparent);
                                --rt-line: color-mix(in srgb, var(--rt-fg) 9%, transparent);
                                --rt-ring: color-mix(in srgb, var(--rt-primary) 70%, transparent);
                                --rt-shadow: 0 10px 28px rgba(20, 22, 25, 0.16), 0 1px 3px rgba(20, 22, 25, 0.1);
                                --rt-font: var(--font-family, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
                                --rt-mono: var(--editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace);
                            }
                            #ag-rtl-drawer[data-theme="dark"] {
                                color-scheme: dark;
                                --rt-surface: var(--card, #202124);
                                --rt-fg: var(--foreground, #e6e7e9);
                                --rt-fg2: var(--secondary-foreground, #c4c8cc);
                                --rt-muted: var(--muted-foreground, #9aa1a7);
                                --rt-faint: var(--placeholder, #6c7379);
                                --rt-border: var(--card-border, var(--border, rgba(230, 231, 233, 0.14)));
                                --rt-hover: color-mix(in srgb, var(--rt-fg) 6%, transparent);
                                --rt-press: color-mix(in srgb, var(--rt-fg) 11%, transparent);
                                --rt-fill: color-mix(in srgb, var(--rt-fg) 8%, transparent);
                                --rt-field: color-mix(in srgb, var(--rt-fg) 6.5%, transparent);
                                --rt-line: color-mix(in srgb, var(--rt-fg) 11%, transparent);
                                --rt-shadow: 0 12px 32px rgba(0, 0, 0, 0.5), 0 1px 3px rgba(0, 0, 0, 0.4);
                            }
                            #ag-rtl-drawer {
                                position: fixed;
                                z-index: 999999;
                                width: 320px;
                                max-width: calc(100vw - 16px);
                                max-height: calc(100vh - 56px);
                                overflow-x: hidden;
                                overflow-y: auto;
                                padding: 12px;
                                border-radius: 10px;
                                background: var(--rt-surface);
                                color: var(--rt-fg);
                                border: 1px solid var(--rt-border);
                                box-shadow: var(--rt-shadow);
                                font-family: var(--rt-font);
                                font-size: 12px;
                                line-height: 1.45;
                                direction: ltr;
                                text-align: left;
                                opacity: 0;
                                visibility: hidden;
                                transform: translateY(-4px) scale(0.98);
                                transform-origin: top right;
                                pointer-events: none;
                                transition: opacity 0.14s ease, transform 0.14s cubic-bezier(0.16, 1, 0.3, 1), visibility 0s linear 0.14s;
                            }
                            #ag-rtl-drawer.open {
                                opacity: 1;
                                visibility: visible;
                                transform: none;
                                pointer-events: auto;
                                transition-delay: 0s;
                            }
                            :where(#ag-rtl-drawer) *, :where(#ag-rtl-drawer) *::before, :where(#ag-rtl-drawer) *::after { box-sizing: border-box; }
                            :where(#ag-rtl-drawer) button, :where(#ag-rtl-drawer) input { font: inherit; color: inherit; }
                            :where(#ag-rtl-drawer) button { cursor: pointer; }
                            :where(#ag-rtl-drawer) :focus { outline: none; }
                            :where(#ag-rtl-drawer) :focus-visible { outline: 2px solid var(--rt-ring); outline-offset: 1px; }
                            #ag-rtl-drawer ::selection { background: color-mix(in srgb, var(--rt-primary) 30%, transparent); }
                            :where(#ag-rtl-drawer) * { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--rt-fg) 24%, transparent) transparent; }
                            .ag-rtl-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 14px; }
                            .ag-rtl-title { font-size: 12px; font-weight: 600; letter-spacing: 0.01em; color: var(--rt-fg); white-space: nowrap; }
                            .ag-rtl-pill {
                                font-family: var(--rt-mono);
                                font-size: 10px;
                                font-weight: 500;
                                line-height: 1;
                                padding: 3px 6px;
                                border-radius: 4px;
                                letter-spacing: 0.04em;
                                color: var(--rt-muted);
                                background: var(--rt-fill);
                                white-space: nowrap;
                            }
                            .ag-rtl-sec { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--rt-line); }
                            .ag-rtl-sec.first { margin-top: 0; padding-top: 0; border-top: 0; }
                            .ag-rtl-sec-h { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 7px; }
                            .ag-rtl-sec-t { font-size: 10.5px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--rt-muted); }
                            .ag-rtl-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 26px; }
                            .ag-rtl-row + .ag-rtl-row { margin-top: 2px; }
                            .ag-rtl-row.muted, #ag-rtl-controls.muted { opacity: 0.45; pointer-events: none; }
                            .ag-rtl-label { font-size: 11px; font-weight: 500; color: var(--rt-fg2); white-space: nowrap; }
                            .ag-rtl-row-end { display: inline-flex; align-items: center; gap: 8px; }
                            .ag-rtl-value { font-family: var(--rt-mono); font-size: 10.5px; color: var(--rt-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
                            .ag-rtl-hint { margin: 4px 0 0; font-size: 10.5px; color: var(--rt-muted); line-height: 1.4; }
                            .ag-rtl-switch {
                                position: relative;
                                flex: none;
                                width: 30px;
                                height: 18px;
                                padding: 0;
                                border: 1px solid var(--rt-border);
                                border-radius: 999px;
                                background: var(--rt-fill);
                                transition: background-color 0.12s ease, border-color 0.12s ease;
                            }
                            .ag-rtl-switch:hover { background: var(--rt-press); }
                            .ag-rtl-switch[aria-checked="true"] { background: var(--rt-fg); border-color: var(--rt-fg); }
                            .ag-rtl-thumb {
                                position: absolute;
                                top: 2px;
                                left: 2px;
                                width: 12px;
                                height: 12px;
                                border-radius: 50%;
                                background: var(--rt-muted);
                                transition: transform 0.12s ease, background-color 0.12s ease;
                            }
                            .ag-rtl-switch[aria-checked="true"] .ag-rtl-thumb { transform: translateX(12px); background: var(--rt-surface); }
                            .ag-rtl-fields { display: grid; grid-template-columns: 1fr; gap: 8px; }
                            .ag-rtl-field { min-width: 0; }
                            .ag-rtl-label-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 20px; margin-bottom: 3px; }
                            .ag-rtl-label-row .ag-rtl-label { font-size: 10.5px; color: var(--rt-muted); letter-spacing: 0.02em; }
                            .ag-rtl-input {
                                display: block;
                                width: 100%;
                                min-width: 0;
                                height: 26px;
                                padding: 0 8px;
                                border: 1px solid var(--rt-border);
                                border-radius: 5px;
                                background: var(--rt-field);
                                font-size: 11px;
                                font-family: var(--rt-mono);
                                text-align: left;
                            }
                            .ag-rtl-input::placeholder { color: var(--rt-faint); }
                            .ag-rtl-input:focus-visible { outline-offset: 0; border-color: var(--rt-ring); }
                            .ag-rtl-range {
                                -webkit-appearance: none;
                                appearance: none;
                                display: block;
                                width: 100%;
                                height: 16px;
                                margin: 0;
                                background: transparent;
                                cursor: pointer;
                                --rt-pct: 50%;
                            }
                            .ag-rtl-range::-webkit-slider-runnable-track {
                                height: 4px;
                                border-radius: 999px;
                                background: linear-gradient(to right, var(--rt-fg2) var(--rt-pct), var(--rt-fill) var(--rt-pct));
                            }
                            .ag-rtl-range::-webkit-slider-thumb {
                                -webkit-appearance: none;
                                width: 12px;
                                height: 12px;
                                margin-top: -4px;
                                border-radius: 50%;
                                background: var(--rt-fg);
                                border: 2px solid var(--rt-surface);
                                box-shadow: 0 0 0 1px var(--rt-border);
                            }
                            .ag-rtl-label-end { display: inline-flex; align-items: center; gap: 8px; }
                            .ag-rtl-val { font-family: var(--rt-mono); font-size: 10.5px; color: var(--rt-muted); font-variant-numeric: tabular-nums; }
                            .ag-rtl-reset {
                                padding: 1px 7px;
                                border: 1px solid var(--rt-border);
                                border-radius: 999px;
                                background: transparent;
                                font-size: 10px;
                                line-height: 16px;
                                color: var(--rt-fg2);
                                white-space: nowrap;
                                transition: background-color 0.12s ease;
                            }
                            .ag-rtl-reset:hover { background: var(--rt-hover); }
                            .ag-rtl-reset:active { background: var(--rt-press); }
                            .ag-rtl-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--rt-line); font-size: 11px; color: var(--rt-muted); }
                            @media (prefers-reduced-motion: reduce) {
                                #ag-rtl-drawer, #ag-rtl-drawer *, #ag-rtl-drawer *::before, #ag-rtl-drawer *::after { transition: none !important; animation: none !important; }
                            }
                        \`;
                        (document.head || document.documentElement).appendChild(uiCss);
                    }

                    const contentStyle = document.createElement('style');
                    contentStyle.id = 'ag-rtl-content-css';

                    function renderContentCss() {
                        const fa = sanitizeFont(state.faFont);
                        const en = sanitizeFont(state.enFont);
                        const code = sanitizeFont(state.codeFont);
                        const lhVal = Number(state.lh);
                        const lh = (Number.isFinite(lhVal) && lhVal >= 1.0 && lhVal <= 3.0) ? String(Number(lhVal.toFixed(1))) : '1.6';
                        const fsVal = Number(state.fs);
                        const fs = (Number.isInteger(fsVal) && fsVal >= 10 && fsVal <= 28) ? String(fsVal) : '16';

                        let userFaRule = '';
                        let faFamily = "'AgPersianVazir'";
                        if (fa) {
                            const stem = fa.replace(/[-\\s]?Regular$/i, '');
                            faFamily = "'AgUserPersianFont', 'AgPersianVazir'";
                            userFaRule = \`
                                @font-face {
                                    font-family: 'AgUserPersianFont';
                                    src: local('\${fa}'), local('\${stem}');
                                    font-weight: 400;
                                    unicode-range: U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF;
                                }
                                @font-face {
                                    font-family: 'AgUserPersianFont';
                                    src: local('\${stem} Bold'), local('\${stem}-Bold'), local('\${stem}Bold');
                                    font-weight: 700;
                                    unicode-range: U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF;
                                }
                            \`;
                        }

                        const enFamily = en ? \`'\${en}', ui-sans-serif, system-ui, sans-serif\` : 'ui-sans-serif, system-ui, sans-serif';
                        const codeFamily = code
                            ? \`'\${code}', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace\`
                            : 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

                        const IN_CODE = ':not(:is(pre, code, kbd, samp, .monaco-editor, .xterm, .terminal, .cursor-edit, .font-mono) *)';
                        const forceBlock = (state.enabled && state.forceRtl) ? \`
                            .prose > *:not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            [data-testid="chat-message"] > *:not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            .markdown-body > *:not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            .leading-relaxed > *:not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            [data-testid="user-input-step"],
                            [data-testid="user-input-step"] > *:not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            [contenteditable="true"]:not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            [contenteditable="true"] p:not(pre):not(code):not(kbd):not(samp):not(.monaco-editor):not(.xterm):not(.terminal):not(.cursor-edit):not(.font-mono)\${IN_CODE},
                            textarea[data-testid="ask-question-writein"],
                            div:has(> [role="radiogroup"]),
                            label[for^="ask-opt-"] {
                                direction: rtl !important;
                                text-align: right !important;
                                unicode-bidi: isolate !important;
                            }
                        \` : '';

                        contentStyle.textContent = \`
                            \${userFaRule}
                            @font-face {
                                font-family: 'AgPersianVazir';
                                src: url('data:font/woff2;base64,\${FONT_DATA}') format('woff2');
                                font-weight: 100 900;
                                unicode-range: U+0600-06FF, U+0750-077F, U+08A0-08FF, U+FB50-FDFF, U+FE70-FEFF;
                            }
                            [data-ag-rtl-managed="1"]:not(pre):not(code):not(kbd):not(samp),
                            .prose, .prose *:not(pre):not(code):not(kbd):not(samp),
                            [data-testid="chat-message"], [data-testid="chat-message"] *:not(pre):not(code):not(kbd):not(samp),
                            .markdown-body, .markdown-body *:not(pre):not(code):not(kbd):not(samp),
                            .leading-relaxed, .leading-relaxed *:not(pre):not(code):not(kbd):not(samp),
                            [contenteditable="true"], [contenteditable="true"] *:not(pre):not(code):not(kbd):not(samp),
                            [data-lexical-text="true"],
                            label[for^="ask-opt-"], textarea[data-testid="ask-question-writein"] {
                                font-family: \${faFamily}, \${enFamily}, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji" !important;
                            }
                            .prose, [data-testid="chat-message"], .markdown-body, .leading-relaxed,
                            [contenteditable="true"], [contenteditable="true"] p {
                                font-size: \${fs}px !important;
                            }
                            .prose p, .prose li, .markdown-body p,
                            [data-testid="chat-message"] p, .leading-relaxed,
                            [data-testid="user-input-step"], [data-testid="user-input-step"] div,
                            [data-lexical-text="true"], [contenteditable="true"], [contenteditable="true"] p,
                            label[for^="ask-opt-"], textarea[data-testid="ask-question-writein"] {
                                line-height: \${lh} !important;
                                unicode-bidi: plaintext;
                                text-align: start;
                            }
                            [data-ag-rtl-managed="1"][dir="rtl"],
                            [data-ag-rtl-managed="1"][dir="ltr"] {
                                unicode-bidi: isolate !important;
                                text-align: start !important;
                            }
                            \${forceBlock}
                            [dir="rtl"] > ul, [dir="rtl"] > ol,
                            ul[dir="rtl"], ol[dir="rtl"],
                            [data-ag-rtl-managed="1"][dir="rtl"] ul,
                            [data-ag-rtl-managed="1"][dir="rtl"] ol {
                                padding-inline-start: 1.25rem !important;
                                padding-inline-end: 0 !important;
                            }
                            [dir="rtl"] blockquote {
                                border-left: none !important;
                                border-inline-start: 3px solid var(--border, rgba(255,255,255,0.2)) !important;
                                padding-left: 0 !important;
                                padding-inline-start: 12px !important;
                            }
                            pre, code, kbd, samp, pre *, code *,
                            .monaco-editor, .monaco-editor *,
                            .xterm, .xterm *,
                            .terminal, .terminal *,
                            .font-mono, .font-mono *,
                            .cursor-edit, .cursor-edit * {
                                unicode-bidi: isolate !important;
                                direction: ltr !important;
                                text-align: left !important;
                                font-family: \${codeFamily} !important;
                            }
                            [data-ag-rtl-managed="1"][dir="rtl"] a[href] {
                                unicode-bidi: isolate;
                            }
                            [role="navigation"][aria-label="Sidebar"] *, .truncate {
                                unicode-bidi: plaintext !important;
                                text-align: start !important;
                            }
                        \`;

                        if (state.enabled && hasAuthenticatedWorkspace()) {
                            if (!contentStyle.parentNode) (document.head || document.documentElement).appendChild(contentStyle);
                        } else if (contentStyle.parentNode) {
                            contentStyle.parentNode.removeChild(contentStyle);
                        }
                    }

                    const isMac = /Mac/i.test(navigator.userAgent || navigator.platform);
                    const shortcutHint = isMac ? '⌥R' : 'Alt+R';
                    const toggleHint = isMac ? '⌥⇧R' : 'Alt+Shift+R';

                    const wrap = document.createElement('div');
                    wrap.id = 'ag-rtl-toolbar-wrap';
                    wrap.setAttribute('data-ag-rtl-ui', '1');
                    wrap.innerHTML = \`
                        <button id="ag-rtl-toolbar-btn" class="\${state.enabled ? 'ag-rtl-on' : ''}" type="button" title="Antigravity Persian RTL (\${shortcutHint})" aria-expanded="false">
                            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                                <rect x="1.5" y="2.5" width="13" height="11" rx="2.5" stroke="currentColor" stroke-width="1.3"/>
                                <path d="M5 6.2H11.5M7 9.8H11.5M4.5 9.8L5.8 8.5M4.5 9.8L5.8 11.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
                            </svg>
                            <span>RTL</span>
                        </button>
                    \`;

                    const drawer = document.createElement('div');
                    drawer.id = 'ag-rtl-drawer';
                    drawer.setAttribute('data-ag-rtl-ui', '1');
                    drawer.setAttribute('role', 'dialog');
                    drawer.setAttribute('aria-label', 'Persian RTL');
                    drawer.innerHTML = \`
                        <div class="ag-rtl-head">
                            <span class="ag-rtl-title">Persian RTL</span>
                            <span class="ag-rtl-pill">\${shortcutHint}</span>
                        </div>
                        <section class="ag-rtl-sec first">
                            <div class="ag-rtl-sec-h"><span class="ag-rtl-sec-t">Direction</span></div>
                            <div class="ag-rtl-row">
                                <span class="ag-rtl-label">Auto-BiDi</span>
                                <span class="ag-rtl-row-end">
                                    <span class="ag-rtl-value" id="ag-rtl-status-txt">\${state.enabled ? 'Enabled' : 'Disabled'}</span>
                                    <button id="ag-rtl-enable-sw" class="ag-rtl-switch" type="button" role="switch" aria-label="Auto-BiDi" aria-checked="\${state.enabled}">
                                        <span class="ag-rtl-thumb"></span>
                                    </button>
                                </span>
                            </div>
                            <div class="ag-rtl-row \${state.enabled ? '' : 'muted'}" id="ag-rtl-force-row">
                                <span class="ag-rtl-label">Force RTL</span>
                                <button id="ag-rtl-force-sw" class="ag-rtl-switch" type="button" role="switch" aria-label="Force RTL" aria-checked="\${state.forceRtl}">
                                    <span class="ag-rtl-thumb"></span>
                                </button>
                            </div>
                            <div class="ag-rtl-hint">Forces chat prose &amp; composer right-to-left while locking code blocks LTR.</div>
                        </section>
                        <section id="ag-rtl-controls" class="ag-rtl-sec \${state.enabled ? '' : 'muted'}">
                            <div class="ag-rtl-sec-h"><span class="ag-rtl-sec-t">Typography</span></div>
                            <div class="ag-rtl-fields">
                                <div class="ag-rtl-field">
                                    <div class="ag-rtl-label-row"><label class="ag-rtl-label" for="ag-rtl-fa-in">FA/AR Font</label></div>
                                    <input id="ag-rtl-fa-in" class="ag-rtl-input" type="text" placeholder="Vazirmatn (Built-in)">
                                </div>
                                <div class="ag-rtl-field">
                                    <div class="ag-rtl-label-row"><label class="ag-rtl-label" for="ag-rtl-en-in">EN Font</label></div>
                                    <input id="ag-rtl-en-in" class="ag-rtl-input" type="text" placeholder="System UI">
                                </div>
                                <div class="ag-rtl-field">
                                    <div class="ag-rtl-label-row"><label class="ag-rtl-label" for="ag-rtl-code-in">Code Font</label></div>
                                    <input id="ag-rtl-code-in" class="ag-rtl-input" type="text" placeholder="Monospace">
                                </div>
                                <div class="ag-rtl-field">
                                    <div class="ag-rtl-label-row">
                                        <label class="ag-rtl-label" for="ag-rtl-lh-in">Line Height</label>
                                        <span class="ag-rtl-label-end">
                                            <span id="ag-rtl-lh-val" class="ag-rtl-val">1.6×</span>
                                            <button id="ag-rtl-lh-rst" class="ag-rtl-reset" type="button" title="Reset Line Height">Reset</button>
                                        </span>
                                    </div>
                                    <input id="ag-rtl-lh-in" class="ag-rtl-range" type="range" min="1.2" max="2.5" step="0.1">
                                </div>
                                <div class="ag-rtl-field">
                                    <div class="ag-rtl-label-row">
                                        <label class="ag-rtl-label" for="ag-rtl-fs-in">Font Size</label>
                                        <span class="ag-rtl-label-end">
                                            <span id="ag-rtl-fs-val" class="ag-rtl-val">16px</span>
                                            <button id="ag-rtl-fs-rst" class="ag-rtl-reset" type="button" title="Reset Font Size">Reset</button>
                                        </span>
                                    </div>
                                    <input id="ag-rtl-fs-in" class="ag-rtl-range" type="range" min="11" max="22" step="1">
                                </div>
                            </div>
                        </section>
                        <div class="ag-rtl-actions">
                            <span>Toggle RTL</span>
                            <span class="ag-rtl-pill">\${toggleHint}</span>
                        </div>
                    \`;

                    function detectScheme() {
                        try {
                            const raw = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
                            if (raw) {
                                const canvas = document.createElement('canvas');
                                canvas.width = 1;
                                canvas.height = 1;
                                const c2d = canvas.getContext('2d', { willReadFrequently: true });
                                const read = (seed) => {
                                    c2d.clearRect(0, 0, 1, 1);
                                    c2d.fillStyle = seed;
                                    c2d.fillStyle = raw;
                                    c2d.fillRect(0, 0, 1, 1);
                                    return Array.from(c2d.getImageData(0, 0, 1, 1).data);
                                };
                                const a = read('#000000');
                                const b = read('#ffffff');
                                if (a.join() === b.join()) {
                                    const lum = (0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]) / 255;
                                    return lum < 0.5 ? 'dark' : 'light';
                                }
                            }
                        } catch (_) {}
                        try {
                            return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
                        } catch (_) {
                            return 'dark';
                        }
                    }

                    function syncScheme() {
                        const theme = detectScheme();
                        if (drawer.getAttribute('data-theme') !== theme) drawer.setAttribute('data-theme', theme);
                        if (drawer.style.colorScheme !== theme) drawer.style.colorScheme = theme;
                    }

                    (function watchScheme() {
                        let queued = false;
                        const schedule = () => {
                            if (queued) return;
                            queued = true;
                            requestAnimationFrame(() => { queued = false; syncScheme(); });
                        };
                        syncScheme();
                        try {
                            new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
                        } catch (_) {}
                        try {
                            const mq = window.matchMedia('(prefers-color-scheme: light)');
                            if (mq.addEventListener) mq.addEventListener('change', schedule);
                        } catch (_) {}
                    })();

                    function paintRange(input) {
                        const min = Number(input.min);
                        const max = Number(input.max);
                        const val = Number(input.value);
                        const span = max - min;
                        const pct = span > 0 && Number.isFinite(val) ? Math.min(100, Math.max(0, ((val - min) / span) * 100)) : 0;
                        if (input.style && typeof input.style.setProperty === 'function') input.style.setProperty('--rt-pct', pct.toFixed(2) + '%');
                    }

                    const btn = wrap.querySelector('#ag-rtl-toolbar-btn');
                    const statusTxt = drawer.querySelector('#ag-rtl-status-txt');
                    const enableSw = drawer.querySelector('#ag-rtl-enable-sw');
                    const forceRow = drawer.querySelector('#ag-rtl-force-row');
                    const forceSw = drawer.querySelector('#ag-rtl-force-sw');
                    const controls = drawer.querySelector('#ag-rtl-controls');
                    const faIn = drawer.querySelector('#ag-rtl-fa-in');
                    const enIn = drawer.querySelector('#ag-rtl-en-in');
                    const codeIn = drawer.querySelector('#ag-rtl-code-in');
                    const lhIn = drawer.querySelector('#ag-rtl-lh-in');
                    const lhVal = drawer.querySelector('#ag-rtl-lh-val');
                    const lhRst = drawer.querySelector('#ag-rtl-lh-rst');
                    const fsIn = drawer.querySelector('#ag-rtl-fs-in');
                    const fsVal = drawer.querySelector('#ag-rtl-fs-val');
                    const fsRst = drawer.querySelector('#ag-rtl-fs-rst');

                    let stopBidiObserver = null;
                    let isAuthActive = false;

                    function stopBidiObserverIfRunning() {
                        if (stopBidiObserver) {
                            try { stopBidiObserver(); } catch (_) {}
                            stopBidiObserver = null;
                        }
                    }

                    function startBidiObserver() {
                        if (stopBidiObserver || !hasAuthenticatedWorkspace()) return;
                        stopBidiObserver = window.__agPersianBidi.observeMutations(
                            () => state,
                            (targetRoot) => {
                                if (!hasAuthenticatedWorkspace()) {
                                    hideUiForUnauthenticated();
                                    return;
                                }
                                if (state.enabled) {
                                    window.__agPersianBidi.updateAll(state.forceRtl, targetRoot);
                                }
                            }
                        );
                    }

                    function placeDrawer() {
                        if (!wrap.isConnected) {
                            if (drawer.classList.contains('open')) setDrawerOpen(false);
                            return;
                        }
                        const rect = btn.getBoundingClientRect();
                        drawer.style.top = (rect.bottom + 6) + 'px';
                        drawer.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';
                    }

                    function setDrawerOpen(next) {
                        const open = next !== undefined ? next : !drawer.classList.contains('open');
                        if (open) {
                            if (!hasAuthenticatedWorkspace() || !wrap.isConnected) return;
                            if (!drawer.parentElement && document.body) {
                                document.body.appendChild(drawer);
                            }
                            try {
                                window.dispatchEvent(new CustomEvent('ag-mod-drawer-open', { detail: { id: 'rtl' } }));
                            } catch (_) {}
                            placeDrawer();
                        }
                        drawer.classList.toggle('open', open);
                        btn.setAttribute('aria-expanded', String(open));
                    }

                    function hideUiForUnauthenticated() {
                        isAuthActive = false;
                        stopBidiObserverIfRunning();
                        if (drawer.classList.contains('open')) {
                            setDrawerOpen(false);
                        }
                        if (contentStyle.parentNode) {
                            contentStyle.parentNode.removeChild(contentStyle);
                        }
                        try { window.__agPersianBidi.restoreAll(); } catch (_) {}
                        if (wrap.parentElement) {
                            wrap.parentElement.removeChild(wrap);
                        }
                        if (drawer.parentElement) {
                            drawer.parentElement.removeChild(drawer);
                        }
                    }

                    function attachUi() {
                        if (!hasAuthenticatedWorkspace()) {
                            hideUiForUnauthenticated();
                            return;
                        }
                        const wasInactive = !isAuthActive;
                        isAuthActive = true;
                        const cluster = findToolbarCluster();
                        if (cluster) {
                            if (wrap.parentElement !== cluster) cluster.appendChild(wrap);
                            if (drawer.classList.contains('open')) placeDrawer();
                        } else if (!wrap.isConnected && drawer.classList.contains('open')) {
                            setDrawerOpen(false);
                        }
                        if (!document.getElementById('ag-rtl-drawer') && document.body) {
                            document.body.appendChild(drawer);
                        }
                        if (wasInactive) {
                            syncState(false);
                            startBidiObserver();
                        }
                    }

                    faIn.value = state.faFont;
                    enIn.value = state.enFont;
                    codeIn.value = state.codeFont;
                    lhIn.value = state.lh;
                    fsIn.value = state.fs;
                    lhVal.textContent = state.lh + '×';
                    fsVal.textContent = state.fs + 'px';
                    paintRange(lhIn);
                    paintRange(fsIn);

                    function persist() {
                        try {
                            console.log('${SAVE_PREFIX}' + JSON.stringify({
                                faFont: state.faFont,
                                enFont: state.enFont,
                                codeFont: state.codeFont,
                                lh: state.lh,
                                fs: state.fs,
                                isRTL: state.enabled,
                                forceRTL: state.forceRtl
                            }));
                        } catch (_) {}
                    }

                    function syncState(shouldPersist = true) {
                        btn.classList.toggle('ag-rtl-on', Boolean(state.enabled));
                        enableSw.setAttribute('aria-checked', String(state.enabled));
                        forceSw.setAttribute('aria-checked', String(state.forceRtl));
                        statusTxt.textContent = state.enabled ? 'Enabled' : 'Disabled';
                        forceRow.classList.toggle('muted', !state.enabled);
                        controls.classList.toggle('muted', !state.enabled);

                        renderContentCss();
                        if (state.enabled && hasAuthenticatedWorkspace()) {
                            window.__agPersianBidi.updateAll(state.forceRtl, null);
                        } else {
                            window.__agPersianBidi.restoreAll();
                        }
                        if (shouldPersist) persist();
                    }

                    attachUi();

                    let uiMutScheduled = false;
                    const uiObserver = new MutationObserver(() => {
                        if (uiMutScheduled) return;
                        uiMutScheduled = true;
                        requestAnimationFrame(() => {
                            uiMutScheduled = false;
                            attachUi();
                        });
                    });
                    if (document.body) {
                        uiObserver.observe(document.body, { childList: true, subtree: true });
                    }

                    window.__agRtlCheckRoute = () => attachUi();

                    if (!window.__agRtlHistoryHooked) {
                        window.__agRtlHistoryHooked = true;
                        for (const fnName of ['pushState', 'replaceState']) {
                            const orig = history[fnName];
                            if (typeof orig === 'function') {
                                history[fnName] = function (...args) {
                                    const ret = orig.apply(this, args);
                                    setTimeout(() => attachUi(), 0);
                                    return ret;
                                };
                            }
                        }
                        window.addEventListener('popstate', () => setTimeout(() => attachUi(), 0));
                        window.addEventListener('hashchange', () => setTimeout(() => attachUi(), 0));
                    }

                    window.__agPersianBidi.bindShortcut(() => {
                        if (!hasAuthenticatedWorkspace() || !wrap.isConnected) return false;
                        setDrawerOpen();
                    }, { shouldHandle: () => hasAuthenticatedWorkspace() && wrap.isConnected });
                    window.__agPersianBidi.bindShortcut(() => {
                        if (!hasAuthenticatedWorkspace()) return false;
                        state.enabled = !state.enabled;
                        syncState(true);
                    }, { shiftKey: true, shouldHandle: () => hasAuthenticatedWorkspace() });

                    enableSw.addEventListener('click', () => {
                        state.enabled = !state.enabled;
                        syncState(true);
                    });

                    forceSw.addEventListener('click', () => {
                        if (!state.enabled) return;
                        state.forceRtl = !state.forceRtl;
                        syncState(true);
                    });

                    [faIn, enIn, codeIn].forEach((input, idx) => {
                        const field = idx === 0 ? 'faFont' : idx === 1 ? 'enFont' : 'codeFont';
                        input.addEventListener('input', () => {
                            state[field] = input.value.trim();
                            renderContentCss();
                            persist();
                        });
                    });

                    lhIn.addEventListener('input', () => {
                        state.lh = lhIn.value;
                        lhVal.textContent = state.lh + '×';
                        renderContentCss();
                        persist();
                    });
                    lhRst.addEventListener('click', () => {
                        state.lh = '1.6';
                        lhIn.value = '1.6';
                        lhVal.textContent = '1.6×';
                        renderContentCss();
                        persist();
                    });

                    fsIn.addEventListener('input', () => {
                        state.fs = fsIn.value;
                        fsVal.textContent = state.fs + 'px';
                        renderContentCss();
                        persist();
                    });
                    fsRst.addEventListener('click', () => {
                        state.fs = '16';
                        fsIn.value = '16';
                        fsVal.textContent = '16px';
                        renderContentCss();
                        persist();
                    });

                    [lhIn, fsIn].forEach((range) => range.addEventListener('input', () => paintRange(range)));
                    [[lhRst, lhIn], [fsRst, fsIn]].forEach(([rst, range]) => rst.addEventListener('click', () => paintRange(range)));

                    btn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        setDrawerOpen();
                    });
                    drawer.addEventListener('click', (e) => e.stopPropagation());
                    document.addEventListener('pointerdown', (e) => {
                        if (drawer.classList.contains('open') && !drawer.contains(e.target) && !btn.contains(e.target)) {
                            setDrawerOpen(false);
                        }
                    }, true);
                    window.addEventListener('ag-mod-drawer-open', (e) => {
                        const otherId = e && e.detail ? e.detail.id : '';
                        if (otherId !== 'rtl' && drawer.classList.contains('open')) {
                            setDrawerOpen(false);
                        }
                    });
                    document.addEventListener('keydown', (e) => {
                        if (e.key === 'Escape' && drawer.classList.contains('open')) {
                            setDrawerOpen(false);
                            btn.focus({ preventScroll: true });
                        }
                    }, true);
                    window.addEventListener('resize', () => {
                        if (drawer.classList.contains('open')) placeDrawer();
                    });
                }

                let mounted = false;
                let pollTimer = null;
                let bootObserver = null;

                function tryBoot() {
                    if (mounted) return;
                    if (hasAuthenticatedWorkspace()) {
                        mounted = true;
                        if (pollTimer) clearInterval(pollTimer);
                        if (bootObserver) {
                            try { bootObserver.disconnect(); } catch (_) {}
                        }
                        mountUi();
                    }
                }

                tryBoot();
                if (!mounted) {
                    try {
                        bootObserver = new MutationObserver(tryBoot);
                        bootObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
                    } catch (_) {}
                    pollTimer = setInterval(tryBoot, 250);
                }
            })();`).catch((err) => console.error('Failed to inject clean-room RTL runtime:', err));
            } catch (err) {
                console.error('Failed to load bundled Vazirmatn font:', err);
            }
        });
    }

    (function installAutoPatchUpdateHook() {
        if (globalThis.__agAutoPatchHookInstalled) return;
        let electronMod = null;
        try { electronMod = require('electron'); } catch (_) {}
        if (!electronMod || !electronMod.app || typeof electronMod.app.on !== 'function') return;
        globalThis.__agAutoPatchHookInstalled = true;

        const cryptoMod = require('crypto');
        const childProcess = require('child_process');

        function formatHookError(err) {
            if (!err) return 'unknown_error';
            const code = err.code ? `[${err.code}] ` : '';
            const msg = err.message ? String(err.message) : String(err);
            return `${code}${msg}`;
        }

        function logHookEvent(event, detail) {
            const entry = Object.assign(
                { ts: new Date().toISOString(), pid: process.pid, event },
                detail || {}
            );
            let loggedToFile = false;
            try {
                const logPath = path.join(os.homedir(), '.antigravity-autopatch.log');
                fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
                loggedToFile = true;
            } catch (logErr) {
                try {
                    console.error('[antigravity-autopatch]', event, entry, formatHookError(logErr));
                } catch (_) {}
            }
            if (loggedToFile && event.indexOf('ERROR') !== -1) {
                try {
                    console.error('[antigravity-autopatch]', event, detail && detail.error ? detail.error : '');
                } catch (_) {}
            }
        }

        function getRawFs() {
            try {
                const ofs = require('original-fs');
                if (ofs && typeof ofs.readFileSync === 'function') return ofs;
            } catch (_) {}
            return null;
        }

        function asarExistsSync(targetPath) {
            const rawFs = getRawFs();
            if (rawFs && typeof rawFs.existsSync === 'function') {
                return rawFs.existsSync(targetPath);
            }
            return fs.existsSync(targetPath);
        }

        function computeAsarSha256Safe(targetPath) {
            const rawFs = getRawFs();
            if (rawFs) {
                try {
                    return cryptoMod.createHash('sha256').update(rawFs.readFileSync(targetPath)).digest('hex');
                } catch (err) {
                    logHookEvent('HOOK_HASH_ERROR', { source: 'original-fs', asarPath: targetPath, error: formatHookError(err) });
                    return '';
                }
            }
            const hadNoAsar = Object.prototype.hasOwnProperty.call(process, 'noAsar');
            const prevNoAsar = process.noAsar;
            try {
                process.noAsar = true;
                return cryptoMod.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
            } catch (err) {
                logHookEvent('HOOK_HASH_ERROR', { source: 'fs-noAsar', asarPath: targetPath, error: formatHookError(err) });
                return '';
            } finally {
                try {
                    if (hadNoAsar) {
                        process.noAsar = prevNoAsar;
                    } else {
                        delete process.noAsar;
                    }
                } catch (_) {
                    try { process.noAsar = prevNoAsar; } catch (_) {}
                }
            }
        }

        function statPathSafe(targetPath) {
            const rawFs = getRawFs();
            if (rawFs && typeof rawFs.statSync === 'function') {
                try { return rawFs.statSync(targetPath); } catch (_) { return null; }
            }
            if (/\.asar$/i.test(String(targetPath || ''))) {
                const hadNoAsar = Object.prototype.hasOwnProperty.call(process, 'noAsar');
                const prevNoAsar = process.noAsar;
                try {
                    process.noAsar = true;
                    return fs.statSync(targetPath);
                } catch (_) {
                    return null;
                } finally {
                    try {
                        if (hadNoAsar) process.noAsar = prevNoAsar;
                        else delete process.noAsar;
                    } catch (_) {
                        try { process.noAsar = prevNoAsar; } catch (_) {}
                    }
                }
            }
            try { return fs.statSync(targetPath); } catch (_) { return null; }
        }

        function parseVersionParts(raw) {
            if (typeof raw !== 'string') return null;
            const trimmed = raw.trim().replace(/^v/i, '');
            const m = /^(\d+(?:\.\d+){1,3})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
            if (!m) return null;
            const core = m[1].split('.').map((n) => Number(n));
            if (core.some((n) => !Number.isFinite(n) || n < 0)) return null;
            const pre = m[2] ? m[2].split('.') : [];
            return { core, pre };
        }

        function compareVersions(a, b) {
            const pa = parseVersionParts(a);
            const pb = parseVersionParts(b);
            if (!pa || !pb) return null;
            const len = Math.max(pa.core.length, pb.core.length);
            for (let i = 0; i < len; i++) {
                const va = i < pa.core.length ? pa.core[i] : 0;
                const vb = i < pb.core.length ? pb.core[i] : 0;
                if (va !== vb) return va > vb ? 1 : -1;
            }
            if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
            if (pa.pre.length === 0) return 1;
            if (pb.pre.length === 0) return -1;
            const preLen = Math.max(pa.pre.length, pb.pre.length);
            for (let i = 0; i < preLen; i++) {
                if (i >= pa.pre.length) return -1;
                if (i >= pb.pre.length) return 1;
                const sa = pa.pre[i];
                const sb = pb.pre[i];
                const na = /^\d+$/.test(sa) ? Number(sa) : null;
                const nb = /^\d+$/.test(sb) ? Number(sb) : null;
                if (na !== null && nb !== null) {
                    if (na !== nb) return na > nb ? 1 : -1;
                } else if (na !== null) {
                    return -1;
                } else if (nb !== null) {
                    return 1;
                } else if (sa !== sb) {
                    return sa > sb ? 1 : -1;
                }
            }
            return 0;
        }

        function extractVersionFromFilename(name) {
            if (typeof name !== 'string') return '';
            const base = path.basename(name).replace(/\.exe$/i, '');
            const m = /(?:^|[-_ ])v?(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)(?=$|[-_ ])/.exec(base);
            return m ? m[1] : '';
        }

        function readPeFileVersionSafe(filePath) {
            const ioFs = getRawFs() || fs;
            if (!ioFs || typeof ioFs.openSync !== 'function' || typeof ioFs.readSync !== 'function') return '';
            let fd = -1;
            try {
                fd = ioFs.openSync(filePath, 'r');
                const readSlice = (pos, len) => {
                    if (pos < 0 || len <= 0 || len > 65536) return Buffer.alloc(0);
                    const b = Buffer.alloc(len);
                    const n = ioFs.readSync(fd, b, 0, len, pos);
                    return b.subarray(0, n);
                };
                const dos = readSlice(0, 64);
                if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) return '';
                const peOff = dos.readUInt32LE(60);
                if (peOff < 64 || peOff > 1048576) return '';
                const peHdr = readSlice(peOff, 24);
                if (peHdr.length < 24 || peHdr.readUInt32LE(0) !== 0x00004550) return '';
                const numSections = peHdr.readUInt16LE(6);
                const optSize = peHdr.readUInt16LE(20);
                if (numSections === 0 || numSections > 128 || optSize < 120 || optSize > 4096) return '';
                const opt = readSlice(peOff + 24, optSize);
                if (opt.length < 120) return '';
                const magic = opt.readUInt16LE(0);
                const rsrcEntryOff = magic === 0x20b ? 128 : (magic === 0x10b ? 112 : -1);
                if (rsrcEntryOff < 0 || opt.length < rsrcEntryOff + 8) return '';
                const rsrcRva = opt.readUInt32LE(rsrcEntryOff);
                const rsrcSize = opt.readUInt32LE(rsrcEntryOff + 4);
                if (!rsrcRva || !rsrcSize) return '';
                const secTable = readSlice(peOff + 24 + optSize, numSections * 40);
                if (secTable.length < numSections * 40) return '';
                const sections = [];
                for (let i = 0; i < numSections; i++) {
                    const o = i * 40;
                    sections.push({
                        vsize: secTable.readUInt32LE(o + 8),
                        va: secTable.readUInt32LE(o + 12),
                        rawSize: secTable.readUInt32LE(o + 16),
                        rawPtr: secTable.readUInt32LE(o + 20)
                    });
                }
                const rvaToOff = (rva) => {
                    for (const s of sections) {
                        const span = Math.max(s.vsize, s.rawSize);
                        if (rva >= s.va && rva < s.va + span) return s.rawPtr + (rva - s.va);
                    }
                    return -1;
                };
                const rsrcBaseOff = rvaToOff(rsrcRva);
                if (rsrcBaseOff < 0) return '';
                const readDirEntries = (dirRelOff) => {
                    const hdr = readSlice(rsrcBaseOff + dirRelOff, 16);
                    if (hdr.length < 16) return [];
                    const total = hdr.readUInt16LE(12) + hdr.readUInt16LE(14);
                    if (total === 0 || total > 1024) return [];
                    const buf = readSlice(rsrcBaseOff + dirRelOff + 16, total * 8);
                    const out = [];
                    for (let i = 0; i < total && (i * 8 + 8) <= buf.length; i++) {
                        out.push({ id: buf.readUInt32LE(i * 8), off: buf.readUInt32LE(i * 8 + 4) });
                    }
                    return out;
                };
                const verType = readDirEntries(0).find((e) => e.id === 16 && (e.off & 0x80000000));
                if (!verType) return '';
                const firstName = readDirEntries(verType.off & 0x7fffffff).find((e) => (e.off & 0x80000000));
                if (!firstName) return '';
                const firstLang = readDirEntries(firstName.off & 0x7fffffff).find((e) => !(e.off & 0x80000000));
                if (!firstLang) return '';
                const dataEntry = readSlice(rsrcBaseOff + firstLang.off, 16);
                if (dataEntry.length < 16) return '';
                const dataOff = rvaToOff(dataEntry.readUInt32LE(0));
                const dataSize = Math.min(dataEntry.readUInt32LE(4), 65536);
                if (dataOff < 0 || dataSize < 52) return '';
                const verBuf = readSlice(dataOff, dataSize);
                const sigIdx = verBuf.indexOf(Buffer.from([0xbd, 0x04, 0xef, 0xfe]));
                if (sigIdx < 0 || sigIdx + 24 > verBuf.length) return '';
                let ms = verBuf.readUInt32LE(sigIdx + 8);
                let ls = verBuf.readUInt32LE(sigIdx + 12);
                if (ms === 0 && ls === 0) {
                    ms = verBuf.readUInt32LE(sigIdx + 16);
                    ls = verBuf.readUInt32LE(sigIdx + 20);
                }
                if (ms === 0 && ls === 0) return '';
                const maj = (ms >>> 16) & 0xffff;
                const min = ms & 0xffff;
                const pat = (ls >>> 16) & 0xffff;
                const bld = ls & 0xffff;
                return bld ? `${maj}.${min}.${pat}.${bld}` : `${maj}.${min}.${pat}`;
            } catch (_) {
                return '';
            } finally {
                if (fd !== -1) {
                    try { ioFs.closeSync(fd); } catch (_) {}
                }
            }
        }

        function resolveCurrentAsarPath(runner) {
            if (process.resourcesPath && asarExistsSync(path.join(process.resourcesPath, 'app.asar'))) {
                return path.join(process.resourcesPath, 'app.asar');
            }
            return runner && runner.asarPath ? runner.asarPath : '';
        }

        function evaluatePendingUpdate() {
            try {
                const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
                const updaterDir = path.join(localAppData, 'antigravity-updater');
                const pendingDir = path.join(updaterDir, 'pending');
                if (!fs.existsSync(pendingDir)) {
                    return { shouldSpawn: false, shouldLogSkip: false, detail: {} };
                }
                const items = fs.readdirSync(pendingDir);
                const exeItems = items.filter((name) => /\.exe$/i.test(name));
                const hasUpdateInfo = items.some((name) => /^update-info\.json$/i.test(name));
                if (exeItems.length === 0 && !hasUpdateInfo) {
                    return { shouldSpawn: false, shouldLogSkip: false, detail: {} };
                }

                const runningVersion = typeof electronMod.app.getVersion === 'function'
                    ? String(electronMod.app.getVersion() || '').trim()
                    : '';

                let infoVersion = '';
                let infoFileName = '';
                if (hasUpdateInfo) {
                    try {
                        const parsed = JSON.parse(fs.readFileSync(path.join(pendingDir, 'update-info.json'), 'utf8'));
                        if (parsed && typeof parsed === 'object') {
                            if (typeof parsed.version === 'string' && parseVersionParts(parsed.version)) {
                                infoVersion = parsed.version.trim();
                            }
                            if (typeof parsed.fileName === 'string' && parsed.fileName.trim()) {
                                infoFileName = path.basename(parsed.fileName.trim());
                            }
                        }
                    } catch (_) {}
                }

                let installerName = '';
                let installerPath = '';
                if (infoFileName && /\.exe$/i.test(infoFileName)) {
                    const candidate = path.join(pendingDir, infoFileName);
                    if (fs.existsSync(candidate)) {
                        installerName = infoFileName;
                        installerPath = candidate;
                    } else {
                        return {
                            shouldSpawn: false,
                            shouldLogSkip: true,
                            detail: {
                                reason: 'missing_pending_installer',
                                expectedFile: infoFileName,
                                runningVersion
                            }
                        };
                    }
                }
                if (!installerPath && exeItems.length > 0) {
                    const sorted = exeItems
                        .map((name) => {
                            const full = path.join(pendingDir, name);
                            const st = statPathSafe(full);
                            return { name, full, mtimeMs: st ? st.mtimeMs : 0 };
                        })
                        .sort((a, b) => b.mtimeMs - a.mtimeMs);
                    installerName = sorted[0].name;
                    installerPath = sorted[0].full;
                }

                if (!installerPath && !infoVersion) {
                    return {
                        shouldSpawn: false,
                        shouldLogSkip: true,
                        detail: {
                            reason: 'missing_pending_installer',
                            runningVersion
                        }
                    };
                }

                let pendingVersion = '';
                let versionSource = '';
                if (infoVersion) {
                    pendingVersion = infoVersion;
                    versionSource = 'update-info';
                } else if (installerPath) {
                    const peVer = readPeFileVersionSafe(installerPath);
                    if (peVer && parseVersionParts(peVer)) {
                        pendingVersion = peVer;
                        versionSource = 'pe-version';
                    } else {
                        const fnVer = extractVersionFromFilename(installerName);
                        if (fnVer && parseVersionParts(fnVer)) {
                            pendingVersion = fnVer;
                            versionSource = 'filename';
                        }
                    }
                }

                if (pendingVersion && runningVersion) {
                    const cmp = compareVersions(pendingVersion, runningVersion);
                    if (cmp !== null) {
                        if (cmp > 0) {
                            return {
                                shouldSpawn: true,
                                shouldLogSkip: false,
                                detail: {
                                    reason: 'newer_pending_version',
                                    pendingVersion,
                                    runningVersion,
                                    source: versionSource,
                                    file: installerName
                                }
                            };
                        }
                        return {
                            shouldSpawn: false,
                            shouldLogSkip: true,
                            detail: {
                                reason: cmp === 0 ? 'stale_equal_version' : 'stale_older_version',
                                pendingVersion,
                                runningVersion,
                                source: versionSource,
                                file: installerName
                            }
                        };
                    }
                }

                if (installerPath) {
                    const pendingStat = statPathSafe(installerPath);
                    const promotedStat = statPathSafe(path.join(updaterDir, 'installer.exe'));
                    if (pendingStat && promotedStat &&
                        pendingStat.size === promotedStat.size &&
                        Math.abs(pendingStat.mtimeMs - promotedStat.mtimeMs) <= 2000) {
                        return {
                            shouldSpawn: false,
                            shouldLogSkip: true,
                            detail: {
                                reason: 'stale_already_promoted',
                                pendingVersion,
                                runningVersion,
                                file: installerName
                            }
                        };
                    }
                    const runner = resolveRepatchRunner();
                    const asarPath = resolveCurrentAsarPath(runner);
                    const asarStat = asarPath ? statPathSafe(asarPath) : null;
                    if (pendingStat && asarStat && pendingStat.mtimeMs <= asarStat.mtimeMs) {
                        return {
                            shouldSpawn: false,
                            shouldLogSkip: true,
                            detail: {
                                reason: 'stale_older_than_asar',
                                pendingVersion,
                                runningVersion,
                                file: installerName
                            }
                        };
                    }
                    if (pendingStat) {
                        return {
                            shouldSpawn: true,
                            shouldLogSkip: false,
                            detail: {
                                reason: 'fresh_unversioned_pending',
                                pendingVersion,
                                runningVersion,
                                file: installerName
                            }
                        };
                    }
                }

                return {
                    shouldSpawn: false,
                    shouldLogSkip: true,
                    detail: {
                        reason: 'unverifiable_pending',
                        pendingVersion,
                        runningVersion,
                        file: installerName
                    }
                };
            } catch (err) {
                logHookEvent('HOOK_PENDING_CHECK_ERROR', { error: formatHookError(err) });
                return { shouldSpawn: false, shouldLogSkip: false, detail: {} };
            }
        }

        function resolveRepatchRunner() {
            try {
                const regPath = path.join(os.homedir(), '.antigravity-mods-registry.json');
                if (!fs.existsSync(regPath)) return null;
                const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
                if (!reg || typeof reg !== 'object' || !reg.mods || typeof reg.mods !== 'object') return null;
                const entries = Object.values(reg.mods)
                    .filter((m) => m && typeof m === 'object' && typeof m.nodePath === 'string' && typeof m.patcherPath === 'string')
                    .sort((a, b) => (Number(a.order) || 50) - (Number(b.order) || 50));
                for (const m of entries) {
                    const repatcher = typeof m.repatcherPath === 'string' && path.isAbsolute(m.repatcherPath)
                        ? m.repatcherPath
                        : path.join(path.dirname(m.patcherPath), 'post-update-repatch.mjs');
                    const nodeBase = path.basename(m.nodePath).toLowerCase();
                    const repBase = path.basename(repatcher).toLowerCase();
                    if ((nodeBase === 'node.exe' || nodeBase === 'node') && repBase === 'post-update-repatch.mjs' &&
                        path.isAbsolute(m.nodePath) && fs.existsSync(m.nodePath) && fs.existsSync(repatcher)) {
                        return { nodePath: m.nodePath, repatcherPath: repatcher, asarPath: reg.asarPath || '', exePath: reg.exePath || '' };
                    }
                }
            } catch (err) {
                logHookEvent('HOOK_RESOLVE_ERROR', { error: formatHookError(err) });
            }
            return null;
        }

        function triggerPostUpdateRepatch(reason) {
            if (globalThis.__agAutoPatchSpawned) return;
            const reasonStr = String(reason || 'update');
            try {
                if (!electronMod.app.isPackaged) return;
                const runner = resolveRepatchRunner();
                if (!runner) return;
                const asarPath = resolveCurrentAsarPath(runner);
                if (!asarPath || !asarExistsSync(asarPath)) return;
                const exePath = (typeof process.execPath === 'string' && /antigravity/i.test(path.basename(process.execPath)))
                    ? process.execPath
                    : runner.exePath;
                const prevHash = computeAsarSha256Safe(asarPath);
                const prevVersion = typeof electronMod.app.getVersion === 'function' ? String(electronMod.app.getVersion() || '') : '';
                const child = childProcess.spawn(
                    runner.nodePath,
                    [
                        runner.repatcherPath,
                        '--parent-pid', String(process.pid),
                        '--asar', asarPath,
                        '--prev-hash', prevHash,
                        '--prev-version', prevVersion,
                        '--exe', exePath || '',
                        '--reason', reasonStr
                    ],
                    { detached: true, windowsHide: true, stdio: 'ignore' }
                );
                globalThis.__agAutoPatchSpawned = true;
                if (child && typeof child.on === 'function') {
                    child.on('error', (err) => {
                        logHookEvent('HOOK_SPAWN_ERROR', {
                            reason: reasonStr,
                            nodePath: runner.nodePath,
                            repatcherPath: runner.repatcherPath,
                            error: formatHookError(err)
                        });
                    });
                }
                if (child && typeof child.unref === 'function') child.unref();
                logHookEvent('HOOK_SPAWNED', {
                    reason: reasonStr,
                    asarPath,
                    prevVersion,
                    prevHash: prevHash ? prevHash.slice(0, 12) : ''
                });
            } catch (err) {
                logHookEvent('HOOK_TRIGGER_ERROR', {
                    reason: reasonStr,
                    error: formatHookError(err)
                });
            }
        }

        if (electronMod.autoUpdater && typeof electronMod.autoUpdater.on === 'function') {
            electronMod.autoUpdater.on('before-quit-for-update', () => triggerPostUpdateRepatch('before-quit-for-update'));
        }
        electronMod.app.on('will-quit', () => {
            if (globalThis.__agAutoPatchSpawned || !electronMod.app.isPackaged) return;
            const pending = evaluatePendingUpdate();
            if (pending.shouldSpawn) {
                triggerPostUpdateRepatch('will-quit-pending');
            } else if (pending.shouldLogSkip && !globalThis.__agAutoPatchSkipLogged) {
                globalThis.__agAutoPatchSkipLogged = true;
                logHookEvent('HOOK_SKIP_STALE_PENDING', pending.detail);
            }
        });
    })();
})(win);
/* END ANTIGRAVITY PERSIAN RTL */
