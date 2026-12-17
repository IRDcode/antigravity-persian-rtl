<p align="center">
  <strong>English</strong> · <a href="README.fa.md">فارسی (راهنمای فارسی)</a> · <a href="https://irdcode.github.io/antigravity-persian-rtl/">Docs Page</a>
</p>

<p align="center">
  <img src="assets/hero.svg" alt="Antigravity Persian RTL — Hardened offline Persian and Arabic RTL patcher and auto-repatch Windows launcher for Google Antigravity Desktop" width="100%">
</p>

# Antigravity Persian RTL

**Hardened offline RTL (right-to-left) layout engine, bundled Vazirmatn variable typography, Light/Dark control drawer, and post-update auto-patch Windows launcher for Google Antigravity Desktop (`v1.5.1`).**

Google Antigravity Desktop renders chat responses, markdown lists, and composer inputs inside an LTR container (`dir="ltr"`). When Persian (Farsi), Arabic, Kurdish Sorani, Urdu, or Pashto paragraphs contain English filenames, error codes, or commands, word order reverses, ending punctuation jumps to the wrong side, and fallback fonts misalign glyph metrics.

`antigravity-persian-rtl` injects a strictly sandboxed bidirectional layout controller (`unicode-bidi: isolate` + per-block `dir="rtl"` / `dir="ltr"`) directly into Antigravity Desktop's `app.asar` while locking `<pre>`, `<code>`, Monaco Editor, and integrated terminals strictly LTR.

<p align="center">
  <img src="assets/bidi-comparison.svg" alt="Before and after comparison showing mixed Persian and English text punctuation and reading order fixed with BiDi isolation and Vazirmatn font" width="100%">
</p>

<p align="center">
  <img src="assets/architecture.svg" alt="Three-stage clean-room pipeline architecture: Preflight and atomic .bak backup, origin-guarded BiDi runtime with inline-code isolation, and self-healing auto-repatch or rollback" width="100%">
</p>

### Clean-Room BiDi Architecture Highlights

Implemented from scratch in `src/bidi-engine.js` and `src/runtime-patch.js` with zero external runtime code dependencies:

- **Inline-Code & URL-Aware Direction Detection:** Skips nested `<code>`, `<pre>`, `<kbd>`, `<samp>`, `.font-mono`, `.monaco-editor`, `.xterm`, `.terminal`, and leading URLs/relative file paths when resolving paragraph direction — paired with explicit `unicode-bidi: isolate !important` on managed blocks so a Persian message starting with `` `src/patcher.mjs` رو بررسی کردم `` or `src/patcher.mjs` stays **`dir="rtl"`** with clean punctuation.
- **BaseWindow & Startup Hook Compatibility (`v2.32+` / `v2.34+`):** Resolves `hubContents` when present on modern `BaseWindow` builds (`v2.32+`) and hooks both `loadHubWindowUrl` (`v2.34+`) and legacy `win.loadURL` (`v2.31.x–v2.33.x`), preserving identical `127.0.0.1` origin checks.
- **Non-Destructive Toggle (`Alt+Shift+R`) & Redesigned Drawer (`Alt+R`):** Tracks managed elements via `data-ag-rtl-managed` and saves pre-existing `dir` values in `data-ag-rtl-prev`, so toggling RTL off restores Antigravity's native attributes untouched. The RTL toolbar pill shows on/off state via a lamp-glow indicator, and the drawer is styled in the Context Monitor Light/Dark visual language with **Direction** and **Typography** sections.
- **Auth-Screen Hiding & Drawer Coordination:** Hides cleanly on the login screen (keeping settings password fields inside authenticated workspaces untouched), opens only one drawer at a time alongside `antigravity-context-monitor`, and closes on outside click or `Escape`.
- **Scoped Typography Injection:** Loads bundled `Vazirmatn-Variable.woff2` (`@font-face unicode-range` restricted to Arabic/Persian blocks) on chat/prose/composer rules only, preserving UI icon and code fonts.
- **Batched Incremental Observer & Live Sliders:** Schedules DOM updates over `requestAnimationFrame` + dirty-root batching without layout-thrashing `window.resize` events, paired with live `Line Height` (`1.2–2.5×`) and `Font Size` (`11–22 px`) sliders (with one-click reset and `1.0–3.0` / `10–28 px` config validation).

---

## Requirements

