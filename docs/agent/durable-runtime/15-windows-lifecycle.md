# Windows Desktop 安装、升级与卸载验收

2026-12-30 · [总计划](README.md) · [S7 复测](14-s7-retest.md) · [V6/V8](08-verification-rollout.md#本轮工程核验)

**G0，停在安装前。** 真实安装、升级、回滚、卸载均为 0 次。未验证安装版用户数据保留、卸载残留或与 Tengen 共存。旧产品 MSI、CLI 离线安装、Fresh、打包合同、文件副本和空库存都不能记入这四项。未签发、未发布。以下基线记录与后续接入记录按轮次区分。

**最新记录：** [原生向导 G0 构建](#原生向导构建记录)与[此前默认目录版](#本地-inno-构建记录)均为 0.1.14，必须按提交和 SHA-256 区分。仅有本地构建证据；[客体验收](#原生向导客体验收)未执行。

## 接手前实测与停止点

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

## 独立仓 v2 与 Inno 接入复测（2026-12-30）

- 独立仓远端 `main` 只读复核为 `d5a8dca`，匿名 GitHub API 观测到工作流、Artifact、Release 均为 0。以下 `acf9fa3f0841a2062e4dbdc9d9e8f0a8d434bc7f` 是**本地提交**，树 `b18b3bbe66d77e26ba39afe1c8d4594b5d771e45`，不是已上线版本。新增 `sandbox-check`、`sandbox-build`，Action 固定提交已与官方标签核对。仓库变量默认关闭；组织许可、零费用和非提权 Runner 尚未核实，未推送、未调度。没有可填入客户端的真实 Actions 运行或制品 ID。
- 同机未发现正式 `endurance.ts` 采样入口，不据此推断长稳通过。仅在独立验收树和沙盒仓工作，普通权限，合成用户配置、独立临时区与低优先级限核。初次 Cargo 索引慢，改用公开源及按锁匹配的本地公共 crate，460 个包校验后 `cargo fetch --locked --offline --target x86_64-pc-windows-msvc` 成功。Rust/Cargo 1.99.1 MSVC，干净提交、无 `-Staged`。原生库 100 通过、188 未选，Release 三组 1 + 3 + 2 通过。另跑 `-Mode Check` 仅 100 项库测试，未重计为 Release 验证。
- 独立 ZIP **3,558,975 字节**，SHA-256 `837e014b4cf5a4939962bbb1209b7373f1351a2f49e48225d6b2c45b538a1504`。独立比对源码树、Release 原文件、ZIP 内三程序及许可说明；逐件值见 [G0 锁](../../../apps/desktop/scripts/windows-sandbox-qa.lock.json)。三件均 `NotSigned`。客户端 `prepare:sandbox:windows` 实际通过，Host 被动探针与清单一致。`fullSandbox=not_run`，未执行 Setup 初始化，未证明完整隔离。以上只核对本地工程输入，不是签发或生产批准。
- [跨仓获取](../../../apps/desktop/scripts/windows-sandbox-artifact.mjs)使用锁定 `workflow_dispatch`、仓库、分支、提交、运行和制品 ID，核对外层与内层 SHA-256；网络边界使用 HTTP 夹具，不能记为 GitHub 实传。当前输入锁仅含本地样品，不存在远端回退。操作见[构建说明](../../desktop/release-ci.md)。
- [官方便携 6.7.4](https://github.com/jrsoftware/issrc/releases/tag/is-6_7_4) 下载摘要与官方一致，系统签名 `Valid`，签名方 Pyrsys B.V.，时间戳 Sectigo。引擎自报 `6.7.4`、`Non-commercial use only`，未购买、注册或批准商用分发。ISCC SHA-256 `f02fa0e5f237b47d7ed1edae9b991866ec94fe02af61eb6a73e94f92fe8e0604`。原脚本与编译器内置 `FILE_ATTRIBUTE_REPARSE_POINT` 重名，沿用内置常量后 `/O-` 无输出编译通过，不计成品。Electron 45.7.0 官方 ZIP 单连接缓慢，分段复算 158,514,720 字节，SHA-256 `911cf1d9f6f0af55971f53a3e316b5c22706eaba6c54095f976446932c3cfd82`，与 GitHub 和安装依赖校验表一致，实际下载器复核命中。
- `c0e155e0`：原脚本不拒绝已有协议并在卸载时整键删除，新增静态合同修前分别在第 112、125、141 行失败。实际运行时函数的初启和重开测试修前在第 72 行收到两次协议注册调用，修后为 0。安装器采用事务登记和带归属验证的非递归删除，内层进程按 `uninstall-inno` 识别安装器负责登记。**未在系统登记上验证事务或冲突处理**。W1/W4 另测已有键、拒绝访问、处理程序替换、额外值或子键、正常卸载、卸载中断和重新安装。未决协议冲突须保留，不得为重装而删除外部登记。
- 独立客体复核：无 Windows Sandbox 命令或可见应用包，`Get-VM` 权限不足，不代表不存在虚拟机。未取得可确认身份及快照的客体，W1–W7 均未执行。[升级 ADR](../../adr/windows-inno-upgrade.md)仅为待评审提案，仍拒绝已有目录，不允许通过修改指针、重装或恢复快照替代失败回滚。

### 本地 Inno 构建记录

**S1 通过，仅限本地构建。** 客户端 `a1df84bfdfde5abd852d7de61336409cfebf7d49`、沙盒 `acf9fa3`，从 `pnpm -C apps/desktop run package:win:inno:test` 完整重跑退出 0。Node 24.24.0、pnpm 12.29.0、Go 1.25.3、Electron 45.7.0、electron-builder 26.18.1、ISCC 6.7.4。实际 `test` / `win32-x64`，签名、发布和应用内更新关闭。后续工作流和文档提交不是该 EXE 的构建提交。

| 本地证据 | 实测 |
| --- | --- |
| `pi-square-0.1.14-win-x64.exe` | 239,571,618 字节，SHA-256 `3f0d56cc12a725c7bd4deed125bb54c078e74dc7c25f75fd4d47cec6f0d938ca`。系统复算一致，`NotSigned`，产品 `pi-square`、版本 `0.1.14`，外壳 x64、图标和版本资源通过 |
| 内层 Inno 载荷 | 起点 2,593,344，长度 236,978,274，SHA-256 `838e9154928bce03ddce4fc8b573e0e67b234a71429f3400d09b1a50befa2016`，独立复算且尾部边界等于 EXE 长度 |
| `win-unpacked` | 根启动器和内层程序、精确指针、版本树 2,203 个文件共 583,655,749 字节；`app.asar` 81,797,586 字节。沙盒三件及 `LICENSE`、`NOTICE` 与输入一致。无更新配置 |
| 旁置文件 | `.exe.sha256` 与成品一致；`.exe.qa.json` 的 SHA-256 为 `9f2202b367f7b6e67ebb01cbc14d86c1255195b2b242014a95e4f305ac20bade`，`installation`、`fullSandbox` 均为 `not_run`。`.exe.files.json` 路径及长度、重算 blockmap、`latest.yml` 的文件名/大小/SHA-512 通过；不是整树签名，不上传更新元数据 |

`5095e19b` 首轮使用独立 pnpm store，工作树内首次冻结安装重建了 `node_modules`。`prepare:workspace` 的 27 项通过，默认 production 配置暂存 12 个内置插件，Windows x64 语音入口启用（引擎和模型仍为按需下载）。未加载用户 `.env`、签发配置或更新源。Electron `afterPack` 资源检查通过，但 ISCC 压缩插件资源时退出 2，报「系统找不到指定的路径」。这轮不是成品。

用相同真实版本树做路径对照：深层联接下最长 307 个字符，10 项超过 259，压缩首个超长 `image-gen` 文件时报同错；短联接下最长 250，ISCC 6.7.4 真实编译成功（165.219 秒），仅生成内层程序。`build-inno-installer.node-test.mjs:33` 修前不满足 `< 260`，`a1df84bf` 使用工作树和临时根中更短者建立本轮独占目录。两轮版本树清单的 2,203 个文件名全部一致，未裁剪长名资源。任意更深的工作区与安装目标仍需单独验证路径预算。

回归：Windows 打包入口首次 198/199，旧路由断言与新 QA 预检不符；更新路由和合同后最终 `test:desktop:packaging` 202/202，`verify:desktop:contracts`、`check:quick`、Desktop `tsc --noEmit`、两个 Go 原生包均通过。`test:impact` 首次在 `quality-gates.test.mjs:429` 锁文件选测超过 5 秒，复测质量脚本 263、Desktop 直接 6、关联 95 通过，另补测最终输入锁和路径修复。`test:quality` 首次在 `scripts/release.test.mjs:26` 的离线 CLI 打包超过 5 秒，保持原时限复测 38 套 538 项通过。上述用例有重叠，不加总，不是安装或发行证据。

**S2–S4 的边界。** 对真实 ZIP 做本地双层往返，七个条目一致；真实 CLI 在缺远端锁和生产模式下分别拒绝 `Actions lock`、`CI mode`。`c8880f46` 新增[手动 Inno QA](../../../.github/workflows/desktop-windows-inno-qa.yml)，仅允许受保护默认分支指定提交和隔离普通权限构建机，上传仅限 EXE、SHA-256 和脱敏报告。新增作业首次被 `ci-dependency-install.test.mjs:47` 的共享安装要求拦下，改用共享 Action 并固定现有 v6 标签对应提交；最终选测 259 项、`test:quality` 38 套 539 项通过。YAML 及嵌入的 PowerShell 语法通过。不等于 GitHub 已部署或远端构建成功，跨仓权限和远端制品有效性仍未验证。

## 原生向导构建记录

2026-12-31，客户端 `c0df9599a1408d7e690a68e19be21513fdc02ece`（含运行时 `1ca9359d`），沙盒、编译器及工具版本沿用上一轮 v2 输入。保留并复核 `a1df84bf` 的完整旧输出后，从干净源码执行 `pnpm -C apps/desktop run package:win:inno:test`，退出 0。`test`、`win32-x64`、更新关闭，27 项前置任务通过。**不签发、不发布、不做覆盖升级。**

| 复核项 | 结果 |
| --- | --- |
| G0 EXE | `pi-square-0.1.14-win-x64.exe`，239,583,160 字节，`NotSigned`；系统 SHA-256 `2ae1e2a2e428005bafc7a3bb5065f9faaf087307815e734d95ee1e58a7a7f22b` 与旁置摘要、报告相同 |
| Inno 载荷 | 偏移 2,593,344，长度 236,989,816，尾部与 EXE 边界相同，独立 SHA-256 `0f86f10f1623a1a32c07d6b4cd3c2660724eb8cf4e7deaa4c399e7833130c715` |
| 清单与安装预算 | 逐项复核版本树 2,203 件共 583,656,308 字节，根启动器与指针共 2,591,275 字节。安装预算 624 MiB（含 64 MiB 预留）；最长相对路径 190 个 UTF-16 码元，本包安装根最长 68 个码元，含盘符和末级 `pi-square` |
| 报告 | `.exe.qa.json` SHA-256 `f14786bef28bd7c61dbe6efc828191aad941cb6d25d952247617184709c5de8b`。外壳载荷、品牌、版本布局、沙盒、元数据和未签名状态检查通过。沙盒三程序、许可与说明逐件复核，`installation` 和 `fullSandbox` 均为 `not_run` |

[安装器合同](../../../apps/desktop/scripts/build-inno-installer.node-test.mjs)首次在旧实现第 116、126、134、155 行分别因禁用目录页、缺少路径检查、无条件菜单项和缺少文案而失败。收尾保护与等价路径新增断言修前第 181、190 行失败。Inno 6.7.4 在 `AfterInstall` 和 `ssPostInstall` 可捕获脚本异常，不能用抛异常证明已回滚。新增明确的完成状态、非零退出及启动保护。[运行时测试](../../../apps/desktop/src/main/windows-taskbar-identity.test.ts)修前第 77、86 行观测到额外目录枚举、错误接受同名目录；[风险分类](../../../scripts/quality/desktop-packaging-scope.test.mjs)修前第 25 行遗漏三项。

修后 `check:quick`、Desktop `tsc --noEmit --incremental false`、`verify:desktop:contracts` 和 ISCC `/O-` 通过。`test:impact` 分批运行：Desktop 直接 12、关联 101、质量选测 235 通过；`test:desktop:packaging` 210/210 通过，无跳过。不同入口有重叠，不相加。另用临时普通文件验证盘根与中文目录句柄、独占创建、文件标识和按句柄删除，仅验证系统 API，不是实际链接或 Inno 交互。未跑全仓发行门禁。

## 原生向导客体验收

**2026-12-31：以下 I01–I16 全部待验。** 未找到 Windows Sandbox 命令或可见应用包，`Get-VM` 权限不足，不能确认可还原的客体。没有在开发机执行本轮安装包、卸载器或完整沙盒初始化。测试脚本已通过 PowerShell 语法和未授权拒绝检查，未附着真实窗口。

先满足下节准入条件，再在可还原客体用普通测试用户手动打开已核对摘要的最终 EXE。选择安装语言，停在设置页。可用[安装前交互检查](../../../apps/desktop/scripts/test-inno-wizard.ps1)附着指定的 **Inno 窗口进程**，不是 Go 外壳。示例中的 PID 和父目录须换成客体实值；父目录应已存在、路径短、可写、没有同名测试目标。检查脚本不启动安装包、不按安装按钮，也不代表已完成下表。

```powershell
pwsh -NoProfile -File apps/desktop/scripts/test-inno-wizard.ps1 -GuestConfirmed -WizardProcessId 1234 -TestParent 'D:\QA'
```

| 编号 | 操作与预期结果 |
| --- | --- |
| I01 | 中、英文分别启动，首个设置页显示可编辑位置、所需和可用空间，两项均未选；浏览、恢复默认、安装和取消均可用键盘到达。100%、125%、150%、200% 缩放分别留图，核对长路径与错误换行 |
| I02 | 浏览其他固定盘的中文、空格父目录，末尾只补一次 `pi-square`；取消浏览不改值；恢复默认不清除已选项；安装前取消不产生安装目录、协议或快捷方式 |
| I03 | 直接输入有效新位置，核对空间随盘符改变；测试实际根长度上限及再长一个码元，改回可用路径后能继续 |
| I04 | 相对路径、盘根、设备名、UNC、网络盘、重定向或旧产品及数据根均拒绝。混用斜杠的数据根覆盖也应拒绝，观察旧根无读取、无写入 |
| I05 | 初装目标已存在（含空目录）、无权限、空间不足或点击前出现同名目录时拒绝；保留冲突对象，确认不提权、不清空目录 |
| I06 | 本产品 Inno 登记不完整、同产品 MSI、外部协议或登记不可读时，自选其他位置仍不能安装 |
| I07 | 干净快照，默认选项安装，不创建桌面或开始菜单项；记录进度、完成页路径，取消勾选完成页启动后不拉起应用 |
| I08 | 新快照，只勾桌面；仅当前用户桌面多出目标快捷方式 |
| I09 | 新快照，只勾开始菜单；仅当前用户开始菜单多出目标快捷方式 |
| I10 | 新快照，两项均勾；核对两条链接的根启动器、工作目录、AppUserModelID 和卸载登记。完成页启动与快捷方式均到同一真实版本 |
| I11 | 预放同名外部链接，选中时提示，取消该项后可继续；确认竞态创建失败时有提示且外部文件字节不变 |
| I12 | 静默仅默认位置、无链接、无自动启动；交互 `/NOICONS` 两项不可用；外壳拒绝 `/DIR`、`/LOADINF`、升级开关 |
| I13 | 安装中取消、关键文件跳过、协议提交失败分别记录现场及退出码；不得发布公共链接或显示可启动的成功状态，区分 Inno 原生回滚与收尾失败 |
| I14 | 初启、关闭、冷重开，核实程序和协议指向自选根；未选项或用户已删的链接不重建，其他安装的固定项不改写 |
| I15 | 正常卸载与篡改后卸载分别测试。未改动的自有链接移除，换名、替换或修改过的链接及外部协议保留。检查原生卸载项、空安装根、用户新增文件和数据哨兵 |
| I16 | 正常卸载后再全新安装，仍默认不勾选；用兼容版本重开合成用户数据，核对设置、会话与附件。不把重装记为升级或回滚 |
| I17 | 在自选位置安装旧版，退出后同版覆盖、再升高版本。核对原目录锁定、旧文件独立备份、卸载项版本、协议归属、快捷方式、设置与会话。降级、进程占用、冲突目录及静默覆盖不得写入 |
| I18 | 原生复制中断和取消时核对旧指针、启动器及旧版本恢复；收尾提交失败与断电单独记证，不视作自动回滚 |

## 下一轮准入

1. 使用另行指定的可还原 Windows x64 客体和普通测试用户。关闭共享可写目录、凭据透传及非必要网络，记录快照标识。只放入新生成的测试状态和只读制品，不导入真实用户根、密钥、登录态或旧证书。不提权、不改系统信任、不让安装器关进程或重启。状态未知或权限不足立即停止。
2. 分清**隔离客体**与**随包沙盒**。核准独立来源、提交、归档 SHA-256 和[三件套](../../../apps/desktop/scripts/windows-sandbox-binaries.json)逐件 SHA-256，再在隔离客体执行 `--capabilities --json`，对照固定源所列八项且实测读写边界、临时根、网络、环境和进程树回收。文件名、非空检查和自报能力都不充分。
3. 在单独构建环境分别固定 A、B 的源码、工具链、制品与外部摘要。**QA MSI** 只回答本地安装行为问题，正常 MSI 与 QA MSI 共用升级族，不混装。**Inno EXE** 有独立 AppId `{7DDA081C-0165-4D93-939C-67C8CD7BD17B}`；[安装脚本](../../../apps/desktop/build/installer.iss)支持初装和[本地手动覆盖升级](../../adr/windows-inno-upgrade.md)，静默仅限默认目录初装。[更新模式](../../../apps/desktop/src/main/updater-build-config.ts)不启用应用内更新。不能删旧目录再装称作升级，也不能用 MSI 证明 Inno 已升级。
4. 签名路线另需已核准的独立签发方、公钥、证书指纹、时间戳、撤销与轮换策略和只读测试渠道。按[候选预检](../../../apps/desktop/scripts/README.md#windows-更新候选的离线文件预检)先核验安装器、启动器和应用，安装后用同策略 `--installed` 核对指针和整树。错误产品、篡改、旧版、过期或未知签名均应在执行前拒绝。未签名 QA 不得进入该路线。

## 真实操作与判据

下表是**待执行**步骤，非本轮记录。每步保留同一次运行标识、时间、制品摘要、执行身份、进程及退出码、脱敏日志和前后差异。原始日志仅留隔离环境。任一非预期变化即暂停，不清理现场来制造通过。

**当前 Inno 路线不使用下表的 MSI 产品码或 Windows Installer 事务判据。** W1 只在获准快照内从已核对 SHA-256 的最终外壳进入，记录 AppId、默认目录、新建协议及 `uninstall-inno` 下原生卸载器，核对真实双层启动和静默覆盖拒绝。W2 完整后端须另行获准；W3 需要独立共存快照及旧根零读取观测；W4 只调用已核实归属的 Inno 卸载器，覆盖协议冲突与数据重开。本地手动升级按 I17、I18 验收；正式 W5/W6 须待签名升级设计获准并实施，W7 需要独立信任链。下表的 `before`、`baseline`、`candidate`、`removed` 仅属 MSI 支线，不代替上述任何一步。

| 步骤 | 必须观察到的事实 |
| --- | --- |
| 基线 | 在干净客体和另一个已有受控 Tengen 的测试快照分别执行。记录产品登记、目标目录、启动器、卸载项、协议、关联、快捷方式、更新仓、进程与启动时间。合成旧根和同名历史设置文件访问与插件激活观测；无观测能力则 V6 未验。确认无现有 pi-square 或重定向目标，MSI `before` 通过 |
| A 全新安装 | 使用真实 Windows Installer 安装 A，保留详细日志；拒绝重启或提权。`baseline` 仅有 A，核对原生卸载入口、实际目录、双层程序、指针、完整文件摘要。由外层启动器实启，确认内层路径、版本、窗口绘制、进程退出和写者交锁。用合成用户根新建会话、关闭、冷重开并保留设置、附件、原族身份、收据和不可变哨兵 |
| B 失败回滚 | 从 A 独立快照，在隔离客体对仅 B 必需的目标制造可逆写入冲突。日志须证明事务已开始、旧版移除动作已执行、B 失败且实际回滚。仅验签失败、安装前拒绝或重装 A 均不算。恢复前先取证，`baseline` 仍唯一，A 原路径可启动、原库可重开，未决键不重发，B 无登记和活动进程。快照只用于恢复环境，不是产品回滚证据 |
| A → B | 从无故障 A 再真实覆盖安装，`candidate` 仅 B，A 产品码与旧版本文件无非预期残留。确认真实进程使用 B；原设置、历史 ID、附件、分支与操作收据可用，未重放，写者唯一。拒绝降级后复查 B 不变 |
| 卸载 | 只卸载本轮核实的当前产品码，Inno 用本轮核实的卸载器。复查 `removed`、安装目录、注册表两视图、协议、快捷方式、任务、服务、启动项、更新缓存及进程。区分系统管理缓存、预期保留用户数据与非预期残留；不手工删残留。卸载前后在写者关闭时比对数据，重装兼容版本从原根重开 |
| 全程共存 | Tengen 安装项及进程身份无变化，旧根读取、扫描、写入和旧插件激活均为 0。只比较文件摘要不足以证明零读取。无法计数、缺样品、回滚不确定或缺退出状态均不得放行 |
