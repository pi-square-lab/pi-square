# @tengen/runtime-node

运行要求：Node.js 24 或更高版本。

Tengen Runtime 协议的共享 Node.js 实现层。

本包拥有文件系统、进程、锁、本地持久化及 Node Coding Tool 的具体行为，可由 Desktop、CLI
和服务端 Node Host 复用。产品或平台 Composition Root 负责选择和配置适配器；协议包不包含 Node I/O。

主要入口：

- `@tengen/runtime-node/conversation`：文件/内存 Repository、租约、原子发布、会话服务与 Legacy 迁移。
  `openIndexedHistory(path, cacheDir)` 为原生 v2 文件提供活动分支的只读记录定位；不支持的格式或操作返回 `undefined`，I/O 错误由调用方处理。`read(start, endExclusive)` 按记录序号取半开区间，默认拒绝源文件变化。展示端可指定 `deferToolText` 先跳过标记的工具大正文，之后不带该选项读取原记录；`allowAppendedSuffix` 只允许继续读取经校验的旧边界内数据，不包含新增记录。追加校验检查文件身份、头尾样本和实际读取记录的摘要，不证明所有未访问字节未变。`removeIndexedHistory(path, cacheDir)` 仅删除派生索引。缓存含用户问题摘要，须使用私有缓存目录，详见[索引与双向窗口 ADR](../../docs/adr/desktop-indexed-history.md)。
- `@tengen/runtime-node/coding`：具体 Coding Tool、Schema、模型描述、文件/命令/PDF/OCR 实现与 Node Host 原语
- `@tengen/runtime-node/mcp`：文件配置与凭证、stdio/HTTP Client、MCP SDK/OAuth 和 Device Flow 实现
- `@tengen/runtime-node/host`：资源、Knowledge、结果制品、通用文本文件等 Node Host 适配器及模型网络。`createModelNetwork` 为每个宿主快照创建独立的 undici 连接池；传入 `runWithProviderTransport`，退出时 `await network.dispose()`。切换配置先发布新实例，再退役旧实例，不能等待在途流结束才发布。
- `@tengen/runtime-node/durable`：隔离装配的[私有通道和受管操作收据](../../docs/agent/durable-runtime/05-operation-protocol.md)及 [Host / Worker 监督](../../docs/agent/durable-runtime/06-process-topology.md)。独立入口依赖 `node:sqlite`，不自动启动服务。
- `@tengen/runtime-node/image-generation`：OpenAI Images、OpenAI Responses 和 Google Gemini 生图协议。
  宿主使用 `isImageGenerationProtocol` 校验协议名，调用 `getImageProtocolAdapter(protocol).generate(context)`，
  注入 `fetchImpl`、`signal`、已解析的图片和请求凭据。结果为 Base64 图片与 MIME 类型或 `MediaFailure`；
  网络、解析和取消异常向调用方传播。宿主负责端点校验、凭据管理、异常脱敏与产物存储。

