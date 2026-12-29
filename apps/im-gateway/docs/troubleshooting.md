# Troubleshooting

Common problems and how to fix them.

## Session locked or incompatible

Only one active writer can own a Durable session. Close the other writer before retrying. `/new` clears the current route and starts a fresh family on the next prompt. Do not delete lock or ownership files, point at a legacy session, or copy data into an unmarked root.

## Feishu connection won't establish

Run with `--log-level debug` (set `logging.level: debug` in config.yaml) and look for the SDK's connect log line.

Common causes:

- **App ID / Secret typo.** Verify by visiting the Feishu open platform and copy-pasting both fields. Watch for trailing whitespace.
- **Bot capability not enabled.** See [feishu-setup.md](feishu-setup.md) step 2.
- **App version not released.** Self-built apps must be released; the create-version button isn't enough.
- **Permission scopes missing.** The bot needs `im:message` plus the p2p/send-as-bot scopes.
- **Network egress blocked.** The SDK uses outbound TLS to `*.feishu.cn` (or `*.larksuite.com` if you set `transport.feishu.baseUrl`). Corporate firewalls sometimes block these.

## CLI not found or `OpenSession` fails immediately

Standalone mode requires `pi-square` on PATH; configuration cannot choose another executable. Desktop uses the packaged CLI only. Check that its `init` paths match the parent process's pinned binary and package directory, and that the RPC entry is a regular, single-link file outside ASAR.

## Pool full / "all sessions in flight"

The default `hostClient.poolMaxSize` is 8. If 8 conversations are simultaneously waiting on the agent, the next one gets:

```
error: acquire session: hostclient: pool full and no idle session to evict: all sessions in flight
```

This is rare in personal mode (you can only really chat with the bot from one IM client at a time). If you legitimately need more, raise the pool size:

```yaml
hostClient:
  poolMaxSize: 16
```

Each pool slot is a coding-agent subprocess, so memory usage scales linearly. 16 is reasonable for an enterprise-style deployment; for personal use 4–8 is plenty.

## Garbled replies / unicode bugs

The bridge passes raw text from the agent through to Feishu without rewriting it. If you see mojibake:

- Check your terminal locale when running `coding-agent` directly — same bug, same fix
- Make sure your Feishu client and app version both support whatever Unicode range you need (very old Feishu Lite clients have rendering issues with some emoji)

## State file got corrupted

```
im-gateway start: load state: parse state ~/.pi-square/im-gateway/state.json: ...
```

The state file is the routing table — a flat `(im_user, project) → sessionPath` map. It is written atomically (write-temp + fsync + rename), so a crash mid-write should never produce a corrupt file. If you somehow have one, deleting it is safe; you'll just need to `/use <project>` again on your next message.

```bash
rm ~/.pi-square/im-gateway/state.json
```

## Logs

```bash
im-gateway logs       # print everything once
im-gateway logs -f    # follow (tail -f equivalent)
```

If `logging.file` is empty in your config, the gateway only logs to stderr — there's no file to print. Set `logging.file` first.

## Gateway running but no replies

```bash
im-gateway status
```

Should print `running (pid N)`. If it does and you still see no replies in IM:

1. Check the gateway logs for a stack trace or error
2. Verify your bot is in the chat you're talking from (Feishu sometimes silently removes bots from chats after long inactivity)
3. Send `/help` — if the bot doesn't even reply to `/help` then the issue is at the transport layer (Feishu connection or permission scopes), not the agent layer
