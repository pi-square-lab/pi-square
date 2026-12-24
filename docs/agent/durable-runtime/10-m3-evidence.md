# M3 · 三进程隔离验证与会话共存证据

[总计划与唯一放行状态](README.md) · [S5 进程](06-process-topology.md) · [S6 存储](07-session-migration.md) · [架构决策](../../adr/durable-agent-host-core.md)

2026-12-21。`feat/durable-agent-runtime`，M2 对照 `6fa331c8dc69cebd682dea07bc47229fcc1153c0`，隔离实现 `376ae55a3c60e5324d0158be3509ed1527b21e06`。本地 Windows x64 10.0.26300，Node 24.24.0，pnpm 12.29.0，Electron 45.7.0。未修改生产默认路由，未迁移真实会话，未启动 S7。

**结论：隔离链路能恢复原操作或明确阻断，尚不能证明生产宿主全面多进程化。** 不能用下面的打包合同和开发目录实验替代正式安装、升级与跨端验收。

下面至「M3 收尾复验」前保留 `376ae55` 的历史证据和当时限制；当前状态以文末复验和总计划为准。

## 边界与依赖

- 已核对 `@earendil-works/{pi-durable,pi-ai,chord,pi-schema}` 的实际安装版本均为 1.10.0。原[补丁](../../../patches/@earendil-works__pi-durable@1.10.0.patch) SHA-256 `ebbd514a6c4bb741fb39dec887d0f2d942f1258c5ece53e2db45032a3a1d26af`，与锁文件匹配，五个目标在安装目录 `git apply --reverse --check` 通过。未换上游或修改补丁；锁文件仅增加 CLI 对现有后端的 workspace 引用。
- 控制进程持有 RuntimeHost 和每代只交付一次的 Session Ports 代理。Worker 独占原 Backend 与 Harness；产品工具选择和执行前授权归产品绑定，Host 独占实际系统能力与物理收据。没有第二条 Agent Loop、消费队列或执行日志。身份预留不指示路由，事件缺口通过原文档与临时引用补交。
- [三进程测试](../../../packages/coding-agent/test/durable-backend/processes.test.ts)使用隔离目录、固定产品绑定、离线模型、受控审批及外部结果；真实执行本机 S1 沙箱读取。Host 仍在时，修改源文件再杀 Worker，恢复查询交付的是最初读取结果。Host 被杀时先读到中断历史、原键查询未知；外部结果到达后须核验与显式确认，再恢复暂停的 Inbox。没有请求真实 Provider、计费服务或用户目录。

## 独立静态复审与故障注入

进程和存储分别独立复审，修正后另行复核。以下为**修正前**的行号或输出，不是当前定位。复审意见不计为运行测试。

| 反例 | 验证与修正 |
| --- | --- |
| 失联、争用与重启 | [监督器](../../../packages/runtime-node/test/durable-supervisor.test.ts)原 123 行，申请换代后同拍还能看到旧代；改为同步封存。Windows 硬杀父进程原 170 行无清理标记，分开证明 IPC 断开能清理及硬杀后两 PID 消失、锁可再取，不伪造清理回执。 |
| 背压与取消 | [回环合同](../../../packages/runtime-node/test/durable-session.test.ts)旧 4097 帧 `Connection capacity exceeded`，原 53 行仅 `agent_start`，61 行等 31 秒收到 `expired`。原 217 行批量撤销 63 个等待时中止报 `busy`。增量与视图采用单调水位、等待撤销独立计数，普通请求与续跑等待期限一致。另验静默撤权、64 个等待并发释放。 |
| 旧句柄、回执及流顺序 | [旧视图](../../../packages/runtime-core/test/runtime-host/execution-mode-turn-boundary.test.ts)原 46 行旧 `abort()` 成功；[进程流](../../../packages/coding-agent/test/durable-backend/processes.test.ts)原 96 行只见开始与用户消息；先等窗口后原宿主 109 行又误报 `Prompt stream ended without an outcome`。现在区分事件唤醒与提示回执、检查原实例。原 105 行 128 个增量后助手正文为空；按原 Entry、Turn 和水位从刷新文档补交一次。原 128 帧及并发撤销反例已独立复核；速率窗口并非每次运行都恰好溢出，另用受控窗口测试。 |
| 跨格式创建 | [目录合同](../../../packages/runtime-node/test/durable-catalog.test.ts)原 86、108 行两次出现额外 `kernel` 调用。仅靠父进程锁不能保护已派发请求；改为跨进程存活的 ID 预留。真实控制子进程在派发后被杀，另一默认值在退出前后均不能创建。联测原 275 行 `Session identity unavailable` 揭示两级预留误用同名路径，现分开命名。 |
| 强退与归属 | [离线验证](../../../packages/runtime-pi-durable/test/offline.test.ts)原 168、183、204、214 行分别覆盖首绑失败、复制凭据、额外无主 Conversation 和同名文件替换；原 193 行分别在预留和格式标记只写一个字符时退出 77，原先整个扫描失败。现先同根暂存，完整写入后晋级，不能接管强退残留。另有[租约](../../../packages/runtime-pi-durable/src/storage/lease.test.ts)原 163、173 行 WAL 或标记变化后仍交付旧视图、[产品分支](../../../packages/runtime-pi-durable/test/product.test.ts)原 386 行已占用逻辑路径仍分配。 |
| 选测 | [选测合同](../../../scripts/quality/quality-gates.test.mjs)原 794、940 行六例失败；动态 fork/编译路径现映射到真实父套件，另覆盖性能样本、Desktop 资源与打包风险。未改通用选择失败语义。 |

## Windows 性能样本

