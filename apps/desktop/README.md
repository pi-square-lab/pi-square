# @pi-square/desktop

Electron desktop host for the pi-square runtime.

## What It Owns

- Electron main/preload/renderer wiring
- desktop-specific IPC bridges
- file explorer, scheduler, project, and chat renderer domains
- integration of runtime packages into a desktop shell

## What It Does Not Own

- provider protocol implementations
- core agent loop logic
- business backend rules

## Who Depends On It

- end users running the desktop application

## Internal Boundaries

- `src/main`: Electron main process and native capabilities
- `src/preload`: safe bridge surface for the renderer
- `src/renderer`: React application domains and UI

## Annotated browser screenshots

In the built-in browser, choose **Select and capture**. Hover to highlight an element,
click to select it, or drag with the left mouse button to draw a region, including from
inside the highlighted element. After selecting an element, expand or shrink through its
ancestors. A drawn region can be moved or resized at its corners. Before drawing a region,
scrolling scrolls the container under the pointer. Selection never clicks the webpage.
Press Escape to cancel selection.

Choose **Confirm screenshot** to freeze the full visible webpage with a selection border.
This captures the current page at confirmation time using the chosen rectangle; element
movement does not block capture or move the rectangle. Main-frame navigation and
conversation changes cancel an active capture. Viewport layout changes, capture feedback
resizing the toolbar, and iframe navigation do not cancel the requested screenshot.
Add an optional note, then choose **Add to conversation**. Each screenshot has its own note
and appears beside image attachments as a thumbnail. Click it to edit the note before sending. Multiple screenshots stay with the current
conversation draft when switching conversations. Switching conversations or workspaces before
adding a capture cancels that capture operation.

Vision models receive images directly; other models receive file references and the notes.
The existing image policy still applies. Direct screenshot input is limited to 12 MiB of
base64 data per send; failed reads or oversized input preserve the draft. If a staged send
fails while you are writing another message, you can open the unsent message from the composer
to review its text, screenshots and notes. Once the composer is empty, restore it to edit or retry.
Screenshots use the
existing temporary image cache, so old image files may become unavailable. Unsent screenshot
drafts are not restored after restarting the app. External browsers are not supported.

When developing, changes to the screenshot bridge require restarting Electron through the
normal development entry point, which rebuilds main/preload artifacts. Renderer HMR or a
page refresh alone cannot load a new preload API. A window using an older preload displays
a restart message instead of leaving an inactive selection surface.

See [ADR-0161](../../docs/adr/0161-browser-capture-message-context.md) for the message contract.

## Windows Voice Input

Local streaming voice input is currently available only on Windows x64. The Windows x64 artifact includes
the recognition utility-process entry and the microphone entry; Windows ARM64, macOS and Linux artifacts
exclude them. No package bundles the `sherpa-onnx-win-x64` engine or the speech model: after confirming the
prompt, users download both inside the app, and they are verified and installed under the pi-square user data
directory. Once installed, recognition runs offline. See
[`ADR-0070`](../../docs/adr/0070-windows-local-streaming-speech-input.md),
[`ADR-0164`](../../docs/adr/0164-on-demand-speech-models.md) and
[`ADR-0175`](../../docs/adr/0175-on-demand-speech-engine.md).

The renderer captures 16 kHz mono PCM with an AudioWorklet. Recognition runs in a dedicated Electron
utility process so native initialization and decoding do not block the main process.

Windows speech input is enabled in builds by default. Set `PI_SQUARE_SPEECH_INPUT_ENABLED=false` before
running the complete build or packaging command to produce an artifact without the Sherpa native
runtime, speech utility-process entry, microphone permission, or Renderer microphone entry:

```powershell
$env:PI_SQUARE_SPEECH_INPUT_ENABLED="false"
pnpm run dist:opensource
```

The value is a build-wide contract and must be exactly `true` or `false`; it cannot be changed after
packaging. It switches the whole feature on or off and never selects a model bundling mode.

`pnpm run build`, `prepare-pack.js` and release packaging never read, download or copy the model.
`pnpm run prepare:speech-models` (reads `.env.production`) and `pnpm run prepare:speech-models:dev`
(reads `.env.development`) remain explicit development and real-model smoke entries: they place a
verified model in the gitignored `resources/speech-models/`. After `pnpm run build:main`, run
`pnpm run verify:speech-host` to exercise the real Electron utility process with the Sherpa runtime and
that model through initialize, start, audio, and stop.

## Node.js and Python

Packages do not bundle Node.js or Python. pi-square prefers a compatible interpreter already installed on
the machine; when none is usable it keeps working, and Settings → Environment offers to install a private
copy for pi-square only (Node.js from the official `nodejs.org` archives, Python from the
`python-build-standalone` `install_only` archives on GitHub). See
[`docs/managed-runtimes.md`](../../docs/managed-runtimes.md) and
[`ADR-0165`](../../docs/adr/0165-local-first-node-python-runtimes.md).