- **Google Antigravity Desktop** (live-verified on **Antigravity Desktop `v2.40.0`**, backwards-compatible with `v2.31.x`–`v2.40.0`, Windows 10/11 x64)
- **Node.js `>= 20.0.0`** (`winget install OpenJS.NodeJS.LTS` or [nodejs.org](https://nodejs.org/))
- First run installs the single production dependency (`@electron/asar`) automatically if missing. No runtime internet connection is ever required after installation.

---

## Quick Start (Windows)

1. Clone or download this repository to a permanent folder (for example `C:\Tools\antigravity-persian-rtl`).
2. Double-click **`Launch-All-Antigravity-Mods.bat`**.
   - On first run, it verifies Node.js `>= 20`, installs `@electron/asar` if needed, closes Antigravity if open (with prompt), creates an untouched `app.asar.bak` backup, applies the hardened RTL patch, and launches `Antigravity.exe`.
   - On subsequent runs, if `app.asar` is already patched, it starts `Antigravity.exe` immediately.
   - **Auto-Patch Hook, Native Update Toast & Optional Fallbacks:** Patching registers the mod and embeds an Electron update hook (`before-quit-for-update` / `will-quit`) plus detached background repatcher (`src/post-update-repatch.mjs`) to re-apply mods after Antigravity updates. On `before-quit-for-update`, it emits one silent native Windows toast under Antigravity's registered app identity (`Antigravity is updating` — `Re-applying your mods. Antigravity will reopen automatically.`) when closing the freshly-launched stock instance after the installer finishes (or right before patching if none appears), bounded and non-blocking so notification errors never delay close, patching, or relaunch, and never shown at repatcher start, on manual closes, manual launcher runs, or stale-pending skips. Launching via **`Launch-All-Antigravity-Mods.bat`** also detects unpatched updates (`--if-needed`). Optional Windows fallback layers (silent launcher shortcuts and an `AtLogon` scheduled task) are **off by default** and enabled only via **`Enable-AutoPatch.bat`**.
   - **Standalone vs. Sibling Mode:** Works completely standalone from a fresh GitHub clone with no external parent-folder wrapper needed. If the companion **`antigravity-context-monitor`** repository sits beside this folder, all 6 launcher files below automatically discover it and operate on both mods in registry order (RTL first, then Context Monitor) so neither mod is ever left stale.
3. Optional: right-click **`Launch-All-Antigravity-Mods.bat`** -> **Send to -> Desktop (create shortcut)** to launch with pre-flight mod checks, or run **`Enable-AutoPatch.bat`** if you want to opt into the silent-shortcut fallback layer.

### Included Windows Launcher Files (6 Files)

| File | Purpose |
| :--- | :--- |
| `Launch-All-Antigravity-Mods.bat` | Checks Node `>= 20` & `@electron/asar`, discovers RTL (and any sibling mod beside it), auto-patches/upgrades in registry order if fresh or updated, and launches `Antigravity.exe` |
| `Diagnose-All-Antigravity-Mods.bat` | Runs non-destructive health diagnostics (`doctor`) for RTL (and any sibling beside it) covering Node, ASAR integrity, `.bak` backup state, and lock status |
| `Restore-All-Antigravity-Mods.bat` | Safely reverts RTL (and any sibling beside it, in reverse order) from `app.asar` via untouched `.bak` restore or self-healing strip fallback |
| `Enable-AutoPatch.bat` | Checks Node `>= 20` & `@electron/asar`, registers all discovered mod(s), and enables the optional silent-shortcut fallback layer (plus optional `AtLogon` task with `--with-logon-task`; both are off by default) |
| `Disable-AutoPatch.bat` | Disables the optional Auto-Patch silent shortcuts and `AtLogon` task cleanly, restoring standard Antigravity shortcuts |
| `launch-all-antigravity-mods.ps1` | Shared PowerShell engine invoked by all 5 `.bat` launchers above (standalone and sibling-aware; no parent-folder suite required) |

---

## Controls & Shortcuts Inside Antigravity

Once launched, an **RTL** pill with a **lamp-glow** indicator (lit when active, dimmed when off) appears in the top bar:

- **`Alt+R`** (`⌥R` on macOS) — Open or close the RTL drawer (outside click or **`Escape`** also closes it; only one drawer opens at a time alongside Context Monitor)
- **`Alt+Shift+R`** (`⌥⇧R` on macOS) — Instantly toggle RTL processing ON/OFF without restarting Antigravity
- **Direction Section:**
  - **Auto-BiDi** (`Enabled` / `Disabled`) — Auto-detects paragraph direction from the first strong character (`Persian/Arabic` -> RTL, `Latin` -> LTR)
  - **Force RTL** — Forces RTL direction across chat prose and composer (`[contenteditable="true"]`, `ask-question-writein`) while keeping `pre`, `code`, `kbd`, `samp`, `.font-mono`, `.monaco-editor`, `.xterm`, `.terminal`, and `.cursor-edit` strictly LTR
- **Typography Section:**
  - **FA/AR Font**, **EN Font**, **Code Font** — Optional system font overrides (validated against strict token allowlist; empty defaults to bundled offline `Vazirmatn-Variable.woff2` / system fonts)
  - **Line Height (`1.2–2.5×`) & Font Size (`11–22 px`)** — Live sliders with one-click **Reset** buttons (`1.0–3.0` / `10–28` accepted in `~/.antigravity-rtl.json`)

Settings persist locally to `~/.antigravity-rtl.json`.

---

## CLI Usage (Windows, macOS & Linux)

Auto-detection searches standard Antigravity Desktop paths on Windows (`%LOCALAPPDATA%\Programs\antigravity\resources\app.asar`, `%LOCALAPPDATA%\Programs\Antigravity\...`, `%PROGRAMFILES%\...`), macOS (`/Applications/Antigravity.app/Contents/Resources/app.asar`, `~/Applications/...`), and Linux (`/opt/Antigravity/...`, `/opt/antigravity/...`, `/usr/lib/antigravity/...`, `~/.local/share/antigravity/...`). You can also pass `--path <app.asar|install-dir>` explicitly.

> [!NOTE]
> The `.bat` and PowerShell launcher wrappers are Windows-specific. On macOS and Linux, use the Node CLI commands below. End-to-end live verification in this release (`v1.5.1`) covers **Antigravity Desktop `v2.40.0`** on Windows (backwards-compatible with `v2.31.x`–`v2.40.0` including `BaseWindow`/`hubContents` and `loadHubWindowUrl`); macOS and Linux support the Node CLI path resolution via synthetic ASAR test coverage.

```bash
npm install --omit=dev
npm run doctor                 # Non-destructive health check
npm run patch                  # Apply patch (fails if already patched unless --if-needed is passed)
node src/patcher.mjs patch --if-needed
npm run status                 # Inspect current patch/backup state
node src/patcher.mjs autopatch status
node src/patcher.mjs autopatch enable   # Enable optional silent-shortcut fallback (+ --with-logon-task)
node src/patcher.mjs autopatch disable  # Disable optional silent shortcuts and logon task
npm run restore                # Revert to original official app.asar
```

CLI flags supported on all subcommands (`status`, `doctor`, `patch`, `restore`):

- `--path "<file_or_dir>"` — Target a custom `app.asar` path or Antigravity installation directory
- `--json` — Emit machine-readable JSON diagnostics and structured error payloads (`code`, `cause`, `fix`)
- `--if-needed` — (`patch` only) Skip repacking if already patched with the current hardened marker
- `--strict-backup` — (`restore` only) Require a valid `app.asar.bak` instead of falling back to strip recovery

---

## Security Audit & Guarantees

This edition intentionally strips telemetry, external requests, and remote code-fetching mechanics:

| Security Control | Implementation |
| :--- | :--- |
| **Origin Allowlist** | Both `dom-ready` CSS/JS injection and `console-message` config listener parse URLs via `new URL(...)` and strictly enforce `http:`/`https:`, empty credentials, and `hostname === '127.0.0.1'` |
| **Config Sanitization** | Reads & writes to `~/.antigravity-rtl.json` sanitize keys (`faFont`, `enFont`, `codeFont` restricted to `^[\p{L}\p{N} ._-]{0,64}$`, numeric clamps on `fs` `10..28` and `lh` `1.0..3.0`, booleans only) |
| **Zero Network Calls** | Zero `fetch`, zero `api.github.com` polling, zero `shell.openExternal`, zero star-prompt popups |
| **Offline Font Bundle** | `Vazirmatn-Variable.woff2` (`unicode-range` Arabic blocks only) is embedded inside `app.asar` (`dist/Vazirmatn-Variable.woff2`) |
| **Safe ASAR Updates** | Pre-validates startup hook anchor (`loadHubWindowUrl` / `win.loadURL`) BEFORE creating `.bak`; compiles final `dist/utils.js` inside `node:vm` before packing; preserves `.unpacked` files alongside `app.asar.unpacked`; takes a pre-write snapshot and rolls back cleanly on write failure without wiping sibling mods |

---

## Safe Revert & Self-Healing Recovery

You can always revert Antigravity Desktop cleanly without touching your chat history or workspaces (stored separately under `%APPDATA%\Antigravity`):

1. **`exact_backup` (default when `app.asar.bak` is clean):** Restores the byte-identical backup over `app.asar`, verifies SHA-256 parity against `.bak`, and removes `app.asar.bak`.
2. **`strip_fallback` (when `.bak` was deleted or overwritten cleanly):** Extracts `dist/utils.js`, removes the bounded patch block (`/* ANTIGRAVITY PERSIAN RTL ... END ANTIGRAVITY PERSIAN RTL */` as well as earlier legacy markers), deletes `dist/Vazirmatn-Variable.woff2`, repacks `app.asar`, and verifies zero RTL artifacts remain.
3. **`already_original`:** Safe idempotent exit if `app.asar` is already unpatched.

---

## Error Reference & Fixes

Every launcher and CLI failure prints an explicit error code, root cause, and exact recovery action:

| Error Code | Likely Cause | Fix |
| :--- | :--- | :--- |
| `ANTIGRAVITY_RUNNING` / `FILE_LOCKED` / `ANTIGRAVITY_STILL_RUNNING` | `Antigravity.exe` or its System Tray/helper process holds an open handle on `app.asar` | Quit Antigravity completely (check System Tray or Task Manager) and re-run `Launch-All-Antigravity-Mods.bat` |
| `NODE_NOT_FOUND` / `NODE_TOO_OLD` | Node.js is missing from `PATH` or older than `20.0.0` | Install/upgrade Node.js LTS (`winget install OpenJS.NodeJS.LTS` or [nodejs.org](https://nodejs.org/)) |
| `NPM_NOT_FOUND` / `DEPS_INSTALL_FAILED` | `@electron/asar` has not been installed and offline/proxy state blocked `npm` | Open terminal in repo folder with internet access and run `npm install --omit=dev` |
| `ASAR_NOT_FOUND` / `EXE_NOT_FOUND` | Antigravity Desktop installed in a non-standard folder or missing binary | Pass `-AsarPath "C:\path\to\resources\app.asar"` (PS1) or `--path "<path>"` (Node CLI) |
| `MISSING_PATH_VALUE` / `PATH_NOT_FILE` | `--path` was passed without a value or points to a non-Antigravity directory | Supply the exact `resources\app.asar` file path or Antigravity install root |
| `PERMISSION_DENIED` / `READ_ONLY_FS` | Installed under `Program Files` or restricted location | Right-click `.bat` and choose **Run as administrator**, or move install to user-writable path |
| `DISK_FULL` | Target drive ran out of free space during temp ASAR repack | Free at least **30 MB** and retry (original `app.asar` remains untouched) |
| `ANCHOR_NOT_FOUND` | A future Antigravity update altered the startup hook (`loadHubWindowUrl` / `win.loadURL`) in `dist/utils.js` | Original `app.asar` was **not** modified; run `Diagnose-All-Antigravity-Mods.bat` and open a Version Compatibility issue |
| `CORRUPT_ASAR` | Existing `app.asar` has a truncated/invalid ASAR header | Run `Restore-All-Antigravity-Mods.bat` if a clean `.bak` exists, otherwise reinstall Antigravity Desktop |
| `LEGACY_PATCH_UNRECOVERABLE` | A different third-party patcher modified `dist/utils.js` without `.bak` | Reinstall official Antigravity Desktop cleanly (`%APPDATA%` chats/settings stay intact) |
| `NO_BACKUP` / `PATCHED_BACKUP` / `CORRUPT_BACKUP` | Triggered under `--strict-backup`, or `.bak` itself contains patched/corrupt data | Omit `--strict-backup` to allow `strip_fallback`, or reinstall Antigravity Desktop cleanly |
| `SCRIPT_SYNTAX_ERROR` / `MISSING_BUNDLE_ASSET` / `POST_PACK_VERIFY_FAILED` | Incomplete download or corrupt repo asset | Re-clone or re-download complete release files; original `app.asar` remains untouched |

---

## Companion Extension (`antigravity-context-monitor`)

Need real-time visibility into how full each session's context window is across Antigravity's models (`128k` GPT-OSS, `200k` Claude 5.5, and `1M` Gemini / Orchestrator)? Check out the companion extension:

- **[antigravity-context-monitor](https://github.com/IRDcode/antigravity-context-monitor)** (`v2.1.0`) — Passive offline Context Window Monitor across 36 built-in official models (`Alt+C` titlebar live meter with cold-start loading state + native Light/Dark Sidecar AUX pane), 7-category token breakdown (`System`, `MCP`, `Skills`, `Files`, `Terminal`, `Messages`, `Reasoning & Subagents`), prompt cache telemetry, and cross-model handoff overflow guard.

Both mods use disjoint marker blocks in `dist/utils.js` and preserve `app.asar.bak`, allowing installation, upgrades, or removal in any order without interfering with one another.

Each repository works standalone from GitHub with its own 6 self-contained launcher files (`Launch-All-Antigravity-Mods.bat`, `Diagnose-All-Antigravity-Mods.bat`, `Restore-All-Antigravity-Mods.bat`, `Enable-AutoPatch.bat`, `Disable-AutoPatch.bat`, `launch-all-antigravity-mods.ps1`). When both repositories sit side-by-side in the same folder, running any launcher from **either** repository automatically discovers the sibling and updates, diagnoses, restores, or configures AutoPatch for both mods together in registry order (RTL order 10, then Context Monitor order 20) — with no parent-folder suite needed.

---

## Development & Verification

```bash
npm test
```

Runs the offline Node test suite (`test/patcher.test.mjs`, **26 tests**), verifying synthetic ASAR patching, idempotency, update re-patching, `exact_backup` + `strip_fallback` recovery, pre-write snapshot rollback preserving sibling mods, sibling-aware launcher discovery and Node/`@electron/asar` checks, legacy auto-upgrade, inline-code-first BiDi isolation, Force RTL composer + code exceptions, login-screen hiding & sign-out cleanup, single-drawer mutual exclusion & outside-click/`Escape` close, `WeakSet` listener dedupe, non-destructive `restoreAll`, origin guard enforcement, config sanitization, auto-patch hooks, repatcher lifecycle & Windows update toast semantics, unified `v1.5.1` consistency, ASAR `.unpacked` preservation, and structured error diagnostics.

---

<div dir="rtl">

## خلاصه فارسی و عبارت‌های جستجو

اگر در محیط چت **Google Antigravity Desktop** هنگام خواندن یا نوشتن متن‌های ترکیبی **فارسی / عربی و انگلیسی** (مانند مسیر فایل‌ها، نام متغیرها، کدهای خطا و دستورات ترمینال) دچار به‌هم‌ریختگی خط، پرش علامت نقطه و پرانتز یا مشکل فونت می‌شوید:

- راهنمای کامل فارسی با تصاویر و جدول خطاها: **[README.fa.md](README.fa.md)**
- برای اجرای خودکار و ماندگار در برابر آپدیت‌های بعدی: فایل **`Launch-All-Antigravity-Mods.bat`**
- برای بررسی سلامت نصب بدون تغییر در برنامه: فایل **`Diagnose-All-Antigravity-Mods.bat`**
- برای بازگشت کامل به نسخه رسمی بدون پچ (حتی بدون فایل پشتیبان): فایل **`Restore-All-Antigravity-Mods.bat`**
- برای فعال‌سازی/غیرفعال‌سازی لایه‌های پشتیبان اختیاری میانبر بی‌صدا و تسک `AtLogon` (خاموش به‌طور پیش‌فرض): فایل‌های **`Enable-AutoPatch.bat`** و **`Disable-AutoPatch.bat`** (اسکریپت مشترک: **`launch-all-antigravity-mods.ps1`**)

کلیدواژه‌ها: راست‌چین کردن آنتی‌گراویتی، حل مشکل فارسی در Antigravity Desktop، فونت وزیرمتن آفلاین آنتی‌گراویتی، جداسازی متن فارسی و انگلیسی (BiDi Isolate).

</div>

---

## License & Third-Party Components

This project is released under the **MIT License** (`Copyright (c) 2026 Kiarash Javanbakht (IRDcode)`) — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md):

- Bundled offline typeface: **[Vazirmatn](https://github.com/rastikerdar/vazirmatn)** by Saber Rastikerdar (`SIL OFL-1.1`).
- ASAR tooling: **[@electron/asar](https://github.com/electron/asar)** (`MIT License`).
