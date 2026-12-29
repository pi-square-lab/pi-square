# @pi-square/remote-desktop

Platform-neutral contracts and browser WebRTC orchestration for pi-square screen viewing and remote input.

This package is deliberately separate from `@pi-square/remote-control`: desktop media uses WebRTC, input uses the ordered `pi-square-input-v1` DataChannel, and the optional reliable `pi-square-control-v2` DataChannel carries opaque application text. The application runs the replayable, end-to-end encrypted remote-control protocol over that text channel without exposing its frames to this package.

信令连接使用 `pi-square.desktop.v1`，配对凭据只在 `pi-square.pairing.<token>` 子协议中传输，不进入 URL。主机和查看端必须配套升级，不能沿用旧设备的授权或降级到旧协议。WebRTC 信令版本仍为 1，Relay 路径为 `/v2/desktop/…`。查看端拒绝旧输入通道和重复通道；每个设备会话的控制授权与撤权仍由宿主负责。

The host also opens `pi-square-view-v1`, on which the phone reports how large it shows the whole screen, in its own pixels with zoom applied (`{"width":1440,"height":900}`). The host uses this size to reduce unnecessary detail, in steps of at most half, and may send a smaller picture under encoder or network load. Without a viewport report, load adaptation still applies.

Screen capture and sending target at most 30 fps with explicit `maintain-framerate`: Chromium 132 treats
`balanced` screen sharing as `maintain-resolution`. The sender serializes track and parameter changes.
`sampleScreen()` supplies one performance sample and adapts resolution; `watchScreenStream` samples once
per second without overlapping reads and reports diagnostics every five seconds. Moving overload must
persist for two seconds before reducing size, while recovery needs ten seconds of healthy motion and
headroom. Idle low FPS alone never triggers adaptation. Software encoding and viewport limits remain in
effect, and load may shrink the picture further. Lower resolution temporarily softens text. No signaling
or mobile wire-format change is required for this adaptation.

Sender scaling aligns rounded output to even dimensions for hardware H.264. On Windows with Chromium
132, the Desktop bootstrap also disables `KeepEncoderInstanceOnRelease`: this version can fail while
reconfiguring an existing hardware encoder. The E2E uses the same host configuration and verifies that
a stream starting in hardware remains in hardware across fractional resizing, when hardware is available.

Relay-backed hosts start with `waitForPeerReady: true`. The relay emits the validated, relay-owned `peer_ready` event only after both signaling sockets are online; the host then creates its offer. This prevents the one-shot offer from being lost when the Desktop starts before the mobile viewer.

## Verification

```bash
pnpm run build
pnpm run test
pnpm run test:e2e
```

The E2E launches real Electron Chromium, captures an animated canvas, sends it through an actual `RTCPeerConnection`, checks that the viewer receives nonblank changing pixels, and sends a validated pointer event back through the DataChannel.

It also uses a 1920×1200 moving canvas, injects deterministic load at the statistics boundary, and checks
native downscaling, resolution recovery and at least 24 received fps within the 30 fps budget. It uses a
temporary Chromium profile, not a running Desktop profile. This is not a substitute for physical-device
or real-network performance measurements.
