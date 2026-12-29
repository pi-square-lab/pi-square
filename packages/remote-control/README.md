# @pi-square/remote-control

Platform-neutral remote control protocol, connection lifecycle, diagnostics contract, and deterministic fake transport.

## Owns

- Versioned remote frames and runtime validation (protocol v2)
- End-to-end encryption: X25519 identity + ephemeral keys, HKDF, XChaCha20-Poly1305 sealed envelopes
- The handshake in both directions (initiator for relay clients and the phone, acceptor for the desktop LAN server), including manual-pairing approval with a six-digit verification code
- Request/response correlation, event sequencing and the outbound event journal that survives a channel switch
- The `pi-square://pair` invite link carried by the QR code
- Connection diagnostics without sensitive payload logging
- Fake transport and fake relay for deterministic failure and reconnection tests

## pi-square 配对边界

新设备须重新配对。完整邀请为 `pi-square://pair?v=2&…`，短码二维码为 `PI-SQUARE://PAIR/<code>/<password>`，不得接受旧产品链接、旧邀请信封或已保存的旧配对。`pi-square://session` 会话定位和 `_pi-square._tcp` 服务发现由应用层处理，不属于邀请解析器。

- WebSocket 使用 `pi-square.remote.v2`，仅从 `pi-square.pairing.`、`pi-square.peer.` 或 `pi-square.manual` 读取对应的握手字段。接收端先核验所需协议，再核验本产品为该设备签发的凭据；协议名本身不是授权。测试 Relay 只监听回环，端口变量为 `PI_SQUARE_FAKE_RELAY_PORT`。
- 远程控制的 HKDF 信息域及帧附加验证数据统一为 `pi-square-remote-v2`。邀请的附加验证数据、邮箱和盐分别使用 `pi-square-invite-v1`、`pi-square-invite-box-v1:` 和 `pi-square-invite-key-v1:`。不回试旧域，原有算法、帧结构和 `/v2/` 路由保持不变。
- [连接合同](test/connection.test.ts)和[邀请合同](test/invite-code.test.ts)使用 Android、iOS 同一组合成向量；连接测试从握手开始，只在首帧认证成功后交付事件。

## Wire model

Only `hello`, `hello_ack`, `pairing_pending` and `peer_status` travel in clear; a relay reads `hello` to check the role and copies both public keys into the peer's `hello_ack`. Every request, response, event, ack and resume is carried inside a `sealed` frame that neither the relay nor a LAN sniffer can open. An endpoint that receives a plaintext session frame after the handshake closes the link.

When the relay reports `peer_status: false`, an established connection returns to `connecting`,
rejects pending requests and discards its session keys while keeping the relay transport open.
Only a new validated handshake restores `online`; a presence notice alone cannot do so.
Desktop aggregates live channels per device and retains its five-second offline grace period.

The local `peer-authenticated` connection event is emitted once per handshake after successfully
opening the first sealed session frame. A plaintext handshake alone does not prove possession of
the claimed identity. Hosts can then call `adoptEventJournal` to join an authorized device's journal;
unclaimed invitation connections must use isolated journals. This does not change the v2 wire format.

For an existing managed text session, `session.prompt` may include a UUID `submissionId` for one draft. A retry after a lost response uses the same UUID and a new transport `requestId`. Desktop scopes it to the paired device and session. A prior admission returns `{ accepted: true, replayed: true }`: refresh history, do not wait for a second stream. An in-flight send may still return `busy`. This is not permission to submit, a success guarantee, or an automatic resend. It does not authorize recovery of a different product's session.

## Does not own

- Android or Electron UI
- WebSocket, Cloudflare, process, filesystem, or credential implementations
- Coding Agent execution semantics
- WebRTC screen or input transport; applications may adapt an opaque reliable DataChannel to `RemoteTransport`

The language-neutral v2 contract is published in `schemas/remote-frame.schema.json` (`urn:pi-square:remote-frame:v2`). Desktop and Relay import this package directly. The schema and shared vectors guard against drift in the native iOS and Android clients.

## Development

```bash
pnpm run build
pnpm run test
```
