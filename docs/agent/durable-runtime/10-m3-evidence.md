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

## 未满足项与回退

按[总计划验收范围](README.md#本次验收范围)判定阻断，历史记录中的未测项不自动成为放行条件。

1. 原 Kernel 仍为默认。共享进程只在单项目单 Worker 上实测，非弹性调度或完整生产工具装配。仍缺生产多轮模型与按租约撤权、原插件跨端审批、定时和批量任务、任意命令进程组及长时间资源验证。移动端、IM、SSH 和 WSL 需在本地受控环境补齐交互、断连与恢复联测。首开全量视图和单帧上限仍在；不得用另一个后端兜底。
2. 还需要在另获安装授权后按[安装烟测说明](../../../apps/desktop/scripts/README.md)验证 Windows 安装、升级、旧进程身份与回退。不得直接以生产用户数据测试。S6 只验证原格式共存、临时备份还原及隔离回退；不承诺可写导入、永久备份、任意外部操作恰好一次或网络盘并发安全。
3. **回退**：停止显式分配、重启与新建，退休交互，按原键核实外部效果；确认 Worker 退出、写权释放，再收尾 Host。配套替换控制端、Host 与 Worker；`a4f4257` 仅为收尾前代码对照，不是降级工具。保留原库、相邻文件、预留、操作收据与外部制品。已有会话按格式继续，不能证明兼容时只读保护。不得盲删、自动重发、重置身份或进入 S7。
