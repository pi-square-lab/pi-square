本 Kotlin Multiplatform Android 客户端支持远程协议 v2：可以扫描 Desktop 的配对二维码，或手动输入电脑的局域网地址并核对 6 位验证码完成配对。连接先用局域网或 Cloudflare 中继完成发现、鉴权和 WebRTC 信令，随后把对话、状态、诊断、画面和输入全部切到 P2P；P2P 不可达或断开时自动退回局域网或中继并继续重试。

桌面侧的状态由 `domain/work/DesktopMirror`（对应 iPhone 端 `PiSquareKit` 的 `AppModel`）统一持有：配对记录（`domain/remote/pairing`）、唯一的桌面连接与断线重连（`domain/remote/link/DesktopLink`，对应 `ChannelManager`）、会话列表与聊天记录的离线缓存（`data/remote/SessionCache`，SQLite 存 JSON）。协议载荷解析、会话记录归并、按轮合并、筛选排序等纯逻辑按 `PiSquareKit` 逐文件移植，单元测试在 `commonTest` 中对应 iPhone 端用例；主机测试用 `commonTest` 里的 `FakeDesktop` 走真实的 v2 握手与加密。

In existing chats, text-only `session.prompt` requests include a UUID `submissionId`. Manually resending an unchanged draft restored after a failed send reuses its ID; editing the draft or starting a new send creates another ID. There is no automatic retry. A Desktop response with `accepted: true` and `replayed: true` refreshes the chat from Desktop history. New-session prompts and attachment uploads keep their existing payloads.

This is a Kotlin Multiplatform project targeting Android.

* [/shared](./shared/src) is for code that will be shared across your Compose Multiplatform applications.
  It contains several subfolders:
  - [commonMain](./shared/src/commonMain/kotlin) is for code that’s common for all targets.
  - Other folders are for Kotlin code that will be compiled for only the platform indicated in the folder name.
    For example, [androidMain](./shared/src/androidMain/kotlin) holds the Android-specific `actual`
    implementations of the `expect` declarations in `commonMain`.

* [/androidApp](./androidApp/src) is the Android application entry point.

### 独立开发身份和签名边界

应用 ID 与 Kotlin 命名空间为 `dev.pi_square.mobile`。首次启动生成新的设备身份，使用独立的 Keystore 别名、偏好、镜像缓存与 `pi-square://pair` 链接。必须与配套版本的 pi-square Desktop 重新配对；连接码、密钥派生和远程桌面信道都不兼容其他产品。

`./gradlew :androidApp:assembleDebug` 只构建未签名的开发制品，不读取本机共享调试密钥。正式应用 ID、证书和独立签名环境未核准前不创建 Release 变体；不能通过配置环境变量或改用 bundle 任务签名。此状态不支持安装、升级或发布。版本、架构由 `gradle.properties` 的 `piSquareAndroidVersionName`、`piSquareAndroidVersionCode`、`piSquareAndroidAbi` 控制。

### Running tests

Use the run button in your IDE's editor gutter, or run tests using Gradle tasks:

- Android tests: `./gradlew :shared:testAndroidHostTest`
- Android 模拟器测试：`./gradlew :shared:connectedAndroidDeviceTest`（仅 shared 测试包；需另备隔离设备和测试签名环境）。

### Remote Desktop developer preview

Run the Cloudflare relay and Desktop locally, then scan the v2 pairing QR code shown in Desktop settings. The Remote Control page (from Home or Settings) renders the peer-to-peer desktop stream full screen; pointer, wheel, hardware keyboard, chat, status, and diagnostics use WebRTC DataChannels after bootstrap.

The network label follows the video transport's selected ICE pair. Native WebRTC interface/VPN metadata and the selected interface's real IP prefix distinguish LAN, internet, VPN, and TURN-relayed connections. Hidden addresses, missing interface evidence, and ambiguous routed private networks are explicitly shown as undetermined P2P connections. Interface addresses are used in memory only, never logged or persisted.

---

Learn more about [Kotlin Multiplatform](https://www.jetbrains.com/help/kotlin-multiplatform-dev/get-started.html)…
