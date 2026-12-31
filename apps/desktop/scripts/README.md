# Desktop Packaging Size Policy

本文记录 `apps/desktop` 构建与打包阶段的体积优化策略。目标是减少发布包中不会被当前运行路径使用的文件，同时避免删除源文件、模型文件或依赖包内容。

## 目标

- 减小 `dist/`、`app.asar`、`extraResources` 和最终安装包体积。
- 保持运行时依赖可解释：每个被排除的文件都应有明确的“不在当前运行路径使用”的依据。
- 优先通过构建复制白名单、electron-builder filter、平台目标筛选来优化，不直接删除仓库内资源或 `node_modules` 源文件。
- 让依赖升级时尽早失败，而不是静默产出缺文件的安装包。

## 主进程 sourcemap

`vite.main.config.ts` 只在 `PI_SQUARE_BUILD_ENV=development` 或 Vite mode 为 `development` 时生成 sourcemap。

原因：

- 生产包内的主进程 sourcemap 体积较大，且普通用户运行时不需要。
- 开发构建仍保留 sourcemap，方便调试。

影响：

- 生产 `dist/main` 不再包含 `.map` 文件。
- 生产环境主进程栈追踪不会映射回 TS 源码；需要源码映射时应使用开发构建或专门的调试产物。

## OCR runner 运行时资源

`vite.ocr-runner.config.ts` 只把 pdf.js worker 打进 `dist/ocr-runner/pdf/`：读取 PDF 文字层和 `--render-scanned`
页面渲染不需要 OCR 引擎。

onnxruntime-web 的 `ort-wasm-simd-threaded.jsep.{mjs,wasm}` 与 PP-OCRv5 模型（`ppocrv5_det.onnx`、
`ppocrv5_rec.onnx`、`ppocrv5_dict.txt`）不随包分发（ADR-0176）。用户在「设置 → 环境 → OCR 引擎」下载后，
它们安装在 `~/.pi-square/ocr-engine/<id>/`，主进程把该目录的 file:// URL 随 start 消息传给 runner。来源、长度与
SHA-256 由 `src/main/ocr/engine-manifest.json` 维护。

维护要求：

- 升级 `onnxruntime-web` 时，runner 打包的 JS 与清单中的 wasm 必须同版本：同步更新清单的
  `onnxruntimeWebVersion`、文件哈希、下载地址与引擎 `id`（新 id 会让用户重新下载）。
  `ocr-engine.test.ts` 会比对清单与 `node_modules/onnxruntime-web`。
- Vite 会因为 ORT 包内的 `new URL(..., import.meta.url)` 自动输出一份 hashed wasm 到 `assets/`；
  构建插件会从 bundle 中移除它，afterPack 也拒绝任何携带 ORT wasm 或 `.onnx` 模型的产物。

## IM gateway sidecar

`prepare-pack.js` 按目标平台构建和打包 IM gateway，而不是默认打包所有支持平台。

目标平台来源优先级：

1. `PI_SQUARE_IM_GATEWAY_TARGET_PLATFORMS`
2. `PI_SQUARE_CLI_TARGET_PLATFORMS`
3. `PI_SQUARE_VENDOR_PLATFORM`
4. 当前构建宿主平台 `${process.platform}-${process.arch}`

原因：

- Windows、Linux、macOS sidecar 二进制互不通用。
- 单平台安装包只需要对应平台的 sidecar。

影响：

- `dist:win` 等脚本已经设置 `PI_SQUARE_VENDOR_PLATFORM` 和 `PI_SQUARE_CLI_TARGET_PLATFORMS`，因此会只打包目标平台 sidecar。
- 如需一次构建多个平台的 sidecar，可显式设置 `PI_SQUARE_IM_GATEWAY_TARGET_PLATFORMS=win32-x64,linux-x64`。

## Electron locales

`prepare-pack.js` 在 electron-builder 配置中设置：

```json
{
	"electronLanguages": ["zh-CN", "en-US"]
}
```

原因：

- 默认 Electron 会保留所有 Chromium locale `.pak` 文件。
- 当前桌面应用面向中文和英文界面，发布包只需要 `zh-CN` 与 `en-US`。

影响：

- 其他 Chromium 内置 UI 语言资源不再进入安装包。
- 如果产品需要新增系统 UI 语言，应同步扩展 `electronLanguages`。

## Windows 语音输入构建开关

`PI_SQUARE_SPEECH_INPUT_ENABLED` 是严格的构建期开关，只接受 `true` 或 `false`，未设置时默认启用。
它与目标平台共同决定语音能力：只有开关启用且目标包含 `win32-x64` 时才编入语音引擎。
`build` / `pack` / `dist` 及纯 Node 构建脚本默认统一读取 `.env.production`；开发启动器显式读取
`.env.development`，`dist:*:test` 的 `PI_SQUARE_BUILD_ENV=test` 仍优先读取 `.env.test`。Shell 中直接设置的
变量优先级最高。

语音模型不随任何默认包分发（ADR-0164）。启用时，Windows x64 包只携带 Sherpa-ONNX 原生依赖、识别宿主
与麦克风入口；模型由用户在应用内确认后下载到 pi-square 用户目录。`build`、`prepare-pack.js` 与发布 CI
不读取模型 manifest，不下载、不复制模型，也没有 `speech-models` extraResources。

关闭版 Windows 包示例：

```powershell
$env:PI_SQUARE_SPEECH_INPUT_ENABLED="false"
pnpm run dist:win
```

关闭时整个功能不进入产物：

- 不生成 `speech-input-host.js`，不开放主窗口麦克风权限，也不显示 Renderer 麦克风入口。

开关是整个构建范围的语义，不是「模型下载方式」的切换，也没有额外的捆绑模型模式。必须在完整的
`build` / `prepare:desktop-pack` / `dist:*` 命令之前设置变量；不能只在 electron-builder 阶段设置，
否则编译产物与打包资源可能不一致。

`pnpm run prepare:speech-models:dev`（读取 `.env.development`）与 `pnpm run prepare:speech-models`
（读取 `.env.production`）只用于开发调试和实模型 smoke（例如 `pnpm run verify:speech-host`）。它们把校验过的
模型放进被忽略的 `resources/speech-models/`，不会被打包链路调用。

## 默认包资源合同

默认包不包含语音模型数据与 Sherpa 语音引擎，也不包含 Node.js / Python 解释器归档或解压目录
（ADR-0164、ADR-0175、ADR-0165）。
两层检查共用 `packaged-resource-contract.mjs`：

- `prepare-pack.js` 在写 electron-builder 配置前拒绝把 `speech-models` 或 `vendor` 登记为 extraResources
  （`from` 或 `to` 任一命中都算）。
- electron-builder `afterPack`（`after-pack.mjs`，在 Windows 版本目录重排之前）检查真实产物：Resources
  下不得出现 `speech-models/` 或 `vendor/`；任何产物的 `app.asar` 或 `app.asar.unpacked` 中出现
  `sherpa-onnx-win-x64` 即失败。