Packaging enforces both decisions: `prepare-pack.js` rejects `speech-models` and `vendor` extraResources,
and the electron-builder `afterPack` hook (`scripts/after-pack.mjs`) fails the build if the packaged
resources contain either directory or if Sherpa appears anywhere other than a speech-enabled Windows x64
package. See [`scripts/README.md`](scripts/README.md#默认包资源合同).

## Agent Team recovery

See [team task recovery](docs/agent-team-recovery.md) for automatic recovery limits, initiator notifications, and stop behavior.

## Development

Use Node.js 24.24.0 LTS and the repository-pinned pnpm version. Electron 45.7.0 bundles its own Node.js 24 runtime for the main process and packaged CLI; it does not replace the interpreter used by external tools. The app requires macOS 13 or later; developing with the standalone Node.js 24 distribution requires macOS 13.5 or later. Electron downloads its binary on first use. For offline development, run `pnpm -C apps/desktop exec install-electron` from the repository root once while online.

The bundled `pi-square` command uses the Go launcher and Electron's Node runtime, not the CLI from the user's `PATH`. Desktop builds the CLI and RPC entries locally from the same sources as the [npm package](../cli-host/README.md); no separate CLI installation is needed.

### Desktop workspaces

Open **Settings → Workspaces** to create, rename, reorder, or remove a workspace. Use the workspace icons at the bottom of the sidebar or **Ctrl+1** through **Ctrl+9** to switch. Right-click a project or standalone conversation and choose **Move to workspace**. Moving a project also moves its conversations. Search results include their workspace and open in that workspace.

Removing a workspace moves its contents to the main workspace. **Remove workspace and projects** asks you to type the workspace name, removes active projects from pi-square, and deletes standalone conversations and their dedicated working directories. Project files, project conversations, and archived projects are kept. Workspace settings are saved on the desktop device.

### Sidebar conversation search

Use the search button in the sidebar's top action row to open the floating panel. It searches titles,
user messages, and Agent text replies across regular conversations, Claw records, project sessions,
and registered batch projects. Only text blocks are included: tool calls (including names and arguments),
tool results, thinking, and non-text attachments are excluded. A reply containing both text and tool calls
still contributes its text blocks. Type, project, and time filters default to all; archived projects are excluded. Results open
with the session's existing interactive/read-only access rules. Pinning is a local UI preference and
keeps conversations at the top of their existing sidebar group.

Each result shows one source label on the right: the project name for project/batch sessions, or the
conversation type for regular conversations and Claw. The pin button sits immediately to its left in
the title row, leaving the excerpt the full row width. Pinning never opens the conversation; both
actions can be reached separately with the keyboard. Long titles and source names are truncated
visually but remain available in the row's accessible name and hover text.

The filter icon beside the shared `Input` expands the type/project/time controls on demand. Active filters
remain visible as removable chips with a count on the icon, even while the controls are collapsed.
Resetting filters keeps the query; removing filters or clearing the query returns focus to the search
input. Expanding/collapsing controls does not restart the search. Closing the panel restores the
default unfiltered, collapsed state for its next opening.

Time filters use the catalog's last-message activity time, not the timestamp of the matching message.
Older or empty records without a usable message time retain the catalog's existing file-time fallback.
Presets include Today, Last 7 days, Last 30 days, and This month; day counts include today and use the
local calendar/timezone. Custom dates accept either or both endpoints, including the entire end day.
Custom endpoints use the shared shadcn-style `DatePicker` (`Popover` + `Calendar`/React DayPicker), not
native date inputs. Month/year menus use the shared `Select`; the year menu is a bounded sliding window.
Each endpoint supports Today, clearing and keyboard selection. Dates beyond the other endpoint are disabled;
Escape closes only the innermost menu/calendar and returns focus to its trigger. Tokens, Solar icons and
1px inset focus rings follow the desktop design system.
Incomplete or reversed ranges show an inline explanation and pause searches until corrected.
Main validates date bounds before matching titles or reading bodies.

Search results always sort newest first, regardless of hit type, source, or pin status, and show their
last-message time. Equal timestamps use a stable path tie-breaker. Sidebar groups retain pin-first ordering.
Each partial result batch is merged by path, sorted, and capped: newer matches discovered later replace
older entries. Reaching the cap does not stop metadata discovery or exclude newer body matches.

Titles and excerpts highlight the literal query, ignoring case, compatibility-width differences, and
repeated whitespace while preserving the original text. Excerpts stay centered on a match, including
for long titles and queries. Before the first hit, the panel shows a central loading explanation;
once hits arrive, a visible progress strip stays above the scrollable list so results can be opened
while the search continues. Empty results and read failures have distinct states.

Search is debounced and cancellable. Main reads authorized catalog entries and paged history through
the managed runtime. Batch and knowledge records have separate access checks. Active sessions use their
owning worker; offline reads verify a consistent copy. Search never opens old JSONL sessions or uses a
second file-history worker. A request returns at most 100 conversations.

### 普通对话与本机项目

在模型设置中配置使用本地凭据的文本模型（Responses、OpenAI Completions 或 DeepSeek）。新会话优先使用输入框当前选择，没有选择时使用默认模型；两者均为空时只有唯一符合条件的模型可供确认。明确选择失效时不会改投其他服务。首次发送时确认模型与服务；没有添加项目也可在「对话」中发送文本。普通对话不读取项目文件，不授予命令或插件权限。需要项目上下文时，先选择已添加的本机项目，并明确确认所需范围。受管会话使用沙盒模式，不改写全局偏好。

普通对话和本机项目的主服务支持字面量客户端请求头，例如 `User-Agent`、`HTTP-Referer`、`X-Title`；不要在此填写认证、代理、路由或连接控制信息。使用服务的 API 密钥栏保存凭据。修改请求头会改变授权范围；要读取旧会话，请选择原模型和原服务配置。

普通启动时，首次发送和「授权并加载历史」使用独立的授权窗口。默认仅使用当前模型和模式指令；项目自动压缩跟随桌面设置，摘要可能额外计费。「自定义模型、压缩与项目上下文」可调整这些选项。需要读写项目时选择「使用项目文件工具」，命令必须另行确认。点击输入栏「沙盒受限」可查看限制说明；修改全局默认模式不会给本机受管会话授予完全访问。

授权仅在本次启动内有效。同一项目和模型会复用仍有效的授权；若需重新选择工具范围，请退出应用后重新启动。启动后添加项目或更新模型不需要重启。取消授权会保留草稿；再次发送即可重试。冷启动后可在新会话页选择原目标并「授权并加载历史」。重开需要与原历史匹配的模型、凭据和项目范围；其他授权不会接管这些记录。批量、远程、自动化等专项仍使用原独立启动方式。

### Managed automation and local settings

Manual and scheduled tasks both require a managed project grant. Only the original submission can be
cancelled. Outbound notifications are unavailable; turn them off on existing tasks before saving.
There is no import of old task lists, browser profiles, model transport preferences or image credentials.
Reconfigure ordinary plaintext model keys using the credential store. Team indexes without the pi-square
product marker are left untouched; configure a new library in an empty product directory.

## Development workflow

### Agent configuration and observability

Each conversation owns its Agent instance. Agent configuration remains a host/Runtime capability: callers can supply a
versioned template snapshot and session overrides, inspect desired/effective revisions, and update them for the next Turn.
Desktop does not expose an Agent configuration editor, template CRUD, or a Trace panel in conversation UI, preload or
dedicated IPC. Existing model and work-mode controls are unchanged. Saved session configuration still restores from its
embedded snapshot; legacy `agent-templates.json` is left untouched and is no longer used by Desktop.
See the [configuration API](../../packages/coding-agent/docs/agent-configuration.md).

`src/main/agent-observability` composes local diagnostic storage and optional remote export under the existing Runtime
Observation Hub. Trace/span remains the native execution signal within observability; identity, configuration revisions,
usage and parent linkage are preserved without collecting content. The Runtime composition owns and closes these resources.
Internal queries remain session-scoped; no global UI query singleton or diagnostic IPC remains. The v1 `agent-traces.json`
path and retention limits (7 days, 5,000 records, 16 MiB) stay compatible. Degradation is reported through safe structured logs
and internal query health. Remote export still requires explicit `PI_SQUARE_TRACING=langfuse` configuration.

### Local development

Run `pnpm run dev` from this package after installing the monorepo dependencies. The development startup
uses the root Turborepo task graph and local cache to build changed workspace prerequisites, stages
plugin and theme manifests, then starts the renderer, theme server, and Electron process in parallel.

Normal development is isolated from packaged application data: it defaults to
`PI_SQUARE_CONFIG_DIR=.pi-square-dev` and stores the Chromium profile under
`~/.pi-square-dev/electron-user-data`. Packaged builds continue to use `~/.pi-square`. Set
`PI_SQUARE_CONFIG_DIR` and `PI_SQUARE_DESKTOP_USER_DATA_DIR` together when a custom isolated development
environment is required.

Because the Chromium profile is derived from the config directory, switching `PI_SQUARE_CONFIG_DIR`
switches the whole environment — data root and browser profile — with no shared state between them.
Two scripts make the common pair explicit:

```bash
pnpm run dev:isolated   # ~/.pi-square-dev (same as `pnpm run dev`)
pnpm run dev:home       # ~/.pi-square
```

Saved credentials are shared too: `safeStorage` derives its master key from the Electron app name, so
that name is fixed by `src/shared/app-identity.ts` and must stay equal to the name written into the
packaged `package.json` by `scripts/prepare-pack.js`. Changing it strands every credential already
encrypted under the old name.

`pnpm run dev:home` shares `~/.pi-square` with packaged builds; do not run both at the same time, since
the single-instance lock keys on the Chromium profile and will not stop the second process. The
project-level `<cwd>/.pi-square` directory is intentionally fixed and does not follow `PI_SQUARE_CONFIG_DIR`
(see `packages/coding-agent/src/config.ts`).

Set `PI_SQUARE_CONFIG_DIR` on the command line, not in `.env.development`: the dev launcher is plain
Node and never reads `.env` files, so a value placed there would only reach the vite-inlined main
process and would disagree with the launcher-derived Chromium profile.

Renderer startup uses granular public UI entrypoints so unopened views do not expand the initial
module graph. Vite resolves these workspace packages through their `exports` and warms the startup
entries while Electron starts; source edits still use normal HMR. Default-theme startup defers the
remote theme runtime, and global overlay views load after the initial route paints while approval
requests are already being queued. Development startup prefetches the selected chat/new-session page
in parallel with the shell, without mounting it or bypassing session restoration. Idle route prefetch
and the main-process content-ready signal also wait for that route paint. Activity tab metadata stays available, while each built-in tab
loads its content on demand and preserves it across floating/docked transitions. See [ADR-0148](../../docs/adr/0148-desktop-startup-granular-ui-imports.md).

Main-process sourcemaps are disabled by default to keep startup builds fast. Set
`PI_SQUARE_MAIN_SOURCEMAP=true` when source-mapped Electron stack traces are needed.

Persistent Renderer logs keep user-operation signals, warnings, and errors by default, while omitting
high-frequency plugin registration, activity-tab resolution, theme loading, and routine Vite HMR records.
DevTools still shows those console messages. Set `PI_SQUARE_RENDERER_VERBOSE_LOGS=1` before starting Desktop
when a diagnostic session needs the complete Renderer console stream in the log files.

Development uses staged preset archives, not source-directory overlays. Rebuild the selected tenant's
archives with `pnpm -C apps/desktop run build:presets:prebuilt` from the repository root. The host does
not load plugin source from `PI_SQUARE_PLUGIN_DEV` or a former installation directory. The independent
[official marketplace](../../docs/open-marketplace.md) can supply managed versions of eligible bundled
plugins only. Reinstalling the same version still requires a new permission decision.

## Electron E2E (WebdriverIO)

Uses WebdriverIO + `@wdio/electron-service` (see `wdio.conf.ts`, `e2e/`).

```bash
# 1) Build main / preload / renderer artifacts
pnpm run build

# 2) Unpackaged smoke (default: dist/main/index.js)
pnpm run test:e2e

# Or smoke against an open-source electron-builder unpacked binary
pnpm run dist:opensource --target dir
pnpm run test:e2e:packaged
```

Runtime sets `PI_SQUARE_E2E=1`, `PI_SQUARE_CONFIG_DIR=.pi-square-e2e`, and isolates the Chromium profile under `PI_SQUARE_HOME/electron-user-data`.
When a user explicitly requests agent-driven UI verification, use repo-root `verify:ui:*` (Playwright); UI changes alone do not trigger it. This WebdriverIO suite targets formal E2E / CI.

Current `e2e/smoke.e2e.ts` batch-1 covers boot only: main-process ready/version, main window `index.html`, config/userData isolation, and a `dialog` mock probe. It does not cover login, chat, or other product flows.

Packaged E2E permits one immediate spec-file retry. WebdriverIO creates a fresh browser instance for the retry, which recovers the upstream CDP bridge when its initialization promise is transiently collected during a packaged process. Unpackaged E2E does not retry; assertions are unchanged and a second failure remains fatal.

### MCP connections in Abilities

The custom MCP add/edit dialogs show the transport selector first. HTTP connections offer an optional
Authorization key field that edits the same `Authorization` header as the advanced request-header
editor. Enter the complete header value (including `Bearer ` when required); no prefix is added.
Clearing the key removes that header while retaining other request headers.

An installed, enabled MCP's detail panel lists all discovered tool names and full descriptions.
Discovery starts after the panel is displayed, follows pagination, and releases its connection when
finished. It does not call tools. Uninstalled, disabled, or unauthenticated connections show a setup
hint; failed discovery shows its error message directly in the panel and can be retried after checking the configuration.
