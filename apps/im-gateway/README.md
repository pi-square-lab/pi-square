# im-gateway

> Drive your local pi-square coding-agent from IM platforms (Feishu first).

Bridges IM transports to the local [pi-square CLI](../cli-host) over NDJSON. The default IM profile is text-only: enabling the bridge does not grant access to local tools or attachments.

## Deployment model

`im-gateway` is **embedded** as a sidecar inside `pi-square.app`. End users do **not** install or configure this binary directly — they enable IM bridging from `Settings → IM 集成` in the desktop app, fill in their feishu credentials, and the desktop main process spawns this binary as a child process.

The sidecar's lifecycle is strictly bound to the desktop app: completely quitting pi-square (including the tray icon) terminates the sidecar and stops receiving feishu events. There is no `launchd` / `systemd` daemon mode, by design.

## Subcommands

| Subcommand | Audience | Purpose |
|---|---|---|
| `host` | **End users** (driven by Desktop) | Embedded mode. Reads NDJSON config and routing state from stdin, emits events and route changes on stdout. Desktop owns routing persistence. |
| `start` | Developers | Standalone mode. Reads `~/.pi-square/im-gateway/config.yaml`. Useful for local debugging of router / bridge / transport without running the full desktop app. |
| `init` | Developers | Generate yaml config templates for `start` mode. |
| `status` / `logs` | Developers | Inspect a running `start`-mode process. |

The `host` subcommand is the only one wired into the user deployment path. Everything else exists for hacking on im-gateway internals.

## Status

**Pre-alpha.** First milestone focuses on personal mode plus Feishu, with the desktop app embedding `im-gateway` as a sidecar.

## How it works

```
IM → im-gateway → pi-square --mode rpc --scenario im-claw --enable-host-bridge
```

- **Storage**: `PI_SQUARE_HOME`, then `PI_SQUARE_CONFIG_DIR`, then a verified v2 bootstrap pointer, otherwise `~/.pi-square`. Owner markers bind each root to its kind and physical identity. Invalid roots, mismatched targets, links and legacy sessions are rejected; no data migration or fallback on validation failure.
- **Standalone**: `start` uses `pi-square` on PATH. Put configuration, credentials and device state under `<home>/im-gateway`. Gateway environment overrides use the `PI_SQUARE_IM_GATEWAY_` prefix.
- **CLI environment**: both `start` and `host` remove `TENGEN_*` and `TENGEN2_*` variables (case-insensitive) from inherited and explicitly supplied environment entries before launching the CLI.
- **Desktop**: the parent pins `PI_SQUARE_HOME`, `PI_SQUARE_IM_DESKTOP_BIN` and `PI_SQUARE_IM_DESKTOP_PACKAGE_DIR` at launch. The `init` spec must match those paths, `runAsNode: true`, and the single-link `dist/agent-rpc-cli.mjs` entry with optional provider/model/thinking arguments and `--scenario im-claw`. No PATH fallback.
- **Durable sessions**: `cmd.Dir` stays at `<home>/im-gateway/conversation`. The CLI validates ownership and resumes `.pi-square/sessions/<64-hex>.pi/session.sqlite` under that directory. `/new` clears the route; the next prompt starts a new family.
- **Retries**: inbound platform IDs are scoped to platform, user and chat. Keyed messages run separately. A completed duplicate sends no second reply. Previous failures, cancellations and conflicts are surfaced. WeChat requires a nonzero `message_id`, a nonblank `client_id`, or a positive `seq` (in that order). Ambiguous client IDs matching a generated `wx-<number>` or `wx-seq-<number>` and messages without an identity are rejected before downloading attachments, updating reply context or dispatching a prompt.
- **Routes by `(im_user, chatID)`** — private chat and group chat are independent sessions for the same user
- **Process pool**: both `start` and `host` close the CLI after the last borrower releases the session. This lets `/new` and other chats create sessions without an idle writer blocking the shared directory. `start` retains its configured capacity (default 8); `host` retains one slot. An active writer can still prevent a complete directory check. The gateway reports that failure rather than interrupting another chat or retrying the prompt.
- **Transport interface** so adding telegram / dingtalk later is purely additive

## Architecture

```
internal/
  transport/    # IMTransport interface + feishu / mock implementations
  command/      # /new /whoami /help command parser
  router/       # (im_user, chatID) → session routing in conversationCwd
  bridge/       # agent event stream → IM message translation
  hostclient/   # HostClient interface + local (subprocess) implementation
  state/        # router state persistence (atomic write)
  config/       # yaml + env + keychain credential loader
  logger/       # zap-based structured logging
cmd/
  im-gateway/   # CLI entry: start / init / status / logs
docs/           # feishu-setup, troubleshooting
```

## Reference docs

| Document | Purpose |
|---|---|
| [docs/feishu-setup.md](docs/feishu-setup.md) | Feishu app setup checklist for local debugging |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Common runtime failures and recovery steps |
| [docs/ilink-protocol.md](docs/ilink-protocol.md) | Reverse-engineered iLink protocol notes for the WeChat transport |
| [packages/coding-agent/docs/rpc.md](../../packages/coding-agent/docs/rpc.md) | The JSON protocol this gateway speaks to drive sessions |

## First-milestone scope (Non-Goals)

- ❌ Group chat (private chat first; groups in a follow-up change)
- ❌ Image / file attachments
- ❌ Enterprise / multi-tenant mode (interface preserves the extension point)
- ❌ Windows (macOS + linux first)
- ❌ Modifying `desktop` / `coding-agent` / `api`
