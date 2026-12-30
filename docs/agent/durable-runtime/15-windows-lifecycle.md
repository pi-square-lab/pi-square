# Windows Desktop 安装、升级与卸载验收

2026-12-30 · [总计划](README.md) · [S7 复测](14-s7-retest.md) · [V6/V8](08-verification-rollout.md#本轮工程核验)

**G0，停在安装前。** 本轮真实安装、升级、回滚、卸载均为 0 次。未验证安装版用户数据保留、卸载残留或与 Tengen 共存。旧产品 MSI、CLI 离线安装、Fresh、打包合同、文件副本和空库存都不能记入这四项。仅沙盒源码已推送至独立仓，未签发或发布制品。

## 本轮实测与停止点

基线 `dev` 的 `1b7dfecb`，独立 Git 工作树 `test/windows-lifecycle`。Windows x64，Node 24.24.0、pnpm 12.29.0、Go 1.25.3。独立依赖目录、合成用户根、临时目录和 Go 缓存。未在主仓构建、附着 Desktop、读写长稳样本或管理长稳进程。工作树和环境变量不能隔离 Windows Installer、HKCU、已知文件夹或系统协议。

| 项目 | 本轮证据 | 结论 |
| --- | --- | --- |
| 可回收的 Windows 客体 | 普通权限；Hyper-V 服务在运行，`Get-VM` 报「你没有完成此任务所需的权限」。未找到 Windows Sandbox 可执行文件或对应应用包 | 不能推断虚拟机不存在，未取得可用隔离客体。不在当前登录用户下试装 |
| 产品内命令沙盒 | 实调[暂存入口](../../../apps/desktop/scripts/windows-sandbox-packaging.mjs)报三件缺失。对比 `03ef72c0` 与基线，[固定源](../../../.github/actions/prepare-windows-sandbox/action.yml)已换名称，源码提交和归档摘要未变。上一轮匿名 HEAD 404，未重复下载 | 未获独立归档、逐件批准摘要或能力实测。不得重命名旧件、填空壳或跳过探针 |
| 安装引擎 | [只读盘点](../../../apps/desktop/scripts/windows-msi-audit.mjs)返回引擎 `5.0.26100.10248`，当前可见升级族 `{7F2AB559-086C-4C5B-9C41-2456ED39BCC8}` 登记 0。未找到两代 QA 输出；[编译器定位](../../../apps/desktop/scripts/build-inno-installer.mjs)报 Inno Setup 6 compiler not found | 空库存仅是一个时间点，不能推断卸载干净。Inno 编译器不影响 MSI 路线 |
| 原生签名 | 按项目构建函数生成 x64 启动器和 `0.1.14` Go 安装外壳（无 Inno 载荷）。Windows `Get-AuthenticodeSignature` 均为 `NotSigned`，签名者和时间戳均无 | 仅为真实未签名负例，不是完整安装器、Electron 主程序或合法签发正例 |

两个未签名样品 SHA-256（分别为启动器和外壳，仅识别本次临时构建，**不是信任锚**）：

```text
012327f20fcc31ec6cb951b71cb6088444b1c9d023e7b729ae31523d41223486
1f3e1375099b22d0a1dadbfec8eef29e4615be13c16ae1b109442a29e04e01f9
```

### 工程回归，非安装证据

- `98ef2367`：[版本用例](../../../apps/desktop/scripts/windows-version-layout.node-test.mjs)修前第 123 行接收 `256.0.0`；改为规范三段且不超过 `255.255.65535`。原生 COM 空清单最初被 PowerShell 管道展开为 null，修后盘点输出空数组。另用无载荷临时表核实只读 COM 查询及缺件拒绝，未注册、未运行这些表。未取得真实 WiX 安装包，表格式和事务顺序仍须用实际两代确认。
- `9f32f66e`：[暂存测试](../../../apps/desktop/scripts/windows-sandbox-packaging.test.mjs)修前第 49 行四例未拒绝空文件、硬链接、目录联接及复用目标。修后 6 项通过。[验签测试](../../../apps/desktop/scripts/verify-windows-update-trust.test.ts)修前第 100 行无沙盒策略也返回目标版本。修后 21 项通过，包括 Windows 对未签名样品的拒绝。签发正例仍使用临时 Ed25519 密钥和替代的 Authenticode 结果；不证明平台信任。旧外部策略须按 [ADR](../../adr/windows-candidate-layout.md) 补齐 `sandboxSha256`。
- `check:quick`、定向 TypeScript 检查、两个原生 Go 测试入口通过。Windows 打包与选择器 `test:impact` 首轮在 `quality-gates.test.mjs:488` 的 WDIO 锁文件选择超过 5 秒，原时限单测和后续两套 217 项通过。该数字包含包装器，不与子用例相加。验签套件经仓库 Vitest 包装器单独运行，未展开 Desktop 的 25 个前置构建。未跑全量或发布门禁。

## 路线 A：独立命令沙盒（2026-12-30 接续）

**从缺少本地三件套推进至 x64 本地 QA，仍为 G0。** 按 Apache-2.0 从 [Tengen Sandbox 固定源码](https://github.com/tengen-agent/tengen-sandbox/tree/95b234401387c0246bad5ec774551ef83c46cb9f)独立分离，保留 OpenAI Codex 上游声明。匿名取得的是源码，不是旧发行包。已移除自动发布工作流。首次构建时临时仓未配置 Git 作者；本地候选按 Git **树** `38983439edc5e4aa47cf62a83c15ca24de44d644` 标识，`commit: null`，不能将上游提交当作本次提交。源码 ZIP 的 429 个文件逐一与索引对象核对，SHA-256 `af5458ad533fbc380bbb15b7320cd958544d433efbd8cb50deb0a1fae407a3fb`。

**后续维护入口：[pi-square-lab/pi-square-sandbox](https://github.com/pi-square-lab/pi-square-sandbox)**。该公开仓独立维护 Rust 源码和原生测试，默认分支 `main`。[首个提交](https://github.com/pi-square-lab/pi-square-sandbox/commit/d5a8dca376170a0d328257a2dc59b88ec16b4c52)与上述 QA 源码树一致；不追改旧包清单。客户端仍只消费经独立核准的制品，不能把源码提交直接替换为发布固定源。

- 独立账户、组、服务、注册表、管道、私有桌面、辅助程序和状态目录；14 个 WFP 标识与上游无交集。首次设置拒绝替换同名账户或组，WFP 失败不完成初始化。停用旧 Home 环境回退。`--codex-home` 只保留为[受管命令](../../../packages/runtime-node/src/sandbox/commands/windows-host.ts)已有的显式路径参数，必须是专属目录。非提权路径不追加共享空设备 ACL，不写旧用户的命令辅助目录。
- Windows x64，Rust/Cargo 1.99.1 MSVC，独立用户环境、缓存和临时目录，冻结依赖、低优先级双任务编译、单线程测试。上游空遥测测试缺两个字段，修复后 `setup.rs:491` 复现同版异账户标记仍被接受。身份校验收紧后两项旧代理测试使用非产品账户名，改用专属名称并保留原断言。真实 `cmd /d /s /c` 带引号文件名在 `restricted_command.rs:67` 失败，修复脚本引号处理后通过。
- 定向库测试 100 项通过，另有 188 项未选。Release 三组共 6 项通过：PE 的 `asInvoker` 清单、被动探针与缺件拒绝、旧环境及错误配置拒绝、显式根和禁网不降级、真实受限令牌命令、真实超时子树回收。实测普通工作区和带空格文件名可写，私有子目录、根外和只读工作区拒写；显式变量可见、父进程哨兵未传递、退出码 23 保留。3 秒超时退出 192，核对孙进程就绪和对应 PID 退出。以上不是完整账户后端的主动验证。
- `--capabilities --json` 的八项为被动声明。未执行完整初始化，不宣称显式读取根、拒读、独立临时根、系统级禁网、系统账户清理或与真实 Tengen 共存通过。完整后端还需在可还原客体另行获准配置。没有将本地构建写入 CI 固定源、正式信任策略或日常安装目录。

本地 `scripts/qa.ps1 -Staged` 首次外层命令 160 秒中断；重跑时将 Cargo 的 `release` 与 `release/deps` 硬链接误判为交付链接。改为复制受测二进制并核验目标无链接、摘要一致。最终运行退出 0。用 [Desktop 暂存入口](../../../apps/desktop/scripts/windows-sandbox-packaging.mjs)在独立临时目录复查 x64 PE、归档、清单、Release 文件和暂存副本一致，运行暂存 Host 的被动探针。三程序的系统验签均为 `NotSigned`。下表只标识本次本地样品，不能作为带外信任批准。

| 样品 | 字节 | SHA-256 |
| --- | ---: | --- |
| 本地 QA ZIP | 3557377 | `f7b953bf47cb01bcb96ff316963ca44512cb087e12c504af9f040d038c8f838b` |
| Host | 4263936 | `7b58fcb4c5ca07f14ff4028a9b2476cb46353f12a2a1c37f4f5461417e9fcf7c` |
| Setup | 1601024 | `035dbc314563f0f6a0156bc836dc77f15b0254adcc5f0eebb160b1fa92efca82` |
| Runner | 2047488 | `fef30c316dbc10074a8f1812676f4da4d15210e9159dab393d8b10a3a40df27e` |

## 下一轮准入

1. 使用另行指定的可还原 Windows x64 客体和普通测试用户。关闭共享可写目录、凭据透传及非必要网络，记录快照标识。只放入新生成的测试状态和只读制品，不导入真实用户根、密钥、登录态或旧证书。不提权、不改系统信任、不让安装器关进程或重启。状态未知或权限不足立即停止。
2. 分清**隔离客体**与**随包沙盒**。核准独立来源、提交、归档 SHA-256 和[三件套](../../../apps/desktop/scripts/windows-sandbox-binaries.json)逐件 SHA-256，再在隔离客体执行 `--capabilities --json`，对照固定源所列八项且实测读写边界、临时根、网络、环境和进程树回收。文件名、非空检查和自报能力都不充分。
3. 在单独构建环境分别固定 A、B 的源码、工具链、制品与外部摘要。**QA MSI** 只回答本地安装行为问题，正常 MSI 与 QA MSI 共用升级族，不混装。**Inno EXE** 有独立 AppId `{7DDA081C-0165-4D93-939C-67C8CD7BD17B}`；[安装脚本](../../../apps/desktop/build/installer.iss)只允许全新默认目录，[更新模式](../../../apps/desktop/src/main/updater-build-config.ts)不启用应用内更新。不能删旧目录再装称作升级，也不能用 MSI 证明 Inno 已升级。
4. 签名路线另需已核准的独立签发方、公钥、证书指纹、时间戳、撤销与轮换策略和只读测试渠道。按[候选预检](../../../apps/desktop/scripts/README.md#windows-更新候选的离线文件预检)先核验安装器、启动器和应用，安装后用同策略 `--installed` 核对指针和整树。错误产品、篡改、旧版、过期或未知签名均应在执行前拒绝。未签名 QA 不得进入该路线。

## 真实操作与判据

下表是**待执行**步骤，非本轮记录。每步保留同一次运行标识、时间、制品摘要、执行身份、进程及退出码、脱敏日志和前后差异。原始日志仅留隔离环境。任一非预期变化即暂停，不清理现场来制造通过。

| 步骤 | 必须观察到的事实 |
| --- | --- |
| 基线 | 在干净客体和另一个已有受控 Tengen 的测试快照分别执行。记录产品登记、目标目录、启动器、卸载项、协议、关联、快捷方式、更新仓、进程与启动时间。合成旧根和同名历史设置文件访问与插件激活观测；无观测能力则 V6 未验。确认无现有 pi-square 或重定向目标，MSI `before` 通过 |
| A 全新安装 | 使用真实 Windows Installer 安装 A，保留详细日志；拒绝重启或提权。`baseline` 仅有 A，核对原生卸载入口、实际目录、双层程序、指针、完整文件摘要。由外层启动器实启，确认内层路径、版本、窗口绘制、进程退出和写者交锁。用合成用户根新建会话、关闭、冷重开并保留设置、附件、原族身份、收据和不可变哨兵 |
| B 失败回滚 | 从 A 独立快照，在隔离客体对仅 B 必需的目标制造可逆写入冲突。日志须证明事务已开始、旧版移除动作已执行、B 失败且实际回滚。仅验签失败、安装前拒绝或重装 A 均不算。恢复前先取证，`baseline` 仍唯一，A 原路径可启动、原库可重开，未决键不重发，B 无登记和活动进程。快照只用于恢复环境，不是产品回滚证据 |
| A → B | 从无故障 A 再真实覆盖安装，`candidate` 仅 B，A 产品码与旧版本文件无非预期残留。确认真实进程使用 B；原设置、历史 ID、附件、分支与操作收据可用，未重放，写者唯一。拒绝降级后复查 B 不变 |
| 卸载 | 只卸载本轮核实的当前产品码，Inno 用本轮核实的卸载器。复查 `removed`、安装目录、注册表两视图、协议、快捷方式、任务、服务、启动项、更新缓存及进程。区分系统管理缓存、预期保留用户数据与非预期残留；不手工删残留。卸载前后在写者关闭时比对数据，重装兼容版本从原根重开 |
| 全程共存 | Tengen 安装项及进程身份无变化，旧根读取、扫描、写入和旧插件激活均为 0。只比较文件摘要不足以证明零读取。无法计数、缺样品、回滚不确定或缺退出状态均不得放行 |
