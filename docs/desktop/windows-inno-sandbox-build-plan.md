# Windows x64 Inno EXE 构建与独立命令沙盒接入技术方案

| 项目 | 内容 |
| --- | --- |
| 文档状态 | 待评审，2026-12-30。本文描述拟议实现，不是验收报告或发布授权 |
| 适用范围 | pi-square Desktop，Windows x64，Inno Setup，G0 未签名 QA |
| 客户端基线 | 独立验收分支 `test/windows-lifecycle`，`6fd053d5`；主仓 `dev` 为 `1b7dfecb` |
| 沙盒基线 | [pi-square-lab/pi-square-sandbox](https://github.com/pi-square-lab/pi-square-sandbox) 的 `main`，[`d5a8dca`](https://github.com/pi-square-lab/pi-square-sandbox/commit/d5a8dca376170a0d328257a2dc59b88ec16b4c52) |
| 关联依据 | [Windows 专项实测记录](../agent/durable-runtime/15-windows-lifecycle.md) · [V6/V8 验收矩阵](../agent/durable-runtime/08-verification-rollout.md#本轮工程核验) · [Windows 候选信任边界](../adr/windows-candidate-layout.md) |

## 1. 设计结论与范围

首个交付目标是**在独立 Windows x64 构建环境中，用已提交源码构建的沙盒三件套，生成一个可追溯的、未签名的 Inno EXE**。采用现有 Electron 版本目录、Go 启动器和安装外壳，不引入第二套安装器。沙盒仓负责原生程序，客户端仓负责核验和集成。先以本地 ZIP 打通构建，GitHub Actions 并行建设，不把远端发布作为首次构建的前置条件。

本方案区分三个结论：

| 结论 | 必要证据 | 不能据此推断 |
| --- | --- | --- |
| EXE 构建通过 | 真实 ISCC 编译、外壳封装及制品校验成功 | 已安装、可覆盖升级、可正式分发 |
| 安装生命周期通过 | 可还原客体中的真实安装、启动、卸载、重装记录；升级和回滚须另有实测 | 代码签名有效或允许发布 |
| 发行准入 | 独立签发与信任核准、完整安全与数据门禁、明确发布授权 | 不由本方案自动授予 |

**本期不做**：ARM64 适配、MSI 替代验收、正式签名、创建 Tag 或 Release、上线更新源、在开发宿主机安装客户端或初始化完整沙盒。版本升级及失败回滚仅规定设计约束和验收条件，实施前另行评审 ADR。所有阶段维持 G0。

## 2. 现状与缺口

下表是 `6fd053d5` 的历史基线。后续构建证据见[专项记录](../agent/durable-runtime/15-windows-lifecycle.md)，当前安装行为见第 7.1 节，实际构建入口与环境要求见[构建说明](release-ci.md)。

| 环节 | 已核实事实 | 对实施的影响 |
| --- | --- | --- |
| 沙盒生产 | [本地 QA 脚本](https://github.com/pi-square-lab/pi-square-sandbox/blob/d5a8dca376170a0d328257a2dc59b88ec16b4c52/scripts/qa.ps1)已支持锁定依赖、非提权测试、Release 程序和 ZIP。此前 100 项定向库测试、6 项 Release 测试通过；旧 ZIP 的 `commit` 为 `null` | 从干净的已提交源码重新构建。即使源码树相同，也不追改旧清单或沿用旧包摘要 |
| 客户端 CI | [沙盒准备 Action](../../.github/actions/prepare-windows-sandbox/action.yml)仍按 Release URL 下载，固定提交 `95b23440…` 和归档摘要 `2de403b9…` 来自分离前基线；沙盒独立仓尚无对应工作流和 Release | 仅修改仓库地址或提交号不能打通下载。当前 QA 路线不依赖该 Release，也不删除其验证要求 |
| 客户端暂存 | [prepare-pack.js](../../apps/desktop/scripts/prepare-pack.js)读取固定输入目录；[暂存模块](../../apps/desktop/scripts/windows-sandbox-packaging.mjs)检查非空、普通文件、链接和空目标，不核实归档来源 | 本地和 CI 需在复制前执行同一组来源、架构和摘要校验，不能把目录存在视为准入 |
| 构建环境 | 当前 Desktop 版本 `0.1.14`。干净的 `test` / `win32-x64` 配置校验通过；独立工作树中未发现已展开的 Electron 运行时和已暂存的沙盒。现有定位函数未找到 Inno Setup 6 编译器 | 构建前先准备工具和输入，避免强制重建依赖后才发现缺件。没有本地 Electron 展开目录不等于无法下载或构建 |
| 安装与更新 | [Inno 脚本](../../apps/desktop/build/installer.iss)支持初装及经核验的同用户原址交互覆盖；[Go 外壳](../../apps/desktop/native/windows-installer/main.go)不接受指定目录和升级参数；[更新模式](../../apps/desktop/src/main/updater-build-config.ts)未开启应用内更新 | 仅限[本地交互安装](../adr/windows-inno-upgrade.md)，正式升级另行验收 |
| 校验与发行 | [旧 Inno 更新验证器](../../apps/desktop/scripts/verify-inno-update.mjs)先拒绝更新发布，后续参数也与当前外壳不兼容。[现有打包 CI](../../.github/workflows/desktop-packaged.yml)主要检查解包应用，[发行 CI](../../.github/workflows/desktop-release.yml)包含发布权限 | 新增不执行安装的 QA 制品检查；真实安装单独取证。两类检查均不借用发行权限 |

[Windows 自动更新文档](./windows-auto-update.md)已标明为历史设计。[发布 CI 说明](./release-ci.md)中关于沙盒分支、Tag 和 Release 的描述与上述基线不符，不能作为当前操作步骤。实施时同步修订相关段落。

## 3. 架构与职责

```text
pi-square-sandbox                         pi-square
固定源码提交 + Cargo.lock                  已审核的构建输入记录
          │                                          │
          ▼                                          ▼
本地 QA / 手动 Actions ── ZIP + 清单 ──► 校验来源、摘要、架构和文件集合
          │                                          │
          └── 测试证据                               ▼
                                       本轮专用、已验证的暂存目录
                                                     │
                                                     ▼
                                       Electron 版本树 + Go 启动器
                                                     │
                                                     ▼
                                       ISCC 编译 → Go 外壳封装
                                                     │
                                                     ▼
                                       QA EXE + 摘要 + 构建记录
                                                     │
                                      另行授权的可还原 Windows 客体
```

- **沙盒仓**维护 Rust 源码、原生测试、工具链、构建清单和许可证。不得依赖客户端工作树，不能使用客户端签发权限。
- **客户端仓**选择获准输入、校验沙盒、构建 Desktop、封装 Inno 并记录最终制品。不得从相邻源码目录隐式取件，不通过子模块或浮动分支编译沙盒。
- **安装验收环境**负责观察 Windows Installer 之外的系统状态，包括 Inno 卸载项、用户注册表、协议、快捷方式、应用进程、用户数据和沙盒系统对象。产品内命令沙盒不能替代隔离客体。

保留独立版本的原因是：同一 Desktop 版本可能需要重新核准沙盒，而沙盒更新也不应自动触发客户端发布。两者的对应关系由构建记录描述，不以版本号相等推断兼容性。

## 4. 跨仓制品合同

### 4.1 输入来源

| 来源 | 适用场景 | 必须固定的标识 | 失败行为 |
| --- | --- | --- | --- |
| 本地 QA ZIP | 首次构建、离线复测 | 本地只读路径、独立核准的归档摘要、源码提交、目标架构 | 不自动联网或改用上次暂存目录 |
| Actions Artifact | 手动跨仓 QA 联测 | 仓库、工作流、成功运行 ID、制品 ID、提交、内层 ZIP 摘要 | 过期、权限不足、来源不符或下载失败即停止；不选最近一次成功记录 |
| 版本化 Release | 后续获准的长期来源 | 固定 Tag、源码提交、资产名称、归档与逐件摘要、独立信任策略 | 无正式核准时禁用，不回落到 QA 包 |

构建记录应分别保存 Actions 传输归档和沙盒 ZIP 的摘要，不能用外层归档摘要代替内层文件校验。跨仓读取权限未经验证前，保留人工下载并核准 ZIP 的路径；不得为此扩大默认工作流令牌权限。

### 4.2 清单与信任边界

以沙盒仓现有 `manifest.json` 为基础。下表为**拟议合同**，新增字段由生产者和消费者同步演进，未知版本直接拒绝。原本地 `-Staged` 模式可保留做开发诊断，但 `commit: null` 不得进入本方案的跨仓构建。

| 字段 | 校验规则 |
| --- | --- |
| `schemaVersion`、`product`、`repository` | 仅接受合同支持的版本，产品为 `pi-square`，仓库为 `pi-square-lab/pi-square-sandbox` |
| `version`、`commit`、`sourceTree` | 沙盒自身版本、完整提交和 Git 树标识；与构建输入记录一致。不能只依据清单自述确认来源 |
| `target`、`rustc` | `x86_64-pc-windows-msvc` 和实际工具链版本；三份 PE 的 Machine 均为 x64 |
| `binaries` | 文件名集合精确等于[客户端三件套清单](../../apps/desktop/scripts/windows-sandbox-binaries.json)；逐项包含正整数字节数和 64 位小写十六进制 SHA-256，不得重复 |
| `gate`、`signed`、`fullSandboxVerified` | 本期仅接受 G0 QA 合同。签名状态单独从系统复核；不允许根据被动声明推导主动验证通过 |
| `capabilities`、`verification` | 分开记录能力声明和实际执行结果。每组测试记录 `passed`、`failed` 或 `not_run`，未运行时附原因。必需项未通过不得生成合格候选 |

**信任来源必须独立于待验归档。** 同包清单可以识别传输损坏，不能批准该包本身。客户端应以受审查的输入记录固定沙盒仓库、提交、目标和预期摘要。既有文件名清单继续作为客户端文件集合的唯一来源。正式验签仍遵循[外部策略](../../apps/desktop/scripts/README.md#windows-更新候选的离线文件预检)，不能把 CI 生成的摘要自动提升为批准值。

### 4.3 客户端接入与失败语义

拟增加 `prepare:sandbox:windows` 作为本地与 CI 的统一入口。测试模式可显式指定 `PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE` 和 `PI_SQUARE_WINDOWS_SANDBOX_ARCHIVE_SHA256`，其余身份从受审查的输入记录取得。**这些是拟新增接口，当前不能直接调用。** 正式模式拒绝本地 QA 覆盖。

1. 先核实构建模式、目标架构、预期来源和归档摘要。未通过前不得执行归档中的任何程序。
2. 在本轮独占目录读取 ZIP，限制条目数和解压总量。拒绝绝对路径、父目录跳转、大小写冲突、重复项、链接与非预期可执行文件。只允许三程序、清单及约定的许可和说明文件。
3. 校验清单、PE 架构、逐文件长度与摘要。仅在确认来源及内容后运行 Host 的 `--capabilities --json`，检查产品、探针类型和八个布尔字段；不得在此步骤运行 Setup。
4. 将验证通过的三份实体文件交给[暂存模块](../../apps/desktop/scripts/windows-sandbox-packaging.mjs)。禁止覆盖已有目录；构建失败只清理本轮拥有的临时目录，保留脱敏错误和阶段标识。
5. 在 Electron 最终版本树中再次核对三份文件的路径和摘要，并确认保留上游许可声明。运行检查时清除 `PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH`，避免[宿主解析器](../../apps/desktop/src/main/sandbox/windows-binary-resolver.ts)优先选中外部程序。

当前两个客户端 CI 工作流均在安装 pnpm 依赖前调用沙盒准备 Action。若统一校验器使用现有 Node 依赖，须将调用移至依赖安装后、Desktop 编译前，并同步修改[工作流合同测试](../../scripts/quality/desktop-release-workflow.test.mjs)。不能让脚本依赖 Runner 上偶然存在的全局包。

## 5. Inno EXE 本地构建

### 5.1 前置检查

| 条件 | 要求 |
| --- | --- |
| 工作区 | 基于独立验收分支创建或复用干净工作树。为每次构建隔离临时根、缓存、用户配置和输出目录；不在长稳主仓执行 `clean` 或强制构建 |
| 工具链 | 以仓库声明为准。当前客户端基线为 Node.js 24.24.0、pnpm 12.29.0、Go 1.25.3、Electron 45.7.0、electron-builder 26.18.1；沙盒基线为 Rust 1.99.1 MSVC |
| Inno Setup | 核实许可与零费用条件，选择支持现有 `RedirectionGuard` 和架构指令的具体 6.x 版本，记录官方来源、版本和摘要。优先用 `PI_SQUARE_INNO_SETUP_COMPILER` 指定可信编译器绝对路径。不得删除保护指令来适配旧编译器 |
| 运行资源 | 确认 Electron、Windows x64 PTY、CLI、Durable、内置插件、语音资源和 Go 辅助程序可按当前配置准备；任何裁剪须另行说明，不把精简包记为完整客户端 |
| 构建权限 | 不加载个人配置、旧签名或发布凭据。检查构建目录中的环境文件，不配置更新源，保留 `publish: null` 与 `--publish=never` |

先执行轻量预检，再进入 [Desktop 构建入口](../../apps/desktop/package.json)。该入口包含 `clean` 和 `prepare:workspace --force` 对应的强制依赖构建，工作树隔离并不能消除 CPU、磁盘和内存争用。若长稳仍在同机运行，重型编译应转移到独立主机或等待可用窗口。

### 5.2 执行顺序

**沙盒仓根目录**：在独立的普通权限 Windows x64 构建环境中，从干净提交执行现有命令，不传 `-Staged`。同一源码树的输出目录存在时，使用新的构建工作区，不覆盖既有证据。

```powershell
cargo fetch --locked --target x86_64-pc-windows-msvc
if ($LASTEXITCODE) { throw '锁定依赖准备失败' }
pwsh -NoProfile -File scripts/qa.ps1
if ($LASTEXITCODE) { throw '沙盒 QA 构建失败' }
```

**客户端独立工作树根目录**：完成第 4 节的制品准备后，执行已有 Inno 测试构建命令。下列命令假定已配置并校验编译器，不负责安装工具。

```powershell
pnpm -C apps/desktop run package:win:inno:test
if ($LASTEXITCODE) { throw 'Windows x64 Inno 构建失败' }
```

[构建调度器](../../apps/desktop/scripts/run-electron-builder.js)将 `inno` 转换为 electron-builder 的 `dir` 目标，再调用 [Inno 构建脚本](../../apps/desktop/scripts/build-inno-installer.mjs)。该路径不依赖 MSI 或 WiX。脚本校验版本与品牌，调用 ISCC 编译内层安装器，再由 [Go 外壳封装模块](../../apps/desktop/scripts/windows-installer-shell.mjs)追加载荷，最终生成单文件 EXE。

### 5.3 输出与验收

| 产物 | 检查项 |
| --- | --- |
| `pi-square-<version>-win-x64.exe` | 外壳 PE 架构、产品名、图标、版本、整体 SHA-256、系统签名状态；按 [Overlay 格式](../../apps/desktop/native/windows-installer/overlay.go)复核真实内层载荷的长度、边界和 SHA-256 |
| `win-unpacked/` | 根启动器、`current.json`、`versions/<version>/pi-square.exe` 与 `resources/app.asar` 完整；沙盒位于该版本的 `resources/sandbox/windows/`，摘要与输入一致；无可启用的 `app-update.yml` |
| `.exe.files.json`、`.exe.blockmap`、`latest.yml` | 保留现有本地输出。文件清单目前记录路径和大小，不等价于整树签名；检查版本、目标文件名、尺寸和摘要一致性，不上传更新元数据 |
| 构建记录（拟新增） | 客户端提交及版本、沙盒提交及归档摘要、逐件摘要、工具链、构建模式、产物摘要、验证项及状态。不得包含令牌、个人路径、用户配置或签名材料 |

仅当真实 ISCC 编译、封装和全部必需检查成功时，记录为“G0 EXE 构建通过”。解包、载荷校验及被动探针均不能计为系统安装次数。

## 6. GitHub Actions 设计

### 6.1 沙盒仓

| 拟议工作流 | 触发与权限 | 主要步骤 | 输出 |
| --- | --- | --- | --- |
| `sandbox-check` | PR、`main` 变更；`contents: read` | 固定工具链，校验锁文件，编译并运行无系统副作用的合同测试 | 检查结果，不分发程序 |
| `sandbox-build` | `workflow_dispatch`；限定受信分支与提交，`contents: read` | 构建三程序，运行允许的原生测试、PE 校验和被动探针，生成清单及摘要 | 短期 QA Artifact；不创建 Tag、Release 或更新源 |
| `sandbox-release` | 本期不启用 | 待独立签发、完整验收、费用与发布权限另行确认 | 不属于 G0 交付 |

现有脚本把普通用户检查、编译、测试和封装串在一起。拟提取共用的构建与封装步骤，保留本地 QA 总入口，避免在 YAML 重写一份清单生成器。Runner 先记录实际权限；若处于提权上下文，只能完成许可范围内的编译和静态检查。非提权测试必须在可验证的普通用户环境中运行，报告绑定同一批程序摘要。未取得该证据时仅保留诊断结果，不输出可供客户端选用的合格 QA 候选。

### 6.2 客户端仓

首次本地 EXE 构建通过后，再增加手动 `desktop-windows-inno-qa`。只接受已核准的 x64 沙盒输入，按第 5 节执行同一入口。仅上传指定 QA EXE、摘要和脱敏报告，不上传完整用户目录、缓存或可用于更新分发的元数据。不得调用发行作业、继承生产环境或申请 `contents: write`。

两仓共用的执行约束：第三方 Action 固定到审核过的提交；检出不保留凭据；不向外部 PR 注入机密；限制并发、运行时间和制品保留期。公开仓的 Artifact 不作为私密存储。启用前核实组织 Actions 策略和费用，不满足零费用条件时保留本地构建路径，不触发远端任务。

## 7. 安装、升级与卸载边界

### 7.1 当前 Inno 行为

AppId 为 `{7DDA081C-0165-4D93-939C-67C8CD7BD17B}`。普通用户全新安装，默认 `%LOCALAPPDATA%\Programs\pi-square`，不提权、不主动关闭应用、不初始化完整沙盒。沿用 Go 外壳与原生 Inno，不需要 WebView2。

- **选择位置**：[向导](../../apps/desktop/build/installer/wizard.iss)支持直接编辑、浏览上级文件夹和恢复默认。浏览时自动补一个 `pi-square`，手动输入须包含该末级名称。选择位置不搬迁数据。静默只用默认位置，不开放 `/DIR`、`/LOADINF` 或升级参数。
- **安装前**：[路径检查](../../apps/desktop/build/installer/install-path.iss)要求本地固定盘、可创建目录，拒绝重定向、受保护的数据目录、同产品 MSI 安装及协议冲突。按版本树、启动器和指针计算空间并另留 64 MiB，完整路径须少于 260 个 UTF-16 码元。初装须独占创建新根，即使已有空目录也不覆盖。
- **手动覆盖与升级**：完全退出应用后运行新版 x64 EXE。向导核验本用户 Inno 登记、旧版本目录、程序版本和协议，锁定原位置；同版本选“覆盖安装”，更高版本选“升级安装”，保留快捷方式与独立用户数据。拒绝降级、静默覆盖、搬迁及不完整登记。旧启动器、指针和程序目录分别保留在同级 `pi-square.backup-N` 的 `pi-square.exe`、`current.json` 和 `app` 中，每次另占一份空间。备份不是可直接启动的副本。安装阶段取消或写入失败后尝试恢复；断电、强杀及提交后异常不承诺自动回退。不要运行备份中的程序或手改指针。
- **协议归属**：Windows [开发版启动](../../apps/desktop/src/main/bootstrap/windows-coexist.ts)不再自动注册 `pi-square://`，Inno 安装版由安装器登记到根启动器。旧开发副本可能已为当前用户登记 Electron，切换安装目录不会解除冲突。先取消安装并核实登记来源；只有确认是自己的开发关联、备份并获得授权后，才能清理该项再重试。不要直接删除整棵协议键，也不要在安装后重新启动仍会抢占协议的旧开发副本。
- **快捷方式**：[桌面和开始菜单](../../apps/desktop/build/installer/shortcuts.iss)分别选择，默认均关闭，静默或 `/NOICONS` 不创建。只有安装成功后才从私有副本独占写入所选用户位置，目标是安装根启动器。同名冲突可取消相应勾选；发布失败单独提示，不覆盖外部项。初启和冷重开不补建；卸载只移除安装登记、路径、文件标识和内容均匹配的链接。
- **完成与异常**：使用 Inno 的真实进度；安装成功可从完成页启动，静默不启动。关键文件缺失或[协议](../../apps/desktop/build/installer/protocol.iss)未提交时不开放启动；若 Inno 已到收尾阶段，显示未完成并请求退出码 `10`，可能仍有已落盘的文件和卸载项，不能宣称已回滚。协议已从基线的整键删除改为验证归属、子键与值后事务式逐级移除；不可确认时保留。安装、启动与卸载仍需在[可还原客体中验收](../agent/durable-runtime/15-windows-lifecycle.md#原生向导客体验收)。

### 7.2 后续正式签名升级设计要求（待评审）

优先评估“稳定启动器 + 并排版本目录 + 可恢复指针切换”。现有启动器拒绝 `pending` 指针，不能直接写入新字段后假设已支持事务。ADR 须明确状态所有权、恢复入口、指针兼容、数据格式兼容、卸载记录及各阶段崩溃后的处理方式。

| 阶段 | 允许的变化 | 失败处理 |
| --- | --- | --- |
| 准入 | 只读确认 A 的归属、安装族、目标 B 的独立签名、有效期、架构与前进版本 | 拒绝执行，A 不变；不算回滚实测 |
| 准备 B | 写入本轮专属新目录，校验目标整树和沙盒；不删除 A | 停止切换，仅回收可证实归属的临时文件 |
| 切换 | 确认 A 的进程和 Durable 写者已退出，持久化恢复依据，再原子切换 | 依据可验证的持久状态恢复；无法确认时停止并保留现场 |
| 健康确认 | 观察实际内层进程版本、窗口、历史读取、收据与单写者 | 仅当旧版数据兼容且写权已释放时回退 A；数据不可逆时进入受控恢复，不盲切指针 |
| 确认完成 | B 成为唯一活动版本，按已批准策略保留或回收旧版本 | 不删除用户数据或重放未决操作，不调用 Tengen 恢复 |

本地 A、B 样品可用现有 `PI_SQUARE_DESKTOP_BUILD_VERSION` 分别生成，记录两次源码提交、版本和制品摘要。不同版本号本身不能证明升级路径已实现。禁止以卸载重装、直接改指针或恢复虚拟机快照代替失败回滚验收。

## 8. 验证计划与判定

### 8.1 工程检查

| 层级 | 正向用例 | 必须拒绝或报告的情形 |
| --- | --- | --- |
| 沙盒生产 | 干净提交构建，三程序真实运行，清单和摘要一致 | 提权环境冒充普通用户、缺件、测试未运行却标记成功、构建期间源码改变 |
| 跨仓接入 | 同一已批准 ZIP 在本地与 CI 得到相同文件集合和逐件摘要 | 错误产品、架构、提交、摘要、路径越界、重复条目、链接、目标被占用、部分写入 |
| Inno 构建 | 真实 ISCC 编译、原生外壳封装及完整资源检查 | 编译器缺失或不兼容、损坏载荷、版本树缺件、意外更新配置、混入旧产品程序 |
| 工作流 | 手动 QA 仅产生白名单 Artifact，失败可定位 | 非受信输入、无读权限、制品过期、签发或 Release 写权限被引入 |

客户端实现时同步更新 [Windows 打包合同](../../scripts/quality/desktop-windows-packaging.test.mjs)、[相关测试映射](../../scripts/quality/test-impact.mjs)和工作流范围检查。按改动运行 `pnpm run check:quick <变更路径>`、`pnpm run test:impact <变更路径>`、`pnpm run test:desktop:packaging`、`pnpm run verify:desktop:contracts`，必要时追加类型检查与 Go 原生测试。测试通过后仍须生成并检查真实 EXE。

### 8.2 真实 Windows 客体验收

正式执行前记录客体快照标识、普通用户身份、安装前状态、源码和制品摘要。完整沙盒需要的系统级配置须另行授权。每次真实操作记录时间、进程路径与退出码、前后差异和脱敏日志。具体取证规则沿用 [Windows 专项验收](../agent/durable-runtime/15-windows-lifecycle.md#真实操作与判据)。

| 编号 | 真实操作 | 通过条件 |
| --- | --- | --- |
| W1 | 普通用户运行 Inno EXE，全新安装并冷启动 | 产品登记、路径、版本、窗口绘制、协议和进程均符合预期；再次交互安装识别原目录，静默覆盖仍拒绝 |
| W2 | 从已安装客户端运行随包沙盒 | 观测实际 Host、Setup、Runner 路径。验证完整后端、显式根、拒读、拒写、临时根、网络隔离、环境清理和进程树回收；不能只读取八项声明 |
| W3 | 在有受控 Tengen 的独立快照重跑 W1/W2 | 旧产品目录没有读写、插件未激活、原系统登记和进程身份不变；缺少读取观测时不得通过 |
| W4 | 新建会话、修改设置、关闭、卸载、重装 | 卸载只移除自有资源，保留用户数据；重装后原历史、附件和收据可用。分别列出应用、沙盒与系统管理的残留 |
| W5 | 真实 A → B 覆盖升级 | 仅在升级 ADR 实施后执行；B 实际运行，A 无非预期残留，数据与写权一致，拒绝降级 |
| W6 | 在变更已开始后制造受控故障 | 日志证明实际进入变更和恢复阶段；A 恢复可用或按预先定义的数据保护策略安全停机。安全停机不计为自动回滚成功 |
| W7 | 使用独立签发的候选验证信任链 | 系统验签、时间戳、固定证书、公钥、目标版本树和安装根一致；篡改、过期和旧产品均在执行前拒绝 |

## 9. 实施顺序与停止条件

| 阶段 | 责任仓库 | 交付内容 | 完成条件 |
| --- | --- | --- | --- |
| S1 本地构建 | 两仓 | 从已提交源码重建沙盒，完成最小必要的本地输入校验，准备 ISCC，构建 x64 EXE | 第 5 节必需输出和工程证据完整；不要求先发布沙盒 |
| S2 沙盒 CI | `pi-square-sandbox` | 分离编译、验证和封装；增加检查及手动构建工作流 | 权限与测试结果真实可追溯。可与 S1 并行，不阻塞本地构建 |
| S3 统一制品接入 | `pi-square` | 复用 S1 校验器，增加锁定输入、受控跨仓获取和现有 CI 接线 | 本地与 CI 对相同输入作出相同判定；无旧摘要或隐式回退 |
| S4 客户端 CI | `pi-square` | 手动 Inno QA 工作流及脱敏构建记录 | 真实编译成功，无发布权限和更新副作用 |
| S5 系统验收与升级 | 两仓 | 先在客体执行 W1–W4；按另行批准的 ADR 实现升级，再执行 W5–W7 | 各项独立计证。缺项、超限或身份不明均保持 G0 |

**回退原则**：构建侧失败时停用本轮候选，保留上次已核准输入和失败证据。没有已批准版本时保持不可用，不回退到 Tengen 的程序、签名或凭据。已装系统的失败恢复遵循第 7 节，不由 CI 重新构建或删除现场代替。

**实施前待核实事项**：Inno Setup 具体可用版本及许可；托管 Windows Runner 的实际权限与零费用条件；跨仓 Artifact 的最小只读授权；可恢复客体及完整沙盒系统配置权限。任一外部条件受阻时，只暂停依赖该条件的阶段。未经单独确认，不启用正式发布。