网络路由按实际请求目标判定：本机和已识别私网直连，启用应用代理时按供应商排除，未启用时使用启动环境的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`。无效代理不得回落直连。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

### 隔离 Operation 的使用边界

先用 `createDurableLoopback` 或 `createDurableIpc` 建立专用通道；`createDurablePeer` 的主体、会话族、角色与正整数代次来自可信装配。握手完成前不接收业务调用。换代要撤销旧连接，读取收据及取消时传递请求 `signal`。缓存的敏感回执没有 `authorizeReplay` 授权不得重发；用新请求 ID 查询原 Operation，不得重发物理操作。

`createOperationHost` 只在宿主明确确认全新私有目录时使用 `provision: true`；重连、重启不得传入该值。保留父目录身份标记与原数据库。`execute` 只连接已受宿主管理的领域能力，`lookup` 只能查同一资源，`cancelExternal` 不能替换目标。授权回调按连接的主体、资源版本和最终参数复核，执行者仍须在实际副作用前检查撤权。超时、失联、缺库或身份不符都不是重试依据。收据正文限 16 KiB 短文本，大结果应使用受控引用，不传任意日志、凭证或二进制。`close()` 退休连接，不能证明外部操作已停止。

### 私有进程监督

`createDurableSupervisor` 仅接收可信绝对入口和非敏感启动参数，不继承父进程的 `execArgv`、标准输入输出或整套环境。`start()` 先启动 Host 再启动 Worker，`connect` 必须等待 S4 握手，使用该代的 `signal` 绑定连接。子进程通过 `TENGEN_DURABLE_ROLE` 和 `TENGEN_DURABLE_EPOCH` 识别角色和代次，不能从请求负载认领身份。进程隔离不是 OS 沙箱。

`createDurableProcesses` 和 `createDurableSupervisor` 可选 `hostInput(epoch, signal): Promise<Uint8Array>`。仅启用时，每代 Host 启动后由监督器向该进程的匿名 stdin 管道写入一次 1–65536 字节的原始数据并关闭写端；Worker 和默认启动仍忽略 stdin。回调须为每代交付独占的新缓冲，监督器写后或失败时清零；不要把内容放进参数、环境、日志或 IPC 帧。独立受信 Host 先 `await readDurableHostInput()`，按业务约束验证后清零接收缓冲，再 `serveDurableHost`。输入与握手共用期限，失联、取消、超限或输入失败按原启动回滚，不自动重发。仅重启 Worker 不会再次取数。

断连即撤销连接，Host 失联同时退休 Worker。`restart("worker")` 保留原 Host，`restart("host")` 先回收 Worker 并重新启动两者。只接受显式重启，不自动重放任何会话命令；同角色并发请求合并，冲突转换拒绝。每个监督器默认最多三次重启，退避从 100 ms 起翻倍，封顶 30 秒。重启必须等到旧进程已退出；存储仍须按原租约验证排他，未决操作仍按原键对账。

`close()` 停止准入，依次对 Worker 和 Host 调用 `drain`，回调须等待实际的 `drain` 和 `close` 确认。握手及排空默认各限 15 秒，断连后进程逾期不退则强制终止，不能将杀进程请求当作退出证明。子入口在握手前调用 `guardDurableParent` 注册 IPC 断连清理；父进程被强杀时操作系统可能直接终止子进程，不保证 JS 回调执行，更不能据此确认外部操作已取消。

`terminate()` 是进程组级硬撤权：同步封存两端、强制终止子进程，不向已退休的端口发起排空；与 `close()` 共享退出等待。只用于明确需要整组撤销的场景，不是单会话取消。即使退出已确认，也须按原操作身份对账，不能推断外部效果未发生。

### 隔离三进程与混合目录

`createDurableProcesses({ scope, host, worker, hostInput?, resolveScope?, interactions? })` 复用上述监督器；父端 `await start()` 后把 `backend` 交给 RuntimeHost。同一进程组限定一个工作区和主体，一个 Host、一个预热 Worker，至多 32 个并行绑定。默认只接纳固定族。多族时三端分别以可信 `resolveScope(sessionId)` 解析 `family`、`subject`、`cwd`、`agentId`、`revision`，不能用请求中的身份或路径授予权限。`serveDurableHost` 的 `attach` 第四个参数与 `serveDurableWorker` 的 `createBackend` 第三个参数是核验后的当前绑定。装配者必须按绑定隔离模型、产品租约及资源；不能把第一个会话的可变状态复用给后续会话。

单次绑定使用不可复用的序号，单个会话成功释放后可同代重开；进程换代仍必须确认旧进程退出。`createDurableApprovalGate` 将 Host 授权复核与原操作身份绑定；控制端应提供 `approval.request` 和 `approval.retire`，先返回接单回执，再异步调用 `resolveApproval(item, allowed, hostEpoch, family)`。撤销、超时、代次错误均不能启动操作。失联时 `reconcile(workerEpoch, undefined, family)` 只查原 Host 收据；人工核实后才可传原 ID 和可信终态确认。确认不改写原中断历史、不自动恢复冻结的 Inbox。控制端不得为缺失能力选择备用执行者。

`workerModelStream().bind(host)` 不传凭证、网络端点或系统环境；`hostModelHandlers` 在宿主重查授权、解析凭证并合并硬撤权信号。普通帧上限仍为 128 KiB。同步历史视图首次全量、同版只传不可变前缀之后的增量；并非任意大附件或稀疏长历史协议。示例见[真实三进程测试](../coding-agent/test/durable-backend/processes.test.ts)。

`createMixedSessionDirectory` 只接受可信、已建好的单项目绝对目录。`newSessions` 可为固定后端或同步受信选择函数；仅在新建时使用，跨异步检查发生变化即拒绝。传入进程组的 `activeFamilies`，避免对已持锁族开启另一连接。显式提供 `onUnavailable` 时，无法核实全部归属可按精确路径只读展示其他已验证行；`isOwnershipComplete()`、`access` 和默认写级 `resolveDurable` 仍拒绝把未知当作不存在。`resolveDurable(path, { readOnly: true })` 仅供展示，不授权写入。`.session-admission-<摘要>` 只保护新建，丢失回执时保留，不按过期时间接管。见 [S6](../../docs/agent/durable-runtime/07-session-migration.md)。

同一进程组的混合目录应直接传入同一个 `activeFamilies` 函数。重开已发布会话时，从派发到取得首个可信视图之间，目录跳过该族的离线探测，只列出其他已核实行，`isOwnershipComplete()` 返回 `false`，未知路径拒绝判定，写入暂停。若提供 `onUnavailable`，该族报告 `busy`。重开失败后恢复原存储检查，不能从断连推定锁已释放。重开开始或结束都会使同组在途查询的旧归属结果失效，即使重开在同一次查询中完成也不例外。旧结果不能用于授权、读取 Durable 历史或证明未知路径不存在；新建在异步预留检查后、派发前再次复核。

### 受管会话命令

`createNodeHostSessionCommandEnvironment` 为同一个会话的前台、后台和沙箱提供 `commandSession`。入口为注册的 `bash` / `shell`，不是向后台服务直接传一组 `env` 和 `cwd`。宿主用 `FOUNDATION_COMMAND_CAPABILITIES.RUN` 授权最终命令与工作目录；未提供会话身份的独立目录也使用宿主生成的独占主体。沙箱命令仅前台，须在平台完成准备后、实际 `spawn` 前调用 `beforeSpawn` 复核许可。诊断通道 `tengen.runtime-node.command` 不含命令、路径、环境或许可材料。

每个宿主进程最多运行 16 个受管命令，每个会话环境最多 4 个。最多再排队 64 / 8 个，满额或排队满 10 秒返回 `command_busy`；排队可取消。文件 I/O 使用同一调度算法但独立计数。软等待默认 45 秒，提升不重新启动；显式前台硬超时不提升，显式后台按原合同忽略 `timeout`。进程槽随接管组移交而非随工具返回释放；重新接管时先计入已有组。进程组身份或终止回执无法核实时不推断成功。以上限制不是跨进程、操作系统进程总数或日志磁盘大小上限。

### 受管文件写入

`createNodeFileReadSession` 创建的宿主文件会话同时约束读写。工具在审批前绑定目标，`runWrite` 在同一主体下通过 `WRITE_FILE` 校验路径和内容，持有共享文件配额执行一次提交。已由独立 Capability 授权的 Provider 使用 `writeManagedLocalFile` 提交本机文件，远端用 `runProviderFileIO` 准入，不能在占用配额时再次排队申请同一配额。沙箱授权由会话宿主负责，这些端口不直接交给插件或模型。

新建使用独占发布；覆盖在同目录暂存，复核父目录、目标身份、原字节与暂存文件后再替换。`file_revision_conflict` 不自动重试，须重新读取；多硬链接或无法核实身份的目标拒绝写入。发布前校验不是与任意外部写者之间的原子比较交换。`tengen.runtime-node.file-write` 只记录匿名主体、能力 ID、判定、类别和耗时。

`runtime-node` 不拥有 Agent Turn/Session Kernel，也不拥有 Electron IPC、Desktop 生命周期、UI 或产品策略。平台无关编排属于 `runtime-core`，Desktop 生命周期和平台装配属于 `runtime-desktop`。当前
`coding-agent` 的 Node 宿主显式选择本包实现；非 Node 宿主不得依赖本包。
