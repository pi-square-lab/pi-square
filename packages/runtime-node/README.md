# @pi-square/runtime-node

运行要求：Node.js 24 或更高版本。

pi-square Runtime 协议的共享 Node.js 实现层。

本包拥有文件系统、进程、锁、本地持久化及 Node Coding Tool 的具体行为，可由 Desktop、CLI
和服务端 Node Host 复用。产品或平台 Composition Root 负责选择和配置适配器；协议包不包含 Node I/O。

主要入口：

- `@pi-square/runtime-node/conversation`：文件/内存 Repository、租约、原子发布、会话服务与 Legacy 迁移。
  分叉和压缩续接在数据根内共用便携父路径，文档和回执仍返回绝对路径。旧版只便携化头时，按当前数据根还原后与种子逐字匹配且切点一致才可读；不会改写源文件或猜测旧根。混合目录对 Legacy 的 `cwd` 展开后仍要求与受信项目一致。见[便携历史回归](../../docs/agent/durable-runtime/11-m4.md#m4-c-便携历史重开)。
  `openIndexedHistory(path, cacheDir)` 为原生 v2 文件提供活动分支的只读记录定位；不支持的格式或操作返回 `undefined`，I/O 错误由调用方处理。`read(start, endExclusive)` 按记录序号取半开区间，默认拒绝源文件变化。展示端可指定 `deferToolText` 先跳过标记的工具大正文，之后不带该选项读取原记录；`allowAppendedSuffix` 只允许继续读取经校验的旧边界内数据，不包含新增记录。追加校验检查文件身份、头尾样本和实际读取记录的摘要，不证明所有未访问字节未变。`removeIndexedHistory(path, cacheDir)` 仅删除派生索引。缓存含用户问题摘要，须使用私有缓存目录，详见[索引与双向窗口 ADR](../../docs/adr/desktop-indexed-history.md)。
- `@pi-square/runtime-node/coding`：具体 Coding Tool、Schema、模型描述、文件/命令/PDF/OCR 实现与 Node Host 原语
- `@pi-square/runtime-node/mcp`：文件配置与凭证、stdio/HTTP Client、MCP SDK/OAuth 和 Device Flow 实现
- `@pi-square/runtime-node/host`：资源、Knowledge、结果制品、通用文本文件等 Node Host 适配器及模型网络。`createModelNetwork` 为每个宿主快照创建独立的 undici 连接池；传入 `runWithProviderTransport`，退出时 `await network.dispose()`。切换配置先发布新实例，再退役旧实例，不能等待在途流结束才发布。
- `@pi-square/runtime-node/durable`：隔离装配的[私有通道和受管操作收据](../../docs/agent/durable-runtime/05-operation-protocol.md)及 [Host / Worker 监督](../../docs/agent/durable-runtime/06-process-topology.md)。独立入口依赖 `node:sqlite`，不自动启动服务。
- `@pi-square/runtime-node/image-generation`：OpenAI Images、OpenAI Responses 和 Google Gemini 生图协议。
  宿主使用 `isImageGenerationProtocol` 校验协议名，调用 `getImageProtocolAdapter(protocol).generate(context)`，
  注入 `fetchImpl`、`signal`、已解析的图片和请求凭据。结果为 Base64 图片与 MIME 类型或 `MediaFailure`；
  网络、解析和取消异常向调用方传播。宿主负责端点校验、凭据管理、异常脱敏与产物存储。

网络路由按实际请求目标判定：本机和已识别私网直连，启用应用代理时按供应商排除，未启用时使用启动环境的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`。无效代理不得回落直连。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

### 本机知识加工轮

`@pi-square/runtime-node/host` 的 `await createNodeKnowledgeRound(root)` 只供显式授权的本机文本加工使用。传入已有 `raws/` 与 `wiki/` 的规范绝对根，每轮所有批次共用一份实例；不改变默认 `createNodeKnowledgeRuntime`。宿主从原 diff 提供 `NodeKnowledgeSource`（`source`、`source_path`、`source_hash`，更新时另有 `id` 和 `oldHash`），不能把工具参数当作授权。`read` 只接受绑定的 `.txt` / `.md` 绝对路径，按沙箱整文件上限核对原字节，再按 `offset` / `limit` 返回原工具读窗。

`write` 串行复核来源、旧页和撤权，更新保留原路径。新页允许语义子目录；仅遇到已登记的合法同名页才在同目录尝试 `-2`、`-3` 等空闲路径。`error instanceof NodeKnowledgeWriteRejected` 表示本次在派发前被拒绝；其他异常不能证明写入未发生，须核实实际页面，不自动重发。派发前检查不是对外部并发写者的原子比较交换，调用者仍须保证该轮独占写页。索引继续由原加工流程重建。

`@pi-square/runtime-node/durable-ownership` 的 `ownershipRow` 是 `@pi-square/runtime-node/durable` 中 `durableOwnershipRow` 的同一实现，供只读线程裁掉未授权行的标题和正文，不加载进程监督与模型传输。它不负责裁决访问权限。

### 隔离 Operation 的使用边界

先用 `createDurableLoopback` 或 `createDurableIpc` 建立专用通道；`createDurablePeer` 的主体、会话族、角色与正整数代次来自可信装配。握手完成前不接收业务调用。换代要撤销旧连接，读取收据及取消时传递请求 `signal`。缓存的敏感回执没有 `authorizeReplay` 授权不得重发；用新请求 ID 查询原 Operation，不得重发物理操作。

可协商的 `turn.claim`、`turn.release` 只从 Worker 到 Host，`turn.verify` 只从 Host 到控制端。三种答复都不能重放，排空后只准释放。`createDurableProcesses().hostConnection(family)` 只在当前挂接有效时返回进程内连接信号，供控制端按对象身份核对同一槽；不序列化，不能代替授权。没有相关能力的旧组件无法领取，需成组升级。

`turn.resource`（Worker → Host）和 `turn.resolve`（Host → 控制端）传递本轮资源名称、消息 ID、Turn ID、挂接修订和可选的 `promptDigest`，不接受路径或正文作为参数。返回的 `{ injection, submit?, activate? }` 按 JSON 编码限 64 KiB UTF-8。带提交 Hook 时需要摘要及受信版本，缺少协商不能接管。

`activate` is optional for the original profile and required for a Skill in the turn-scoped disclosure profile, even when empty. It carries at most 16 distinct identifiers, never schemas, commands, paths or grants. The Worker rejects suggestions outside the bound deferred catalog. Update all three peers together.

`turn.hook` 和 `turn.cancelHook` 仅从 Worker 到 Host。两者都使用消息 ID、Turn ID 和版本摘要；只有提交帧可带提示文本，最多 65536 码元并受总帧上限约束。只返回至多一条附加上下文，不提供执行命令或授权选项。上述四种方法均使用单调序号的数据帧，不接受自定请求键，不进入传输回执缓存。传输防重不能替代物理操作收据。

`createDurableApprovalGate().request` 可选传入最多 4096 码元的 `preview`。只传允许显示给当前用户的最终参数，不能包含授权材料。控制端负责对照摘要、原资源和策略展示；`approval.resolve` 必须原样回传，删改预览会被拒绝。旧审批省略该字段。

`createOperationHost` 只在宿主明确确认全新私有目录时使用 `provision: true`；重连、重启不得传入该值。保留父目录身份标记与原数据库。`execute` 只连接已受宿主管理的领域能力，`lookup` 只能查同一资源，`cancelExternal` 不能替换目标。授权回调按连接的主体、资源版本和最终参数复核，执行者仍须在实际副作用前检查撤权。超时、失联、缺库或身份不符都不是重试依据。收据正文限 16 KiB 短文本，大结果应使用受控引用，不传任意日志、凭证或二进制。`close()` 退休连接，不能证明外部操作已停止。

`operation.deliver` 是 Host 向控制端请求交付预绑定附件的独立私有方法。只传原操作身份，不传路径、内容或接收者；未注册不提供，排空后拒绝。回执必须带原操作 ID，成功还须携带短消息 ID。它不提供平台查询或撤回能力，也不复用页面作业的回看权限。

对必须由原页面执行的单项作业，Host 可显式使用 [`createDurablePageOperationHost(control, options)`](src/durable-session/page-operation.ts)。它复用同一收据库，必须提供 `approve` 和 `authorize`；控制端在 `interactions` 注册 `operation.present` 和 `operation.inspect`，未注册时不可用。两个请求都只传原操作身份，不接受工具参数或插件选择。启动、重提、查询、取消在交付成功正文前均须由原页面复核相同结果；无法确认时不得重新派发。此适配器不提供外部作业终止能力。

Worker 在持久挂起后可调用 `waitForDurablePageOperation(host, key, signal)` 退避查询原键，收到通知后仍须再取收据。中断等待不是取消作业；超时、连接退休或请求额度用尽不能推断外部终态。仅适用于显式受信的有限作业，不自动注册到产品 Profile。

### 私有进程监督

`createDurableSupervisor` 仅接收可信绝对入口和非敏感启动参数，不继承父进程的 `execArgv`、标准输入输出或整套环境。`start()` 先启动 Host 再启动 Worker，`connect` 必须等待 S4 握手，使用该代的 `signal` 绑定连接。子进程通过 `PI_SQUARE_DURABLE_ROLE` 和 `PI_SQUARE_DURABLE_EPOCH` 识别角色和代次，不能从请求负载认领身份。进程隔离不是 OS 沙箱。

`createDurableProcesses` 和 `createDurableSupervisor` 分别接受可选 `hostInput(epoch, signal)` 与 `workerInput(epoch, signal)`，均返回 `Promise<Uint8Array>`。默认忽略 stdin；只为显式启用的角色创建独占匿名管道，每代每进程仅向自己的管道写入一次 1–65536 字节后关闭。Worker 不继承 Host 输入或凭据，Host 不接收 Worker 的提示词或私有启动参数。每个回调交付独占的新缓冲，监督器写后或失败时清零，拒绝跨代和跨角色重复交付重叠的缓冲。不要把内容放进启动参数、环境、日志或通用 IPC 帧。子端按角色仅一次 `await readDurableHostInput()` 或 `await readDurableWorkerInput()`，验证业务内容并清零接收缓冲，再调用对应的 `serveDurableHost` 或 `serveDurableWorker`。取数和握手共用期限，失联、取消、超限或输入失败按启动失败回滚，不自动重发。单槽换代不刷新其他进程的输入。

`workerCount` 默认为 1，仅接受 1–8 的整数；在启动时预热固定数量的 Worker，全部握手完成后发布。断连即撤销连接；Host 失联同步退休所有 Worker。`current("worker", index)` 和 `restart("worker", index)` 的索引从 0 开始，省略时为 0。单槽换代保留原 Host 和其他 Worker；`restart("host")` 先逆序回收所有 Worker，再替换 Host 并重建全池。同槽并发重启合并，不同 Worker 可独立重启，Host 换代与其他转换互斥。单 Worker 时保留全组共享的重启预算，多 Worker 时 Host 和各 Worker 分别计数，默认最多 3 次，退避从 100 ms 翻倍至 30 秒。Worker 代次在全组内单调签发，故障不得复用。重启必须等旧进程实际退出，不能把断连视作交锁或取消证明；未决操作仍按原键对账，绝不自动重放。

`close()` 停止准入，依次对 Worker 和 Host 调用 `drain`，回调须等待实际的 `drain` 和 `close` 确认。握手及排空默认各限 15 秒，断连后进程逾期不退则强制终止，不能将杀进程请求当作退出证明。子入口在握手前调用 `guardDurableParent` 注册 IPC 断连清理；父进程被强杀时操作系统可能直接终止子进程，不保证 JS 回调执行，更不能据此确认外部操作已取消。

`terminate()` 是进程组级硬撤权：同步封存全部槽、强制终止子进程，不向已退休的端口发起排空；与 `close()` 共享退出等待。`DurableChild.exited` 仅在收到 `exit` 或派生失败未产生 PID 后结算，IPC 断开时若旧写者尚未退出，会话归属仍保留到退出确认。强退只用于明确需要整组撤销的场景，不是单会话取消。即使退出已确认，也须按原操作身份对账，不能推断外部效果未发生。

### 本进程诊断

混合目录在旧后端成功交付装配后报告 `kernel_assembled`（`mode: create | resume`），不是模型调用数、唯一会话数或窗口就绪数。只读访问、重复使用驻留实例、装配拒绝不计。`legacy_import` 独立报告 `created`（发布新 V2）、`reused`（复用已有 V2）或 `incompatible`（原分析器明确拒绝）。冲突、占用和未到达分析器的失败不算格式拒绝；只有执行导入的调用才计数，不扫描存量或记录路径。

`catalog.listSessions` 对匹配项目报告一次 `directory_inventory`。归属完整时 `complete: true`，`native` 统计原生 JSONL，`legacyV1`（含缺省版本）、`legacyV2`、`legacyV3` 和 `legacyOther` 复用现有 Legacy 解析结果；`durableRoots` 与 `durableBranches` 区分根和逻辑分支。未授权但可确认归属的记录也计入。列表读取失败或归属不完整仅报 `complete: false`；查权和新建路径不报告。数字只代表这次混合目录扫描，非累计量或兼容性结论。

可在受信进程内通过 `node:diagnostics_channel` 订阅 `pi-square.runtime-node.durable`，结束时取消订阅。只发送[固定 v1 字段](src/durable-diagnostics.ts)，不跨 IPC 汇集，不持久化明细。`ready` 是单个角色握手就绪；`lost` 是就绪后意外失联，不包括主动排空或受 Host 牵连的退休，不代表已退出。`restart` 按实际消耗的重启预算计数，`circuit_open` 为预算耗尽后的拒绝次数。

`opened` / `open_blocked` 区分新建与按路径重开。记录挂接时的队列长度和暂停状态，同库占用为 `occupied`，组满为 `capacity`，`failed` 不推断底层失败原因。`receipt_pending` 是查到待核回执的次数，同一操作可能多次出现；`receipt_confirmed` 只说明已按原键确认。`stream_gap`、`event_dropped` 和 `reply_dropped` 分别表示控制端要求重取快照、忽略旧订阅或重复事件、忽略过期或不匹配的回执。不得用统计值替代实际写锁、退出证明或效果收据。

### 受管进程组与混合目录

`createDurableProcesses({ scope, host, worker, workerCount?, storageFamily?, hostInput?, workerInput?, resolveScope?, leaseSignal?, interactions? })` 复用上述监督器；父端 `await start()` 后把 `backend` 交给 RuntimeHost。同一组限定一个工作区和主体，所有 Worker 共享一个 Host 和全组 32 个绑定上限。默认只接纳固定族。多族时三端分别以可信 `resolveScope(sessionId)` 解析 `family`、`subject`、`cwd`、`agentId`、`revision`。`serveDurableHost` 的 `attach` 第四个参数和 `serveDurableWorker` 的 `createBackend` 第三个参数是核验后的当前绑定。装配者必须按绑定隔离模型、产品租约及资源，不得跨会话复用可变状态。

`storageFamily(sessionId)` 由受信宿主确定稳定的物理存储族标识，缺省为会话 ID。允许分支时必须将根和所有分支映射到同一标识；即使跨槽也不允许同一族并发挂接。`workerIndex(sessionId)` 根据标识计算固定槽；`workerStatus()` 返回每槽的索引、代次、就绪 PID、就绪状态和绑定数。故障槽不转派，调用方须显式 `await restart("worker", index)`，确认退出及原授权后再重开。分槽不替代实际存储写锁，也不管理模型调度或消费队列。`activeFamilies()` 的 `activeId` 区分当前持锁会话和同族归属行。仅本机无后台任务的交互宿主可在 `canHandoff()` 返回真时同步开始释放旧写者。带扩展的会话还需要受信控制端声明 `DurableSessionExtensions.canHandoff`，按校验后的观察快照同意交锁；扩展请求直到回执刷新结束都算在途。宿主须保留旧绑定，等待实际交锁后复查授权；命令未回执、运行中、压缩、待发或连接失效均不可切换。见[进程池故障与真实 SQLite 交锁测试](test/durable-pool.test.ts)。

`committedTools(family, connection, turnId)` 只在原连接、活动轮和当前挂接仍匹配时返回已提交成功工具的操作 ID、调用 ID 和名称，不返回正文。`tools.frame`（Worker → Host）和 `tools.project`（Host → Control）按原轮、模型和修订读取隐藏工具及带来源的指令块，合计最多 16 KiB；走单次数据通道，不能附带自选请求键，排空后拒绝。它们不授予操作许可。

`leaseSignal?(scope: Readonly<DurableProcessScope>): AbortSignal` 由控制端在每次合法挂接前取一次。已撤销时拒绝挂接；运行中撤销立即封住本绑定的控制、订阅和能力中继。Host 将 `control.signal` 传给 `hostModelHandlers` 的 `revoked`，静默流也会收到中止；其他绑定不受影响。撤权不等于外部操作未发生，也不自动交锁。仍须 `await runtime.disposeSession(id)` 通过监督口释放两端；失败时由原拥有者重试。重新授权后使用新信号重开，不能恢复旧句柄。见[真实进程回归](test/durable-lease.test.ts)。

私有 `control` 通道的 `stop` 返回写者实际裁决的 `checkpoint`（`requested`、`already_requested`、`idle` 或 `stale`）；`force` 必须携带原轮次，Worker 再次核验。旧版仅返回布尔值，不能配对使用。`abort` 保留会话级语义。

私有握手要求两端支持 `leaseSequence: 1`；旧入口须成组替换。`worker.attach` 和 `worker.retire` 默认使用单调传输序号，不累计占用业务请求键；显式传入普通 `requestId` 时继续按键去重。失败后重试释放使用原租约、新的传输序号。单次绑定使用不可复用的序号，单个会话成功释放后可同代重开；进程换代仍必须确认旧进程退出。`createDurableApprovalGate` 将 Host 授权复核与原操作身份绑定；控制端应提供 `approval.request` 和 `approval.retire`，先返回接单回执，再异步调用 `resolveApproval(item, allowed, hostEpoch, family)`。撤销、超时、代次错误均不能启动操作。失联时 `reconcile(workerEpoch, undefined, family)` 只查原 Host 收据；人工核实后才可传原 ID 和可信终态确认。确认不改写原中断历史、不自动恢复冻结的 Inbox。`session.reconcile` 回执可选的 `toolName` 只允许与 64 位十六进制操作 ID 和 `succeeded` 或 `failed` 一起返回，不允许携带 `output` 或后台 `acceptance`。控制端不得为缺失能力选择备用执行者。

`workerModelStream().bind(host)` 不传凭证、网络端点或系统环境；`hostModelHandlers` 在宿主重查授权、解析凭证并合并硬撤权信号。物理帧仍为 128 KiB。超过 120 KiB 的模型上下文按原连接、原请求逐页拉取，最高 4 MiB；共享 Worker 传输实例和 Host 进程各有 16 MiB 上下文缓冲限额。`model.event` 和 Worker 订阅事件支持最大 4 MiB 的逻辑信封，未确认订阅窗口同时限制 32 条与 16 MiB。见[双向回归及边界](../../docs/agent/durable-runtime/10-m3-evidence.md#模型上下文与长回复)。

`hostModelHandlers` 的 `additionalModels?: readonly Model<Api>[]` 仅由宿主在绑定时指定。所有候选必须与主模型的 `provider`、`api`、`baseUrl`、`gatewayUrl` 和请求头一致，模型 ID 不得为空、带首尾空白或重复。这些备选沿用主模型的凭据解析器。

另可通过 `additionalServices: [{ model, resolveCredential }]` 明确绑定一个额外服务。它必须使用不同的 `provider` 和相同的 `api`，允许与主服务使用同一模型 ID。启用时，主模型、同服务备选和额外模型都必须是非推理模型，不得设置 `gatewayUrl` 或自定义请求头。端点只允许 HTTPS 或 `127.0.0.1` 的 HTTP，不得带认证信息、查询串或片段。`provider` 和 `id` 各为 1–128 个 ASCII 字母、数字、点、下划线或连字符，以字母或数字开头，完整键至多 256 个字符。

未指定任何额外项时只接受主模型。Host 按请求的完整 `provider/id` 查受信目录，先核对所选模型输出上限，再调用绑定时为它指定的 `resolveCredential(signal)`。凭据不可用、撤权或请求失败时不改用其他凭据或模型；`stream` 应使用其收到的模型，而非闭包中的初始值。Worker 的模型目录由装配方与 Host 保持一致，展示候选不授予执行权限。`session.view` 只同步脱敏当前模型和可选的候选列表；旧视图缺省时仍只展示当前模型，切换沿用原 `session.command`。带档位的模型命令先按目标模型目录校验，再在 Worker 应用并刷新视图。档位只在当前挂接生效，不改变冷重开的模型配置或已入队消息。见[模型派发测试](test/durable-model-context.test.ts)与[会话代理回环](test/durable-session.test.ts)。

只有 `reasoning: true` 的模型向控制端公开 `reasoningLevels` 和可选的 `defaultReasoningLevel`。档位按声明顺序保留，最多 32 个且不重复，单项匹配 `^[a-z][a-z0-9_-]{0,31}$`；默认值须在声明列表内。缺省或空列表仍由 AI 层按 API 选择预设。模型流按请求转交 `reasoning`，保留助手实际返回的模型、API、思考签名与工具调用；是否允许某一档位或回放历史由受信宿主裁决。

握手还要求 `eventPages: 1` 和 `promptPages: 1`。控制端到 Worker 的提示词和临时摘要请求最多 1 MiB（含完整 UTF-8 信封）；只在收齐后执行。超帧请求在同进程发送等待、接收执行两侧各共享 16 MiB。撤回、清空、独立分叉和编辑原文回填的成功回执按原交换身份分片，最多 4 MiB；分叉还须在刷新后确认路径是同一物理根下新登记的子会话；宿主在写入前应保证事件及回执可交付。超单帧结果不长期缓存，丢失回执不得重做。其他命令保持单帧。升级或回退必须成组替换入口，不兼容握手直接拒绝。见[单条长输入与队列](../../docs/agent/durable-runtime/10-m3-evidence.md#单条长输入与队列)。

受管业务连接在 `open` 前还要求 Worker 声明 `session.compact`、`session.summarize` 和 `session.cancelWait`。`session.compact` 调用原会话的手动压缩，不复用 `session.command` 的入队 `compact`；`session.summarize` 只摘要调用方提供的 `records` 与可选 `previousSummary`，不追加历史。两者可传最多 65536 码元的 `customInstructions`，手动请求和两种回执仍受 128 KiB 单帧限制。策略与模型由后端授权，缺少能力或策略失败不回退。

代理在操作在途时报告忙碌，结束后同步 Worker 视图。`abortCompaction()` 和摘要 `signal` 仅按原请求 ID 通知取消，不中止其他 Turn 或队列屏障；仍须等待原请求终态，不从取消通知推断是否提交。自动压缩开关只读，不提供远程同步写入。受信窗口可在当轮通过 Worker → Host 的 `turn.compression`、Host → Control 的 `turn.compressionPolicy` 获取一次策略。请求限定为轮次、修订与模型键；无 `budget` 表示本轮禁用，否则带非负整数 `reserveTokens` 和 `keepRecentTokens`，不接受旧请求键重放。见[代理与 Worker 回环测试](test/durable-session.test.ts)。

仅新隔离会话的受信 Worker 装配显式声明顶层 `historyTree: true` 时，`session.view` 才会标识可写历史树。`session.command` 的 `history` 子命令只转发 `navigateForEdit`、`switchBranch`、`deleteMessage`、`replaceLastUserMessage` 和 `appendBranchSummary`，不允许指定会话、文件或执行器。分支摘要正文最多 65536 码元，整个请求仍限 128 KiB。代理与 Worker 分别检查当前能力和忙碌状态；Worker 在调用前复核可见文档修订，后端仍须对最终提交作互斥检查。有待发消息时拒绝更改，过期视图先刷新并返回 `session_busy`，不自动重试。提交后再读取活动叶和完整父边，Worker 通知失败时也核实当前视图并保留失败，不将独立 Fork 当成原地编辑。握手不变，旧视图、未声明的会话或已撤销的句柄不可发起这些更改。见[三进程合同](test/durable-lease.test.ts)与[协议及分页测试](src/durable-session/view.test.ts)。

同步历史视图首次仍取全量，同代只传不可变前缀之后的增量。`session.view` 单页最多 16384 个 UTF-16 码元；大历史按条目分段，目标 512 Ki 码元，单段最多 16 Mi 码元，本次同步合计最多 64 Mi 码元、共用 30 秒请求预算。控制端核实同一修订与连续位置，收齐后才替换整份视图。小视图保持原信封，大视图须配套更新 Worker 和控制端；不支持把旧控制端和新 Worker 混用。不是稀疏首屏，也不扩大模型上下文、文件、事件或提示词预算。见[跨进程长历史测试](test/durable-lease.test.ts)和[真实三进程测试](../coding-agent/test/durable-backend/processes.test.ts)。

`createMixedSessionDirectory` 只接受可信、已建好的单项目绝对目录。`newSessions` 可为固定后端或同步受信选择函数；仅在新建时使用，跨异步检查发生变化即拒绝。传入进程组的 `activeFamilies`，避免对已持锁族开启另一连接。显式提供 `onUnavailable` 时，无法核实全部归属可按精确路径只读展示其他已验证行；`isOwnershipComplete()`、`access` 和默认写级 `resolveDurable` 仍拒绝把未知当作不存在。`resolveDurable(path, { readOnly: true })` 仅供展示，不授权写入。归属不完整或快照已过期时，需要完整归属的操作抛出 `IncompleteSessionOwnershipError`，保留原消息，禁止据此切换后端或补发。`.session-admission-<摘要>` 保护新建和 Legacy 导入的每个 V2 目标。产品在持有源锁时将 `migrateLegacy` 作为导入宿主的 `migrate` 传入，源和目标都须属于本目录；同 ID 的原生目标仍由导入器核对种子。远端派发丢失回执时保留预留，不按过期时间接管。见 [S6](../../docs/agent/durable-runtime/07-session-migration.md)。

同一进程组的混合目录应直接传入同一个 `activeFamilies` 函数。重开已发布会话时，从派发到取得首个可信视图之间，目录跳过该族的离线探测，只列出其他已核实行，`isOwnershipComplete()` 返回 `false`，未知路径拒绝判定，写入暂停。若提供 `onUnavailable`，该族报告 `busy`。重开失败后恢复原存储检查，不能从断连推定锁已释放。重开开始或结束都会使同组在途查询的旧归属结果失效，即使重开在同一次查询中完成也不例外。旧结果不能用于授权、读取 Durable 历史或证明未知路径不存在；新建在异步预留检查后、派发前再次复核。

受信宿主可在混合目录传入 `canAccessDurable?(id: string): boolean`，在活动租约之外持续限制已交锁的离线会话。仅明确返回 `true` 时允许受管新建、读取或恢复；原生和旧格式不受此选项影响。离线 `DurableCatalogRow.bound` 可由存储端标为 `false`，表示未通过持久化绑定核验，即使宿主授权也不能取得正文或恢复权限；缺省沿用原装配判断。撤权后仍由原族参与 ID 排他，交锁前排除其物理根的离线探测。无权时只保留归属字段（`firstMessage` 为空串），`access` 不授权正文和恢复；`resolveDurable(path, { readOnly: true })` 仍可识别归属，不能当作写许可。见[目录合同](test/durable-catalog.test.ts)。

`inspectAccess(path)` 从同一次只读扫描返回 `access` 和受管路径的脱敏归属 `durable`，不产生可跨请求复用的授权。`originalWritable` 只表示归属完整，且该行是原生记录或已识别的 Legacy v1–v3（缺省为 v1）；它只能收窄原宿主已有的权限，不代表内容可导入，也不允许混合目录直接改写旧源。`access.resolve` 与 `readHistory` 在确认受管路径后调用宿主可选的 `verifyDurableRead(path)` 排除其他目录认领；抛错时拒绝查询。回调结束后复核扫描代次与当前租约，读取正文后仍需复核，写级检查独立执行。

`readHistory(path, { tail: n })` 仅供受管会话预览，`n` 为 1–128 的整数。活动成员复用原视图；同族其他成员只在共享同一授权与修订时由原写者经 `session.preview` 按需返回尾页。仅传成员 ID 与行数，不传路径，单行大于 256 KiB 或整页正文超过 3 MiB 时不交付残缺预览。旧写者没有该能力时不切换写者或回退到离线读取。新视图首次尾读检查完整父链与唯一 ID，后续同一视图复用结构判定；单链且末段消息或压缩摘要逐条可见时只转换末段，分支、隐藏行或复杂标记则从活动叶逆序读取可见行，取满即停；仍需建立结构索引并核对兄弟版本。首次附着没有改成稀疏同步；离线端收到 `readDurable(row, n)`，可以在交付前限制正文。未传 `tail` 时保留完整历史语义。离线读取期间发生同组重开或租约失效，即使最终路径相同，也拒绝交付旧结果。

### 受限的产品控制

`createDurableProcesses` 和 `serveDurableWorker` 可同时按 `sessionExtensions(scope)` 注入 `DurableSessionExtensions`。版本、端点及观察令牌顺序、空状态和内部启动能力必须一致；校验语义变化须改版本。远端只提供签发令牌的异步调用和校验后的观察。没有注册表则不开放。`startInternalInput(family, connection)` 只接受挂接时的原 `hostConnection(family)`，由 Worker 决定当前来源与准入，不接受用户正文。参见[进程合同](test/durable-lease.test.ts)和[视图合同](src/durable-session/view.test.ts)。

### 计划审批

`plan.submit`（Worker → Host）和 `plan.review`（Host → 控制端）只传 `turnId`、`revision`、`modelKey`、`reviewId` 和非空白 `plan`（最多 200000 码元）。回复为 `approve`、`revise` 或 `cancelled`；前两者可含编辑后的计划，`revise` 必须附 `feedback`（最多 20000 码元）。排空后只允许 `plan.cancel` 和 `plan.dismiss` 沿相同方向传 `reviewId`。四种方法均不缓存回执、不接受自定请求键。

计划提交与审批请求、对应成功回执及 `session.extension` 成功回执允许按完整 UTF-8 信封分片至 4 MiB，物理帧仍限 128 KiB。请求方向、原请求键、交换及执行身份必须匹配，扩展回复还须核实原槽号；扩展入参和撤销仍限单帧。超帧请求与提示词共用 16 MiB 在途预算。参见[协议测试](src/durable-protocol/protocol.test.ts)及[分页合同](src/durable-protocol/prompt-pages.test.ts)。

### 交互提问

`question.ask`（Worker → Host）和 `question.present`（Host → 控制端）携带 `turnId`、`revision`、`modelKey`、`questionId` 和 1–4 道题。每题须有 `header`、非空白 `question`、布尔 `multiSelect` 和 2–4 个选项；选项 `label` 非空白且去除首尾空白后不能重复，`description` 可为空，`badges` 是可选字符串数组。响应 `{ cancelled, answers }` 按原题顺序逐题回填原题和答案。单选答一项；多选可在选中标签后附一条自由文本。答案不得空白或重复。取消时 `answers` 必须为空数组。

`question.cancel` 和 `question.dismiss` 沿相同方向只传 `questionId`，返回 `{ accepted }`。排空后仅允许撤回。四个方法均为 128 KiB 单帧（含完整 UTF-8 信封），不缓存回执、不接受自定请求键。回答不等于操作审批。参见[问答合同](src/durable-protocol/question.test.ts)。

### 受管子任务

Worker 通过 `child.authorize` 向 Host 申请；Host 通过 `child.confirm` 向控制端确认同一轮次、修订、任务 ID、角色（`role` 必须是 `reviewer`、`analyst` 或 `planner`）、模型、摘要（1–120 码元）、正文（1–4096 码元）和输出上限（1–2048 token）。仅追加时另带 `prior`，按序列出 1–4 轮纯文本 `{ prompt, answer }`，单条上限 4096/8192，Host 再核对总 JSON 不超过 24 KiB。历史不能放入可重放缓存。控制端只返回 `accepted`；Host 向 Worker 返回 `{ ticket }` 或 `{}`。`child.cancel` 和 `child.dismiss` 沿相同方向只传 `taskId`，排空后仍可撤回。四个方法都使用无缓存数据帧，不接受自定请求键。

`workerModelStream().bind(host, ticket)` 只发送单帧上下文，不分页。携票的 `model.request` 仅交给 `hostModelHandlers` 的 `childStream(ticket, model, context, options)`；缺少处理器或调用失败均不回退到父模型。票据签发、校验和消费由受信 Host 负责，不从模型正文或 `sessionId` 推导授权。

### 按轮工具及隔离命令

`tools.bind/release` 在 Worker 与 Host 间传递轮次声明和释放请求，`tools.acquire/retire/invoke/cancel` 在 Host 与控制端间传递目录、实际操作和停止意图。`tools.acquire/bind` 的可选 `progressive: true` 只允许非空、同一来源类型的目录；缺省为完整声明。所有外部目录都保留 `tool_search` 给内部搜索，不得覆盖。均不缓存业务回执，不接收自定义传输键。控制端须按原连接与活动租约复核，物理去重仍由 OperationHost 负责。共享 HTTP MCP 连接按单次调用传入 SDK `AbortSignal`，取消通知不是物理完成证明。

Windows 独立命令 Host 的 `isolatedWindowsCommand: true` 要求同传 `isolatedWindowsTempRoot`、明确的宿主程序与固定 PowerShell 解析器。仅内建隔离实现提供同名证明。每次创建单独临时根，禁网、禁止附加写根、后台和工具链探测，不继承用户配置；组状态用私有 `--codex-home`。`elevated` 可能触发管理员初始化，不得用普通模式或被动探测替代真实隔离验证。见[授权决策](../../docs/adr/durable-turn-authorization.md)。

隔离执行器只保留有界内存尾部，不生成完整日志。另批的后台工具由独立 Host 持有同一个前台调用，不打开平台 `run_in_background`。`command.changed` 只报告状态；`command.inspect` 只按原受理身份查询物理收据，`command.stop/clear/output` 仅限原控制端。`command.settled` 仅供 Worker 按外层受理引用查询是否已有可验证的物理终态，回执只有布尔值，不提供内层键、任务标识、时间或输出。所有请求使用原连接、不缓存数据回执；重开不恢复输出。受理与物理执行独立记账，未核实的退出不得当作失败或已停止。

### 无模型账本通道

`createDurableProcesses` 与 `serveDurableWorker` 必须同时显式设置 `ledger: true`，`open` 双向核对。无模型、队列、历史树、扩展和活动轮次，只开放署名消息 `appendMessage` 和元数据 `appendEntry` 的追加写入。沿用 128 KiB 单帧限制。按原作用域及文档 revision 提交，Worker 与控制端分别核对新投影，丢失应答只刷新不补发。调用方须串行提交；未提供 `familyRows` 时不使用混合目录投影。见[回环与丢包验证](src/durable-session/view.test.ts)。

### 受管会话命令

`createNodeHostSessionCommandEnvironment` 为同一个会话的前台、后台和沙箱提供 `commandSession`。入口为注册的 `bash` / `shell`，不是向后台服务直接传一组 `env` 和 `cwd`。宿主用 `FOUNDATION_COMMAND_CAPABILITIES.RUN` 授权最终命令与工作目录；未提供会话身份的独立目录也使用宿主生成的独占主体。沙箱命令仅前台，须在平台完成准备后、实际 `spawn` 前调用 `beforeSpawn` 复核许可。诊断通道 `pi-square.runtime-node.command` 不含命令、路径、环境或许可材料。

每个宿主进程最多运行 16 个受管命令，每个会话环境最多 4 个。最多再排队 64 / 8 个，满额或排队满 10 秒返回 `command_busy`；排队可取消。文件 I/O 使用同一调度算法但独立计数。软等待默认 45 秒，提升不重新启动；显式前台硬超时不提升，显式后台按原合同忽略 `timeout`。进程槽随接管组移交而非随工具返回释放；重新接管时先计入已有组。进程组身份或终止回执无法核实时不推断成功。以上限制不是跨进程、操作系统进程总数或日志磁盘大小上限。

`SpawnBackgroundCommandProcessOptions.onExit(code, "before-stop")` 只用于宿主能证明原任务在发出停止命令前已退出的场景。此时后台快照和通知按原退出码记录成功或失败，不标记 `endedBy`。只收到停止意图、停止命令已经发出或无法核实退出时不得传此标记；原单参数调用不变。

### 受管文件写入

`createNodeFileReadSession` 创建的宿主文件会话同时约束读写。工具在审批前绑定目标，`runWrite` 在同一主体下通过 `WRITE_FILE` 校验路径和内容，持有共享文件配额执行一次提交。已由独立 Capability 授权的 Provider 使用 `writeManagedLocalFile` 提交本机文件，远端用 `runProviderFileIO` 准入，不能在占用配额时再次排队申请同一配额。沙箱授权由会话宿主负责，这些端口不直接交给插件或模型。

`writeManagedLocalFile({ ..., createOnly: true })` 只允许新建。捕获或复核发现目标叶子已占用（包括目录、链接和悬空链接），或独占发布时被抢先创建，均报 `file_revision_conflict`（`retryable: false`），不读取原文件内容、不覆盖。省略 `createOnly` 保留原覆盖行为。`authorize` 应按规范绝对路径复核授权，撤权时抛错或中止 `signal`。未确认的 I/O 异常原样抛出；不能由目标存在推断成功，也不能据此自动重发。

新建使用独占发布；覆盖在同目录暂存，复核父目录、目标身份、原字节与暂存文件后再替换。`file_revision_conflict` 不自动重试，须重新读取；多硬链接或无法核实身份的目标拒绝写入。发布前校验不是与任意外部写者之间的原子比较交换。`pi-square.runtime-node.file-write` 只记录匿名主体、能力 ID、判定、类别和耗时。

`runtime-node` 不拥有 Agent Turn/Session Kernel，也不拥有 Electron IPC、Desktop 生命周期、UI 或产品策略。平台无关编排属于 `runtime-core`，Desktop 生命周期和平台装配属于 `runtime-desktop`。当前
`coding-agent` 的 Node 宿主显式选择本包实现；非 Node 宿主不得依赖本包。
