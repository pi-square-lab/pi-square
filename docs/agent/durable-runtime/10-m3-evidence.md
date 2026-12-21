# M3 · 三进程隔离验证与会话共存证据

[总计划与唯一放行状态](README.md) · [S5 进程](06-process-topology.md) · [S6 存储](07-session-migration.md) · [架构决策](../../adr/durable-agent-host-core.md)

2026-12-21。`feat/durable-agent-runtime`，M2 对照 `6fa331c8dc69cebd682dea07bc47229fcc1153c0`，隔离实现 `376ae55a3c60e5324d0158be3509ed1527b21e06`。本地 Windows x64 10.0.26300，Node 24.24.0，pnpm 12.29.0，Electron 45.7.0。未修改生产默认路由，未迁移真实会话，未启动 S7。

**结论：隔离链路能恢复原操作或明确阻断，尚不能证明生产宿主全面多进程化。** 不能用下面的打包合同和开发目录实验替代正式安装、升级与跨端验收。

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

## 未满足项与回退

1. 生产组合根仍是原 Kernel。隔离组不能替代多会话共享、完整的 Renderer 插件与审批代次、移动端/IM/定时入口、SSH 断连、MCP、后台命令进程组、真实模型网络的联合验收。需在独立宿主装配中逐项证明无降权、无重复派发、无遗留进程。现有未装配能力不能改用直接执行。
2. 还需要按[安装烟测说明](../../../apps/desktop/scripts/README.md)在目标 Desktop 安装及升级后运行探针，核实旧进程身份与签名。不得直接以生产用户数据测试。S6 只验证原格式共存、临时备份还原及隔离回退；不承诺可写导入、永久备份、任意外部操作恰好一次或网络盘并发安全。
3. **回退**：停止隔离新建和重启，退休交互与旧连接，按原键对账；确认 Worker 和 SQLite 写者退出，清理 Host 资源。保留族、控制锁、两个层级的预留、执行库与 WAL/SHM/journal、Host 身份与收据、外部制品。仅对新建恢复旧默认值，历史按原归属。没有可证明的兼容写者时维持只读；不删除未知临时文件，不自动重发，不让 `6fa331c` 接管未知未决工作。该提交是代码对照，不是数据降级工具。