[冷进程样本](../../../packages/coding-agent/test/durable-backend/process-sample.ts)按 [S0](09-baseline-evidence.md#本机性能基线)的轮次与负载，顺序启动 20 个新的控制进程，分别派生 Host 与 Worker。10 轮固定 1 KiB；第 11 轮首增量后中止。每次 11 次模型调用，正常关闭后离线读，换一代 Worker 再 attach 核对历史。第 11 轮原 38 行曾超时 `Missing partial output`，修正为限流时只合并最新仍有效的增量。统计为最近秩，单位 ms，非安装包性能。

| 项目 | P50 | P95 | 最大 |
| --- | ---: | ---: | ---: |
| 控制进程启动至会话就绪（含导入和两次握手） | 3230.14 | 4488.90 | 4958.87 |
| 首轮至首个可见增量 | 20.45 | 28.17 | 32.80 |
| 中止至回执 | 9.30 | 18.35 | 19.75 |
| 离线读取 | 29.79 | 59.12 | 125.01 |
| 换代至 attach（含退避、进程启动和原库核验） | 1044.38 | 2045.97 | 2280.51 |
| 主库增长（字节） | 147456 | 147456 | 147456 |

该轮与部分分支回归并行，早于最后的撤销槽及缺口引用修正；最终版本另跑相同流程。与进程内 M1 相比，启动和换代有明显额外耗时。未测全进程树峰值 RSS、峰值 WAL、生产负载 P95 或跨平台上限，不能据此制定放量阈值。

```bash
node --input-type=module -e '
import {execFileSync} from "node:child_process";
const child=`import {sampleProcesses} from "./packages/coding-agent/test/durable-backend/process-sample.ts";console.log(JSON.stringify(await sampleProcesses()))`;
const rows=Array.from({length:20},()=>JSON.parse(execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",child],{timeout:45000,encoding:"utf8"}).trim().split("\n").at(-1)));
for(const k of Object.keys(rows[0])){const a=rows.map(o=>o[k]).sort((x,y)=>x-y); console.log(k,a.length,a[9],a[18],a.at(-1))}'
```

## 回归与门禁

- `check:quick`、`check`、`check:types:build-surfaces` 通过。质量脚本 38 文件 446 项，Runtime 合同 30 文件 159 项，CLI 本机 npm 离线安装 15 项，Desktop 打包 168 项通过。审查时并发运行临时数据库测试导致一次 Biome 扫描遇到已清理的文件；没有添加忽略项，按顺序复验。
- 最新定向三进程 9 项、会话传输 7 项通过。另有真实监督器 12 项、混合目录 6 项、租约和离线 19 项。Renderer 插件重载、远程镜像、IM 原合同 4 文件 36 项通过。这些分组有交集，不能相加为独立总数。
- 对照 `6fa331c` 的专属选测预检和实跑通过；最后两项背压与撤销反例随后另跑。最终实现对照 `origin/dev`（`a9c8ac8d`）的预检及分支选测均退出 0，选测时 351 个变更文件（不含随后回写的计划与分册），无选测错误。28 个成功批次共 5084 次通过、65 次跳过，含条件跳过和批次间重叠，不是独立用例总数。后端直接 10 文件 115 项；排除直接测试后首次关联集为空，原选测器自动取消排除复核依赖图，9 文件 113 项通过。
- 在实际 Electron 45.7.0 的 Node 模式下，使用[Desktop 暂存器](../../../apps/desktop/scripts/durable-package.mjs)编译三入口，正常重开及强杀持锁 Worker 后重开，输出 `{"status":"reopened","messages":4,"operation":"verified"}`。最终暂存大小 Worker 8.84 MB、Host 7.75 MB、探针 7.96 MB。测试打包环境预检通过；没有现成的 Desktop 正式安装制品，未清理已有构建目录、签名、安装、升级或发布。不能把 Node 模式暂存烟测称为安装包验证。

复验在仓库根目录使用 Bash，避免与创建临时目录的测试并发执行 Git 差异门禁：

```bash
pnpm -C packages/runtime-core run build
pnpm -C packages/runtime-node run build
pnpm -C packages/runtime-pi-durable run build
node scripts/quality/run-vitest.mjs --run packages/coding-agent/test/durable-backend/processes.test.ts packages/runtime-node/test/durable-session.test.ts packages/runtime-node/test/durable-supervisor.test.ts packages/runtime-node/test/durable-catalog.test.ts packages/runtime-pi-durable/test/offline.test.ts packages/runtime-pi-durable/src/storage/lease.test.ts --maxWorkers=3
pnpm -C apps/desktop run test src/main/plugins/plugin-tool-renderer-host-lifecycle.test.ts src/main/remote-control/desktop-remote-mirror.test.ts src/main/im-host/host-protocol.test.ts src/main/im-host/sidecar-automation-delivery.test.ts --maxWorkers=2
pnpm run check:quick
pnpm run check
pnpm run check:types:build-surfaces
pnpm run test:quality
pnpm run verify:runtime-contract
pnpm run verify:artifact:installed
pnpm run test:desktop:packaging
pnpm run test:changed --dry-run --base 6fa331c
pnpm run test:changed --base 6fa331c
pnpm run test:changed --dry-run --base origin/dev
pnpm run test:changed --base origin/dev
```

## M3 收尾复验

2026-12-21，收尾前 `a4f42573780afad41a84a6b7d44a14054de65abc`。Windows x64，Node 24.24.0、pnpm 12.29.0。原补丁哈希未变，未更换 Pi 版本。下列结论只适用于本轮受控装配，不代表已启动生产切换。

### 操作与故障证据

| 路径 | 可观察结果与复验依据 |
| --- | --- |
| 同一对真实进程 | [RuntimeHost 集成](../../../packages/coding-agent/test/durable-backend/processes.test.ts)：原控制端 276 行拒绝第二族；现在 20 族使用相同两 PID，独立中止、同代重开、非授权族拒绝。Worker、Host 先后换代，能创建新族且原操作仍只启动一次。连续两次关闭失败，原写权未移交；第三次重试成功并可重开。原失败栈指向协议回执第 386 行。 |
| 工具和模型 | 四族使用相同消息 ID，分别经 Host 发布文件、运行固定前台及后台 Node 子进程、通过真实 stdio MCP 子进程调用固定工具。4 次审批、4 条物理启动，重开重提不增加。另通过真实 Node 模型网络和 Responses 适配器读取本机 SSE，原 ID 重提仅 1 次 HTTP 请求，历史无测试凭证或端点。非真实供应商或任意 Shell 授权。 |
| 取消、核账与背压 | [回环合同](../../../packages/runtime-node/test/durable-session.test.ts)原第 30 行撤权返回 `still waiting`、第 285 行末增量为空。现在审批拒绝立即结束，延迟超过一次重试的最后增量交付一次。三进程待批中止原来 Worker 返回 `Handler failed; outcome unconfirmed`；只在原键 `cancelled` 收据与 Pi 中止同时成立时保留会话，迟到批准拒绝、零写入，显式核账及恢复后可继续。另在真实三进程延迟 31 秒才批准，31036.646 ms 完成原 Task，实际写入 1 次。此项是单次额外实验，假时钟回归只测审批端。 |
| Desktop | [真实组合合同](../../../apps/desktop/src/main/agent-runtime/durable-project.test.ts)保留原 Kernel，两个受管会话共享一组进程。绑定撤销、页面重载、旧 frame、同 ID 重入不可绕开权限。原 146、150、153、161 行分别出现误走 Kernel、撤权后仍写入、旧 JSONL 声明可写及已知行查权失败；修正后 7 项通过。页面由受控事件模拟，不是 Electron UI 实机验收。手机镜像读取异步目录失败不再改走同步文件。 |
| CLI | [受信 RPC 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)覆盖默认 Kernel、旧 JSONL、明确沙箱、配置拒绝、审批允许/拒绝、按路径与 `--continue` 重开、并行持锁目录。未注入时不派生进程。离线探针不是用户调用入口。 |
| 目录及存储 | [目录测试](../../../packages/runtime-node/test/durable-catalog.test.ts)原第 138 行空格变体进入了 Kernel；联测原 394 行同时查权造成 `database is locked`。现按规范 ID 预留、同轮读合并、派发前复核原目标，Worker 在建族前核对存储根。[存储测试](../../../packages/runtime-pi-durable/test/directory.test.ts)覆盖 5000 条历史及登记、清理、移出固定槽时强退。独立存储定向 9 文件 111 项通过。 |
| 选测 | 原选测合同 801 行只选到 Coding Agent。现在单改动态进程入口可同时选中 CLI、Desktop 和 Coding Agent；每个目标仍检查存在性。未放宽架构与断言深度基线。 |

### 性能与资源

[样本](../../../packages/coding-agent/test/durable-backend/process-sample.ts)按上文命令复跑 20 个冷进程。每组 11 次模型调用，主库增长均为 147456 字节，关停前采到的 WAL 为 2645072 字节，不代表峰值。部分采样与静态门禁并行，冷启动 P95 高于上一轮，不可据此推断唯一原因或宣称性能全面达标。

| 本轮耗时（ms） | P50 | P95 | 最大 |
| --- | ---: | ---: | ---: |
| 冷进程至首会话就绪 | 3799.50 | 6347.46 | 6579.84 |
| 首轮首个增量 | 19.74 | 29.87 | 33.60 |
| 中止至回执 | 8.46 | 13.40 | 18.54 |
| 离线读取 | 33.88 | 56.21 | 59.79 |
| Worker 换代至 attach | 1187.63 | 1698.69 | 2145.72 |
| 已启动进程组内新建（100 次） | 36.05 | 45.23 | 85.15 |
| 离线 5000 条历史首窗（20 次，128 条） | 56.55 | 74.03 | 82.87 |

最终版 `sampleWarmSessions` 在同一进程组连续新建、提问、核对两条历史并释放 100 次，100 次调用，每次释放后活动族为零，收尾两子进程退出码均为 0。PowerShell `Get-Process` 只采样对应三个 PID，按 0、20、40、60、80、100 次统计：句柄 611 → 615 后保持，工作集从 643817472 到 690348032 字节，采样最大 755396608 字节。各进程峰值之和 781570048 字节，不是同一时刻的树峰值；累计 CPU 从 6.67 至 11.16 秒。首窗按目录测试构造同一份 5000 条记录、2568192 字节主库，每次从偏移 0 取 128 条，逐轮检查修订和总数，前后主库字节不变，除准备样本外零模型调用。两组与部分分支回归并行，未计真实界面渲染；不代表跨平台或长期运行阈值。

### 本轮质量与制品

- `check:quick`、`check`、`check:types:build-surfaces` 通过。初次 Desktop 调用类断言 21 次超出原基线 19 次，已改为验证实际会话表和路径；未修改守卫。`test:quality` 38 文件、`verify:runtime-contract` 31 文件、`verify:artifact:installed` 1 文件、`test:desktop:packaging` 168 项通过。Electron Node 模式暂存三入口重跑得到 4 条消息、`operation: verified`。
- 最终定向 6 文件 57 项通过，含真实进程 16 项、传输 11 项、混合目录 12 项、存储 8 项及 CLI 3 项、Desktop 7 项。原进程五项反例及目录、授权六项由两路独立静态复核，未见仍成立的高优缺陷；保留首帧前暂时报忙的中优问题。静态复核不是第二次实跑。
- `origin/dev`（`a9c8ac8d`）对照预检和实跑均退出 0，选测时 373 个差异文件（先于最后四份计划文档），28 个成功批次累计 701 文件次通过、4 文件次跳过，含重复覆盖，非独立用例数。后端直接 11 文件，排重后首次无额外关联，选测器按原规则复核 10 文件通过。此前在性能样本建立临时目录时，一次预检与实跑发现 381、379 个变更文件，实跑在测试启动前失败，过滤日志未保留确切错误；未作为通过证据。

```bash
pnpm -C packages/runtime-node run build
pnpm -C packages/runtime-pi-durable run build
node scripts/quality/run-vitest.mjs --run packages/coding-agent/test/durable-backend/processes.test.ts packages/runtime-node/test/durable-session.test.ts packages/runtime-node/test/durable-catalog.test.ts packages/runtime-pi-durable/test/directory.test.ts apps/cli-host/test/durable-runtime-host.contract.test.ts apps/desktop/src/main/agent-runtime/durable-project.test.ts --maxWorkers=2
pnpm run test:changed --dry-run --base origin/dev
pnpm run test:changed --base origin/dev
```

## Windows 实机复验

2026-12-21，Windows x64 / Electron 45.7.0。以下均为开发隔离验收，不更改新建默认值。前文“仅暂存”“审批页面模拟”“首帧前争锁”为前一轮结论。

### 受管项目与真实窗口

在 Fresh 的本地确定性 Provider 和注册测试项目上，临时将 [Desktop 受信项目](../../../apps/desktop/src/main/agent-runtime/durable-project.ts)注入真实组合根。通过根 `verify:ui:pw` 操作键盘、模型菜单、沙盒、发送按钮和权限抽屉；Worker 用原 Pi Backend，Host 只允许本机 Responses 和向固定测试文件追加固定一行。权限触发采用确定性工具调用，真实授权判断与收据走现有协议。实验接线已移除，不是默认入口或已安装包的交互验收。

- **订阅**：首次实机建库后 `session:subscribe` 与 `session:attach` 报 `Session extension host is unavailable`，真实 Worker 回归原第 280 行失败。按实际端点回放，失败后清理转发器，保留真实端点异常。修复后真实页面首轮、续问独立显示，使用同一对进程；无本地标题端点不再请求生成标题。
- **审批**：初次自动拒绝；记录到真实主文档 `did-finish-load` 时仍在加载、3 ms 后 `did-stop-loading` 才停止加载。[回归](../../../apps/desktop/src/main/conversations/sandbox-authorization-broker.test.ts)原第 42 行收到 `deny` 而非 `allow_once`。修复后首项手动拒绝未创建目标，第二项点“允许本次”仅写入一行，第三项待批重载后仍只有一行。主文档销毁不会把批准交给新页面。
- **重载**：全局偏好为完全访问时，原受管历史未指明模式导致 `Unsupported Durable execution mode`；[服务回归](../../../apps/desktop/src/main/conversations/desktop-conversation-service.test.ts)原第 129 行为 `undefined`。修复后从全新受管项目发出首轮和待批操作，重载自动恢复原历史、沙盒、明确拒绝和零待批项；续问显示第二条回复，审计仅两次本地模型调用、零文件写入。该次重载后 Renderer 控制台 0 错误、1 警告。未将没有实际执行的跨进程冷重开算作刷新成功。
- **目录**：根、分支和断连三个回环用例原第 349 行误取离线锁，现同一组在途根临时排除。目录不完整时仍拒绝写入；未匹配路径不得用于推断不存在。不同监督组仍依赖真实排他锁。

两处独立复审反例已补回归：跨越重开开始/结束的旧扫描不能继续授予写权限，异步预留返回后再次检查（原第 436、481 行等 7 项失败）；[Preload 回归](../../../apps/desktop/src/preload/apis/session.test.ts)原第 18 行界面迟挂载得到空列表，现只投影当前文档未决审批，结算即移除。二者均不创建新的可执行队列。最后一项是自动化时序回归，不是再次人为延迟 React 的实机实测。

### 跨代 Canary（默认 Kernel）

按 [UI 验证流程](../../dev/README.md#runtime-进程级-canary)用新 Fresh 实例运行 `pnpm run verify:ui:start --runtime-canary`、`pnpm run verify:ui:status`、`pnpm run verify:ui:debug runtime-canary`；本轮设 `TENGEN_E2E=1` 抑制自动打开 DevTools。真实 Electron 及安装的 CLI 完成两代会话创建、继续、列表、待答、退出和重启。第二代保留身份、14 条消息，Skill 标记与 MCP echo 返回值均在实际模型链路中；定时、活动批量任务各一次请求，排队任务没有启动。原会话为 `conversation-v2-jsonl`，不能代替受管 Worker 上跨端与定时批量联合验收。

- 修正了 Canary 显式端点与夹具目录不一致（`LOCAL_RPC_SERVER_NOT_FOUND`）、本机 Responses 自动补版本路径（HTTP 404）、MCP 未披露就被直接调用（仅取得未加载提示）。先 `tool_search` 再核验调用和结果，保留真实工具终态校验。
- 旧脚本从 CDP 直接访问受保护的 Host API 返回 `Host API access denied`。现在仅隔离开发主窗口通过 Preload 观察无正文的状态事件，校验同一页面前后差量，正式包不启动该观察器。
- 知识库四轮：成功产页、退出中止、注入 500、正常完成未产页。第 3 轮严格验证 CLI 退出 4、`PLUGIN_ACTION_FAILED`、原轮 `AI_TRANSPORT_FAILED` 与 HTTP 500、零源文件惩罚；第 4 轮仅未产页文件一次失败、未隔离。后两轮分别收到 `[true, false]` 和 `[true, statuses, statuses, false]`，4 条处理记录、4 次扫描、成功文件 1。最终两个进程代次均正常退出，锁、RPC 端点和本机 Provider 全部释放。

### 模型与资源

- 仅授权 `DS/deepseek-flash`。原生模型路由单次无工具合成对照得到预期固定短串。独立 Debug 未播种开发模型，初次预检 `DEBUG_PROVIDER_MODEL_NOT_FOUND`；临时仅向开发预检提供该模型的内存目录后，匹配唯一 `openai-responses` 条目，但正常 Desktop 凭据接口未能提供可用凭据，`DEBUG_PROVIDER_CREDENTIAL_MISSING`，没有进入实际模型流。未换用同名近似模型、其他服务的密钥或绕开凭据边界。原生对照不证明受管付费请求、取消或恢复。
- 额外负载：一对进程、20 族并发、50 轮，首轮新建，其余按各自路径重开。逐轮检查原历史长度、同消息 ID 不串族、回复完成、释放后活动族为零；1000 次本机模型调用，耗时 34078.26 ms，打开 P95 为 376.85 ms。第 1、10、20、30、40、50 轮三进程句柄总数均为 624，工作集采样最大 906219520 字节，两个子进程退出码 0。不同于串行预热新建；不能据此证明长稳或内存无增长。

### Windows x64 制品

`TENGEN_BUILD_ENV=test`，固定 `win32-x64`，禁用自动签名，执行 `pnpm -C apps/desktop run dist:desktop --platform win --target zip,msi --publish never`。构建使用独立临时目录，结束后恢复原 Desktop、IM 构建输出。以下是最后一次重建的 `0.1.14` 测试制品，不是签名发布版。

| 类型 | 字节 | SHA-256 |
| --- | ---: | --- |
| ZIP | 213965353 | `a39968c2178cc6365f5996f0a2ed572c6b1cb1e09e94f1203a7feff559d606fb` |
| MSI | 179310034 | `2aa0d7d7f86b3f0d57ec13cfcb3cec15759ab8a036f33d69d95354624d284afb` |

- Git 的 GNU tar 误把盘符当远程主机，原始解包退出 128。修正为 Windows 原生 bsdtar，中文空格目录解包和原始 `win-unpacked` 两处均通过版本、启动器和品牌检查；再用两处版本化 `Tengen.exe` 分别跑已有离线探针，均得到 `reopened`、4 条消息、`operation: verified`。探针含持锁 Worker 强退后重开，运行在 Electron Node 模式，不是打包后 GUI。
- 只读打开 MSI File 表，解出四个 CAB，2262 个文件逐项按名称、大小、SHA-256 在 ZIP 中找到匹配，未检查安装路径映射和安装动作。未运行系统安装、覆盖升级、签名或发布。未发现 Inno Setup 6 编译器，未构建 Inno。

### 本次门禁与清理

- `check:quick`、`check`、`check:types:build-surfaces`、`test:quality`（38 文件）、`test:desktop:packaging`（169 项）、`verify:runtime-contract`（31 文件）、`verify:artifact:installed`（1 文件）通过。第一次全量守卫扫描到此次真实启动新生成的开发 CLI bundle；核实时间和路径后清理本次生成物再跑绿，没有为它添加忽略或放宽基线。
- `test:changed --base origin/dev` 退出 0，28 个成功批次，合计 709 文件次通过、4 文件次跳过，含重复覆盖。Pi 直接套件排重后无额外关联，既有选择器自动复核 10 文件通过。实跑选测时 394 个差异；补全 UI 验证文档和最终测试调整后预检 395 个，Desktop 仍为直接 55、关联 133，未漏选。Desktop 工作区单独复验 React 挂载前审批、订阅释放、历史预览及 IPC 队列 4 文件 21 项，最后一次 Desktop 类型检查和 `git diff --check` 通过。
- Fresh 和 Debug 均已停止，实验专用接线、暂存、额外解包副本已清理。9 份文档的 154 个本地链接共 77 个目标均可定位。没有使用用户历史、部署、签名或推送。

## 独立 Host 模型实测

2026-12-21，Windows x64 受管单轮补验，取代前文 Debug 缺少模型或凭据的阻断结论。未对其他模型、生产数据或日常实例发起请求。

- **真实请求**：用根 `verify:ui:start:debug` 启动隔离实例，待用户在本机配置端点并确认后，仅使用 `DS/deepseek-flash`。普通 `provider.preflight` 的本地输出过滤器因 Node 模块模式冲突失败，后从本轮 Debug 日志确认 16:02:40 `run: success`，未重发。独立 [受管验证](../../dev/tengen-debug.md#独立-host-的受管模型验证)在 16:02:58 返回 `reopened`，2 条消息、1 个文本增量、输入 35 / 输出 9 token。仅后者有本轮用量回执，不推算合计或费用。
- **实际路径**：Desktop 经现有保险库取得该模型的凭据，Host 用独占输入接收、按原网络配置流式请求；Worker 不持有端点或用户密钥。经 RuntimeHost、Pi 和 SQLite 提交后正常释放，换 Worker 按原路径打开，同消息 ID 重提后仍完成且消息未变。该轮未断言回合 ID，不将后续本地验证倒算为实付结果。Debug 已停止，用户设置保留。
- **本地故障注入**：[真实子进程回环](../../../apps/desktop/src/main/app-debug/provider/managed.test.ts)验证单次 HTTP、无重定向、静默流撤权、错误绑定零请求和重开复用非空 `turnId`。不支持文本与退役服务商均拒绝。独立复核原第 91、110、158、160 行共 5 项红：缺身份校验、撤权后残留目录、两种不兼容模型误入选、代理等待撤销超时。修复后受管 9 项、原模型预检和目录 12 项通过。没有为复核再次发付费请求。
- **退出证据**：[监督器](../../../packages/runtime-node/test/durable-supervisor.test.ts)覆盖 Host 独占输入、超限、断管、超时、退出、换代与撤销。二次复核中普通关闭先进入排空、再硬撤权时，原第 131 行收到 `Connection revoked`；现在普通排空仍报失败，强制退出按实际清槽确认，不能用 `kill` 当退出回执。最终监督器 27 项和会话 11 项通过。
- **本轮门禁**：`check:quick`、`check`、`check:types:build-surfaces`、CLI `verify:runtime-contract`（31 文件）、`verify:artifact:installed` 和 `git diff --check` 通过。一次并行运行中原 `image-gen` 套件准备超过 10 秒；单独运行原插件 6 项全过，未调整超时。最终 `test:changed --base origin/dev` 按 405 个差异选测，退出 0，28 批共 710 文件次通过、4 文件次跳过（含重叠）。Pi 排重后单独复核 10 个文件通过。7 份相关文档的 134 个本地引用均可定位。
- **边界**：Debug 单次验证不是 CLI 发行能力，不支持用户提示、工具或持久路由。测试仅证明指定模型独立文本调用与完成后重开；共享 Host 的逐租约撤销、生产多轮、真实在途网络中断仍需单独验收。此前 Windows 包不含本次后续改动。

## 多轮 RPC 复验

2026-12-21，阶段对照 `7596ab6fc62ef0d0d207031e4307f41efc5b9d83`。本轮是受信文本组合，非默认路由、非原 Debug 单轮能力。真实 Node 子进程、普通 RPC、Pi 和 SQLite，网络使用隔离的本机 HTTP Responses，不读取用户配置或发起付费调用。

- [CLI 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)：原编译器拒绝 `text-host`；接入后两族各发送一轮，A 的第二轮等待服务响应时撤权，服务端观察到连接关闭。B 在原组带着首轮问答续问，关闭整组再按原路径重开，4 条消息恢复，续问后 6 条；同消息 ID 重提仍是原非空回合 ID。共 5 次 HTTP（含被撤销的一次），没有为重提或拒绝的请求再次联网。回环回复按合成费率核对用量，不是实际费用。
- **首次启动和权限**：独立复核发现未建目录时 `realpath` 在文本绑定原第 12 行返回 `ENOENT`。直接提前 `mkdir` 又会在原 RPC 测试第 116 行创建缺失的工作区。现先核实工作区与会话目录最近已存在的祖先，拒绝目录别名，再创建会话目录并复核物理路径。缺失工作区、联接点均不新建路径或请求凭据。缺少预授权 ID 明确拒绝。未知族曾在原第 202 行留下 `.session-admission-*`，现预留检查后、派发前再次核对权限，明确未派发时释放预留。
- **撤权与恢复**：[租约进程测试](../../../packages/runtime-node/test/durable-lease.test.ts)原第 63、123、160 行出现已撤权仍可挂接、旧历史仍可读、回调撤权后当前帧仍继续投递。修复后静默模型中止、同组其他族继续、两端 PID 不变。释放仍走监督口；重开新信号不受旧信号影响。
- **目录**：[目录授权](../../../packages/runtime-node/test/durable-catalog.test.ts)覆盖交锁前后、离线读取期间撤销及摘要隐藏。CLI 原第 246 行交锁后仍返回旧消息；原第 297 行即使主体变化，目录也会在 Worker 核验前返回预览。现在受管文本的离线选路只返回归属和排序所需字段。控制端与 Host 端点不一致、两端一起改为同名新端点、改主体三种情况下均拒绝原路径恢复。一次测试中 Windows 离线副本暂存目录改名返回 `EPERM`，未放松校验或把该错误当作身份拒绝；另行重跑通过，文件占用原因未确认。

- **门禁**：质量合同 154 项、Runtime 目录/租约/会话/监督器 65 项、CLI 运行时合同 31 文件和离线安装通过。`test:changed --base origin/dev` 按 409 个差异选测，退出 0，28 批共 711 文件次通过、4 文件次跳过（含重叠）。最后一次目录前置校验修正后，CLI 定向 5 项、`check:quick`、`check`、`check:types:build-surfaces` 及 `test:changed --base 7596ab6` 全过；后者覆盖阶段提交后的 25 个变更路径，含 Desktop 单轮 Debug 回环。

## 桌面双轮与进程池

2026-12-21，仍以 `7596ab6` 为对照。用户已授权后续 `DS/deepseek-flash` 实测，授权范围和安装限制见[总计划](README.md#本次验收范围)。下列分组有重叠，测试数量不累加。

### 真实模型与工具

- 隔离 Debug 的 `provider.durableMulti` 创建两代 [DesktopRuntimeHost](../../../apps/desktop/src/main/app-debug/provider/managed-conversation.ts)，每代 Host 至多一次派发。最初配置检查因专属请求头拒绝，没有出网。复用同供应商的非认证头后一次真实执行返回 `DEBUG_MULTI_TURN`，当次费用和具体失败轮次不能从该错误确认。未自动重发。
- 用回环 SSE 复现专属头未交付（原模型测试第 102 行），以及回答含推理块时第一轮完成、重开后续问失败（原验证入口第 105 行）。改为只允许同一绑定的验证专属头，禁止覆写 Host、授权和 Cookie；保留原始 Pi 历史，下一轮只转交可见回答和已绑定工具块。11 项模型测试通过。不将回环复现视为对真实失败原因的唯一证明。
- 获用户确认后新建隔离会话复验，`status: reopened`、`sameTurn: true`、4 条消息，合计输入 81、输出 22 token。两次固定合成请求，中间关闭整个进程组，重开并重提第一轮复用非空回合 ID，随后续问成功。仅统计这次成功运行，不含失败尝试。已停止 Debug 并核实 `running:false`。不代表付费工具、插件或普通窗口已切换。
- [桌面受管项目联测](../../../apps/desktop/src/main/agent-runtime/managed-project.test.ts)使用真实独立编译的 Host、Worker、只读目录线程和回环 Responses。原第 191 行模型工具回合失败；修复后拒绝时结果不含文件正文，单次批准后 Host 通过 S1 读取指定文件，工具结果回到模型，重复同 ID 不再申请或发请求。原第 183 行合并原生目录时撤权仍返回首条正文，现交付前复核。当前只支持预先指明的单个项目根文本文件，不能代替全套 Coding Agent 工具。

### 真实消费入口与故障

- [多 Worker](../../../packages/runtime-node/test/durable-pool.test.ts)：原第 45 行没有按族路由。现单 Host 固定预热 1–8 个 Worker，默认 1，全组最多 32 个绑定。真实 SQLite 持锁、断连后旧进程仍存活（原第 168 行过早失去归属）、单槽强退重开、同槽分支争写、并发独立重启、后槽握手失败回滚和熔断均有回归。双角色启动输入按代独立签发，拒绝跨角色和重叠缓冲。池、监督、租约、会话及目录 5 文件 80 项通过。
- [Batch 与镜像](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)：一任务一受信沙箱绑定，原 work 指令、项目临时目录及预选模型不可被替换。中止原第 170 行误记失败、冷重开原第 176 行失败、拒删原第 224 行仍清理。独立复核又发现准备期间停止仍派发、恢复预检丢身份、项目级递归删除绕过限制、启动及暂停回执早于落盘（原第 309、328、344、354、377 行）。修复后先串行原子保存受管身份再交付事件，丢失写入权限时不派发，停止保留路径及产物。普通 JSONL 仍合并保存。7 文件 65 项通过。移动镜像经实际服务读历史、跟踪与中止；缺少交互策略的主动打开、要求完全访问的 Scheduler 仍明确拒绝，不计成功执行。
- [IM 文本合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)：先在普通 RPC 限制原第 150 行被拒绝；现仅受信 `imText` 支持原 `im-claw` 场景。用真实 JSONL 帧和本地模型验证 `get_state` 返回原路径、关闭重开、流中 `abort`、后续续问、拒绝不支持命令。原第 423 行附图追问在忙时会错误入队；现写入 Inbox 前核验产品输入，并验证同 ID 可重新提交文本。不开放附件、本机 Shell 或跨会话切换；不是外部 IM 平台验收。
- [Windows 副本恢复](../../../packages/runtime-pi-durable/test/scratch-recovery.test.ts)：临时占用与取消原第 63、81、95、126 行失败；还原目标被替换为另一合成族硬链接时，即使事后报错仍改写了对方（原第 181 行）。现写入前核验已登记的主文件与相邻文件，仅在持有原排他、身份未变、目标仍空缺时有限重试临时空槽改名，不重放执行；退休后仍复查源（原第 227 行）。此为 Windows 错误码注入与真实 SQLite 验证，未定位上次占用者。绑定离线接口在同一静止副本检查 owner，异主体只返回无正文身份。

### 六入口 Windows 测试制品

2026-12-21，本机 Windows x64，Electron 45.7.0，测试构建、关闭签名、`--publish never`。这是 `7596ab6` 后工作树第二轮实际构建，含本轮受管输入与批次修复，不与早期同版本制品混用。此前 `release` 和桌面、网关 `dist` 已还原；下列两项保存在 `apps/desktop/release/m3-verification/`。

| 制品 | 字节 | SHA-256 |
| --- | ---: | --- |
| ZIP | 220080521 | `48d712787ae838ee74596bdbdd8ce2c686ca446a29f78805f8aa745060b1238d` |
| MSI | 184327926 | `308287cb1321f6cd24771e04c87cf8bdf270d325612abdb338d812a72040980b` |

- 原始解包与中文空格目录 ZIP 解包均通过版本布局、品牌和六项独立入口字节核对；两处启动原离线探针均返回 `reopened`、4 条消息和 `operation: verified`。前一构建的 ZIP 摘要与记录一致，其自身探针仍可运行。属于同版本不同构建在隔离样本上的验证，不等于旧构建可接管新库或跨版本升级成功。
- 只读打开 MSI，提取 4 个 CAB。Windows Installer COM 返回单字节字符串，先转为字节；对单文件 CAB 显式指定目标名。全部 2265 项按名称、长度、SHA-256 在 ZIP 逐项匹配，含六项入口。未调用系统安装、管理安装或升级动作。
- 包内 Electron Node 模式加载本地控制面和包内 `text-host`、`text-worker`、`durable-directory`，外部服务为回环 SSE。20 族按 9/11 分到两个 Worker，单 Host，100 轮，2000 次实际 HTTP。启动至全部握手 2459.50 ms；从每轮并发发起到逐会话返回，P50/P95 62.89/165.67 ms。强退一槽，另一槽 PID 不变；原路径恢复该槽全部 11 族，重提最后消息不增加 HTTP；4 个新旧子进程均已退出，离线重新核实 20 族。11 次四进程合计句柄在 1027–1029，工作集由 441913344 升至 802877440 字节，不能以短压证明内存平稳。测试时真实制品自带 Node，不是已安装应用的端到端 UI。

- 对照：从中文路径下的同版 ZIP 运行，保持一 Host 两 Worker，反复创建 20 个隔离会话、每会话发送 10 次、全部释放并核实活动绑定归零。30 批、600 个会话周期、6000 次合成 HTTP，耗时 35297.55 ms。7 个释放点的四进程句柄合计 907–909，工作集依次为 482676736、664551424、694185984、735768576、723374080、739303424、747552768 字节。再开 20 族后强退一槽，11 个原族重开、20 条目录可读。仅为短时压力对照，不能由句柄稳定推断内存无泄漏。

### 本轮质量门禁与裁决

- `check:quick`、`check`、`check:types:build-surfaces`、`verify:runtime-contract`（31 文件）、`verify:artifact:installed` 和 `test:desktop:packaging`（169 项）通过。外部依赖回环联测与真实调用分开记录。`test:changed --base 7596ab6` 与 `test:changed --base origin/dev` 均退出 0；后一项按 424 个差异选测，28 批 717 文件次通过、4 文件次跳过。Pi 直接测试排重后相关测试无文件，选择器重新验证 11 文件通过。各组有重叠，不累加成独立测试总数。
- 曾经从 Desktop 工作区触发动态入口时引入整个 CLI 导致 HTML 导出解析失败；在 CLI 内提供独立绑定子导出并同步源码映射。隔离 Debug 生成的 CLI 临时包被全仓扫描误报，核实生成时间、路径和文件身份后仅清理该缓存，未修改守卫或基线。
- 本地 SSH、WSL 和远端工具模拟 9 文件 139 项通过、5 项跳过。跳过的 5 项要求 POSIX 版 helper，Windows 上测试构建函数明确不生成它。无真实远程资源。M3 完整工程验收仍未通过，不能把拒绝能力的负向测试计成支持该能力。

## 受管项目读写与批次产物

以 `3c4a868` 为对照。Windows x64、Node 24.24.0、pnpm 12.29.0。主路径使用本地 Responses 回环、独立编译的 Host/Worker、真实 Pi SQLite、桌面审批 Broker 和隔离工作区。没有请求付费模型或启动日常 Desktop；上一轮的 DS 双轮和 Windows 包均不作为本次新增工具的验证。

- [Desktop 组合回归](../../../apps/desktop/src/main/agent-runtime/managed-project.test.ts)：原第 272 行首帧未披露新建工具；现同一回合读资料 → 模型收到正文 → 单独批准新建 → 工作区出现指定内容 → 返回 `created`。重启后改变目标不能接管原库；同一消息重提沿用原回执，即使已移走产物也不补写。额外路径、超出 16 KiB 的多字节输入、失效页面批准均无新文件。
- 读取时先固定精确目标与修订。原第 252 行在审批中替换源文件后模型收到替换内容，现拒绝。精确路径查询原第 338 行撤权仍返回 `private preview`，现只返归属。独立复审发现工作区被移走时授权复核异常误报结果未知，原协议调用在 `peer.ts:386` 拒绝；现对明确尚未发布的授权失效返回失败，恢复原目录后可继续问答。
- [CLI 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)：原第 133 行 IM 请求在启动后才报握手失败，现启动前拒绝新建能力。无审批端不写入；按主体、族、目标和内容摘要批准后成功新建，重提不补写。异主体离线选路原第 352 行返回可恢复行；现保留存储端绑定判断并在打开 Worker 前拒绝。
- [Batch 实际服务](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)：首次验证允许和拒绝两例均在原第 301 行缺工具。修复后批准才创建顶层文件，拒绝时按配置报告缺失。原第 344 行出现另一写者抢建后仍将任务标为完成的情况；现要求本回合已提交的工具成功结果与实际文件同时满足，不以模型结束或同名文件代替成功。只检查验收时文件存在及名称匹配，不承诺发布后文件未被其他进程修改。
- [S1 发布](../../../packages/runtime-node/test/coding-suite/write/local-file-mutation.test.ts)：原第 40、63 行等 4 项失败，旧接口可能覆盖已有文件或跟随链接。仅新建模式拒绝占用、链接、目录、审批竞争与撤权；原覆盖合同不变。[收据强退](../../../packages/runtime-node/src/durable-operations/recovery.test.ts)在真实子进程完成独占发布后、写入终态前退出；重连仅能查到 `unknown`，移走文件后提交同键仍不执行。该验证在 S1 和 OperationHost 边界进行，不是打包 GUI 强退演练。

**本轮门禁**：`check:quick`、`check`、`check:types:build-surfaces`、`verify:runtime-contract`（31 文件）、`verify:artifact:installed`（1 文件）通过。`test:changed --base 3c4a868` 按当时 25 个差异选测，7 批 88 文件次通过；之后仅补充本验收记录。另跑 9 文件联合回归通过，覆盖 CLI、Desktop、Batch、受管写入、Operation 收据、原跨进程操作与动态选测。专项与增量有重叠，不与上轮全分支数据相加。

## 受管批次与历史首屏

2026-12-22，沿用 `3c4a868` 工作区对照。以下均为隔离回环，未使用日常数据、付费接口、真实移动设备或系统安装。之前的安装包与 UI 证据不覆盖本轮修改。

- [原产品展开](../../../packages/coding-agent/test/runtime-core/prompt-resource-resolver.test.ts)：原第 83 行缺少静态入口，原第 95 行 YAML 错误暴露解析上下文。现在复用产品技能块与原输入准备器，正文仅在本轮模型上下文中出现，异常不携带文档片段。拒绝 Hook、空正文、错名与超限材料，不因旧名称含大写或下划线拒绝原有资源。
- [Batch 服务](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)：原第 285、303、326 行分别未完成、首发拒绝及无校验；原第 698 行未绑定选择误报结果未知。现在受管实例首发与重开都核对选择，真实 Worker 分别验证审批时更改磁盘内容、同名换版、撤销配置、普通续问及伪造引用。仅对已知配置不符给出明确拒绝，传输异常仍不能推断执行结果。
- 原第 349 行无文本继续仅有 1 次请求，放开专属批次后原第 357 行缺少原引用。原第 385 行文件已创建但重开继续结算失败，原第 411 行继续中止误记为失败。现覆盖连续两次已确认的模型失败、关闭与重开、失败前或继续中创建产物、单次审批及工具提交、继续中止、后续新输入不能借用原产物。[后端](../../../packages/runtime-pi-durable/test/product.test.ts)原第 238 行换版仍可继续，现拒绝并保留原失败轮。原产品与插件效果、队列及会话联合回归 5 文件 85 项通过。
- [离线窗口](../../../packages/runtime-pi-durable/test/offline.test.ts)与[临时副本](../../../packages/runtime-pi-durable/test/scratch-recovery.test.ts)：原第 204、233、257、97 行分别取到前页、漏大行、未拒绝非法选项或错取首项。6 文件 94 项通过，含修订、附件、权限、分支隔离及大行绝对偏移。一次窗口一次快照，仍扫描原历史，不代表底层稀疏读取。
- [混合目录](../../../packages/runtime-node/test/durable-catalog.test.ts)原第 577 行尾页上限丢失；[Desktop](../../../apps/desktop/src/main/agent-runtime/managed-project.test.ts)原第 272 行与[预览](../../../apps/desktop/src/main/conversations/history-preview.test.ts)原第 44 行缺入口。现在 44 条中交付最新 40 条，活动与离线相同，正式读取仍为 44 条。快切、撤权和关闭原第 338、360、376 行线程数为 4、3、4；修复后分别为 1、2、1，含在途最多接纳四项。该测试不证明日常交互 Profile 可正式附着。
- [移动镜像](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)原第 655、663 行走全量，原第 726 行未传播拒绝。镜像与转录 34 项通过。另经真实 Desktop 服务、目录线程和两代会话验证最新两条、向前游标及撤权不回退；没有修改手机协议或开放主动发起。

**本轮门禁**：Desktop 测试原第 50 行 `Promise.withResolvers` 超出当前 TypeScript 目标，改用既有 Promise 构造方式；未放宽守卫或调整环境。`check:quick`、`check`、`check:types:build-surfaces`、`verify:runtime-contract`（31 文件）、`verify:artifact:installed`（1 文件）、`test:changed --base 3c4a868`（51 个路径，5 个工作区，11 批 148 文件次）通过。测试批次有交集，不作为独立套件总数。9 份文档 209 个本地链接、96 个目标可定位。

## 模型上下文与长回复

2026-12-22，以 `3c4a868` 为工作区对照。本地 Responses 回环，不使用外部模型。子入口必须配套更新，不复用前述旧 Windows 包作本轮证据。

- [Desktop 两代会话](../../../apps/desktop/src/main/agent-runtime/managed-project.test.ts)：原第 283 行，两次各含 74000 个 ASCII 字符及多字节字符的输入，重开后第二轮从 `completed` 变成 `failed`。改为一次请求、反向取页后通过。相同消息 ID 仍返回原 Turn，两次 HTTP 请求，第二次正文含两轮输入及首轮回复。输入阶段 `check:quick`、`check`、`check:types:build-surfaces`、CLI 合同及安装验证、`test:changed --base 3c4a868`（56 路径、5 工作区、11 批 151 文件次）通过。
- [上下文合同](../../../packages/runtime-node/test/durable-model-context.test.ts)：原第 155 行取消和撤权仍等待迟到页，原第 177 行四个 4 MiB 请求占满预算后仍派发第五次取页。现在立即停止等待、归还缓冲额度；无效内容、错页、跨连接或撤权不领取凭证、不派发模型。预算限制传输缓冲，不代表进程工作集上限。
- 输出阶段 Desktop 原第 290 行长回复报 `failed`，[Worker 订阅](../../../packages/runtime-node/test/durable-session.test.ts)原第 86 行首次超帧发布即返回 `false`。两个方向接入[事件分片](../../../packages/runtime-node/src/durable-protocol/event-pages.ts)后，约 168000 字节正文逐字通过增量、模型终帧、提交、重开和续问验证。原第 304 行 HTTP 回环逐块解码破坏跨块 Unicode，改为 UTF-8 流解码；保留完整正文断言。原第 132 行慢观察者还能接收第五个 3500000 字节正文，增加未确认字节限额后须等 ACK。
- [故障注入](../../../packages/runtime-node/src/durable-protocol/faults.test.ts)包含旧握手、重复、错序、短页、穿插、错误代次、摘要、超限、撤权及超时。协议与模型 5 文件 82 项通过；增加慢观察者字节限制前，真实子进程、池、CLI、Desktop 和产品恢复 9 文件 142 项通过。

- 输出阶段门禁：`check:quick`、`check`、`check:types:build-surfaces`、CLI 31 文件合同及 1 文件安装验证、`test:changed --base 3c4a868`（61 路径、11 批 151 文件次）通过。独立复核后另复现四项 3500000 字节上下文已传完但模型未结束，第五项在 `model.ts` 原第 264 行误报额度不足。末页编码后立即清零和归还，重建 runtime-node、2 文件 27 项及对应 `check:quick` 通过。

单个用户命令仍有物理帧限制；没有验证任意大附件、无限输出或跨设备长稳。只在完整事件上推进原订阅序号；回退须成组替换，不根据断连重发请求。

## 批次多产物

2026-12-22，[真实服务合同](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 547 行：无绑定时目录里的旧 `answer.txt` 导致任务错误完成；原第 561 行：双目标不被接受。已验证未绑定产物失败、两个目标逐项审批、第二项拒绝且同名文件存在不能冒认，以及首项成功后模型 400、换序重开拒绝、原清单冷继续只创建第二项。后者共 4 次回环 HTTP、2 次审批、2 条工具结果，不重写首项。空清单、大小写重名、越界路径、设备名、超过 8 项均拒绝。[普通 CLI 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)验证未授权的多目标和单复数混用在签发前拒绝；本轮新增与关联用例共 6 项通过。

独立复核后追加：原第 606 行无文本继续、删除任务和整批删除均误受理，原第 803 行终态写失败先发成功再发失败。现在审批拒绝后正常停机但产物缺失时，禁止把已正常结束的轮次送去 Pi 继续；保留原错误、路径及首项。受管任务及产物不会被单项或整批删除绕过。完成事件等原子写成功后再发。与原插件及旧执行器联合验证 3 文件 45 项通过。另测同帧逆序双工具混合裁决，以及 `file` 单文件在 `files` 同一项原地冷继续，2 项通过；不是旧版本安装包联测。

分支门禁：`check:quick`、`check`、CLI 构建面、运行时合同与离线安装通过。首轮 `test:changed --base origin/dev` 的后台命令在原第 370 行超过 5 秒，单套件 18 项及第二轮该批 74 文件通过；第二轮 Desktop 原插件 Vite 预载在第 82 行超过 10 秒，同时命中上述四个修复前用例。未改超时或断言。修复后按仓库 Windows CI 并发设置执行 `CI=true pnpm run test:changed --base origin/dev`，437 路径、28 批 718 文件次通过、4 文件次跳过；排重后无匹配的 Pi 测试按原选择器去掉排除项复核通过。不能据此断言两次超时根因或本机高并发稳定性。

只验收本输入成功提交并在任务根目录存在的预选普通文件。仍是按原产物模式验收，不代表任意格式生成、产物内容审计、文件发布后的持续身份保证或多任务调度验收。未使用真实端点、日常数据或系统安装。

## 批次源材料

2026-12-22，`3c4a868` 后工作区。[专属批次](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 576 行三种场景均没有读取审批。现验证源与工作区同名、允许、拒绝、审批期间替换、签发与当前任务来源不符、目录互相包含、关闭后换源目录对象，以及已提交读取后冷继续。6 项定向测试通过。冷继续中使用原已提交材料，不从磁盘重新取得新版，生成同名文件只写任务目录，源文件保持新版；授权顺序为一次源读取、一次独立新建。模型使用本地回环，不验证外部系统或日常入口。

只允许宿主在独占任务里预选一个源文件，依旧使用既有读取工具和 16 KiB 受管结果上限。不是授权整棵目录、自动扫描、多源选择或远端读取。普通项目、IM 及 JSONL 入口不新增源目录能力。

源材料改动的 `check:quick`、`check`、`check:types:build-surfaces`、CLI 运行时及安装合同和 `CI=true pnpm run test:changed --base 3c4a868`（63 路径、5 工作区）通过。核对 10 份文档 256 个本地链接、117 个目标。

## 批次启动期保护

[受管任务测试](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 904 行等待首次会话创建回执时删除任务错误返回成功，原第 907 行沙盒检查或创建回执在途时中止仍各发出一次模型请求。[调度器](../../../apps/desktop/src/main/batch-tasks/batch-task-executor.ts)现从占用槽时跟踪中止信号，取得 Session 前保护目录。未开库可以重新启动；迟到的新建回执保留路径并暂停，等待明确输入才续问。复验首次改名、既有 JSONL、关闭等 6 项；`check:quick`、`check`、Desktop 定向 `test:impact`（直接 1、关联 47 文件次）通过。此处仅为单任务生命周期证据。

## 批次多任务隔离

`3c4a868` 后的[批次消费测试](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 897、911 行项目启动拿不到任务对应的宿主；移除测试预建目录后原第 917 行应有 2 次请求，实际为 0。现由受信组合根按任务选取实例，首次使用时创建核准的单层根。三个任务使用同一项目队列、并发上限 2；缺少最后一项的路由时没有部分启动。停止一项只给第三项让位。三个宿主全部关闭后按原路径重新打开，三项完成，共 6 次回环请求，每项 2 条用户消息。

同名源文件和输出验证共 9 次回环请求、6 次审批；中间任务拒绝新建，另两项成功，模型不收到兄弟任务的源内容。原第 934 行撤销路由后整批停止仍留下两个运行中任务；现先撤下队列，再按在途实例中止，两个任务暂停、第三项未启动。原第 947、950 行丢失状态回执时会尝试普通建会话、删除或重试；现保留专属目录和已有文件，不回落 Kernel。定向 2 文件 15 项通过，含原 JSONL 入口。以上为隔离注入测试，不是默认入口、无限并发或宿主池资源回收验收。

`check:quick`、`check` 通过。首轮 Desktop 影响测试原第 1032 行出现预期前两项、实际第一和第三项启动，未记录第二项退出原因。新增失败事件诊断后，三项多任务用例连续 5 次独立运行及 `CI=true pnpm run test:impact`（直接 1、关联 47 文件次）通过，未放宽断言与超时。单次异常根因仍未确认，不据此推断长稳通过。

独立复核后，原第 1176、1178 行分别复现临时目录冲突、模式拒绝后仍创建专属根；原第 1199 行停止后改名未返回，明确继续却没有入队；原第 1225 行等待提示词准备时停止，原请求仍发出，两项共 2 次而不是 1 次。专属根改在任务策略、模式和临时目录核对后创建；已有根不删除。旧执行链收尾时，明确继续在原队列等待同一槽释放。受管提示使用现有可取消的 `promptWhenAvailable` 入口。定向 16 项通过，包括修复后重试、已有空目录保护、停止后只派发后继项和原路径继续。

复核修正后 `git diff --check`、`check:quick`、`check` 及 `CI=true pnpm run test:changed --base origin/dev` 通过，437 路径，28 批 718 文件次通过、4 文件次跳过。Pi 排重空匹配按选择器复核通过。核对 10 份文档的 262 个本地链接及 118 个目标。未更新 Windows 测试包或进行系统安装。

## 批次进程回收

[单槽实测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 997 行：受信调用方预建并借出三个独立实例，三次发送前观察到的存活子进程为 2、4、6。调度器不能擅自关闭借来的实例。改用显式 `createDedicated` 工厂移交所有权，取得槽后才创建，收尾等原实例 `close()` 成功后再让位。实测为 2、2、2，三项共 3 次回环模型请求，6 个子进程退出码均为 0。该测量是每次发送前的进程数，不代表进程内存峰值。

停止整批时撤回等待项，不创建其宿主；运行项暂停并释放，显式续问沿用原路径，两代共 4 个子进程正常退出。新建成功、模型 400 后冷继续沿用原操作库，只有一次审批、一次产物，删除被拒不拉起新实例。注入一次关闭失败时原第 1069 行整批停止后仍存活 2 个子进程；现保留原实例与槽，项目停止重试回收，不重发已经完成的任务。定向 2 文件 11 项通过。未模拟永久无法关闭、外部服务接管或真实系统升级。

整套影响测试原第 1082 行出现完成状态先于关闭失败，停止后仍有 2 个进程。独立阻塞关闭回执时原第 1091 行项目停止误报成功。现停止项目等待占用槽的原实例，即使业务已经完成；关闭失败明确返回，再次停止只重试回收。定向 2 文件 13 项通过，`git diff --check`、`check:quick`、`check`、Windows CI 并发下 Desktop `test:impact`（直接 1、关联 46 文件次）通过。

## 移动镜像中途接入

[真实子进程联测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 1630 行，推理开始后才连接的镜像没有订阅；原第 1631 行，先连接的镜像又误把旁观订阅当成交互打开许可。现按可读目录 ID、活动路径和当前宿主三者一致才旁观，交互打开和发送仍经产品入口。断连后新镜像只跟踪原轮，中止得到取消终态，模型仅派发一次。另在受管新建等待桌面审批时接入并中止，迟到批准没有写入。

[镜像服务](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)原第 896、911、926、894 行分别复现旧目录迟到重新登记、路径变化读到其他正文、错误会话消耗问题、迟到创建恢复订阅。现按原路径、待处理问题和镜像代次校验，未附着不返回中止成功。3 文件 44 项定向通过。使用本地镜像请求，不是手机实机、手机裁决沙盒权限、完整交互产品配置或网络长稳验收。

本轮 `git diff --check`、`check:quick`、`check` 通过；Windows CI 并发下 Desktop `test:impact` 直接 2、关联 44 文件次通过。

在用户回显或运行状态广播中断开最后一个连接，原第 899 行两种时序下仍派发旧输入；问题广播期间重连，原第 922 行还会补发上一代等待提示。现每次等待返回后复核原订阅、会话路径和待答身份，旧输入没有派发，新连接可显式发送并回答仍有效的原问题。已派发轮次不因镜像断连自动取消或重试。镜像和历史分页 2 文件 42 项通过。

`3c4a868` 后阶段提交：`f6e0be80` 分片传输、`5259d0db` 恢复与窗口、`dd825123` CLI、`3bc1cf1b` Desktop、`6b103b17` 镜像广播竞态。最后一次修复后 `check:quick`、`check` 和 Windows CI 并发的 Desktop `test:impact`（直接 1、关联 45 文件次）通过。上述测试集合有重叠，较早的全分支和安装包结果不代表这五次提交已重新打包。

## 在线尾部投影

`3713344c` 后，[目录回环](../../../packages/runtime-node/test/durable-catalog.test.ts)原第 654 行：5000 条单链取末尾 1、40 或 128 条仍读取第一条消息正文。现每个同步视图首次按 ID 和父边检查完整结构，只在单链且尾段一条对应一个可见位置时局部转换。三种页长与全量结果截尾一致，探针未触及第一条正文；完整读取仍访问该正文。刷新视图后换分支、非末尾活动叶、隐藏续接、压缩、标签和多行拒绝均按原投影计数。

[真实 Desktop 预览](../../../apps/desktop/src/main/agent-runtime/managed-project.test.ts)22 轮共 44 条，在线 40 条与关闭后授权尾页相等，换主体或撤权拒绝。本轮仅优化已同步视图，首次结构检查和临时 ID 集合仍随总行数增长；不是按需同步首帧、任意大历史或常量内存保证。

`runtime-node` 构建、目录 30 项、上述 Desktop 预览、`check:quick`、`check`、`git diff --check` 和 `test:impact`（直接 1、关联 6 文件次）通过。

## 移动查看与终态交付

基线 `05f004d3` 的构建类型、CLI 运行时合同（31 文件）、安装产物探针（1 文件）和 `CI=true pnpm run test:changed --base origin/dev` 通过。分支选测 438 路径，28 批 718 文件次通过，4 文件次跳过；Pi 排重无剩余后原选择器复核 11 文件通过。以下修复晚于本次全分支验证。

[苹果端](../../../apps/mobile/client-apple/TengenKit/Sources/TengenKit/App/AppModel.swift)和[安卓端](../../../apps/mobile/client-android/shared/src/commonMain/kotlin/org/tengen/android/domain/work/DesktopMirror.kt)都先打开再取历史。前述旁观测试直接请求历史，不能证明原客户端能进入详情。[受管联测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)按 `list → open → history` 顺序在原第 1673、1706、1732、1768 行被交互策略拒绝。现查看重新核对原项目、目录身份和读取权限，不创建会话或授予发送、配置权。中止原轮与桌面审批取消仍有效。测试只模拟两端请求顺序，不代表移动应用实机或主动发起模型轮次。

原第 1641 行正常与失败两轮的结束事件均为空；[镜像服务](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)原第 1075 行固定订阅三轮收到四条结束消息，第 1095 行自动旁观两轮收到零条。Runtime 同步移出运行集合后才发出结束事件，镜像现等该次同步通知结束再释放旁观订阅。按原会话键核对 `turn_end` 和成功、失败、中止之一；同拍下一轮及旧轮迟到信号另有回归。3 文件 50 项定向通过，补齐错误来源后镜像 31 项及 Desktop 类型复验通过。

本轮 `git diff --check`、`check:quick`、`check`、Desktop `test:impact`（直接 2、关联 44 文件次）通过；核对 10 份文档的 278 个本地引用与 120 个目标。

## 手机断连与桌面审批

在 `0efb6a6a` 后，[受管联测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)通过两端 `RemoteConnection`、`DesktopRemoteDeviceHub`、镜像和真实 Host / Worker 传递请求。使用内存传输、回环模型和隔离目录；离线宽限期置零，以确认最后一条链路断开、镜像释放后才从原事件水位恢复。

- 手机离线时桌面批准一次，重连后按原会话键读取历史及 `tool.result`。移动已生成文件、关闭宿主后按原消息 ID 重提，仍返回原轮次，不补写；总计一次授权、两次模型调用。
- 审批中重连并从手机中止，只收到一次 `turn_end` 与一次 `aborted`，事件序号连续，无手机答题事件。桌面迟到的允许不写文件，总计一次模型调用。

两条定向路径、`check:quick`、`check` 与 Desktop `test:impact`（受管消费者完整测试文件）通过。只验证手机查看、中止与桌面审批的组合；没有向手机委托沙盒审批，未验证移动应用实机或主动发起交互轮次。

## 远程任务归属与退出证据

[跨进程联测](../../../packages/runtime-ssh/src/durable-remote-command.test.ts)由真实 Node 子进程以 Worker 角色发出 `operation.start/get/cancel`，测试进程运行 Host 端、SQLite 收据、已注册的后台命令工具和会话任务存储。命令与目录固定在 Host；只在本机模拟审批裁决、SSH Helper 的进程通道和普通 SSH / WSL 的执行器。未连接外部主机、未启用生产远程路由，也不等同于完整 Pi 会话和独立 Host 同时重启。

- Helper 日志断开后从原偏移续读，强退请求进程，新代先查到 `running`。完成路径偏移为 `0,3,3,6`，输出为 `onetwo`。停止回执丢失时新通道只查同一任务，启动和停止各一次；硬撤权后新代不可取结果或重新启动。
- 普通 SSH / WSL 已派发却没有退出回执时，原键查询、取消和重提均为 `unknown`，变更目标拒绝，每个场景只派发一次。不能从本机通道关闭推断远端进程停止。
- 旧实现经注册工具在原第 227 行把已退出任务的 `succeeded` 记成了 `cancelled`。[监督器回归](../../../packages/runtime-ssh/src/ssh-command-supervision.test.ts)原第 82 行把退出码 0 和 7 都交付为 `undefined`，第 101 行在已有退出记录时仍发出 `proc.kill`；[后台任务回归](../../../packages/runtime-node/test/coding-suite/command/background-command-lifecycle.test.ts)原第 244 行把两种结果都记为 `killed`。只修退出码时联测原第 230 行仍缺最后两次读取。现在仅在发出停止命令前已核实退出时保留真实结果，按原偏移与解码状态收尾；日志超时、身份或退出码冲突时保留未核实记录。原本地调用不变。

`runtime-node` 与 `runtime-ssh` 构建、`check:quick`、`check`、`git diff --check` 和 `test:impact` 通过（Node 1 + 36、SSH 2 + 4，共 43 文件次）。核对四份变更文档的 147 个本地引用与 75 个目标。

## 共享监督口高周转

`7fe96093` 对照 `origin/dev` 的 `CI=true pnpm run test:changed --base origin/dev` 通过：440 个路径，28 批共 719 文件次通过、4 文件次跳过，含 Pi 排重后自动复验。该基线包含移动协议和远程命令修复，不含以下变更。

- 旧实现同一监督口每次自动挂接与释放消耗两个普通键。串行真实进程第 2049 次挂接报 `busy`，两端仍就绪、活动绑定为零。双槽每批 32 项，第 65 批 16 个容量错误、16 个回滚失败，残留 3 和 13 个绑定，正常关闭失败。保留一个 SQLite 写者的对照组也无法正常释放。不是并发限额或 SQLite 写锁耗尽。
- [池回归](../../../packages/runtime-node/test/durable-pool.test.ts)与[协议回环](../../../packages/runtime-node/src/durable-protocol/faults.test.ts)修复前在 [Peer](../../../packages/runtime-node/src/durable-protocol/peer.ts) 原第 405 行报 `Connection capacity exceeded`；原第 64 行缺失握手标记仍通过。修复后原写者跨 67 批、每批 31 次周转后仍可提问。再整批拒绝 32 个未授权族，绑定归零，原库按原路径重开、旧句柄失效、可再次取写锁，三子进程正常退出。另测 Host 首次释放失败后原句柄重试、新租约重开。
- 仅自动监督请求改用单调序号，重复或倒序拒绝。2100 次回环后显式键同参可重提，异参拒绝；已被 256 条其他回执淘汰的业务键仍冲突，不能重新执行。未放宽普通请求 4096 键上限、并发槽或审批限制。协议 3 文件 60 项、池 11 项通过。新旧私有连接须双向确认 `leaseSequence: 1`；回退时排空后整组替换，不改历史或物理收据。
- Windows x64 在中文含空格的独立目录编译六入口，Electron 45.7.0 Node 模式下原三入口离线探针返回 `reopened`、4 条消息、操作已验证。此项不是新 ZIP / MSI 的安装测试。

- 新编译文本入口，Node 24.24.0 控制端、一个 Host、两个 Worker，20 个独立 Pi 族（7 / 13）按原路径并行打开、核对空历史并释放，共 300 批 6000 次，不发模型请求。逐批确认活动族和绑定归零，3 个子进程退出码均为 0。从批次开始到每个会话就绪 P50 / P95 为 149.70 / 225.60 ms，全程 66324.37 ms（含采样）。首批及每 30 批的 11 个释放点四进程合计句柄均为 810，工作集从 526430208 到 1058054144 字节。该轮与部分门禁并行；已越过旧容量上限，但不能证明长期内存稳定。

本轮 `check:quick`、`check`、`test:impact`（3 + 6 文件次）、构建表面类型、CLI 运行时合同 31 文件、CLI 离线安装探针 1 文件与 `git diff --check` 通过。核对 5 份文档的 194 个本地引用与 100 个目标。

### 空会话资源对照

在 `ca94fcaa` 复用上述 20 族及新编译文本入口，仅在临时诊断进程采集 `process.memoryUsage()`、原租约 `abort` 监听器、会话句柄弱引用和进程句柄数。每批等全部释放后再开下一批。两次实验均无模型调用，三子进程均正常退出。

- 6000 次对照：首批及每 30 批在相邻事件循环轮次分别执行两次诊断 GC。11 个采样点旧会话句柄存活数与租约监听器数均为 0。控制端、Host、两 Worker 的 `heapUsed` 首次分别为 43.8、23.2、19.3、19.9 MiB，末次为 42.3、23.9、17.8、17.9 MiB。回收后存活堆没有随周转次数等比例增加。
- 24000 次对照：1200 批耗时 224024 ms（含采样），中途不强制 GC。首批及每 100 批采样，四进程句柄合计均为 810，租约监听器均归零，三个子进程各有一个 IPC 消息监听器。第 800–1200 批五个采样点回收前 RSS 合计为 1057、1057、1050、1061、1057 MiB。仅在末次执行诊断 GC，合计 `heapUsed` 从 302 降到 99 MiB，外部内存从 94 降到 81 MiB，RSS 仍为 1041 MiB；旧会话句柄存活数归零。

未复现这些对象持续滞留，不在生产代码中强制回收或重启进程。保留堆容量与 RSS 不代表仍在使用的会话内存。采样点不等于峰值；不能据此排除原生内存增长，也不覆盖大历史、模型流或全天负载。

## 移动镜像迟到回执

- [镜像回归](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)原第 1006 行：断连重建镜像后，即使新目录分配了同一公开键，上一代的尾页、完整历史、工具正文和上传 ID 也不应返回。旧实现四项都误返回成功。现失效尾页不触发补读，迟到上传不登记，新镜像重新请求可正常取回。保留原上传存储的过期清理，不承诺取消已发生的落盘。
- [会话服务](../../../apps/desktop/src/main/conversations/desktop-conversation-service.test.ts)原第 120 行未核对目录 ID；[真实受管联测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 1658、1659、1667、1670 行在项目离开手机目录或读取期间转交 Team 后仍交付摘要和正文。现受管打开、历史和工具结果交付前复核活动项目和单条用户会话访问权，不凭桌面仍可访问的归档根授权手机。
- 原镜像第 1023 行、受管联测第 1985 行在旁观结束后仍返回 `aborted: true`。现只中止路径匹配且仍运行的会话，原桌面审批取消流程保持有效。原实现 8 项失败，修复后镜像、转录、上传存储和会话服务 71 项及真实 Host / Worker 的移动路径 8 项通过。只验证镜像退休后的隔离，不把设备短暂断线等同于共享镜像退休，也未授予新的交互权限。

## 批次多份源材料

在 `c7ce823d` 后的工作区，用[受管消费者](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)与[CLI 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)验证。旧实现的[文本绑定](../../../apps/cli-host/src/durable/text-binding.ts)原第 201 行只解析 `file`，导致单项清单重开和多源调用失败（消费者原第 681、713、740 行）；CLI 原第 136 行混传 `file` 和 `files` 未拒绝。

- 同一源目录预选 1–8 项，按工具编号和目标摘要绑定，不按调用到达顺序授权。同帧先读第二项、后读第一项，只允许第二项。模型取得获准的内容，未收到拒绝项内容、同名工作区内容或预选文件清单。第八项审批期间替换，不交付替换后的内容。
- 第一项已提交后模拟模型失败，关闭宿主并修改第一份材料。清单换序无法读历史或恢复。原清单按原路径继续，只审批第二项，模型仍看到首次获准的第一份内容。`file` 与同一项 `files` 修订相同；兼容原单项读后新建。普通项目、IM、不受管 JSONL 不增加多源读取能力。
- 本地回环、真实 Host / Worker、会话库与审批 Broker 共 11 项定向测试通过。未开放目录扫描、嵌套文件、任意文件选择或远端读取。单项仍限 16 KiB 文本。私有启动描述与匿名输入配套替换，不修改已有库和收据。

`check:quick`、`check`、构建表面类型检查和定向 `test:impact`（377 项通过、2 项跳过）通过。CLI 合同 166 项、安装制品探针 15 项通过。首次分支回归中插件市场第 328、1171 行触发 5 秒超时，单独复测 38 项通过；不改超时、断言或并发配置，不并行压测，重新执行 `CI=true pnpm run test:changed --base origin/dev` 退出 0。440 个变更路径、28 批，719 文件次通过、4 文件次跳过；5475 测试次通过、65 测试次跳过，批次有重叠。未证实首次超时的唯一原因。

## 原路径模型流周转

同一工作区，Windows x64、Ryzen 7 9700X、Node 24.24.0，新编译 `text-host` / `text-worker`，外部服务仅本机 HTTP SSE。固定一个 Host、两个 Worker，12 族按 5 / 7 分配。每轮各族并行开会话、重提上一轮原键、发唯一新输入、比对两段增量组成的正文及唯一 `agent_end`、读历史、关闭。每批确认绑定和原租约监听器归零。180 批共 2160 次打开和 2160 个新轮次，2148 次原键重提返回原 Turn，实际 HTTP 恰为 2160 次。请求端检查用户输入未跨族且历史轮数连续。进程正常退出后，12 族离线各 360 条，末 40 条 ID 逐条与在线相符。

- 启动至进程组就绪 671.14 ms。打开 P50 / P95 为 134.93 / 263.45 ms，从新输入到首个文本增量为 55.03 / 109.72 ms，至完成回执为 99.65 / 174.95 ms，原键重提为 7.47 / 41.34 ms。启动至末次采样 67205.96 ms，含采样不含退出及离线核对。
- 首批及每 30 批采样，四进程合计句柄 879–883，工作集 561733632 → 1234583552 字节，会话目录逻辑大小 1477416 → 5622568 字节。最后十批打开 P95 为 345.78 ms，高于第 21–30 批的 169.83 ms。与部分门禁并行，非受控性能对比；开销随历史增长仍待分解。固定短回复和短时样本不能证明全天稳定或生产性能达标。

## 桌面只读查看器

在 `a0a34519` 后，另一族损坏时已核实的目标具有 `readHistory: true`、`resume: false`。原宿主能读出历史，但[只读回归](../../../apps/desktop/src/main/agent-runtime/durable-project.test.ts)原第 294、297 行分别触发 `Unexpected JSONL reader` 和 `Unexpected file watcher`。旧文件线程对独立空库也返回无可用历史读取器。修复后，原写者继续时收到完整更新，活动族仍只有一个。

- [独立入口联测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)：21 轮后关停原组，离线普通查看返回完整 42 条，交互预览仅 40 条。没有启动 Host / Worker 或新增模型请求。显式重开并发送下一轮后收到完整更新；原目录登记 Team 后清空旧页并拒绝新查看、预览和订阅，移除归属重新订阅后撤销租约也立即清空。模型请求合计 22 次，均为本地回环。
- [时序回归](../../../apps/desktop/src/main/conversations/desktop-session-viewer.test.ts)原第 76 行，旧版与原生 JSONL 在读取期间转交 Team 仍交付原正文；第 89 行，文件监听失败未通知旧页面。现撤销订阅，原生预览前缀与普通查看仍分离。[界面状态](../../../apps/desktop/src/renderer/shared/hooks/useViewerSnapshot.test.ts)覆盖绘制后订阅、撤权早于订阅回执或首读、迟到更新及重试。未将只读授权扩大为交互权限。

查看器阶段 `aeef7f7d`：`check:quick` 和 `check` 通过；精确 18 文件 `test:impact` 直接 4 文件 94 项、关联 136 文件 1061 项通过，2 项跳过。完整分支另一次运行的 Desktop 直接 63 文件通过，关联批次中市场套餐测试第 75 行超时（10013 ms，限制 10000 ms）；该文件单跑 1 项通过（2202 ms）。未改市场实现和超时，不据单跑宣布全分支通过。

## 清空会话和回收项目

`aeef7f7d` 上隔离执行旧清空尾段，Windows 路径与硬编码 `/` 前缀不匹配；模拟库、锁、创建预留、准入预留、静止副本与拒删文件共 6 项，执行后剩余 0 项。旧存储入口对无法确认目录的运行会话仍允许清理产物及回收整个项目。仅用临时夹具，未操作用户目录或系统废纸篓。

- [会话头](../../../apps/desktop/src/main/conversations/session-paths.test.ts)原第 43 行把非 JSONL 模拟文件识别成会话；[清空入口](../../../apps/desktop/src/main/ipc/session.test.ts)第 11 行命中递归兜底。[命令回归](../../../apps/desktop/src/main/conversations/desktop-session-commands.test.ts)原第 48 行把 `.tengen` 和旧产物目录交给递归回收。现混合目录逐项清理，拒删后继续，保留原文件与目录，仅成功路径通知。运行中途接入会中止后续删除，停止后可重试。
- [存储回归](../../../apps/desktop/src/main/storage/storage-service.test.ts)原第 174–175、189–190 行得到 `ok: true` 和 `null`；第 210 行可回收含静止库、准入预留或任务暂存的项目，第 222 行未发现第二项刚启动的批次。现每项派发前重查占用，未核实工作区不允许清项目，但不扩大到无关下载缓存。只有整项目移动额外检查本地会话存储；写者交锁后普通产物可按原规则回收。
- [真实进程联测](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)：受管轮次只解析原路径，空闲、撤权后监督绑定仍保护工作区，关闭后释放。独占批次在终态、关闭失败时仍占用项目，确认交锁后释放。另对 21 轮后的静止库尝试清空，返回未完全清理，主库字节不变，离线查看与后续原路径续问通过。

`git diff --check`、`check:quick`、`check` 通过。精确 19 文件 `test:impact` 直接 5 文件 117 项、关联 57 文件 363 项通过，2 项跳过。仅验证当前宿主的运行状态及本地目录检查。不是跨进程清理锁，不覆盖进程采样之后的外部变动或系统回收调用已发出后的准入竞争。没有通过真实 Electron 窗口触发删除。

## 清空默认产物

以 `003a9bf5` 的旧清理逻辑在项目内临时目录复现。原入口只跳过根 `.tengen`，递归删除了嵌套 UUID 工作区中的真实数据库。[进程回归](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)初次第 1827 行 `ENOENT`，仅跳过各级 `.tengen` 后，独立绑定目录仍在第 1830 行丢库。[目录回归](../../../apps/desktop/src/main/conversations/default-artifacts.test.ts)原第 27、41、48、58、72 行分别丢失嵌套会话、Claw 记忆、忽略占用和锁、跟随链接根；独立预留原第 71 行被删除。[IPC](../../../apps/desktop/src/main/ipc/session.test.ts)第 20 行未校验主帧。

现在默认项目清理只逐项移除产物，保留会话存储、预留和收据。两种目录下真实 Host 与 Worker 在空闲但未交锁时均阻止清理，关闭后产物删除、原库字节不变，原路径重开重提得到相同 Turn 且 HTTP 仍为 1，续问后为 2。Claw 使用锁文件夹具，不接真实账号；仅在根和顶层检查独立锁，不承诺阻止检查后发生的跨进程竞争。未操作用户目录、系统废纸篓或实际窗口，`e265763c` 测试包不含这次清理修复。

## 嵌套项目与独立存储

`47ceb247` 后先在临时目录复现 12 项失败：[单条删除](../../../apps/desktop/src/main/conversations/desktop-session-commands.test.ts)原第 72 行仍请求回收 UUID 工作区；[批次](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 1625 行删除、重置项目，删除单项、全部任务及重试均返回 `accepted`；[设置页](../../../apps/desktop/src/main/storage/storage-service.test.ts)原第 222、233 行回收项目返回 `null`，依赖、虚拟环境、构建目录扫描后新增预留仍可清理。首次修复遗漏顶层元数据内其他目录，原第 229 行另两例仍可移走。现保留任务登记和锁标记，拒绝时没有模型请求；原有普通 JSONL 项目、空批次及闲置依赖仍可回收。`check:quick`、`check` 通过，9 路径定向影响测试直接 129 项、关联 326 项通过，2 项跳过。

[归档](../../../apps/desktop/src/main/ipc/project-export.test.ts)原第 85、108 行对独立库、离线副本、预留、收据标记和收据目录均允许导出和导入，10 项失败。改用共享标记后 30 项 ZIP 测试通过。仅在项目树内按目录项识别，非完整底层数据库鉴定；扫描后仍需复核，未提供跨进程锁、实际废纸篓或原生对话框验证。

## 受管数据目录回退

以 `b1ffc62f` 为对照，[冷迁移](../../../apps/desktop/src/main/storage/home-migration-service.test.ts)原第 60、62 行受管源预检与复制均通过，第 74、87 行目标已有文件或提交前才出现的存储也未阻止切换，第 91 行旧目录清理报告释放 10 字节。复核追加：原第 116、117 行替换暂存目录后错误晋级或清空替代目录，125 行漏查待合并用户数据，147、158 行目标消失仍切换、直接指向存储族的旧记录被删除。[设置页](../../../apps/desktop/src/renderer/domains/settings/components/StorageSettings.test.tsx)原第 235、241 行显示未翻译的原因；[IPC](../../../apps/desktop/src/main/ipc/storage.test.ts)原第 55、56、65 行未检查实际旧用户数据或目标类型变化，提前发起重启。

[真实子进程](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 1854 行普通复制后返回 `success`。现在拒绝复制，原指针和数据库字节不变，目标不发布工作区，原路径重开并重提相同 Turn，回环请求共 1 次。17 项存储服务、3 项 IPC、9 项设置页及该真实进程用例通过。使用临时目录与隔离引导配置，Electron 退出和重启为替身，未搬运真实目录。额外目录遍历的耗时未压测；检查不是跨进程锁，逐项晋级不是整目录原子事务，异常留下的目标或无法确认的暂存区需人工核实。未修改现有 Windows 测试包。

## 普通项目归档边界

`831c60c0` 后以[项目 IPC 合同测试](../../../apps/desktop/src/main/ipc/project-export.test.ts)使用真实临时目录与 ZIP，替代原生对话框、配置和授权边界。原 13 项中 12 项失败，普通批次往返通过。原第 74 行主库已入包、写锁未入包；第 77 行仍返回 `saved: true`，第 88 行导入仍返回新项目。原实现只改写 JSONL 与批次路径，不能保全物理族。

现在导出失败不覆盖原 ZIP，导入失败不建项目、不授权、不登记。补测只有任务空目录、嵌套受管族、状态损坏和路径类型不明；普通批次重写根路径，保留 JSONL 子会话及项目数据目录中的同名数据库。20 项归档测试及原批次状态原子写回归通过。`check:quick`、`check` 及精确 9 文件 `test:impact` 通过（直接 1 文件 20 项、关联 48 文件 375 项，2 项跳过）。未实际运行窗口对话框，不检查项目树之外的全局分片，也不是安全迁移、归档一致性快照或灾备演练。

## Windows 测试制品复验（fad9173e）

2026-12-22，Windows x64，源码 `fad9173e856742109f59e9b5282787cc78b965fe`，Node 24.24.0、pnpm 12.29.0。`TENGEN_BUILD_ENV=test`，固定 `win32-x64`，禁用自动签名。执行 `pnpm -C apps/desktop run dist:desktop --platform win --target zip,msi --publish never`，27 个工作区构建任务与 `afterPack` 资源检查通过。原 Desktop 与网关输出目录已恢复，旧 `m3-verification` 两份制品摘要未变。新测试制品在本机 `apps/desktop/release/m3-fad9173e/`，不入 Git。

| 0.1.14 测试制品 | 字节 | SHA-256 |
| --- | ---: | --- |
| ZIP | 220114425 | `84dba4ce287efbd4c49d43b34ac301fc0a8ac1a9662735c1ed31efe21921efe7` |
| MSI | 184360694 | `5bfed6471ff03087eeb5d69159a2706f34ca424d68d3c1e08628ccebd170743c` |

- 原始解包与 ZIP 中文空格路径解包：版本布局、两层可执行文件品牌和六入口摘要一致。两处[原三入口探针](../../../apps/desktop/scripts/durable-package.mjs)均返回 `reopened`、4 条消息和 `operation: verified`。
- 只读打开 MSI 数据库，按 `Media` 表提取 4 个 CAB，分别 4、1、753、1507 个文件。与 ZIP 按文件名、长度和 SHA-256 逐项计数比对，2265 项全部匹配、无额外项，包含六入口。没有运行管理安装、安装动作或验证系统路径映射。
- 中文空格路径的包内 Electron 45.7.0（Node 24.23.0）加载本地同提交控制端构建与包内文本 Host、Worker、目录入口。隔离回环 SSE，两族两槽各 22 轮。强退一槽后该槽代次 1 → 3，另一槽及 Host 不变；按原库重开、两族原键重提返回原轮次，无新增请求。额外两轮后实际 46 次 HTTP，四个新旧子进程均退出。离线目录复核两族，末 40 条 ID 分别与在线历史逐项相等。不是生产默认装配或已安装应用的窗口联测。
- 对照：单次 147007 字节正文超出控制端 128 KiB 物理帧，返回 `invalid`；HTTP 仍为 44 次，该族历史仍为 44 条。分两次独立发送后末轮模型请求为 152126 字节，两段正文均完整。模型上下文分片不等于单条输入已支持跨帧，不能把拆分用户意图当作修复。
- 仍未发现 Windows Sandbox、VBoxManage、vmrun 或 qemu-system-x86_64，当前账户 `Get-VM` 查询返回 `VirtualizationException`。没有确认可回收的隔离系统，不提权、不在日常系统安装。以上结果不能替代安装、覆盖升级、旧进程识别、回退和卸载。

## 单条长输入与队列

以 `40b7fd47` 为对照。上节 Windows 制品只证明旧握手，不能与本次 `promptPages: 1` 入口混用。旧控制端 `peer.ts:362` 发送单条中文消息时抛出 `invalid`；原分片测试第 43、50、79 行分别复现缺能力仍握手、超帧拒绝和异常注入到不了接收侧。原队列测试第 62、90 行复现并发双准入和旧库超预算仍删除草稿。

- [协议测试](../../../packages/runtime-node/src/durable-protocol/prompt-pages.test.ts)：完整信封恰好 1 MiB 通过，多一字节零发送。旧握手、丢页、错代、撤权、超时、错误摘要与回执关联均有反例。两连接共享超帧预算，断连时发端释放，未结束处理器仍占用收端额度。旧键不能重做撤回。
- [受管消费测试](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)：本地回环 SSE、独立文本 Host 和 Worker。147007 字节中文正文一次 HTTP、一次完成事件；关闭后按原路径重开，原键返回原 Turn、历史仍为两条。下一轮保留全文，等待中的长消息可取消，152000 字节排队正文可撤回或清空。另测四个 900000 字节输入并发，三个成功、一个超限；清空返回原三份文本，被拒消息可编辑后沿用原 ID 入队，等待期间模型请求仍只有一次。
- [原事务与恢复](../../../packages/runtime-pi-durable/test/queue-recovery.test.ts)：同一余量只准入一项；已提交消息重提不变更修订，未提交消息不占键。换成较小预算重开时，无法返回的原草稿不丢弃，显式删除仅返回布尔值。预算只约束队列及传输，不改变历史、模型窗口或订阅上限。
- 复审增加五项失败对照：分片测试修正前第 144、145 行只按结果计费，边界处可重放大草稿或断连；第 167 行过期末片到达会使新交换收到 `invalid`，第 184 行同键重提挂到原处理器直至再次超时；队列测试第 98 行显式删除也被草稿限额拒绝。现按完整回执计费，最多保留 256 个过期队列交换身份，丢弃对应迟到回执；大输入及草稿操作未结束时同键返回 `busy`。17 项协议与 8 项后端队列回归通过。撤回提交后若失联，仍不保证能找回草稿正文。

## 受管项目全文检索

以 `1adcf33f` 为对照。原[搜索入口回归](../../../apps/desktop/src/main/conversations/desktop-session-search.test.ts)第 76、87、105 行共五项失败：混合查询只有文件结果，只列受管活动路径返回空，读中撤权用例未进入受管读取。原 [IPC 边界测试](../../../apps/desktop/src/main/ipc/session.test.ts)第 20 行确认搜索未沿用主窗口主帧校验。

- [真实受管项目](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)完成 21 轮本地回环 SSE。在线和交锁后都能按原 `entryId` 命中 40 项预览之外的首条用户消息，离线可检索第 21 条助手回复。在线保持两个子进程，离线零写者，模型请求仍为 21 次；未新增文件授权。错误 Agent、错误 ID、移出登记、Team 接管和撤权均不交付。
- 混合检索、只读标题、纯文件与受管活动路径、筛选、部分失败、窗口重载和读中撤权均有回归。真实 JSONL 线程继续验证旧版与原生历史、不匹配工具和思考内容。未执行真实窗口操作、受管批次或超大历史吞吐验收；见[检索边界](07-session-migration.md#受管项目全文检索)。
- 复审对照：[离线目录测试](../../../packages/runtime-pi-durable/test/offline.test.ts)修正前第 153 行，同绑定但不在预览清单的族仍生成首条正文和修订 2；目录线程交付前原本会裁剪，不等于界面收到了正文。现按本次签发的根清单在投影前排除，仍核验族和分支归属。搜索测试修正前第 196 行，较新标题已满额仍读取旧正文；现在查权前后都可按合并窗口提前停止。

## 完整历史导出

以 `90699d38` 为对照。[页面回归](../../../apps/desktop/src/renderer/domains/conversation/components/SessionViewerPage.export.test.tsx)原第 88 行期望 42 条，实际只收到刷新后的 2 条；第 100 行在两个同名受管会话间切换，未再次点击就将第二个会话的内容交给保存接口，即使原会话已撤权也会复现。[交互页回归](../../../apps/desktop/src/renderer/domains/conversation/hooks/useChatViewModel.header.test.tsx)原第 137 行进入预览后仍在导出，第一版修复后第 178 行同路径同 Runtime 重开仍沿用旧请求。

- 复审时，页面测试第 175、179 行分别复现延迟附着覆盖新分支、旧 JSONL 导入后点击丢失。现用原历史修订和打开代次处理。另由[实际切分支动作](../../../apps/desktop/src/renderer/domains/conversation/hooks/useUserMessageActions.runtime-readiness.test.tsx)验证较慢的读取和旧附着不能覆盖新选择。
- jsdom 使用合成的 21 轮历史，控制字体就绪、预览和回填顺序。从两处标题栏点击，使用实际消息转换、导出组件及 HTML 构造，解析传给保存接口的文档。受管 40 条预览和旧格式导入完成后都按序包含全部 42 条消息，刷新不偷换正文，切走后不自动导出。六项页面回归通过。未调用原生保存对话框或真实文件写入，不能替代实机验收。见[导出边界](07-session-migration.md#完整历史导出)。

## IM 附件桥与收据

以 `0b068b82` 为对照。[反向 RPC 测试](../../../packages/coding-agent/test/rpc/rpc-bridges.test.ts)原第 116、124、136 行分别复现关闭后仍发出两帧、同步写失败遗留一个计时器和在途 ID 冲突仍发出第二帧。现关闭时保留首次原因，拒绝空白或并发重复 ID，写出抛错释放原关联。宿主仍须每次提供新 ID。

- [网关测试](../../../apps/im-gateway/internal/bridge/attachment_test.go)原第 57 行给出两个合法请求、重复和改参帧时，实际发出五份附件；第 83 行取消后仍可派发。流式和延迟摘要两种模式现都按单轮 ID 首次领取，丢回执与拒绝后不再按重复帧投递，独立 ID 仍可发送相同文件。已交给平台的发送不能撤回，桥内记录也不跨轮。
- [同进程隔离联测](../../../packages/coding-agent/test/durable-backend/im-attachment.test.ts)通过 RPC 入口注入原附件工具、临时文件和真实 OperationHost，使用本地帧替身代替平台。首次确认、审批拒绝、收帧后断连分别为 `succeeded`、`failed`、`unknown`；关闭并重开 SQLite 收据后按原键查询及重提，累计附件请求分别为 1、0、1。未把反向 RPC ID 当操作身份。此处未连接真实网关子进程，不能证明受管文本 Worker 已有附件能力。
- Coding Agent 定向影响测试直接 11 项、关联 22 项，CLI 合同 166 项、独立 npm 制品 15 项通过。Go 1.25.3 的 `bridge`、`router`、`hostclient/...` 测试及 `bridge` 的 `go vet` 通过。未使用真实 IM 账号。

## IM 网关连接换代

以 `cd876cea` 为对照。原[宿主换绑测试](../../../apps/im-gateway/cmd/im-gateway/host_reconnect_test.go)第 84、87 行收到 `cancelled` 且旧回调仍可入队；原[退出测试](../../../apps/im-gateway/internal/router/shutdown_test.go)第 53、67 行收到空追问并在路由第 128 行触发 `send on closed channel`。现在每代传输持独立路由，取消旧队列和活动桥后再接入，不使用首条入站消息的 SDK 回调上下文管理整个聊天。退出时不把旧排队消息投给新连接。

- 通过 `init → /help → prompt → config_update → prompt → shutdown`，真实网关宿主、进程池、管道和两代 Go 协议替身：重复附件只发送一次，回执匹配原 ID。未收到 `agent_end` 即换代，同聊天使用原路径，新消息未沿用旧上下文，旧回调被拒绝。这里的 SQLite 路径由替身报告，不是实际数据库。
- 复审对照：退出测试第 40 行自动化投递在退休后仍等待；[事件队列](../../../apps/im-gateway/internal/hostclient/local/session_failure_test.go)第 114 行前 256 条无人消费时，进程退出后读取协程仍无法结束；[状态反应](../../../apps/im-gateway/internal/bridge/attachment_test.go)第 83 行已取消仍启动三次平台调用；[目标提议](../../../apps/im-gateway/internal/hostproto/writer_test.go)第 23 行写锁前退休仍写出。现投递收到连接取消，读者可在退出后解除阻塞，正常运行仍保留背压，旧连接不新建终态反应或交付等待写锁的目标。已交给平台或管道的请求不承诺撤回，不保证不响应取消的第三方 SDK 及时退出。
- Windows 上原 [7 项子进程测试](../../../apps/im-gateway/internal/hostclient/local/client_test.go)全部跳过，改用原生二进制和 `BinPrefixArgs` 后全部通过。另用仓库编译入口生成当前 CLI，原[真实 Agent 测试](../../../apps/im-gateway/internal/hostclient/local/real_agent_acceptance_test.go)第 108 行因本地替身只接受旧根路径而返回 404；按现有版本规则改为 `/v1/responses`。本地 SSE 下真实读文件与附件两种流程各三次 HTTP，关闭后按原 JSONL 重开并续问，交锁成功。附件由 Go 网关原桥交给本地替身，校验实际文件和接收者，第二轮仍保留平台回执，共交付一份。开启这两项后，`cmd/im-gateway`、`router`、`bridge`、`hostclient`、`hostclient/local`、`hostproto`、`command` 七包 `go test -race` 及 `go vet` 通过。这是默认 Kernel 的跨进程对照，未给受管文本 Worker 新增附件或记忆授权。

## IM 进程池交接

`dd23d026` 对照：[双聊天入口](../../../apps/im-gateway/internal/router/pool_capacity_test.go)原第 66 行第一路仍在握手，第二路已回复 `echo: second`；[池回归](../../../apps/im-gateway/internal/hostclient/pool_lifecycle_test.go)原第 50 行 `Size:2 MaxSize:1`，第 83 行旧句柄释放后新会话消失，106 行关闭期间又开进程，128、131、155 行取消后仍发布或发起握手，停机未等交锁。空路径未解析或冲突时原第 44、49 行继承错误身份；初次修复后第 196 行停机不能主动取消握手，虚拟时钟超时。

现在按实际路径登记，已知路径合并握手，空路径不合并。进行中的握手、已发布会话和物理关闭共同占槽。忙时不写聊天绑定、不重发；释放后显式重试可用。异常作废与迟到释放只认原实例。停机取消握手，等待者超时不宣称已关闭。Go 1.25.3 竞态定向重复 20 次、七包 `go test -race` 和 `go vet` 通过。[真实 CLI](../../../apps/im-gateway/internal/hostclient/local/real_agent_acceptance_test.go)本地 SSE：两轮均持锁并拒绝额外冷启动，释放返回时锁已消失，重开原路径，模型请求累计 2、3 次。另两条原工具及附件重开验证通过。仍为默认 Kernel 的网关验证，不代表受管附件或真实平台已放行。此前 Desktop 冷迁移阶段的全分支影响回归选中 527 路径并通过，未用它代替 Go 验证。

## IM 子进程写入与关闭

`2e0085a0` 上[写入测试](../../../apps/im-gateway/internal/hostclient/local/session_write_test.go)原第 30 行取消仍写 66 字节，51、53 行相同在途 ID 发出两条命令且原等待者丢回复，94 行等待中的已取消命令仍写入。真实 Go 子进程握手后不再读取，2 MiB 输入填满管道，原第 154 行关闭 3 秒仍挂起；初修后第 159 行单独取消写入仍挂起，67、126 行半帧后追加退出命令或关闭期间继续排队。

现在排队可取消，写前复核，半帧后禁止追加。正在写入的命令取消后仍阻塞超过关闭预算则终止该子进程；关闭预算从尝试写 `abort` 之前开始，仍需取得退出证据。七项定向 `-race` 重复八次，开启真实 CLI 的七包竞态和 `go vet` 通过；测试预算 150 ms，单次取消和关闭阻塞分别 0.22、0.20 秒。不是对已写入的字节、已交付的平台请求或不响应终止的系统进程提供撤销或耗时保证。没有重发命令，也没有变更网关协议或默认 Kernel。

## 桌面 IM 侧车换代

以 `c4231b4b` 为对照。[桌面宿主与侧车测试](../../../apps/desktop/src/main/im-host/sidecar-automation-delivery.test.ts)使用真实 `ImHost`、`SidecarManager`、路由更新和 NDJSON 读写；以同 PID、不同对象的子进程及独立管道模拟换代，配置存储、模型探测、代理和外部进程均为替身。未使用真实 IM 账号。

- 初次复现时第 168、186、187、203 行：停止中的旧目标、旧握手和路径被采纳，迟到失败回执或退出抢先结算新请求，旧错误使新网关离线；并发重配在退出前已出现第二个进程。第 226、237 行：退出与重启并发会复活网关，强制停止未获退出确认仍可重启。现按进程对象隔离事件，停止中只允许日志和原在途回执，未确认不补发。重配等待原进程退出，无法核实则不启动新进程。
- 追加复现时第 307、335、376、386、403、420、431、504 行：重开丢失聊天映射，代理、模型检查或初始化晚于停用或退出返回后仍启动；退避可能复活旧渠道；凭据保存或装配失败造成渠道错配；解绑后自动重启仍使用旧应用 ID。现每次握手重读宿主已应用的路由与绑定。退出不以 PID 为前提，启动前取消旧退避。保存失败不发布新渠道，配置回写为尽力恢复，不承诺跨文件原子性。
- IM 与退出 10 文件 104 项通过；`check:quick`、`check`、`test:impact` 直接 27、关联 294 测试次通过，2 次跳过，覆盖有交集。仅验证已收到且已应用的路由，不保证找回进程退出时仍在管道里的帧；不改变 IM 状态格式、受管文本能力或默认 Kernel。

## CLI 受管创建复查

`0b068b82` 分支回归在 [CLI 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)原第 343 行出现一次 `ENOENT`，轮次完成但预期文件不存在。隔离重跑未复现。Windows 同盘 2500 次关闭前后修订对照、2000 次受管独占写入均无异常，60000 次父子时钟采样差值为 0 或 1 ms。无法据此确定根因。`9f75f0a5` 先核对实际审批及该次 `call_3` 工具结果再检查文件，不放宽授权、时限或修订检查。增强断言后的分支复跑覆盖 494 路径、28 批，747 文件次和 5723 测试次通过，4 文件次和 65 测试次跳过，批次有交集；不覆盖此后网关换代改动。

## Windows 新协议制品复验

2026-12-22，源码 `e265763c57c9abd650bd2b8a8e541d4aeaa58041`，Windows x64，Node 24.24.0、pnpm 12.29.0、Electron 45.7.0。仍用 `TENGEN_BUILD_ENV=test`，固定 `win32-x64`，禁用自动签名，执行 `pnpm -C apps/desktop run dist:desktop --platform win --target zip,msi --publish never`。27 项工作区任务通过。新制品保存在本机 `apps/desktop/release/m3-e265763c/`，不入 Git。原 Desktop、网关和 release 输出还原，两代历史 ZIP 与 MSI 摘要未变。

| 0.1.14 测试制品 | 字节 | SHA-256 |
| --- | ---: | --- |
| ZIP | 220121922 | `4fbaacad5e49eab5c3b2b5a29ad46c6421bbc2fa3a938f22b7945055796ed67a` |
| MSI | 184385270 | `a1e772f6318989bebe16d1123653a1a7b737b01db0eff279862a24193e236795` |

- 中文空格目录 ZIP 及 `win-unpacked` 的版本布局、品牌、六个 Durable 入口、网关和 RPC 摘要对照通过。两处调用[离线探针](../../../apps/desktop/scripts/durable-package.mjs)均为 `reopened`、4 条消息、`operation: verified`。只读 MSI 数据库，以 `ReadStream` 模式 1 按单字节读取，四个 CAB 分别 4、1、753、1507 项；与 ZIP 按文件名、大小、SHA-256 多重集匹配 2265 项，额外 0 项。不验证安装路径、注册表和安装动作，未调用 `msiexec`。
- 包内 Electron Node 模式、同提交控制端构建和包内 `text-host`、`text-worker`、`durable-directory`，本地回环 SSE。旧 `fad9173e` 包拒绝的单条 147007 字节输入现完整到达，168010 字节回复收到增量与完成。强退原 Worker，另一槽可继续；代次 1 → 3，Host 和另一槽不变。单槽重开与整组冷重开各按原键重提一次，均为原 Turn、无新增 HTTP，后续模型请求仍含完整输入和回复。共 5 次 HTTP（含另一槽和主动中止），请求体依次 147159、163、315373、315584、315789 字节。
- 暂停回复期间撤回 152000 字节草稿；四个各 900000 字节并发入队，三项成功、一项由 Worker 拒绝，清空返回完整 270 万字节、队列归零。中止后在线和离线 7 条历史 ID 一致，两组绑定归零，含强退共 7 个子进程已退出。
- 同提交 [SidecarManager](../../../apps/desktop/src/main/im-host/sidecar-manager.ts) 与包内网关三代联测：无账号时均为 `awaiting_bind`，空目标和未绑定分别为 `no_chat`、`send_failed`，并发替换只启动一代，强退后自动恢复，三代退出依次为 0、`SIGKILL`、0。另通过临时 Go 测试覆盖层将[原验收](../../../apps/im-gateway/internal/hostclient/local/real_agent_acceptance_test.go)启动命令改为包内 Electron 与 RPC 入口，启用网关的记忆参数。`-race` 下真实文件读取和附件回执重开两项通过；平台为本地替身，仍属原 Kernel，不是受管 IM 附件。未运行打包 GUI、真实账号或付费模型。

## 原插件回执与主文档换代

`4a4aebfa` 的四类 IPC 回调原样提取后，[页面回归](../../../apps/desktop/src/main/plugins/plugin-contribution-page.test.ts)首批 12 项有 11 项失败。原第 130 行其他帧抢答，146、148 行旧回执或就绪信号跨页生效，164、167、170 行发送失败残留监听或卸载未结清系统提示。初修第 126 行注册晚于主文档提交、早于资源加载完成时丢失首次就绪信号。

[原通道](../../../apps/desktop/src/main/ipc/plugin-contribution-page.ts)按窗口、主帧、调用种类与请求 ID 转交给[页面绑定](../../../apps/desktop/src/main/plugins/plugin-contribution-page.ts)。跨文档导航、崩溃和销毁使在途调用失效；续写按取消返回空，其余拒绝。只有工具在执行时关闭后台节流。保留 Turn 租约、交付时复核、调用期权限上限和提示过滤。22 项页面回归与 7 项[原包测试](../../../apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts)通过，`check:quick`、`check` 及六路径影响测试通过（直接 29、关联 295，另跳过 2）。

- Windows Electron 45.7.0 隔离隐藏窗口、实际 IPC 和页面绑定，目录与 preload 为本地夹具。于 `did-navigate` 注册时 `isLoadingMainFrame()` 为真、`isWaitingForResponse()` 为假。首个工具及 hash 导航后调用成功；重载、强制 Renderer 崩溃时工具和系统提示拒绝、续写为空，新页报告就绪后可再次调用，销毁时未决工具拒绝。未使用日常配置或完整应用窗口。
- 原 Remotion 入口、真实 Renderer 监听与主进程页面绑定，窗口传输、模型、媒体和审批交互受控。带附件、按需披露、批准、单次受理，Worker 持久等待后退出 77。页面存活时重开仅交付一条原结果；模拟换页后让旧 handler 实际返回成功，替身输出一次，两次冷重开均为原键 `operation_unknown`，累计仅两次模型请求、一次批准和一次作业。不能撤销已发生的物理效果。操作 Host 在测试父进程，非独立 Host 联测，未开放日常受管插件。

`d58a3729` 后补验 [Renderer 监听器](../../../apps/desktop/src/renderer/domains/plugins/runtime/plugin-host-bridge.hmr.test.ts)：原第 87 行派发后，工具、Hook、续写、系统提示在桥接原第 299、347、465、509 行同步抛错，未返回失败。现在保持即时调用，四类均以原 ID 回传一次错误，后续调用独立成功。与页面、原包联合 34 项通过。`check:quick`、`check`、影响测试直接 5 项及关联 426 项通过、2 跳过。不是对窗口失联后的回复送达或外部效果提供保证。

## 独立 Host 和原插件

2026-12-23，Windows x64、Node 24.24.0、pnpm 12.29.0，以 `7edb8465` 为本轮对照。复用已安装的 Pi Durable 1.10.0 和原产品披露、工具策略及持久化路径，不改变默认路由。

- [原包流程](../../../apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts)从原 Remotion 激活、附件、`tool_search` 进入。控制端持有原页面及 Handler，独立 [Host 与 Worker](../../../packages/coding-agent/test/durable-backend/page-process.ts)各有不同 PID。初测原第 318 行正常完成超过 20 秒，持久订阅只等中止；现在退避查询原键。分别验证原代完成、Worker 强退后先完成再重开、先重订再完成。后者先恢复原工具结果，再按中断合同显式继续，不自动开启下一轮。成功路径只有一次审批、一次派发、一次作业、一个产物和一条渲染结果，同消息重提不新增模型调用。
- [桌面时序](../../../apps/desktop/src/main/agent-runtime/durable-page-operation.test.ts)原第 71、83 行确认回复前已经派发、撤权后提示仍在。现在独占许可、等待原 Host 确认，拒绝或换页不能派发。[进程装配](../../../apps/desktop/src/main/plugins/test-support/durable-page-process.ts)原第 181 行业务失败、取消误作成功后模型轮失败；原第 197 行已落盘成功后硬撤权仍可重开。现在原包 `ok:false` 只作为工具失败，不推断 Pi 取消，零产物。换页或硬撤权后两次重开均不交付成功正文。Host 强退后按原合同可读中断记录，原键为 `unknown`，不得确认成功或发起下一轮。
- [交付合同](../../../packages/runtime-node/src/durable-session/page-operation.test.ts)原第 69、100 行，关闭后仍交付正文、静默查询尚未结束。现在启动重提、查询和取消均复核原页，关闭或撤销只退休等待。协议限制为原键和最多 16 KiB 的成功正文，未装配、角色错误或排空后启动均被拒绝。[选测合同](../../../scripts/quality/quality-gates.test.mjs)原第 807 行四例失败，现覆盖真实动态父套件。
- 窗口传输、审批交互、模型和媒体服务为受控替身；此处不是 Electron 窗口、真实付费渲染、任意动态插件或产品默认入口验收。已受理效果可能在换页后完成，不声称物理取消。超长等待仍受连接请求额度约束。

## 移动连续回看

[镜像回归](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)原第 795 行活动和离线均为 `[41, full, full, full]`，仅首屏用尾窗。现每页 40 条，最近三页普通消息分别读 41、128、128 条；向前再翻超出尾窗时按原授权全读。另有 5000 条合成历史、字节裁剪、异常游标、工具和错误折叠、断连及撤权回归。深页和复杂历史可能多一次尾窗探测。

[真实桌面组合](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)用回环模型完成 70 轮，活动写者和关闭后的独立目录各按 `list → open → history → before` 读取 40、40、40、20 条。前三页禁止全读，全部 140 个 ID 唯一且两次读取一致，离线未打开写者，模型请求仍为 70 次。只证明镜像层避免请求完整历史；离线副本仍可扫描全库，不证明首次稀疏挂接、手机发起或跨端审批。

## 12 月 23 日阶段复验

移动连续回看 `41e89794`，独立 Host 原插件 `7eb2d1e1`。独立静态复核确认在途重开、撤权后读取已存终态、业务失败误判三项反例均有对应修复和回归，不计为第二次实跑。Node 构建首次报 `TS2550`，测试同步点已改为仓库目标支持的 Promise 构造方式，未升级标准库。原包流程定向 12 项、审批时序 3 项、传输和 Host 9 项通过，真实目录及活动会话 2 项通过。另跑 CLI `verify:runtime-contract` 31 文件和 `verify:artifact:installed` 1 文件 15 项通过；后者为 CLI 离线安装，不是 Windows 桌面安装。

阶段门禁：定向 `check:quick`、`check`、`check:types:build-surfaces` 和 `git diff --check 7edb8465` 通过。`pnpm run test:changed --base 7edb8465` 在 20 项代码与测试差异上退出 0，6 批分别为质量 1、Coding Agent 1、Desktop 4 + 45、Runtime Node 2 + 9，共 62 文件次。补入 4 份文档后预检 24 项差异，选测范围未变。不是相对 `origin/dev` 的全分支验收。

本机复核：未发现 `WindowsSandbox.exe`，`Get-VM` 返回权限不足；`iscc.exe` 不在 PATH，默认 Inno Setup 6 位置亦未找到。无法确认可回收测试机，未提权，未在日常主机执行安装、升级、卸载或回退。此前 Windows 包不含本轮改动。本轮未使用真实账号、付费模型或用户数据。

## tengen2 本机共存验收

2026-12-23，用户随后授权在当前 Windows 设备以独立 `tengen2` 安装身份完成测试，取代此前仅限可回收系统的条件。Windows x64 10.0.26300，Node 24.24.0、pnpm 12.29.0、Electron 45.7.0（内置 Node 24.23.0）、Go 1.25.3、electron-builder 26.18.1。起点 `2476fa44`，探针修正 `7c78d012`，共存构建 `1a1d23ab`。未改变生产版本、签名证书、默认 Kernel 或实际用户会话。

### 制品与保护条件

[本机 QA 构建](../../../apps/desktop/scripts/windows-coexist.mjs)仅生成当前用户 MSI。应用与两个主程序分别为 `com.tengen2.desktop`、`tengen2.exe`，共用测试升级族 `3E25AF48-77B4-4AE7-BD21-66C24ED053C4`，不同产品码。未使用 Authenticode，未发布。预检实际 MSI 中无快捷方式、注册表写入表、协议关联、服务、环境变量或自定义动作，另核对 ASAR、PE、无更新源及六个 Durable 入口。留存最终候选，不保留较早的试制安装包。

| 本地 QA 身份 | 字节 | SHA-256 |
| --- | ---: | --- |
| 0.1.13 基线 | 185115728 | `b0282e746c212518de1d3ebe6b6fed01dc635e17ef4cfc0eda5c5644977f8380` |
| 0.1.14 最终候选 | 184480836 | `8f9506a394b8fceeca6f2d5466ae1d3839b0bc6febf73996e6cc04448bd1d835` |

两个版本号是本轮构建的 QA 标识，旧版为本轮修正前的测试代码，并非历史发布标签。正式安装为 Tengen 0.1.10。操作前后按摘要只读核对原卸载项、协议、插件包关联、标准快捷方式、根启动器、安装及默认更新和引导指针，六类差异均为零。原 7 个进程以 PID 和启动时间逐一核对，全部仍存活。未解析用户指针内容，未枚举自定义版本仓或比较日常动态数据。系统操作仅限已核验的两代测试产品码及测试根，未提权、未重启系统、未运行正式 Inno 安装器。

### 实测流程

1. 普通用户安装基线，独立测试用户目录树、外层启动器、真实 GUI 主进程与 Renderer。启动和内容绘制回执均为 `painted`。内层 Electron 离线探针经真实 SQLite、正常换代、杀持锁 Worker、重开，返回 `reopened`、4 条消息及 `verified`。未将窗口绘制等同于插件、远控或自动更新全流程。
2. 从安装基线保留独立回退版本仓。通过两个包内的 `text-host`、`text-worker`、各自 Electron Node 模式及同提交控制端公共 API，连接本机 SSE 替身。在旧控制、Host、Worker 均运行时执行覆盖升级：按路径、PID 和进程创建时间核对三者不变。安装后仅新产品登记，旧安装版本目录已移除，2263 个安装文件和最终解包映像逐项哈希一致。此处未让旧程序锁住 MSI 要替换的文件。
3. 升级前旧写者完成第一轮；升级后新版第二个写者打开同一库被 Worker 拒绝，模型请求仍为一次。旧控制组正常退出并确认三个 PID 消失后，新组按原键重提得到同一 Turn，原两条 Entry ID 不变；续问带上首轮回复。用旧组再次冷开核对 4 个 ID，累计仅两次 HTTP。识别和进程编排由本地验收程序完成，不声称正式升级器具备自动接管能力。
4. 旧 MSI 覆盖新 MSI 被拒绝（1603，日志明确 `A newer version of "tengen2" is already installed.`），新版注册仍在。注入独立仓的 `pending` 指针，0.1.14 稳定启动器实际打开 0.1.13，旧仓指针回写成功，安装根仍指向 0.1.14；移出回退仓后正常打开新版。两代均核对窗口绘制和 SQLite 探针。另实测卸载新版、重装旧版再启动、卸载旧版。结束时无测试注册、安装根、系统用户测试目录或遗留进程。

### 反例与验证边界

- WiX `LGHT0103` 报第 424 行源文件不存在，实为 262 字符路径；保留原插件文件，缩短测试输出根。首次 GUI 只创建空 `USERPROFILE` 时 Windows `appData` 不可用，改为预建隔离 AppData 树。正式启动回归原第 139 行等 7 项因 Electron 模拟对象缺少 `app.name` 失败，补齐对象而非跳过检查。
- [共存回归](../../../apps/desktop/src/main/bootstrap/windows-coexist.test.ts)原第 51 行空引导解析到原缓存；[打包回归](../../../apps/desktop/scripts/windows-version-layout.node-test.mjs)原第 147 行仍携带会回查正式配置的 CLI。同代试制品未调用这些入口。最终版隔离进程内 `LOCALAPPDATA`，拒绝目录连接与桌面 CLI 子命令，不携带正式 CLI 启动器。修正后重新构建并重复上述覆盖升级和回退。
- 100 字符临时根下原离线探针报 `Handler failed; outcome unconfirmed`，同一制品缩短根后成功。原探针直接工作目录 96 字符成功、100 字符失败。[独立编译回归](../../../apps/cli-host/test/node-runtime-bundle.test.ts)原第 126 行 110 字符工作目录失败，[桌面回归](../../../apps/desktop/scripts/packaged-resource-contract.node-test.mjs)原第 282 行外层目录超预算。缩短两层前缀，保留完整随机 ID 及所有者检查。最终候选已安装版在 100 字符临时根实跑成功，不保证任意长路径。
- 最终 `check:quick`、`check`、`check:types:build-surfaces`、`verify:runtime-contract`、`verify:artifact:installed`、Go 启动器和 Windows 布局合同通过。`test:changed --base 2476fa44` 对 18 项代码和测试差异运行质量 3、CLI 2、Desktop 2 + 45，共 52 文件次通过，不是相对 `origin/dev` 的全分支测试。两轮 `prepare:desktop-pack` 均为 27 项工作区构建通过；原 Desktop、网关构建目录已还原。

## 单轮授权与手机主动发起

2026-12-23，起点 `a9bd4464`，Windows x64、Node 24.24.0、pnpm 12.29.0。按[单轮授权决策](../../adr/durable-turn-authorization.md)使用本地回环 SSE、隔离任务目录、实际 Desktop 服务、独立编译的 Host / Worker 与 SQLite。该轮不重装上次的测试包，不调用正式 Tengen、外部模型或真实设备。

- **自动化**：[受管消费者](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 2588 行首次运行只有失败记录。现经 `SchedulerService.runNow` 首次创建绑定、原会话续跑、拒绝已撤权任务、恢复普通发送；按已提交的本轮记录和工具回执生成预览。冷开对照全部历史 ID，移走已创建文件并重放原记录，文件未重建，模型请求总数不变。只认当前槽、原任务版本与主体，普通请求复制运行记录和正文仍被拒绝（初版第 2613 行可抢先提交）。不提供动态工具或任务目录自动授权。
- **故障**：[执行器](../../../apps/desktop/src/main/scheduler/task-executor.test.ts)原第 289 行取消等待会调用用户会话的 `abort`。修正后，等待时取消不影响用户；静默模型期间撤权停止本轮，重开同路径的新槽不能续签。首次绑定库已落盘即按原任务版本认领，修正中止后路径为空（初版第 2601 行）；准备期间改绑不派发、不写回原目标。无文件预授权时不走页面审批，不发布文件，不能由后续模型回复掩盖失败（初版第 2729 行误报成功）。[队列测试](../../../packages/runtime-pi-durable/test/queue-recovery.test.ts)验证操作中指定优先的消息仍使用独立新租约。未决物理效果不在新进程下自动重发或重签。
- **手机**：在已有会话由宿主显式签发文本交互权，模拟客户端经原连接、设备 Hub、镜像发出 `session.prompt`，桌面批准一次真实文件新建，断开后重连读取工具结果、再发续问，原租约撤销后拒绝。未声明该授权的项目仍能旁观而不能发送。镜像核对原项目、目录 ID、读写资格、活动路径和交互来源；同一在途句柄不重复派发。不是手机端代批、全部设备实机或完整产品配置的验收。
- **历史资源**：[真实通道回环](../../../packages/runtime-node/src/durable-session/view.test.ts)以 5000 条未变历史做 10 次状态刷新，Worker 历史索引读取 100000 → 0，控制端前缀数组 11 → 1。改名、换叶、追加、替换仍获取正确元数据与尾页。退休后旧视图不再持有完整正文，未交锁前保留脱敏归属。该结果只针对同步快照层，不代表首开稀疏、海量历史全程常数开销或长时间 RSS 稳定。

### 单轮策略与历史回归命令

- `315522d7` 释放退休视图；`a6dbbe8e` 私有协议、Host 授权和 Inbox 隔离；`356d50ae` 调度与交互配置。`pnpm run check:quick`、`pnpm run check`、`pnpm run check:types:build-surfaces`、三包定向编译通过。`pnpm run verify:runtime-contract` 31 文件、`pnpm run verify:artifact:installed` 1 文件通过。私有进程入口须重建工作区的公开导出，旧构建不具备新能力。
- `pnpm run test:changed --base a9bd4464` 对本轮 37 项差异执行质量 1、CLI 2、Desktop 5 + 45、Runtime Node 2 + 10、Pi 1 + 8，共 74 文件次通过。另跑原插件、审批、Desktop 受管项目、真实进程池与租约等 6 文件通过，重叠不累加。只覆盖本阶段，不是相对 `origin/dev` 的全分支验证或安装版自动化验收。
- `d838a608` 手机链路复验：镜像回归原第 1081、1096、1120、1135、1147 行等在只读、改绑、撤权与并发提交时未阻止派发；补测原第 1180 行旧物理链路断开仍返回 `accepted`。现在每次交互打开与镜像派发前核对权限，不能用设备在线宽限、另一路连接或同对象新握手续用原请求。管理器、Hub 和镜像 108 项通过。最终 `check` 与 `test:changed --base 356d50ae` 通过，Desktop 3 + 43 文件，关联套件 308 项通过、2 项跳过，不与上轮累加。测试不承诺跨连接重复业务消息防重：移动端重新请求会生成新请求 ID，仍缺端到端稳定业务键。
- 运行制品夹具改在仓库临时根编译，不把生成的独立入口当作 Desktop 源码扫描。新增 Host 模块通过 CLI 动态入口的显式映射，同时选择构建、真实消费及多轮合同测试，不忽略未找到测试的错误。

## 交互 Skill 单轮材料

2026-12-23，起点 `47ae70e3`。使用[受管消费者](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)中的真实项目发现器、会话服务、原审批 Broker、独立编译的 Host / Worker、SQLite 与本机回环 SSE；不连接外部服务或用户数据。初测两条交互流程均在 Worker 被拒，原私有协议测试第 41 行不识别材料帧，原队列测试第 60 行不能区分直发与全拒绝。

- 首轮显式 `promptRef` 选择项目 Skill。桌面批准创建文件时替换同名文档，两次模型调用均只含一次第一版正文；下次显式引用只含第二版，普通续问不注入。移走产物、禁用资源并冷重开，原消息键仍取原 Turn，8 条消息，模型累计 4 次，不补写文件，历史文档中无隐藏正文。
- 空缺、重名、带 Hook、超限、透传路径或正文、双重命令、未签发或已撤权均不启动新模型。普通 `@skill:` 仍是软引用。忙时不入队，空闲后可按原键重新提交。首次推理失败后重开，拒绝无文本继续；同键仍返回原失败，明确新键才会领取同名新版。
- 仅支持宿主按族提供的已启用资源集，非生产自动发现；没有赋予额外文件、命令、插件或 Hook 能力。交互材料不能替代专属 Batch 的静态恢复合同。见[决策](../../adr/durable-turn-authorization.md#交互-skill-的单轮材料)。

### 交互材料回归与 Windows 记录发布

- 6 条交互 Skill 联测及原 Batch、自动化独立审批对照通过。已进入桌面审批后撤销原族，即使回调返回同意，也不发布文件，模型仅收到第一次请求。补跑产品输入准备、Hook、会话租约和存储故障 7 文件 89 项通过，不代表跨进程 Hook 已接通。
- `34167d7e`：完整回归中取消等待的自动化记录停在 `running`，原 `task-storage.ts:40` 替换执行记录报 `EPERM`。注入一次拒绝在[存储测试](../../../apps/desktop/src/main/scheduler/task-storage.test.ts)初版第 40 行复现；`ENOSPC` 时第 44 行发现残留临时文件。改用已有异步原子写入，只重试替换，不重发任务。Windows 另用 PowerShell 7 的 `FileShare.Read` 占用隔离记录，实际收到一次 `EPERM` 后释放，最终为 `aborted` 且只剩一条记录。未确定首轮是哪个进程占用。
- [CLI 文件合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)第 343 行曾出现一次审批数组为空。独立重跑共 6 次、组合重跑和最终门禁未再次复现，原因未确定，不据此调整审批时限或宣称已修复。
- 最终 `pnpm run check:quick`、`pnpm run check`、`pnpm run check:types:build-surfaces`、Runtime Node、Pi 和 CLI 定向构建通过。`verify:runtime-contract` 31 文件、`verify:artifact:installed` 1 文件通过。`test:changed --base 47ae70e3` 对 21 项差异运行 CLI 2、Desktop 4 + 43、Runtime Node 1 + 11、Pi 1 + 8，共 70 文件次通过。未重装 Windows 测试包，未执行全分支放行。

## 交互提交 Hook

2026-12-23，起点 `8930e278`，Windows x64、Node 24.24.0。本机隔离项目与回环模型，不使用正式数据。初测两个带授权的 [Desktop 用例](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)均在旧静态入口被拒（`Handler failed; outcome unconfirmed`）。现仅对[独立预授权](../../adr/durable-turn-authorization.md#显式授权的交互提交-hook)的同步 `UserPromptSubmit` 开放。

- 原发现器读取合成 Skill，原会话服务发起，独立 Host 使用真实 Node 子进程和 Claude 事件编码与解释。Hook 上下文位于 Skill 正文之前。桌面批准真实文件新建，后续模型帧仍只包含一份本轮上下文，普通续问不继承。更换正文、删除 Hook 或提供不同命令均拒绝。冷重提保持原 Turn ID，模型累计 3 次，文档不含程序和隐藏材料。
- 退出码 2、停止指令、异常退出、无效 JSON、输出超限各自阻止模型，重提同键仍为失败。只读核对物理库得到五条失败和下一次成功的状态，均无原始输出。等待真实物理占位后中止或撤权，原轮不请求模型；不能确认效果时保留未决，正常中止后独立新键可继续。
- [换代合同](../../../apps/cli-host/test/managed-submit-hook.contract.test.ts)以新 Peer 重新领取同一请求，Host 使用原物理库拒绝重复派发和私有输出重放，新键可单独执行。验证的是跨挂接旧输入，不是将备份写回原 Pi 库。未测 Host 硬崩溃后外部子进程回收、任意脚本、通用 Hook、工具前后拦截或生产授权配置。没有重装 Windows 制品。

- `pnpm run check:quick`、`pnpm run check`、`check:types:build-surfaces` 与 Node、Coding Agent、CLI 定向编译通过。CLI 仅在包级测试首次加载时因根入口别名无法解析子路径，改用同一公开根导出后 `verify:runtime-contract` 32 文件、`verify:artifact:installed` 1 文件通过。`test:changed --base 8930e278` 对 24 项差异执行质量 1、CLI 3、Coding Agent 1 + 37、Desktop 3 + 43、Node 1 + 11，共 100 文件次通过。
- 本地 `origin/dev`（`a9c8ac8d`）对照，`pnpm run test:changed --dry-run --base origin/dev` 及实跑退出 0。565 项差异、28 批，763 文件次和 5936 测试次通过，4 文件次和 65 测试次跳过，含重叠。Pi 直接测试通过后排除重复项首次无关联文件，原选择器去掉排除重新核对，11 文件通过。不是发布或 M3 放行。

## Turn-scoped disclosure

2026-12-23, baseline `4654e8b1`, Windows x64, Node 24.24.0. The first [process tests](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts) failed at lines 452 and 482 (`failed` instead of `completed`) and 500 (only `create_project_file`, no `tool_search`). A separate [composer test](../../../packages/coding-agent/test/features/tool-disclosure/tool-disclosure-partition.test.ts) caught a narrowed frame regaining a removed tool at line 27. The composer now rejects changed membership, implementation, description or schema.

- Five isolated Desktop flows passed with real Host, Worker, Pi storage, approval broker and file operations against a loopback model. Exact search exposed a schema on the next request, created a file once after approval and did not recreate it on cold resubmission. A guess, unknown selection and search plus write in the same response did not reach approval. A later explicit denial left no file.
- Whole-name Skill activation stayed stable through approval. Changing the document to a partial match removed the tool next turn even when the user named it. With both capabilities configured, keyword search loaded only read; the next turn loaded only create. Revocation during approval prevented publication and another model request.
- A failed model request after successful search stayed failed after reopening and retrying the original key. Explicit continuation was rejected; the next user input started with search alone. This is not automatic recovery of an interrupted search or the general plugin/MCP profile. No migration, Windows installation or production routing change.

- `check:quick`, `check`, `check:types:build-surfaces`, targeted builds, CLI runtime (32 files) and installed artifact (1 file) passed. `test:changed --base 4654e8b1` passed across 20 paths: CLI 3, Coding Agent 2 + 42, Desktop 3 + 43, Runtime Node 1 + 11 (105 file runs including overlap). `origin/dev` selection passed for 567 paths; the earlier full branch run predates this change.

## Managed Hook owner loss

2026-12-23, baseline `65f84675`, Windows x64. The [Desktop process test](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts) observed the live child and parent IDs via loopback, confirmed an unresolved physical receipt, and killed only its own synthetic Host. The child PID disappeared, the request retired, no model request was sent, and the receipt remained unresolved. This already passed on this Windows setup before adding a watcher. A bounded detached control child, unlike the ordinary Windows child, was still alive at parent exit.

The [executor test](../../../packages/ecosystem-adapter/test/managed-node-hook.test.ts) isolated the contract from OS cleanup: before the change it failed with `Missing owner pipe` at line 38 and accepted a non-permission invocation at line 53. With the guard, dropping only the owner pipe after stdin EOF causes exit 1. Normal completion, old unguarded behavior, abort, revocation, blocked output, and original receipt checks passed. This is not a multi-platform test or evidence of termination for a blocked event loop.

工作区 `check:quick`、`check`、`check:types:build-surfaces`、适配器与 CLI 编译、`verify:runtime-contract`（32 文件）、`verify:artifact:installed`（1 文件）通过。包含单轮工具披露和本次子进程退出检查的 `test:changed --dry-run --base origin/dev` 与实跑均退出 0。570 项差异、29 批，764 文件次、5945 测试次通过，4 文件次、65 测试次跳过，批次间有重复。Pi 关联集排重后为空，原选测器复核 11 文件通过。未重新安装 Windows 测试包。

## 受管文件工具 Hook

2026-12-23，起点 `90502494`，Windows x64，Node 24.24.0。只用隔离工作区、真实 Host 与 Worker、SQLite、Node Hook 子进程、桌面审批代理及本机回环模型。沿用[原产品拦截器](../../../packages/coding-agent/src/adapters/ecosystem/tool-interceptor-adapter.ts)，[受信程序](../../../apps/cli-host/src/durable/managed-file-hooks.ts)通过 Host 启动管道交付。只接受明确授权给一个族的一个预选读取或新建工具，不支持通用脚本、动态条件或额外上下文注入。

- 初次 [Desktop 流程](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts) 6 项失败：第 609 行仍写入 `generated` 而非 `reviewed`；第 627 行拦截后仍出现审批；第 638 行缺少失败反馈。修复后改参先校验再审批，`allow` 不能代批。拒批、真实文件冲突、非法改参、异常、撤权、读取结果阻断和冷重提均覆盖。内部文件与外层工具结果分别留收据，后置拒绝不改写已经创建的文件。
- [Claude 解释器测试](../../../packages/ecosystem-adapter/test/claude-hooks.test.ts)原第 426 行在 `continue:false` 时返回 `Completed`。修正后再测，[Pi 产品测试](../../../packages/runtime-pi-durable/test/product.test.ts)原第 314 行及 Desktop 第 653、698 行仍得到 `completed` 而非 `cancelled`。现只有显式声明 `stopTurnOnCancel` 的操作会封住未开始的同批工具并在原检查点结束本轮。两次调用同批只产生一次占位，用户下一轮正常执行。
- 6 个产品、解释器、CLI 和选测合同文件共 223 项通过；Desktop 定向 29 项通过，97 项因过滤未运行。`check:quick`、`check:types:build-surfaces`、根与 Desktop 类型检查及相关包定向编译通过。没有进行全分支、安装或长稳复验。

## 手机草稿重试

2026-12-23，起点 `a02a7717`。Windows x64、Node 24.24.0，使用原设备协议内存链路、Desktop 会话服务、独立 Host / Worker、Pi SQLite、本地模型和实际文件。见[准入决策](../../adr/durable-inbox-admission.md#mobile-text-retries-2026-12-23)。

- [镜像](../../../apps/desktop/src/main/remote-control/desktop-remote-mirror.test.ts)原第 1199 行接受了缺少配对作用域的草稿；[真实会话](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)原第 3014 行重连只返回普通接单。现以配对、会话及草稿 UUID 绑定原 Inbox，不从内容或传输 ID 推导业务身份。等待审批时重复请求报忙；断开重连及关闭桌面运行时后重开，原提交均返回 `replayed: true`。移走文件后未补写，用户消息只广播一次，共一次审批、两次模型请求。同键改文拒绝；新键同文新增一次推理；撤权后旧键不可用。
- 协议 API、连接、Hub、配对管理和镜像 5 文件 147 项，Desktop 定向 4 项通过。远控包构建、Desktop 类型检查、`check:quick` 和本阶段 `test:changed --dry-run` 通过。原生端实现与流程测试已补；本机没有 Swift（命令退出 127），也未配置 Android SDK、未缓存 Gradle 9.1.0，未验证原生编译及运行。
- 仅适用于已有受管会话的纯文本与原客户端内存中恢复的草稿。无自动重投、无跨手机应用重启的持久草稿承诺；新建会话、附件、旧客户端及 JSONL 沿用旧合同。文件审批仍在桌面。

## 手机单轮文件审批

2026-12-23，起点 `4766b0ba`。沿用上述 Windows 环境、真实桌面会话、独立进程、SQLite 与本地模拟手机。仅受信项目另行声明 `mobileApproval` 时，带业务键的手机提交才可在当轮参与指定文件操作；不依赖手机提供的身份字段。见[裁决边界](../../adr/durable-turn-authorization.md#手机发起的单轮文件审批)。

- [真实流程](../../../apps/desktop/src/main/agent-runtime/durable-consumers.test.ts)旧实现第 3023 行没有收到问题。接通后，手机核对目标后仅允许一次，真实文件写入；手机拒绝、桌面先拒绝、断开后重连、撤销委托后迟到批准皆不能写入。另一个身份即便可发消息，也收不到该项审批，桌面仍能完成操作。原手机查看历史可恢复当前待答项，普通问答、广播和补帧日志不持有此审批内容。
- [设备 Hub](../../../apps/desktop/src/main/remote-control/desktop-remote-device-hub.test.ts)原第 262 行补帧返回 `session.input`，现只留同序号 `session.resync`。设备、受管项目和页面作业 3 文件 23 项，含上述 6 项和重试、中止的进程测试 8 项通过。镜像与配对管理 100 项通过。Desktop 类型及 `check:quick` 通过。未运行原生手机、真实账户、正式安装或全分支回归。
- 本次实测为预选新建；不等于手机接管桌面、后台审批或全局授权。原桌面页面仍须有效，最终参数和收据仍由 Host 审核，移除配置即可恢复仅桌面审批。

## 本机知识文本加工

2026-12-23，起点 `1fcb1aa2`。沿用本机 Windows、独立 Node 入口、真实 SQLite 和本地 Responses 流。显式装配 [KnowledgeService](../../../apps/desktop/src/main/knowledge/knowledge-service.ts)；模拟配置、通知、统计出口、时钟触发与外部模型，不接触真实知识库。[决策](../../adr/durable-turn-authorization.md#本机知识文本加工)不改变生产默认值。

- [产品流程](../../../apps/desktop/src/main/knowledge/managed-round.test.ts) 10 项通过。手动整理按原待办、标签、分批原文与写页工具产页；修改后保留原 ID 和创建时间，状态由过期恢复已加工。模拟触发轮询，撤权后不回退。21 件分两族、共享一个收据库，批次不能读取彼此材料。未读写入和冒用来源不产页，正常结束而无页只记一次失败；手工重试后清除。模型失败、取消和硬撤权不惩罚原文。普通清空不能删除受管记录及收据。
- 原第 59 行，连续 7 次调用仅收到 5 次用量更新，改由已提交助手消息计数。硬撤权后下例原第 30 行清理收据超时，改在原关闭计划上补完未完成的释放并保留错误；取消、撤权后直接改名并还原收据文件验证已交锁。写页后分别强退测试 Host 或 Worker，原第 208 行仍显示未加工；修复后重建索引，重新扫描跳过、原页可查、无重复模型请求。
- [并行失败](../../../apps/desktop/src/main/knowledge/knowledge-round-controller.test.ts)原第 113 行预期两批、实际启动三批；现先停止排队，等待在途任务收尾，再解锁。知识与原桌面项目 6 文件 36 项通过。产品工具及原知识组合 4 文件 11 项、Node 写者 2 文件 7 项通过，覆盖三份同名来源、摘要、旧 ID、链接、撤权与已派发异常。
- 限独立受信装配、本机文本、固定模型和原有消息预算。未验证任意文档提取、真实计费、写入中途断电、外部同时改盘或加工记录的侧栏回看。写页后强退不等同于写盘中断的原子性保证。未运行全分支回归或重装 Windows 包。

## 共存版项目窗口

2026-12-23，起点 `bfe16781`。使用隔离的临时用户目录，模拟 Electron、原生选择框、保险库、沙盒探测及外部通知；通过本地回环模型、编译后的独立 Host / Worker 和真实 SQLite 执行。未连接用户账号或真实模型。见[启动说明](../../../apps/desktop/scripts/README.md#用原项目窗口试用受管会话)。

- [窗口流程](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts) 5 项通过。原第 52 行按窗口参数新建，旧路径在测试后端第 40 行报 `Kernel route`。现由主进程分配受管身份，发送保留工作模式，完整关闭后从列表按路径恢复，同键重提仍只有一次实际执行。并发新建获得两个不同身份；容量耗尽、篡改身份、完全访问、换模型和撤权均拒绝。停止后通过原 `resumeQueue` 继续同键排队消息，只产生一次续答。
- 测试版确认分支实际调用共享组合根、桌面模型注册表与原目录。未确认不启动受管执行，同目录 JSONL 与 SQLite 可见；模型设置变化后原会话不能再发消息，关闭注销监听。普通项目和旧记录仍选 Kernel。原窗口切换 19 项通过（含先绘制再创建）；混合目录、共存身份、原桌面服务与质量守卫合计 6 文件 210 项通过。根、Desktop 和文档类型、15 文件快速检查、隔离 Main 构建、运行时合同 32 文件、CLI 安装制品 15 项通过。
- 只覆盖一个受信本机项目、固定模型的工作模式文本。未实测新 MSI、原生对话框、真实支付或完整产品能力，不把此前安装过的共存包当成本次构建。正式版与不带参数的共存版仍默认 Kernel。

## 共存版本机 MCP

起点 `d71728ff`。[原项目窗口](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts)原第 280 行模型首帧缺少 `mcp_docs_lookup`；[原协议测试](../../../packages/runtime-node/src/durable-protocol/protocol.test.ts)第 99 行拒绝带预览的申请；接入后第 339 行还复现了等待审批时取消却无法继续队列。现用原协议、SDK、独立 Host / Worker、SQLite 和隔离的回环模型与 HTTP MCP 服务核对：

- 仅披露选定的一个工具，项目自动批准不起作用，原抽屉按实际参数决定。确认后只调用一次，结果进入下一帧。重开重提不增加调用；拒绝、声明改变和同名隐藏冲突不派发。
- 审批前停止，迟到批准不执行。拒绝核对后保持暂停，确认原取消收据后可续问或恢复队列。已发后取消，测试服务观察到连接关闭，Worker 报结果未确认，冷开拒绝，调用总数仍为一；不是服务端停止证明。
- 共存项目、原目录、组合根和审批 UI 队列 4 文件 29 项，Node 协议 11 项、相邻受管项目 12 项、CLI 合同 32 文件、安装制品 15 项、类型及隔离 Main 构建通过。原生选择框、保险库和模型为替身，未重新安装、真实点击或接入用户的 MCP 服务。不代表通用 MCP、完整插件或生产切换。

## 知识加工记录回看

起点 `7b36c304`。[共享入口测试](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts)原第 477 行在真实加工后从列表得到 `undefined`。现从共存版双确认进入共享 `KnowledgeService`，经原手动整理、独立进程与 SQLite 后，由桌面会话服务合并旧 JSONL 和分轮记录。查看器先订阅再读，核对工具返回的源文本，撤销模型授权后清屏。不同项目或 ID、Team 已认领、请求交互式打开均拒绝。没有启动新的写者或补发模型请求。

[多批用例](../../../apps/desktop/src/main/knowledge/managed-round.test.ts)在加工进程组关闭后重建读取器，核对两批记录及预览与正文的原始条目。换主体、跨批 ID、目录联接、篡改材料摘要及撤权均不交付历史。5 个桌面测试文件 59 项通过，包括原目录队列及审批、模型失败和写页后 Host / Worker 强退。另通过隔离 Main 构建与 16 文件快速检查。测试使用本机回环服务、模拟原生确认与保险库，未实机操作知识页面或重装 MSI。没有回填旧实验轮次，不包含非文本提取、正在写入时的实时回放或大量归档性能验收。

## 共存版自动化

起点 `321588a0`。[共存版流程](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts)原第 313 行期望成功，实际失败且无 SQLite 路径。接上身份选择后第 353 行曾报 `Handler failed; outcome unconfirmed`：Host 把工作模式指令误判为专属批次，未装配领取处理器。接原计时器后第 371 行又在创建间隔任务时遇到 `Invalid automation schedule`。已补齐表单对应的结构校验，验证增改、整分钟上限及非法字段拒绝。

原任务服务、磁盘任务与运行记录、Cron 实例、Host / Worker、SQLite 和回环模型联测：创建任务不自动排程，拒绝不建库，手动允许并勾选后首轮成功，释放会话后触发原 Cron 回调、沿用原路径及历史，再次触发后停止，窗口仍可普通续问。任务改动撤单、冷建策略不继承、每次新建与单次批准、其他项目和通知拒绝均已验证。定时器由测试调用原 `trigger()`，未等待真实墙钟或系统休眠。原生对话框与 Electron 边界为替身，未重装或操作真实模型。

桌面 5 文件 30 项通过，原受管自动化相邻 9 项通过；扩展后复验两个共存版流程。CLI 运行时合同 32 文件、安装制品 15 项、类型检查及隔离 Main 构建通过。仅共存版固定模型文本任务，不代表生产切换或通用工具放行。

## 共存版批量项目

起点 `7f585651`。原共享组合只向批量服务提供共享宿主。[批次联测](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts)从原服务创建和启动，两个来源有同名材料，单槽逐项批准读取和新建。核对 4 次审批、6 次模型请求、两个不同的真实输出，模型未收到另一项的源文本。关闭后重建授权并由原查看器读回；错 ID、跨工作区、交互式恢复和变更计划均拒绝，撤权即时清屏。另测停止时撤下第二项，首项暂停，重新确认后按原路径继续，禁止删除。

[Renderer 切换测试](../../../apps/desktop/src/renderer/domains/conversation/hooks/useSessionManager.session-switch.test.ts)原第 848 行预期只读路由，实际两次导航到 `/`。修复后检查查看器地址、原会话解绑和未创建共享写者。6 文件 65 项通过；相邻独占回收、关闭失败和收据保护 11 项通过。调整断言后复验 Renderer 20 项。类型检查和隔离 Main 构建通过。原生选择、确认和保险库用替身，模型为本机回环；未重装或实际点击桌面窗口。范围限沙盒文本、明确文件清单及交锁后的记录，不宣称实时旁观、非文本产物或任意插件都可用。

## 受管 IM 附件交付

起点 `35144773`。[CLI 合同](../../../apps/cli-host/test/durable-runtime-host.contract.test.ts)原第 651 行模型首帧工具列表为 `[]`。显式授予附件后，原 `prepareImRuntimeHost` 和 NDJSON 模式经独立 Host / Worker、Pi 与本机 SSE 调用无参数的 `im_send_attachment`。模型看不到附件名、内容或聊天标识。控制端只在原连接获准后通过[原工具](../../../apps/cli-host/src/durable/im-delivery.ts)发出 `send_attachment`，平台替身读取实际临时文件；调用方改写输入缓冲区不改变交付内容。

确认、拒绝、审批中取消和发帧后断连，物理发送分别为 1、0、0、1。关闭进程后从同一 SQLite 原键查询和重提，分别为 `succeeded`（原消息 ID）、`failed`、`cancelled`、`unknown`，没有再次派发；无临时副本残留。成功与拒绝后按原路径续问，断连未决时拒绝重开。原纯文本 IM 流程仍不暴露附件工具。未接入真实平台账号或改动生产网关启动参数；本次聊天归属由受信嵌入者保证，不是跨聊天路由验证。未验证进程强退后的临时副本清理。

## 共存版内容画布查询

起点 `c4b0a8d0`。[原包联测](../../../apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts)原第 329 行模型首帧为 `[]`。现在[项目入口](../../../apps/desktop/scripts/README.md#从项目窗口查询内容画布)可显式选择已启用的内容创作插件。原生选择测试覆盖缺失拒绝、已安装选择和移除后撤权；另用原插件业务代码、实际激活注册与页面桥、独立 Host / Worker、SQLite 和回环模型，验证摘要计数、去除工程 ID、原键重提、拒绝、冷重开续问和审批时页面退休。首次批准后，重提、拒绝与失联均未新增文件探测；空画布没有写入。旧画布加载可能触发插件迁移，已在申请时提示。

原包 18 项、窗口 13 项、页面作业 3 项通过。通用项目静态导入插件目录曾使无 Electron 的用例在 `plugin-catalog.ts:85` 读取 `app.isPackaged` 失败；改由共存版注入后，原项目 12 项通过。CLI 合同 173 项、安装制品 15 项、选测映射 15 项、类型和隔离 Main 构建通过。未挂载真实 Electron 窗口，文件、原生确认、媒体与保险库使用替身。仅摘要查询，不代表已开放编辑、生成或其他插件的通用调用。

## 大历史分段重开

起点 `d553d3b4`。[回环复现](../../../packages/runtime-node/src/durable-session/view.test.ts)的 46 条 Unicode 消息共超过 16 Mi 个 UTF-16 码元，原 Worker 第 186 行抛出 `Worker view too large`，控制端在 `peer.ts:475` 收到 `Handler failed; outcome unconfirmed`。新实现按同一修订分段，核对完整正文、追加、尾页与前缀复用；错版、跳段、总数变化、缺失段描述或缺项时不发布部分历史，交锁退出。

[真实子进程](../../../packages/runtime-node/test/durable-lease.test.ts)使用 72 条合计约 1890 万码元的合成历史，验证初次挂接、释放、按原路径重开、读取首条和尾页、继续提交及撤权。6 文件 80 项通过。另用[原 Desktop 会话](../../../apps/desktop/src/main/agent-runtime/managed-project.test.ts)和真实 Pi / SQLite 验证超帧回复、跨代多轮与在线离线尾页 3 项。两组证据分开：合成大历史不是向模型发送 1890 万码元的测试。首次仍完整组装，受[传输预算](../../../packages/runtime-node/README.md)和独立模型上下文上限约束，不承诺无限制的单条消息或常数内存。

## 共存版远程项目

起点 `f46f5900`。原[项目选择](../../../apps/desktop/src/main/agent-runtime/coexist-project.ts)第 34 行拒绝两种项目（`Unregistered local project`），原[选择器回归](../../../apps/desktop/src/renderer/domains/conversation/hooks/useExecutionModeSelectorModel.test.tsx)第 49 行显示完全访问。现经[原生选择和项目服务](../../../apps/desktop/src/main/agent-runtime/coexist-project.test.ts)进入 Desktop 组合根、独立 Host / Worker、真实 Pi / SQLite 与原审批。使用真实 `SshConnection`、`WslConnection`，在进程执行器边界模拟平台探测、目录输出和断线。窗口、保险库及模型服务均为本机替身。

- 受管会话使用原 URI 与本机分片，普通远程仍按原模式。首轮批准后模拟目录查询断线，无清单，模型收到 `failed`。释放整组，换连接、按原路径重开，同键仍是原 Turn，模型和目录调用均未增加。重新询问、批准后取得 `notes.txt`，未交付隐藏项。拒绝后不查询。每种传输共两次目录派发；SSH 更换主机并通知后旧句柄拒读，WSL 审批期间换连接也不派发。大小写不同的项目不能读取原记录。
- 桌面 6 文件 73 项、选择器 3 项通过。将两种远程用例改用真实 Desktop 组合根后，连同原本机共享入口复验 3 项通过。原插件准备阶段一次超过 10 秒，按原限制单独重跑通过。CLI 首轮原新建文件审批断言第 449 行记录为空，单项及完整 32 文件 173 项重跑通过；未证实首次波动原因，未改审批限制。安装制品 15 项、类型及快速检查通过。
- 目录查询失败不等于远程命令已停止。写入和命令不在这个受管窗口的权限内；原[命令监督与收据](#远程任务归属与退出证据)另测。未连接真实服务器或 WSL 发行版。参见[操作步骤](../../../apps/desktop/scripts/README.md#从项目窗口查询-ssh-或-wsl-目录)。

## 共存版 QA 0.1.15

2026-12-24。以 `f46f5900` 加本轮远程入口构建 Windows x64 测试包，不修改正式版本或发布。`prepare:desktop-pack` 的 27 个工作区任务通过，桌面、网关、SSH Helper、独立入口与打包资源检查通过；已还原原桌面和网关构建目录。独立 MSI `tengen2-0.1.15-win-x64.msi`，185164896 字节，SHA-256 `1b99d6a884ab265e7a0fe2014983c21e297031b1d5b68ecc0693b407fa40e14a`，未签名。

- 只读核对 WiX 四段版本 `0.1.15.0`、当前用户安装属性、与 `0.1.14.0` 相同的测试升级族及不同产品码。2266 个文件项含独立内外层程序与六个 Durable 入口；没有正式启动器、快捷方式、注册表项、关联、服务、环境变量和自定义操作表记录。
- 解包映像核对 ASAR 身份、六种显式入口、权限标签、文本 Host / Worker 工具及无更新源。使用内层 Electron 执行离线探针，得到 `reopened`、4 条消息和 `verified`；全新临时用户树下 `--tengen2-smoke` 的同 PID 回执为 `boot: painted`、`content: painted`，正常退出，测试程序残留为零。
- 没有安装本版或使用真实凭据点击业务流程。安装、升级、旧进程交锁、回退与卸载沿用[两代共存实测](#tengen2-本机共存验收)，不能将其记为本版重装或正式更新通过。

## 未满足项与回退

按[总计划验收范围](README.md#本次验收范围)推进。完整产品 Profile、长时间稳定性与最终联合验收暂缓，以下历史限制不自动成为当前工程阻塞项。

1. 原 Kernel 仍为默认。受管功能按场景逐项显式授权，不等于通用远端或完整产品 Profile。首次同步仍为全量，不支持无限历史；长稳暂缓。
2. Windows 本机独立 MSI 已覆盖安装、升级、受控旧进程交锁、回退和卸载，未验证正式 Inno 自动更新、真实旧发布包升级和系统重启。S6 只验证原格式共存、临时备份还原及隔离回退；不承诺可写导入、永久备份、任意外部操作恰好一次或网络盘并发安全。
3. **回退**：停止显式分配、重启与新建，退休交互，按原键核实外部效果；确认 Worker 退出、写权释放，再收尾 Host。配套替换控制端、Host 与 Worker；`a4f4257` 仅为收尾前代码对照，不是降级工具。保留原库、相邻文件、预留、操作收据与外部制品。已有会话按格式继续，不能证明兼容时只读保护。不得盲删、自动重发、重置身份或进入 S7。