- `verify-packaging-contract.mjs`（`pnpm run verify:desktop:contracts`）静态检查 `build` / `dist` /
  `package` / `pack` / `prepare:desktop-pack` 及其递归调用的 `pnpm run` 脚本不运行模型或 vendor 准备脚本，
  并检查 `prepare-pack.js` 接入了上述两层检查。

`PI_SQUARE_VENDOR_PLATFORM` 仍是目标平台标签之一（见上方 IM gateway 优先级），继续供 CLI、IM gateway、原生依赖
与语音能力的目标解析使用；它不再触发 Node.js / Python 归档下载。`PI_SQUARE_SKIP_VENDOR` 已无作用。

### Durable 安装目录离线烟测

`prepare-pack.js` 调用 CLI 的独立编译器，把 `text-worker.mjs`、`text-host.mjs`、`durable-directory.mjs`、`ledger.mjs` 和原 `durable-worker.mjs`、`durable-host.mjs`、`durable-probe.mjs`
暂存到 `Resources/coding-agent/dist/`。这些入口不经过 Main 的 SQLite 别名。暂存和 `afterPack` 都会拒绝
缺失、空文件或目录占位的入口。探针仍只验证原三项离线资源。文本和账本入口只供受信装配，不开放生产会话切换。

在仓库根目录执行，下例三个命令按本机平台任选其一，替换为本次构建的实际安装路径：

```bash
node apps/desktop/scripts/durable-package.mjs "<安装目录>/versions/<版本>/pi-square.exe"
node apps/desktop/scripts/durable-package.mjs "<安装目录>/pi-square.app/Contents/MacOS/pi-square"
node apps/desktop/scripts/durable-package.mjs "<安装目录>/pi-square"
```

唯一参数是制品中的 Electron 可执行文件，Windows 不使用外层启动器。脚本设置 `ELECTRON_RUN_AS_NODE=1`，
只运行同版本资源目录内的无参探针。工作目录和用户目录指向自动创建的专属临时目录，结束后清理。
受控模型和 Host 收据验证一次操作及四条已提交消息，Worker 正常关闭和异常退出后均须从 SQLite 重开并读回。
退出码必须是 0 且标准输出须为 `{"status":"reopened","messages":4,"operation":"verified"}`，不以文件存在替代运行验证。

### Fresh Runtime Canary

