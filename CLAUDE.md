# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A standalone QQ bot gateway shipped as one Windows executable, `QQBot.exe`. The parts are:

- a C backend in `native/src`;
- a TypeScript UI in `ui/src`, shown in a WebView2 window and compiled into the exe with `#embed`.

The gateway connects to the official QQ bot API (WebSocket gateway + OpenAPI v2). It routes each chat to a resident CLI process: `claude` for Claude models, `agy` for Gemini models. It also serves a local MCP endpoint, so unadapted clients can use the QQ tools or take over a chat. Node is only needed to build the UI and run the tests. User-facing text (UI, QQ replies, README) is Chinese.

## Commands

Toolchain: Node 24 (tests run `.ts` directly), clang + llvm-rc, the Windows SDK and MSVC libs. Run `npm ci` once first.

```powershell
native\build.cmd              # bundle the UI, compile, copy the result to .\QQBot.exe (fails while QQBot.exe is running)
native\build.cmd --test-only  # build native\out\QQBot.exe only (what the tests use)
native\build.cmd --dist       # build dist\QQBot.exe for distribution (what CI publishes)
npm run build:ui              # UI only, into native\out\ui.html
npm run typecheck             # root tsconfig (tests) + ui/tsconfig.json
npm run test:unit             # C runtime / JSON / self-update smoke tests against native\out\QQBot.exe
npm run test:c                # black-box acceptance suite (fake QQ server, temp data dir)
npm run test:desktop          # drives the real WebView2 window over DevTools; opens a window
```

- **One test:** `node --test --test-name-pattern "<name regex>" tests/acceptance/gateway.test.ts`.
- **What the tests run:** the acceptance and desktop suites run `native\out\QQBot.exe`, so rebuild with `--test-only` after C or UI changes.
- **Desktop test conflict:** `test:desktop` conflicts with a running live bot (single instance). Stop the bot first and restart it afterwards.
- **Graceful exit:** a running `QQBot.exe` closes to the tray. To quit it the clean way, use the tray menu's 退出, or send `WM_COMMAND` `ID_EXIT` (107) to window class `QQBotAppWnd`.

## Architecture

`docs/REWRITE.md` is the design document for the C/TS rewrite. It has the module table, the host↔page message protocol, and the deliberate differences from the old Node version. Read it before structural changes.

- **Concurrency (`rt.*`): one task per thread under one global lock (a GIL).**
  - A task is a QQ message, an HTTP connection or a timer.
  - The lock is released only around blocking I/O (HTTP, child-process pipes, sleep, long-poll).
  - So code between blocking calls is atomic, like the `await` points of the Node version it was ported from. Don't hold pointers into shared state across a blocking call.
- **Entry points (`main.c`):**
  - no subcommand: desktop window + tray (`host.c`, `host_main`);
  - `gateway`: headless gateway (the tests use it);
  - `mcp-stdio`: stdio MCP server for the agy plugin;
  - `start [--background]`, `stop`, `status`, `logs`, `mcp`, `media`, `platform`, `setup-menu`, `test-connection`, `autostart`: CLI tools (`cli.c`).
- **Message flow:**
  1. `gateway.c` receives the event and `inbound.c` normalises it (nicknames, @, quotes, cards).
  2. `commands.c` handles built-in `/` commands.
  3. Otherwise `core.c`'s `backend_of` picks the route from the chat's model.
  4. `turns.c` runs one round on the chat's resident process (`sessions.c`), or queues it for an MCP client (`mcp.c`).
  5. Sending goes through `core.c`, which owns the passive-reply ledger (QQ allows only 4 replies per message in private chat and 5 in groups, within 60 min), the outbox and proactive-message fallback.
- **MCP and tools:** `mcp.c` handles JSON-RPC, the client queues and long-polling; `tools.c` holds the `qq_bot_*` tools. `native/src/mcp-tools.json` (embedded) is the single source for tool definitions, endpoint text and model presets.
- **Admin API (`console.c`):** `/api/*` and the `/api/events` stream. The UI calls the same handlers in-process through WebView2 `postMessage` (`console_call`), not over HTTP; `ui/src/bridge.ts` is the page side.
- **Personas:** Claude and Gemini share one QQ bot account but have separate personas, memory and sessions.
  - Claude's live persona file is `claude-system-prompt.md`, written by the 人设卡 page (`personas.c`).
  - Claude's memory is in `data/claude-state.json`.
- **Compatibility contract:** these must not change shape, because the acceptance tests and existing installs depend on them:
  - the files in `data/` (`state.json`, `reply-ledger.json`, `outbox.json`, `schedule.json`, `console-settings.json`, `mcp-token.txt`, `gateway.log`, …);
  - the `/mcp`, `/api/*` and `/health` endpoints;
  - the `.env` keys.

## UI (`ui/src`)

- **Build:** no framework. `ui/build.mjs` (esbuild) inlines the scripts and `style.css` into one HTML file. `history.html` is a second page (the context window).
- **Look:** liquid glass over a live WebGL aurora (`aurora.ts`); the 熔流 theme runs a GPU fluid (`fluid.ts`). Motion language is in `motion.ts` and `glitch.ts`. Every animation must honour `prefers-reduced-motion`.
- **WebView2 156 crashes these patterns (renderer `STATUS_BREAKPOINT`), found by driving the real exe:**
  - transform/opacity animations under a per-frame animated `clip-path`;
  - opacity animations or transitions on the intro's glass buttons while the intro's theme wipe is running;
  - hiding `#app` with `visibility:hidden` instead of `display:none` while the intro runs;
  - view-transition snapshots combined with animated clip-paths.

  Headless Edge previews don't reproduce these crashes, so verify risky motion in the real exe.
- **Test hooks:** the desktop tests rely on DOM ids/classes such as `header`, `[data-page]` and `#page-settings …`, and on `window.qqbotSkipIntro()`.

## Releases

1. Bump `native/src/version.h` (`QQBOT_RELEASE_VERSION`, X.Y.Z) and the four version fields in `native/app.rc`, and add the release's user-facing notes (Chinese) at the top of `ui/src/changelog.ts`: the update card (`whatsnew.ts`) shows them the first time the updated app opens.
2. Commit `Release X.Y.Z: …` on `main`.
3. Tag `vX.Y.Z`, then push `main` and the tag.

`.github/workflows/release.yml` checks that the tag matches `version.h`, builds `--dist`, runs the unit tests and publishes `dist/QQBot.exe`.

Never create the GitHub release by hand. The workflow's publish step fails if a release with that tag already exists.