[联合验证](../../../docs/dev/README.md#runtime-进程级-canary)只允许 Fresh，不复用日常实例。五代各自确认，禁止代点和自动批准。操作员核对本轮夹具的 `workspace` 路径、回环地址和模型；首代经同意后仅向独立保险库存入随机合成值。缺少原引用、安全存储不可用或授权被拒时不补发。

1. **知识与对话**：选择受管项目，预选 `runtime` 的 `canary_echo`，只在首代创建收据库。确认知识专项后，从项目窗口新建工作模式沙盒会话，原样发送 `Reply with exactly DESKTOP_PROCESS_CANARY_FIRST.`。脚本核对已提交的首轮，再经 Debug 续问，申请知识扫描和登记批量计划。知识扫描每次都需人工决定。
2. **自动化**：单独核对并确认 Scheduler；未观察到请求不交接。
3. **批量**：选择首代登记的 `Runtime Canary Batch` 项目，核对来源后决定是否批准，验证一项活动、一项排队。
4. **普通项目**：选择原 `workspace`，不预选 MCP，允许项目上下文。在项目窗口新建工作模式沙盒会话，输入 `Reply with exactly DESKTOP_PROCESS_CANARY_FIRST.`、一个空格，再从编辑器选择 `runtime-canary` Skill 标签并发送；序列化后为 `Reply with exactly DESKTOP_PROCESS_CANARY_FIRST. @skill:runtime-canary`。核对本轮项目材料与目标后单独决定是否批准。手写标签、清单描述、Debug 的 `promptRef` 均不能代替授权。脚本核对模型输入中的独立材料块与受管历史，再沿该会话路径发起提问、中止，并在另一次待答时退出。
5. **知识与恢复**：按首代选择相同项目、模型和预选 MCP，不重建收据库。核验首代会话原路径恢复、MCP 单次审批和剩余知识轮次。

每次人工发送、换代与 Scheduler 登记后等待授权派发分别限时 180 秒；第二次知识扫描等待请求 150 秒，含 120 秒审批窗口。Runner 子进程限时 30 分钟，不含宿主准备和退出等待。第四代交接文件写入后、请求退出前须再次核实原题仍待答；不能据此推断延迟退出瞬间的状态。Fresh 仅继承启动所需系统变量，使用单独的用户与应用数据目录，不注册默认系统协议。联合入口按本轮宿主 PID 与运行编号核对归属；每代核对直接派生的 Electron PID 与退出码、包装进程退出、端点清理、原文可写打开和累计会话写权交还。Windows 可写打开不是排他锁证明。第四代须明确中止第一次提问并只读复核第二次待答，第五代不代答、不声称恢复第四代待答。以上为操作要求，不能将服务测试或单代成功当作五代 Electron 联合通过。

### Windows 更新候选的离线文件预检

这是**只读验收工具**，不提供签发、下载、安装或发布权限。受信操作员从独立签名环境取得只读候选和另一受控位置的公开策略，不得使用候选自带的信任根。使用 Windows、Node 24 和系统 PowerShell，运行：

```powershell
node apps/desktop/scripts/verify-windows-update-trust.ts <候选目录> <外部受信策略文件>
node apps/desktop/scripts/verify-windows-update-trust.ts <候选目录> <外部受信策略文件> --installed <独立受控安装根>
```

- 策略 JSON 只含 `publicKey`（独立 Ed25519 公钥，SPKI PEM）、`certificateSha256`（独立代码签名叶证书 DER 的小写 SHA-256）、`sandboxSha256`、`currentVersion`、`arch`（`x64` 或 `arm64`）和 `channel`。策略必须由可信渠道另行核准，不能使用旧产品密钥或证书。不要传入私钥、口令或登录凭据。
- `sandboxSha256` 必须是以[三个文件名](windows-sandbox-binaries.json)为键、独立批准的各文件小写 SHA-256 为值的对象，不多不少。核对目标版本 `resources/sandbox/windows/` 的实际字节；不得从待验目录计算后自行批准。旧策略必须补齐，候选清单格式不变。目录暂存检查不代替来源验证或沙盒能力探针。
- 签名环境对 `pi-square-update.json` 的原始 UTF-8 字节作 Ed25519 分离签名，原始 64 字节存为 `pi-square-update.json.sig`。清单只含 `product: pi-square`、`appId: dev.pi-square.desktop`、`platform: win32`、`arch`、`channel`、`version`、`expires`（UTC ISO 时间）和四个小写 SHA-256：`installer` 对应 `pi-square-<version>-win-<arch>.exe`，`launcher` 对应根下 `pi-square.exe`，`application` 对应 `versions/<version>/pi-square.exe`，`versionTree` 对应该版本的完整文件树。两个版本均为三段十进制数，目标必须更高。三摘要旧候选须重新签发。
- `current.json` 必须与布局生成器的 `JSON.stringify({ product: "pi-square", version }) + "\n"` UTF-8 字节完全一致。版本树内 `resources/app.asar` 必须非空。逐目录按文件名 UTF-16 码元升序（JS 默认 `sort()`），遇到子目录立即深度优先递归。仅对文件依次追加 `JSON.stringify([相对版本目录的路径, 文件字节的小写SHA256]) + "\n"`，路径分隔符为 `/`；`versionTree` 为整个 UTF-8 序列的 SHA-256。包含空文件，不记录空目录；不允许符号链接、硬链接、联接点或其他非普通文件。见[信任边界](../../../docs/adr/windows-candidate-layout.md)。
- 两种命令都验证原文签名、目标、有效期、文件摘要、系统 Authenticode 状态、时间戳证书存在及签名者指纹。只使用受控、不可并发改写的本地目录。附加 `--installed` 时，安装根与候选根不得相同、嵌套或通过链接指向彼此；策略文件须在两根之外。复用同一已签清单检查安装根指针、两份已装程序和目标版本树，不要求安装根含安装器或清单。
- 文件一致不足以证明安装来源或生命周期；不覆盖其他版本及根部其他文件，也不代替安装前再验、吊销策略、渠道防重放、密钥轮换或真实升级。没有正式签发的三件制品时不可放行。现行 QA 构建仍不接收签名或更新源配置。

### Windows x64：本机并行验收版 pi-square

本入口只生成 **未签名的本机 QA MSI**，不发布、不自动安装。`pi-square` 是独立产品身份，不是 Authenticode 签名。它与当前普通 pi-square MSI **共用**升级族，不得混装；与 Tengen、Inno 不共享升级身份。不要向用户分发，不得把旧 MSI 或重命名的 ZIP 当成共存制品。

在干净的 Windows 构建环境中从仓库根运行以下 PowerShell 命令。`prepare:desktop-pack` 会重建 Desktop 与网关的 `dist`，如有需要保留的输出先另行保护。构建与打包必须使用同一个空白临时根，不要继承运行中产品的 Home、CLI、远控或账号配置。示例中的版本仅用于测试。

```powershell
$ErrorActionPreference = 'Stop'
Get-ChildItem Env: | Where-Object Name -Match '^(TENGEN2?_|PI_SQUARE_|CSC_|WIN_CSC_)' | Remove-Item
$env:TEMP = $env:TMP = $env:TMPDIR = (New-Item -Type Directory -Path (Join-Path $PWD ('.tmp/qa-' + [guid]::NewGuid().ToString('N')) ) -Force).FullName
$env:PI_SQUARE_BUILD_ENV = 'test'
$env:PI_SQUARE_VENDOR_PLATFORM = $env:PI_SQUARE_CLI_TARGET_PLATFORMS = 'win32-x64'
pnpm -C apps/desktop run prepare:desktop-pack
if ($LASTEXITCODE) { throw 'prepare failed' }
node apps/desktop/scripts/windows-coexist.mjs 0.1.14
```

打包脚本只写 `dist/pi-square/<版本>/`，拒绝覆盖已有目录。WiX 对长路径有限制，使用短检出路径。QA 版本为三段规范十进制数，最大 `255.255.65535`。两代共用 `dev.pi-square.desktop` 和 MSI UpgradeCode，产品码、包码必须不同。只在获准、可回收的独立 Windows 客体中操作，普通用户权限，目标未占用且无链接，不允许关闭其他程序、提权、自动重启或接管已有配置。卸载只针对本轮核验过的产品码。

**只读核验**：在 Windows x64 从受控、不可并发改写的本地目录读取两代包。`$A`、`$B` 是本轮安装包路径，`$hashA`、`$hashB` 是从独立构建记录核准的小写 SHA-256，不是签名。各阶段分别执行，非零退出即停止。

```powershell
node apps/desktop/scripts/windows-msi-audit.mjs inventory
node apps/desktop/scripts/windows-msi-audit.mjs before $A $hashA $B $hashB
```

`inventory` 只列本升级族当前可见登记。`before` 检查双包身份、用户范围、关键文件表、系统集成表、升级规则、旧版移除是否处于事务内和空登记。若实际 WiX 的顺序不符，须调整构建后重新审查，不改写已签文件。实际安装 A 或失败回滚后将 `before` 换成 `baseline`，升级成功后用 `candidate`，卸载后用 `removed`。各命令独立，不记录顺序，不执行安装，也不证明文件完整、用户数据留存或回滚已经发生。按[实测判据](../../../docs/agent/durable-runtime/15-windows-lifecycle.md)另采证。

- 稳定启动器与版本程序均为 `pi-square.exe`。启动器只读安装根的 `current.json` 选择随包版本，不从外部更新仓选择。QA MSI 本身不注册协议或插件包关联，不创建快捷方式。Windows 打包态 `--pi-square-smoke` 或受管专项启动跳过协议注册、远控恢复和本地 RPC；普通 GUI 启动可能注册协议，须单独核对卸载残留。测试包保留 Host、Worker、目录和离线探针。
- GUI 使用独立 `PI_SQUARE_HOME` 下的 `electron-user-data`。设置独立临时用户树并预建 `AppData/Roaming`、`AppData/Local`，产品根首次登记前保持空白。可用 `--pi-square-smoke` 触发一次窗口启动，等待 `electron-user-data/smoke-<pid>-<时间>.json` 新回执并退出；核对实际版本、PID 及 `boot` 和 `content` 均为 `painted`。无回执、超时或进程残留不算成功。
- 离线自检将上文命令的 Windows 内层文件名替换为 `pi-square.exe`。工作目录应为独立短路径；100 个字符的临时根有回归覆盖，不保证任意深目录。原测试版隔离数据需单独核验归属后回收，不能通过删除正式目录来恢复。

#### 用原项目窗口试用受管会话

仅限包含此改动的新共存构建。先普通启动 `pi-square`，添加一个本机项目，选择编程或工作模式和沙盒。本机普通、文件及逐轮工具项目可使用 `openai-responses`、`openai-completions` 或 `openai-completions-deepseek`，专项仅接受 `openai-responses`。本机项目默认模型及同服务、同 API 的备选模型可使用各自的推理档位，消息入队及重开后仍按提交档位运行。单独预选 MCP 和各专项仍限非推理模型。授权清单中包含推理模型时不开放后台子代理。模型须已启用并在本机保险库保存密钥，显式设置正数最大输出额度且小于上下文窗口，不使用优先 WebSocket。普通对话和本机项目优先使用输入框所选模型；主服务可配置经校验的客户端元数据请求头，禁止自定义认证、代理或路由覆盖；专项入口不继承请求头。模型服务须用 HTTPS，本机回环测试也可使用 `http://127.0.0.1`。使用真实模型可能产生费用。

选择非推理范围时，若本机还配置了协议和代理策略相同、凭据独立的可用模型，可单独批准其中一个作为第二项服务。默认只使用原服务。切换后会向选定服务发送当前分支历史、已批准的材料和工具结果，含另一服务的回复。两个服务不互相代发；重开请选择相同范围。跨服务范围不启用后台子代理。

完全退出测试版，再从其安装目录执行 `pi-square.exe --pi-square-managed-project`。选择刚才的项目，核对目录、模型和服务地址后确认。取消会退出测试版。用原项目窗口新建、排队、停止或从侧栏重开。本机普通、文件和逐轮工具项目可在输入框选择单个静态 Skill，并在发送时确认本轮材料；也可手动压缩会话。受管配置不符不会改走普通会话。改变模型配置后须退出重选。

**批注追问**：在活动的本机受管交互会话或其分支中选中文字。每次核对项目、模型服务和发送范围后再批准；批注使用独立文本会话，不授予文件或工具权限，也不写入主对话。未确认的请求只按原键查询，不会自动补发。旧无键批注只能查看。关闭或切换授权后，请先重新打开原会话。

**团队文本会话**：选择已登记的本机项目，设定非推理的 OpenAI Responses 默认模型，重启后选择「同时启用团队文本会话」并单独授权。未授权不创建团队会话。其他产品的历史不能查看、摘录、导入或续接。

**运行中暂停新建**：本机项目已按上述方式打开后，再单独运行 `pi-square.exe --pi-square-managed-resume`，在原窗口核对项目并选择「暂停新建」。默认保持现状，未确认不生效。暂停后不能新建受管会话或分叉。已有窗口的按钮可能仍显示，操作以主进程检查为准。已有会话、已派发的创建请求、当前任务和审批继续；这不是紧急停止或撤权。仅适用于本机受管项目，不影响其他项目或专项入口。恢复新建须完全退出并按原方式重新启动。

**仅恢复已有受管会话**：完全退出后单独运行 `pi-square.exe --pi-square-managed-resume`，不要叠加其他受管参数。选择原本机项目并重新确认相同模型和工具范围，从侧栏打开原会话或已有分支。此时可续问，待发消息须手动恢复；不能新建受管会话、分叉或初始化工具收据库。若恢复被阻断，先核对历史与原操作结果，不要重发。需要重新开放时退出，再按上一段正常启用。这是本次启动的限制，不是全局开关或只读模式。

**工具已结束但会话中断**：本机项目文件操作、前台命令在记录结果前被中止时，若原宿主已确认成功或失败，续问或继续队列会在原窗口逐项显示项目、工具、操作 ID 和终态。请核对项目变更，即使失败也可能已写入部分内容。默认保持暂停；确认不会重复执行、补写工具结果或把原输出发给模型。插件、MCP、后台受理票据与未知结果不能按此方式解锁。

**后台命令停止但结果不明**：可以切换到同库已有分支。原分支保留未核实状态，不会重跑命令，也不能新建分叉。

**恢复时看到待核实操作**：本机按需项目重开失败后，若能读到尚未提交结果的工具操作，原窗口会显示总数和最多 8 个短编号。先保留原会话和收据，对照历史查看项目变更或原服务记录，不要重复发送。短编号只供比对，不能用来授权或解除暂停。没有清单也不代表上次操作未执行。

**查看恢复诊断**：退出受管测试版后，在本机主进程日志中查找 `Durable control summary`。这条记录只汇总本次绑定后的控制端事件。`recoveryBlocked` 是恢复挂接被拒的次数，`occupied` 表示同库已有绑定，`capacity` 表示活动名额已满；先处理原窗口或释放空闲会话，不要删除锁文件。`pausedResumes` 和 `maxQueuedOnResume` 分别是暂停状态重开次数和重开时待发数量峰值。`receipt_pending` 按查询次数统计，不能与确认次数相减来推断待办数。主进程被强制终止时可能没有汇总；缺少日志不是执行成功或未执行的证据。

**目录存量**：`inventory` 只统计最近一次受管目录的 `durableRoots` 和 `durableBranches`，不累加刷新次数。未列过目录时无此字段，列表不完整时为 `null`，都不表示零。`created` / `resumed` 统计受管会话的创建和重开；不再提供旧内核或历史导入计数。

**项目历史暂时只读**：本机普通、文件和逐轮工具项目如果有受管会话被其他写者占用或无法核实，仍可查看其他已核实的历史。此时不要重复新建、续写、改名或删除。等原写者正常关闭后刷新列表；若仍未恢复，保留原目录和收据。`directoryBusy`、`directoryInvalid`、`directoryCapacity` 分别记录扫描遇到占用或正在交接、无法核实以及容量不足的次数，不是受影响会话数。明确的身份冲突仍会阻断整个列表。

本机普通项目、项目文件工具和逐轮插件或 MCP 工具均可使用编程或工作模式，不再限制累计新建 32 条历史；同时活动仍限 32 个，关闭会话后可新建。切换默认模式不改变已创建的会话，也不会新增文件或命令权限。单独预选的本机 MCP、自动化等专项仍使用工作模式和固定清单。上述三种本机项目若同一服务配置了其他兼容模型，可确认窗口所列模型（默认模型及至多 32 个备选），或选择「仅默认模型」。同时列出两类备选时，可选「默认模型和非推理备选」沿用原多模型范围。排队消息保留提交时选择，重开后须显式继续队列。撤回修改时，原模型和推理档位随草稿恢复，不会修改新会话偏好。等待撤回期间手动改选的，以新选择为准。多模型与原单模型会话须分别按原范围打开。

模型确认时默认勾选「允许本次启动自动压缩长对话」。接近上下文上限时会请求当前模型摘要历史；超窗后成功压缩还可能重新请求回答，可能额外计费。桌面设置中的开关、阈值和保留量在下一轮生效。取消勾选只影响本次启动，不妨碍手动压缩和重开旧会话。

选择「仅使用模式指令」保留原范围。选择「启用项目上下文」后，模型还会收到产品规则、日期、绝对项目路径和本次启动时项目根的 `AGENTS.md`（如有，最多 32 KiB；全部启动材料仍需放入 64 KiB 私有信封）。如需更新指令，退出后重新选择。不要在指令中放置秘密。选插件时，声明需要对话的工具会单独提示共享当前分支的消息和工具结果文本；拒绝不调用。

启用项目上下文后可从会话的目标入口启动、暂停、恢复或清除。目标和进度会发给模型；每轮最多自动续跑 16 次，可能产生额外费用。恢复不会自动重放已中断的目标；同一会话重开须保持原授权范围。工具操作仍按原权限逐次确认。

在启用项目上下文后新建会话，可以在原问答面板中回答模型的问题。已有配对权限的设备也可查看问题，只有能继续该会话的设备才能回答。任一端完成后其他端的面板会收起；停止本轮后迟到的回答无效。回答问题不代表批准计划或文件操作。

可使用原计划模式开关。若目标正在运行，先暂停目标。规划时可以逐次批准读取文件，不能写入、运行命令或派发审阅。面板可退回修改或编辑后批准；批准计划不等于批准文件写入。关闭面板或停止请求保持只读，重开仍保留已提交的计划状态。插件和 MCP 需在退出后的新一轮重新领取。旧会话不升级。

如需独立子代理，在启用项目上下文时另勾选「允许逐项申请后台审阅、分析或规划」，默认不勾选。每次核对角色（`reviewer`、`analyst` 或 `planner`）、模型、服务、输出上限、摘要与任务正文。一次只运行一项，不获得父历史或工具，只请求一次。停止父轮不会取消子任务；可单独停止，关闭会话时取消。完成只更新列表。在原分支的「子代理」面板点击「查看任务结果」可直接阅读正文，不请求模型或写入父会话。通过父模型的 `result` 查询会把正文送回父模型。重开须选择相同范围，不补发。

对原支全部可见且均已成功的子任务，可用同一模型追加问题。每次单独确认要重发的完整问答和新问题，最多携带 4 轮、24 KiB 的前文。超限、换模型、未核实、旧版审阅或隐藏轮次都不允许追加。后续失败或中止仍可查看最近一次成功结果。

新建的按需本机项目会话可编辑早先提问、切回旧版本、逻辑删除及替换最后一次提问。须先结束当前轮次、处理待发消息和未决操作。旧会话不会升级；逻辑删除不擦除原日志或已生成的摘要。

本机文本、文件、逐轮插件或 MCP 项目可从原会话任一版本的用户提问创建一层独立分支，沿用原工作或编程模式。启用项目上下文时，分支保留所选回合的待办和计划限制，活动目标暂停，需手动恢复。父子会话共用一个库，切换前须暂停当前目标、结束当前轮次、处理审批和待发消息。分支保留已提交的工具结果，但不继承批准；编辑前需在分支重新读取文件，每次调用单独确认。子支不能继续分叉。已单独授权 Windows 命令的项目也可分叉，前台与另选的后台命令仍逐次审批。后台任务运行中不能切换到同库的另一支；等命令结束，或按需手动停止。结果未确认时不能分叉，清空面板、编辑历史或重开都不能解除限制。子支不接管后台任务或其输出。启用后台审阅时，须等原审阅全部结束且结果已核实才能分叉或切换同库会话；编辑到另一版本不会取消任务。新分支可重新申请审阅，每次单独批准，不能接管原任务或查看未取回的正文。已通过 `result` 写入切点前对话的内容仍属于历史。固定 MCP 项目暂不支持独立分叉。不要用旧构建续写新会话。

选择「使用插件或 MCP 工具」后选择一个已受信的来源。按需分配的项目每轮读取桌面的工具加载设置。默认先向模型提供工具名、简述和必填参数名，按插件或 MCP 分组，不额外附加插件 ID 或服务名；工具名和说明本身可能含来源信息。模型通过 `tool_search` 搜索，下一次请求才收到对应参数格式，可能增加请求次数和费用。关闭按需加载后，下一轮发送完整声明。搜索不会授予执行权限，重开和下一轮都要重新加载。MCP 仍可能在领取目录时启动服务或访问网络。首次使用时按下文规则创建操作记录库。每次核对来源和参数后单独批准；取消后若有已确认的取消收据，续问时需再次确认。启用项目上下文后可使用原任务清单和插件行内卡片。审批中的 `md_intro` 是卡片引导语，不作为业务参数交给插件。插件返回的消息卡片与正文共用 16 KiB 收据，只有正文发给模型。仅模式指令的旧范围仍限短文本。异步产物暂不支持。未确定结果不能重发。

同时选择「插件工具」和「启用项目上下文」后，可单独勾选「本次启动允许插件动态指令」，默认关闭。插件提示词提供器每轮首次请求前只获得项目和模型信息、轮次和消息数量。要求正文或系统提示的提供器不会运行。插件只能调整自己的本轮指令和已授权工具，工具返回的变更在成功提交后才生效，不带入下一轮。设计插件创建画布成功后，同轮即可使用画布工具，每次操作仍需确认。重开须选择相同范围。

启用动态指令后，内置设计插件保存版本另行按轮确认。批准后只发送提示首行的预览片段，开始时保存已有改动，正常结束时保存本轮改动；拒绝不影响对话。换页或撤权后不再提交结束版本。选择随包的静态 Skill 同样先确认当轮材料，不因来自系统插件自动授予工具权限。

**仅在已授权、可回滚的 Windows 隔离设备**上使用「使用项目文件工具」中的「另行授权沙盒命令」。独立确认后检查 Windows 沙盒，可能涉及管理员初始化与防火墙变更。每次确认实际目录、PowerShell 命令及 1–45 秒超时。命令可修改、删除项目内容，停止不会撤销变更。关闭测试版只清理本组临时数据，不保证回滚系统初始化或文件操作。

默认仅前台，最多 16 KiB 输出返回模型。另勾选后台命令后，每次后台启动仍需批准。模型只收到受理票据，停止回复不停止已受理命令；可在后台任务面板单独停止，关闭会话也会中止。完成不唤醒模型，最多 16 KiB 输出仅本次打开时可在原支手动查看。清除或关闭后不恢复正文。重开按最近 32 份受理记录核对状态；“结果未确认”不表示未执行，请先检查项目变更。

在普通本机项目中，粘贴的图片沿用本机缓存，撤回和重开编辑保留原路径。模型和获准接收正文的插件只收到图片文件名引用，看不到图片内容。缓存过期后不会按历史引用重新生成图片。浏览器截图、远程设备上传和任意磁盘路径不属于这项支持。

在同一确认窗口选「使用项目文件工具」可单独开通项目文本读取和新建，此时不启用 MCP。仅首次在此项目启用受管工具时勾选创建操作记录库。可添加项目内文件引用；每次读取正文或新建文件均需确认。选择「也允许编辑」才能在本次打开并完整读取 UTF-8 文件后，批准唯一匹配的原文替换。外部修改后必须重读。重开时请选择原权限和模型范围。文件读取输出最多 16 KiB，新建或编辑参数的完整 JSON 限 4096 个字符。不能任意覆盖、读取隐藏或敏感路径、执行命令或把附件当作授权。未确认的写入不要重新执行。

在本机普通、文件或逐轮工具项目窗口空闲时，可从输入框的 Skill 目录选择一项静态技能并发送。仅支持本项目技能目录、测试版已登记安装项或启用的内置项，不支持插件来源、通用目录、链接、重名冲突或含 Hook 的文档。每轮另行核对技能文件、模型与服务地址，确认后才将指令和路径发送给模型；取消不影响普通文本授权。直接输入普通文本不授予材料访问权，选择 Skill 也不批准任何工具调用。不可与单独预选的 MCP、远程、批量、知识加工或自动化模式合用。

如需 MCP，先在该项目的 MCP 设置中启用可信的本机 Streamable HTTP 服务（`http://127.0.0.1:端口/路径`，无认证、请求头、重定向或托管程序）。启动确认时勾选选择本机工具，先选服务，再选一项工具。只有首次为这个项目开通受管工具才勾选创建操作记录库；重开须选择原服务和工具，**不要再次创建记录库**。普通文本和带工具会话是不同绑定。工具使用简单的标量参数，参数 JSON 不超过 4096 字节，结果为不超过 16 KiB 的文本。

每次调用均在原审批抽屉核对服务和实际参数，既有自动批准列表不生效。等待审批时停止，续问或继续队列会先要求确认原取消回执。已派发后中止连接不代表外部工作停止；结果不明会阻止继续，须先核实外部效果，不要重复提交。

#### 从项目窗口查询 SSH 或 WSL 目录

先在共存版登记 SSH 主机或 WSL 发行版及其项目（不选文件系统根目录），按上文配置默认模型。完全退出后单独运行 `pi-square.exe --pi-square-managed-remote`，从已登记的项目中选一个，核对主机目标、目录与模型服务。仅首次使用受管工具时勾选创建操作记录库。不要与其他受管入口叠加。

从原项目窗口用工作模式询问「列出项目顶层的文件和文件夹」。受管会话显示「目录只读」，每次批准后最多给模型 64 个非隐藏顶层文件和目录的名称与类型。没有文件正文、写入、任意命令或路径参数。远端不受本机沙盒保护，连接仍使用原有认证，SSH 可能准备原辅助程序。历史和操作记录保存在本机。

未取得清单时不会自动重发。恢复连接后可重新询问；如已退出，重新选择同一绑定，不勾选创建记录库，从原侧栏打开会话。主机配置或绑定发生变化时需重新启动确认。未决操作须先核实，不要删除记录库。退出后不带参数启动恢复普通入口，原 JSONL 不转换。

#### 从项目窗口查询内容画布

在独立测试版安装并启用你信任的 `content-creation` 插件，保留原工具注册、执行和项目访问权限，不用开发热更新链接。完全退出后运行 `pi-square.exe --pi-square-managed-content`，选择已登记的本机项目，确认模型、安装位置和插件版本。仅在项目尚未开通过受管工具时勾选创建操作记录库；重开或已有受管工具记录库时不要勾选。此入口与批量任务、自动化和本机 MCP 分开。

待插件激活后，在工作模式的沙盒会话中询问「请查询当前内容画布的节点数和就绪情况」。每次查询都要在原审批抽屉确认。加载旧版项目时原插件可能迁移画布文件。只把修订、数量和就绪状态送给模型，不开放编辑、生成或切换目录。配置变化或未决操作阻止继续时，先核对原安装和操作记录，不要删除记录库。退出后不带参数启动可恢复普通入口。

#### 从批量任务页面运行受管项目

先在测试版新建批量项目并保留为未运行状态。选沙盒、使用上文默认模型，关闭 Skill 和外发通知。支持 1–32 项任务、并发 1–4、任务提示最多 2048 个字符。各来源必须是项目之外的本机目录；只列顶层非隐藏的 Markdown 和纯文本文件，按文件名排序，每项最多 8 份。产物栏可留空或按顺序填写最多 8 个明确的顶层 `.md`、`.txt` 文件名，不填通配符。

完全退出后运行 `pi-square.exe --pi-square-managed-batch`，选择已登记的**批量项目根目录**，不是某项来源。核对任务配置、模型地址和来源清单后，从原批量页面启动。每项读取和新建都须单独批准；只新建，不覆盖。调用真实模型可能收费。本次只接管所选批次，不同时启用 MCP 或自动化，也不会把其他批次交给普通运行时。

停止会撤下排队项，已启动的任务保留原会话和已有产物。待原进程交锁后，点击任务记录只读回看；继续执行从批量页面发起。原路径、来源清单、工作目录或模型不匹配时不要重置或删除目录，恢复原配置并重新启动确认。不得接管旧 JSONL 批次。

#### 从自动化页面运行受管任务

完全退出后用 `pi-square.exe --pi-square-managed-automation` 启动，选择上述本机项目。此入口不同时启用 MCP。打开原自动化页面，新建或选择该项目的文本任务，使用相同模型、关闭推理和外发通知。可每次新建或沿用受管会话；新建占用项目的 32 个名额之一。任务名最多 128 个字符，正文最多 2048 个字符。间隔任务按整分钟保存，范围为 1 分钟到 7 天。

点「立即运行」，在原生确认框核对项目、模型、服务、会话、计划和正文。默认只批准这一次。仅当任务已启用、另行勾选按计划执行且本次成功，才会在本次启动期间自动触发。旧任务的启用状态本身不代表授权。改动配置、重启或修改模型设置后须重新确认。不会代发 Webhook 或 Claw 消息，也不会把拒绝的任务交给原运行时。真实模型调用可能收费。

#### 从知识库回看受管加工记录

先在测试版启用知识库，将加工模型设为与项目相同的默认模型，关闭推理。只想手动试用时，把自动加工设为「永不」。完全退出后运行 `pi-square.exe --pi-square-managed-project --pi-square-managed-knowledge`。核对项目后还要单独确认知识库根、加工模型和端点。该授权包括设置中启用的自动轮询，调用真实模型可能收费。普通项目授权本身不包含知识加工。

用知识库的「立即整理」或「重试」加工本机 Markdown、纯文本，然后进入「加工记录」。只展示已核实且释放写者的受管记录，只读，不能继续、改名或删除。重新启动需再次确认相同绑定。没有只读索引的早期实验轮次、正在写入或无法核实的记录不会显示。不要删除目录中的数据库、收据或索引。

不带知识专项参数启动时不会授予知识加工权限。保留受管存储与所有相邻文件；需再次确认原项目、模型及兼容版本才可续用。不会列出或转交旧 JSONL。

## extraResources 过滤

`prepare-pack.js` 对 extraResources 做了发布包过滤：

- `coding-agent`: 排除 `**/*.map`
- `build`: 按目标平台只复制运行时会查找的图标文件，桌宠资源 `pet/**/*` 保留。
- `sandbox`: 按目标平台只复制对应沙箱运行时，Windows 包不带 Linux `bwrap`，Linux 包不带 Windows sandbox host。

原因：

- `coding-agent` 的 sourcemap 对最终用户运行不是必需资源。
- `resources/build` 会被主进程用于窗口/托盘图标，但 macOS `.icns`、Windows `.ico`、Linux `.png` 互不通用。
- Windows sandbox host 与 Linux bubblewrap 互不通用，单平台包只需要本平台沙箱后端。

影响：

- 发布包不携带这些调试辅助文件。
- 源包与构建缓存不被删除；过滤只发生在 electron-builder 复制 extraResources 时。
- 如果需要调试符号或 sourcemap，应使用未过滤的本地构建目录或专门调试包，不应把它们默认放进用户安装包。

## 不裁剪的运行时能力

以下文件看起来可以节省体积，但默认发布包不裁剪：

- `coding-agent` 的 `.d.ts`

原因：

- `coding-agent` 的 `.d.ts` 是类型声明，不是源 `.ts`；当前仅排除 sourcemap。若要进一步删 README/CHANGELOG 或 `.d.ts`，需确认 CLI 帮助、更新提示、扩展开发体验不依赖这些文件。

Node.js / Python 已不随包分发；用户为 pi-square 安装的私有版本使用上游完整归档（含 npm、`ensurepip`、`venv`），
不在安装后裁剪，详见 [`docs/managed-runtimes.md`](../../../docs/managed-runtimes.md)。

## 变更原则

- 体积优化优先修改构建输入、复制规则和打包 filter。
- 不通过删除模型、删除依赖源文件或修改 `node_modules` 来获得体积收益。
- 对依赖内部文件名有假设时，必须有构建期断言或失败路径。
- 修改影响发布包内容的脚本后，至少运行：

```bash
pnpm run check
cd apps/desktop && pnpm exec tsc --noEmit
```

针对具体构建路径还应运行对应的定向构建命令，例如：

```bash
pnpm -C apps/desktop run build:ocr-runner
pnpm -C apps/desktop run build:main
```

## 构建环境前置检查

所有 `dist:*` / `pack:*` 命令都会先执行 `pnpm run validate:pack-env`，而且检查发生在清理旧产物、准备原生依赖和编译之前。`prepare-pack.js` 还会复用同一校验器做第二道防线。检查覆盖：

- 不再接受 `PI_SQUARE_SERVER_URL` / `PI_SQUARE_SITE_URL`：pi-square 服务端已下线（ADR-0156），配置这些变量会直接报错；
- 两种版本均注册内置 pi-square 官方 GitHub Marketplace；发行方可通过环境变量替换仓库与 ref，配置必须通过 GitHub URL 校验；
- Windows、macOS、Linux 目标标签、语音开关、生产插件租户；
- 不再接受 `PI_SQUARE_POSTHOG_*` / `PI_SQUARE_SENTRY_*`：这两项接入已移除，残留配置会直接报错；
- macOS 签名、公证与强制验签变量组合。

开源版在三种宿主系统上统一执行：

```bash
pnpm run dist:opensource
# 仅生成 unpacked 目录
pnpm run dist:opensource --target dir
```

该入口读取 `.env.opensource`，不注入任何应用更新源。默认市场为 `pi-square-lab/pi-square-marketplace` 的 `gh-pages`；使用独立 GitHub 来源无需启用应用更新。

需要只生成某一种 Linux 格式时，在 `apps/desktop` 使用独立的 `package:*` 入口；不带格式的入口一次生成正式发布使用的 AppImage、DEB 和 RPM：

```bash
pnpm run package:linux
pnpm run package:linux:appimage
pnpm run package:linux:deb
pnpm run package:linux:rpm
pnpm run package:linux:tar.gz
```

每个入口都有对应的 `:test` 变体，例如 `pnpm run package:linux:deb:test`。原有 `dist:linux:*` 命令保留为兼容别名。单格式构建只会在 `latest-linux.yml` 中登记该次生成的目标；正式发布仍必须使用 `package:linux`，由发布门禁要求 AppImage、DEB 和 RPM 同时存在。

Windows 同样提供单独打包入口；不带格式的入口会一次生成自定义 Inno 安装器、MSI 和 ZIP，`portable` 保留为按需构建格式：

```bash
pnpm run package:win
pnpm run package:win:inno
pnpm run package:win:msi
pnpm run package:win:zip
pnpm run package:win:portable
```

Windows ARM64 用 `pnpm run package:win:arm64`，同样一次生成 Inno、MSI 和 ZIP，产物名带 `win-arm64`。它必须在 ARM64 Windows 主机上原生构建：node-pty 等原生依赖只按主机架构安装，跨架构构建会悄悄缺包。ARM64 包不带语音输入（`sherpa-onnx` 只有 x64 版），Windows 沙箱目前只发布了 x64 二进制，在 ARM64 上靠系统的 x64 仿真运行。

这些入口也都有 `:test` 变体，原有 `dist:win:*` 是兼容别名。`latest.yml` 始终只引用支持现有版本目录切换和差分更新的 Inno 安装器；MSI 与 ZIP 是同版本的补充分发制品，不会改写自动更新清单。

正式发布 workflow 会先运行根 `check`、质量脚本测试和 Desktop packaging 测试，全部通过后才启动五个构建任务：Windows 与 macOS 各两个架构、Linux 一个。Windows 每个架构在同一次构建中生成 Inno、MSI 和 ZIP，`latest.yml` 改名为 `latest-win-<arch>.yml` 上传，发布前由 `merge-windows-update-metadata.mjs` 合并回单一 `latest.yml`（x64 在前，旧客户端读顶层 `path` 仍拿到 x64 安装包）；Linux x64 在同一次 electron-builder 调用中生成 AppImage、DEB 和 RPM，避免多个目标分别覆盖更新清单。每个平台构建后都会启动真实 packaged 应用并运行启动与 updater E2E，再校验 updater metadata、hash、blockmap 和可安装内容；MSI/ZIP 会在 Windows 上解包检查版本目录，DEB/RPM 还会分别在 Ubuntu/Fedora 容器中完成真实安装。真正发布到 R2 或 GitHub 后，再由 `verify-update-feed.mjs` 通过公开 URL 检查三平台 metadata 与其引用的安装包是否可读。

## Desktop 自动更新发布

> **历史设计，不适用于当前 pi-square。** Desktop 只支持未签名 QA 构建，自动更新和发布未授权。下方地址仅为不可用的历史示例，不得执行旧发布步骤或读取旧凭据。插件独立更新见[市场协议](../../../docs/open-marketplace.md)。

客户端统一使用 `electron-updater`，更新源由打包时的环境变量决定，与目标操作系统无关：

- `PI_SQUARE_UPDATE_PROVIDER=generic`：R2、自建对象存储或任意静态 HTTP/CDN。
- `PI_SQUARE_UPDATE_PROVIDER=github`：公开 GitHub Releases。
- 未设置 `PI_SQUARE_UPDATE_PROVIDER`：默认使用 stable 更新源 `https://releases.example.invalid/desktop/stable`。
- `PI_SQUARE_UPDATE_PROVIDER=none`：不受支持，打包时直接失败；所有可打包产物都必须有更新源配置。

发布 workflow 的最后一步会执行 `node scripts/verify-update-feed.mjs`：它读取三平台 metadata，确认版本与本次发布版本一致，并对每个引用的安装包执行公开可读性检查。CDN 不支持 HEAD 时会回退到 Range GET。只有不发布的手动构建跳过公开 feed 检查；手动 `test` / `stable` 发布与 tag 发布一样会在上传后执行该检查。

正式环境默认读取：

```text
https://releases.example.invalid/desktop/stable
```

### 使用 test 通道验证真实升级

完整的安装、重启和版本切换验证应使用独立的 `test` 通道，不要覆盖 stable。通过 `desktop-release` 的
`workflow_dispatch` 选择 `release_target=r2`、`channel=test`，并为升级候选填写递增的 `build_version`
（例如当前 test 为 `0.5.46` 时填写 `0.5.47`）。配置会自动切换到 `PI_SQUARE_R2_PREFIX_TEST` /
`PI_SQUARE_UPDATE_URL_TEST`，并使用 `desktop-test` Environment；`build_version` 在 stable/default 通道会被拒绝。

建议先发布一个 test 基线版本，再发布更高的 test 候选版本。随后运行仓库的 `desktop-upgrade-e2e` Action，填写
`baseline_version` 和 `candidate_version`；Action 会在 Windows、macOS、Linux runner 上下载并安装基线包，启动真实
应用，执行 `check -> download -> install -> quit -> restart`，最后从重启后的应用进程读取版本并校验候选版本。test
通道可以保留多个版本供回归，验证完成后只需清理 test prefix，不会影响 stable 客户端。

electron-builder 会随各平台产物生成更新清单：

- Windows x64：`latest.yml`、Inno Setup 安装包与 blockmap，以及供手动分发的 MSI、ZIP。应用自动更新只使用 Inno 静默安装到新版本目录，重启时由稳定启动器切换版本；MSI/ZIP 不进入 updater metadata。
- macOS：`latest-mac.yml`、ZIP/DMG 与 blockmap。签名并公证后由 Squirrel.Mac 原位替换应用；客户端会等到原生 `update-downloaded` 事件后才显示“可重启”，不会把“ZIP 下载完成”误当成“更新已可安装”。
- Linux x64：`latest-linux.yml`、AppImage、DEB、RPM 与 AppImage blockmap。客户端根据当前安装包写入的 `package-type` 选择同格式更新；arm64 暂未进入发布矩阵。

### 发布到 R2

在 `apps/desktop` 下先完成对应平台的 `dist:*`，再从 CI 或发布机上传 `release/` 中的更新文件：

```bash
pnpm run publish:updates:r2
```

发布前会按当前目录中的平台清单执行门禁：Windows 在 Windows 上校验 Inno 版本，并分别解包 MSI/ZIP 检查启动器、`current.json` 与版本目录；macOS 校验 `latest-mac.yml`、ZIP、大小、SHA-512 和 blockmap；Linux 普通校验命令兼容只生成 AppImage 的开发/PR 构建，正式发布命令还要求清单同时引用 AppImage、DEB 和 RPM，并检查两个原生包的名称、版本、架构、可执行文件、desktop entry、图标与 `package-type`。在 macOS 正式签名构建中还应设置 `PI_SQUARE_REQUIRE_MAC_SIGNATURE=1`，此时会解压 ZIP 并执行 `codesign`、`spctl` 与 `stapler` 校验。也可以单独执行：

```bash
pnpm run verify:updates:windows
pnpm run verify:packages:windows
pnpm run verify:updates:mac
pnpm run verify:updates:linux
pnpm run verify:updates:linux:release
```

当前 DEB/RPM 是通过 HTTPS Release 或 R2 直接分发的未签名单包，不是 APT/DNF 仓库；构建和发布不需要 GPG 私钥。RPM 手动安装时需要 `dnf --nogpgcheck`。若未来提供软件源，再为 APT Release 元数据和 RPM/仓库元数据引入独立签名与密钥轮换流程。

Windows 的运行时安装与 MSI/ZIP 解包校验只能在 Windows 执行；R2 汇总发布任务运行在 Linux 时会跳过这些系统相关检查，依赖 Windows 构建 Job 已通过自己的门禁。Windows 代码签名不是生成 MSI/ZIP 的前置条件；配置 electron-builder 支持的签名凭据时，应用二进制与 MSI 会使用该签名，ZIP 包含同一批二进制。未配置时仍可构建，但 Windows 可能显示未知发布者警告；自定义 Inno 安装器若要消除该警告，还需要单独接入安装器签名。

上传脚本要求通过 CI Secret 注入：

```text
PI_SQUARE_R2_ACCOUNT_ID
PI_SQUARE_R2_ACCESS_KEY_ID
PI_SQUARE_R2_SECRET_ACCESS_KEY
PI_SQUARE_R2_BUCKET
PI_SQUARE_R2_PREFIX=desktop/stable
PI_SQUARE_UPDATE_URL=https://releases.example.invalid/desktop/stable
```

脚本解析 `latest*.yml`，发布清单引用的版本化安装包、对应 blockmap，以及与清单版本精确匹配的 Windows MSI/ZIP 补充制品；大文件使用 16 MiB S3 multipart 分片。上传前会读取公开通道的现有清单，拒绝用更低版本覆盖；安装包经公开域名验证可读后才覆盖 `latest*.yml`，避免客户端读到尚未完整发布的版本。R2 自定义域名应对安装包启用长期缓存；`latest*.yml` 保持短缓存，不要被 Cache Everything 规则强制长缓存。

### 发布到 GitHub Releases

开源构建使用专用入口。仓库工作流默认将 GitHub Releases 与开源版配对；官方仓库设置 `PI_SQUARE_RELEASE_TARGET=r2` 后切到商业版与 R2：

```bash
pnpm run dist:opensource
```

Windows 的 Inno Setup 安装包是自定义产物，应由仓库的 release workflow（或 `gh release upload`）连同 `latest.yml`、blockmap、MSI 和 ZIP 上传。各操作系统仍应在对应系统的 CI runner 上构建；它们可以共同上传到同一个 GitHub Release。

工作流的 `workflow_dispatch` 默认只执行三平台构建、校验并保留临时 Artifact；选择 `channel=test` 会发布到隔离的 `desktop-test` R2，选择 `channel=stable` 会在 `desktop-production` Environment 审批后进入与匹配 tag 相同的 R2/GitHub 发布 Job。生产 tag 仍必须是 `v<package-version>`；其它 `v*` tag 经轻量 scope Job 判定后跳过打包。所有会发布的构建都要求 macOS 签名与公证。GitHub Release 已经公开后不允许 CI 用 `--clobber` 修改，只能恢复尚未公开的 draft。

打包时会从本包 `CHANGELOG.md` 提取与当前版本完全匹配的 `## [version]` 区段作为更新说明。正式发布必须先完成 Changelog 定版；找不到版本区段的本地 QA 构建只告警并省略更新说明。
