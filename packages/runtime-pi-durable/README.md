# @pi-square/runtime-pi-durable

这是 [S2](../../docs/agent/durable-runtime/03-durable-backend.md) 建立、[S3](../../docs/agent/durable-runtime/04-product-compatibility.md) 和 [S4](../../docs/agent/durable-runtime/05-operation-protocol.md) 扩展的私有 Node 会话后端，是 pi-square 受管会话的唯一执行后端。宿主须显式装配；缺少绑定时拒绝，不另选执行器。它不是通用文件打开器或迁移工具。包不依赖 Coding Agent、应用或 Electron；没有产品路由、入口开关或环境变量自动启用它。

## 产品会话装配

[M4-A](../../docs/agent/durable-runtime/11-m4.md) 的 `createDurableProductRuntime({ directory, revision, stream })` 成对交付 `createConversationPersistence` 和 `createBackend`。前者作为产品选项，后者作为 `createCodingAgentRuntimeComposition` 的第二个参数。只使用当前已验证写者的文档视图，不允许旧仓储写入。产品定义、配置、模型和扩展由原 Agent 会话租约激活；每轮从唯一快照源取得工具，`bindProduct` 只供受信组合根收窄授权和恢复原操作。不要在 Worker 注入 Node 直连工具或真实凭据。普通产品可以不再提供 S2 的 `read`，未提供产品绑定的只读装配仍必须提供它。

`manualChildren` 仅供按项确认的独立子任务。`instructions` 为字符串时选 `manualChildTool`（仅 `reviewer`）；三个角色的固定指令表选 `manualTeamTool`（`reviewer`、`analyst`、`planner`）。不是 Team 共享会话。Pi 原生 ToolTask 持有派发证明；`approve` 收到 `role`，在事务外取得一次性子模型流，不持久化。`manual-team-v1` 和 `manual-review-v1` 各自恢复，不能跨策略读取终态或接管未决任务。一次一项、同模型、无工具、无排队、每次许可最多一次请求，恢复不会重建许可。仅三角色策略允许同支 `append`，审批前后核实全链可见、全部已完成、同角色和同模型。`prior` 最多 4 轮、24 KiB；隐藏后缀不计入可见用量，不进入审批或后续请求。`resultCount` 按成功数累计，之后失败或取消不会清除最近一次成功正文。

`changed(rows, stop, readResult, settled)` 按当前分支已提交的证明投影角色、状态和用量。`settled` 包含编辑历史后不可见的任务，全部终态才允许分叉和交锁。子支可以单独申请新任务；派发、停止和结果按逻辑 Conversation 隔离，继承前缀无派发权限。`readResult(id)` 仅从原会话读取可见且成功的结果，读取前后复核分支、关闭和撤权，不启动模型或把正文写入父会话。不调用 `onNotify` 自动交付正文。

产品自定义条目、计时及标签为 `pi-square.metadata` v1，不是模型消息或任务。只在原族的事务中追加；重开后恢复产品条目原标识和标签，不执行历史工具。`summarizeContext` 仅处理调用者已授权、模型可见的临时材料；手动压缩仍需 Pi 提交。

`contextDelivery: { signal }` 是独立新族的宿主授权，须使用独立修订。启用后标记为 `pi-square.pi-durable/2`，另核对库内 `owner.contextDelivery: 1`；SQLite schema 不变。未启用的 `/1` 族不能原位升级，旧程序也不能接管 `/2`。停发时保留匹配版本的读取器和原授权策略。`record` 仅追加 `pi-square.context`，`triggerTurn` 与资源端 `deliverAsyncContext` 在同一事务以原生 continue 触发并等待终态，不伪造用户消息。只接受空闲、无积压、无待核账的会话；忙时或缺授权明确拒绝，不建立第二队列，不在重开时补发。自定义消息没有跨调用幂等键，不得在回执丢失时自动重投。参见[上下文验证](test/context-delivery.test.ts)。

## 宿主合同

- 以 `createDurableSessionBackend({ directory, bind })` 构造 `RuntimeHost` 的 `sessionBackend`。参考[隔离组合根](../coding-agent/test/durable-backend/isolated-host.ts)。不装配旧 Repository 或 Host 自动重试。待发只使用 Pi Inbox，不读写或删除旁挂文件。每次传稳定的 `sessionId`、沙箱模式与工作目录。仅首次省略 `sessionPath`；重开必须传回原路径和同一身份。宿主应为会话分配不与其他活动会话重复的 ID，隔离目录须为本机、可信且只有宿主管理。
- `bind` 在取得排他后返回该会话的宿主租约。`revision` 是可信策略与实现的不可变标识，覆盖模型服务、端点/账号、工具和权限上限；不能用密钥、来自请求的版本或路径代替。`read` 必须是已经绑定本会话、拥有独立撤权检查的 S1 沙箱工具。`model` 负责目录、认证与 Turn 快照；`stream` 是宿主 pi-square AI 边界，须使用绑定的凭证和取消信号，不得回退环境凭证、绕过网络策略或重发。凭证不传给 Pi。模型输出和文件内容本身是会话数据，不保证其中没有用户敏感内容。
- 发送时为每个新输入给出唯一的 `messageId`，保留 `pi:` 前缀供后端使用。断连重提应原样携带该 ID 和请求字段。缺失时会分配随机 ID，不能按文本去重。会话级 `selectModel` 更新下一轮默认选择，消息上的模型和推理覆盖只供本轮。按 `conversation.turn.*` 与 `conversation.message.appended` 消费提交事实，流式片段不是存储确认。
- 会话默认模型只保存 `provider/modelId`，不保存端点或凭证。重开时，显式传入的模型优先并成为新的默认选择；否则按 `pi-square.owner.defaultModelKey` 恢复。默认模型键缺失、旧单操作 `operation`、`operations: null` 或操作身份无效时，根与分支均拒绝离线读取及重开。不能由当前模型、历史助手消息或显式选模修补。
- 在线从会话读历史。关闭后可调用 `readDurableHistory(directory, sessionId, sessionPath, forks?)`。分支需传入受信的 `forks.resolve`；解析后仍核验原登记、路径、所有者与父切点。读取取得相同排他、在隔离副本执行 SQLite 一致备份，再用逻辑只读 Harness 分页。存储或版本异常不得以可写方式在原目录探测。离线读取需要可用临时空间；不支持复制、改名、共享盘或手工删除锁文件后继续打开。

产品租约的 `catalog` 可为有界的用户交互结果声明 `preserveInteraction: true`，按 1 MiB、230000 行登记，纳入原策略摘要。普通工具仍用 Pi 默认值，物理操作保持原 Host 限制，不从外部工具或输入参数读取此选项。

包含附件的用户历史行从原提交还原 `messageId`，同一行携带 `attachments`。离线窗口沿用 `entryId` 到附件的索引，单行大小只计一次。Fork 不接受复用继承前缀中已显示的用户消息 ID；本支已有收据仍按原内容核对。

定向 `abort(sessionId, turnId)` 要求同轮已登记安全停止。仅将本轮当前父模型流的最新片段（不含未完成的工具调用）补入 `LiveDoc` 的进度字段，再按原 Task 强停，由 Pi 的中止处理提交助手消息与用量。不会自行追加助手消息，重开不恢复临时停止或插队意图。进程意外退出仍只能恢复已提交的进度。

产品租约可声明 `isolateInput: true`：当前 Run 不消费其他轮次的排队输入，包括手动指定优先的项。仍先处理原停止意图；本轮结束后由原 Inbox 按原身份重新取得下一轮绑定，不复制输入或复用上轮权限。未声明时保留原插队行为。租约声明不是执行授权，能力仍需由 Host 核验。

## 无模型追加账本

`createDurableLedgerBackend({ directory, cwd, sessionId, agentId, revision, signal })` 只允许受信宿主在专用空根首次创建 `pi-square.pi-ledger/1`。复用 Pi Session 事务，不装配 Harness、模型或工具。只追加有署名的用户文本（可带附件引用）、助手公开历史和 JSON 元数据。消息 ID 相同按 Core 署名消息判定，不一致拒绝；元数据无业务去重键，不得重试不明结果。编辑、队列、分叉及模型调用均不开放。

- 助手 `content` 仅接受 `text` 与 `toolCall`，至少有一段非空白文本或一项调用描述。调用描述只含 `type: "toolCall"`、非空 `id`、非空 `name` 和 JSON 对象 `arguments`。拒绝 `thoughtSignature`、`thinking`、工具结果或额外执行字段。描述只存入账本条目的 `data`，不生成 Pi `model`、Task、Submission 或工具回执；写入与重开不派发，不据此推断执行成功。
- 原样保留 `stop`、`length`、`toolUse`、`aborted` 或 `error`。仅后两者可携带公开的 `errorMessage` 字符串和 `failure`（`AIErrorDetails` 的已知错误码、消息、可重试标志及可选状态、来源、阶段和耗时等诊断）。不接受 URL、响应头、响应正文预览、响应校验详情或原始异常。宿主须先移除私有字段并确认正文、参数与错误文案可公开；账本拒绝非法记录，不静默裁剪。

`readDurableLedgerDocument(options, sessionPath)` 也由 `./offline` 提供；核验原根、版本、库、锁和 owner，在互斥的静止副本重建连续投影。普通会话及上下文族不得互开；撤回信号后仍需释放原写者。见[账本故障测试](test/ledger.test.ts)。

## S6 受管目录与离线读取

pi-square 的宿主须先 `await prepareDurableDirectory(directory, create)`。只有受信的新建入口可传 `true`，且无标记的目录必须为空；仅恢复、列表、预览、收据查询均不得初始化。根标记 `.pi-square-root` 绑定绝对路径、目录及标记的物理身份；族清单绑定该标记和原库、控制锁。新建直接调用后端时也执行同一检查。协调账本由其专用后端独立初始化。普通复制、移走后重建标记、复用旧目录或直接使用旧族均不可作为还原。

目录线程使用 `@pi-square/runtime-pi-durable/offline`。它提供以下预留、路径、目录、待核实操作和历史查询，不导出可写 Backend 或产品装配；原包入口继续导出同一组函数。在线恢复与离线读取共用历史投影、助手消息和失败转换。

`readBoundDurablePendingOperations(directory, sessionId, path, binding, options?)` 读取持锁静止副本，不启动 Harness 或访问外部服务。`binding` 在原 `DurableOfflineBinding` 上额外要求原操作主体 `subject`。按当前支的 Task 归属和结果提交排除已提交项，只返回 `{ count, references }`；`references` 最多 8 个操作 ID 的前 12 位，不能作为操作键使用。未提交不代表未派发，空集合也不是恢复许可。

- `isDurableFamilyReserved(directory, sessionId)` 仅判断该 ID 对应的族位置是否已占用，所有格式新建前均应核对；仅 `ENOENT` 视为未占用，不代表已授权打开。新建独占受信根下不可路由的 `.creating-<key>` 目录，写全主库、锁文件及绑定物理身份的 `reserved.json` 后，确认最终位置未被占用，再以同根原子改名晋级。首次提交后在族内完整暂存、同步并原子发布原格式 `format.json`，再移除预留标记。晋级前强退的暂存目录不参与枚举，但仍占用 ID，不自动接管或删除。首次绑定失败或首次提交中断时，只有列表可跳过已核实、无发布标记的半成品；不删除、不接管、同 ID 不可重建。没有预留凭据的旧半成品不能与损坏目录区分，仍拒绝。
- `listDurableSessions(directory, { activeFamilyPaths?, ownershipOnly?, signal?, maxBytes?, onUnavailable? })` 仅枚举受管根下格式已发布的族。返回 `SessionHistoryInfo` 加 `familyId`、`familyPath`、`conversationId` 和投影 `revision`。目录名是根 ID 摘要，原 `format.json` 与 `pi-square.owner` v1 共同确认物理文件、Conversation 与分支；不新增索引文件或回写旧库。只接受根目录内一个路径分量、不与真实文件冲突的逻辑分支。默认情况下，不认识的 `.pi`、已发布目录损坏、别名、额外无主 Conversation、重复 ID、超前版本、无法核实的父边、无合法所属 Task 的子会话和争写均报错，不交给 Kernel。
- 仅逐族展示时可显式提供 `onUnavailable({ familyPath, reason })`。`busy`（已有写者）与 `invalid`（归属或内容不可信）只报告，不交付该族。`capacity` 表示超额；若非 `ownershipOnly`，`maxBytes` 在此模式下仅限预览，另按重开时的实际磁盘余量做独立归属核验。核验成功只交付 `revision: 0` 的只读归属摘要；空间仍不足则不交付该族。调用方必须将报告与返回行按 `familyPath` 一起核对，缺失行不是身份可用的证据，无法排除冲突时不能开写、新建、改名或删除。跨族或族内重复身份、路径冲突、取消、根目录错误及回调异常仍会拒绝整个调用。
- `ownershipOnly: true` 只读可信归属和创建时间，不打开 Harness、不投影历史；`modifiedAt` 取创建时间，`firstMessage` 和 `revision` 分别是空串和 0 的占位值，不能用于预览或翻页。与重开一样按实际余量预检，显式 `maxBytes` 仍生效。
- `listBoundDurableSessions(directory, binding, options?)` 在同一个静止副本中先匹配物理根 `pi-square.owner` 的 `cwd`、`agentId`、`revision`，再判断能否投影内容。`binding: DurableOfflineBinding` 由受信宿主签发，其中 `revision` 是不透明的主体和端点等配置修订，不是列表行的数字文档修订。`BoundDurableSessionInfo` 仅新增 `bound: boolean`；不匹配即只返回 `bound: false` 的无正文归属行，不返回持久化的绑定修订。`bound: true` 也不能替代当前宿主授权。精确读取根路径用 `readBoundDurableHistory(directory, sessionId, path, binding)`，绑定不符直接拒绝，不按路径猜测分支路由。原有未绑定入口不检查这些宿主配置，受限界面不能用其兜底。
- `listBoundDurableSessions` 可传 `previewRootIds: readonly string[] | ((rootId: string) => boolean)` 收窄预览。受信同步筛选函数只在绑定匹配、根归属已核实时收到根 ID，仅明确返回 `true` 才预览；不能等待外部 I/O，异常拒绝整次查询。只投影清单内且绑定一致的物理根，以及 `binding.forks` 逐条核准的同根分支；空清单、清单外根及未核准分支仅返回无正文、修订 0 的归属行，不放弃 ID 排他。清单在异步扫描前复制，不是访问授权；`ownershipOnly` 优先，省略清单保留原目录行为。
- `readBoundDurableHistoryWindow(directory, sessionId, path, binding, options?)` 与 `readBoundDurableHistory` 默认只读物理根。可由可信宿主提供 `binding.forks.resolve`，按精确会话 ID 和逻辑路径定位已批准分支；`durableFamilyPath(directory, sessionId)` 仅计算物理根路径，不授予访问权。每次查询在同一静止副本上核对根绑定、分支登记和父边后才投影，拒绝查询选项自带 `forks`。`options` 为 `Omit<DurableHistoryOptions, "forks"> & { tail?: true }`，返回 `Promise<DurableHistoryWindow>`；检索、翻页、大行延后取回、`signal` 取消和 `maxBytes` 限额与下述未绑定窗口相同。每页和大行详情都须重新传入原绑定，`options.revision` 使用上页返回的数字文档修订，不是 `binding.revision`。陈旧修订必须从首窗重新读取，不能回退到未绑定入口。
- 只有绑定窗口支持 `{ tail: true, limit?: number }`：在同一副本上扫描一次，滚动保留最后 `limit` 个历史位置（默认 40，范围 1–128），按从旧到新交付。返回全历史的 `total` 和 `revision`，不返回 `nextOffset`。不能同时传入 `offset`、`query` 或 `includeLargeEntry`。大行占用一个位置，`deferred.offset` 是从 0 开始的全历史绝对位置。补取时去掉 `tail`，按该 `offset`、原 `revision`、`limit: 1` 和 `includeLargeEntry: true` 请求同一绑定窗口，无需先读总数。
- 已知活跃族按物理绝对路径通过 `activeFamilyPaths` 排除；调用端另向持有租约的 Worker 请求其在线快照并复核跨源冲突。离线扫描逐族串行持有原租约，不保证多族的原子快照。重开已有会话也先在隔离副本上复核归属，再获取宿主绑定、打开可写源库。原有绑定版本、Task 和 Operation 核验仍在执行前生效。
- `createDurableSessionBackend(...).createAssembly(...)` 在通用装配之外提供同步 `familyRows(): readonly DurableSessionInfo[]`，仅持锁时可用。根和全部已核验分支共同返回，Task 所有的子会话不列出。当前会话由已提交投影提供修订、名称和预览，其他成员仅提供与 `ownershipOnly` 一致的归属行。打开时重建，Fork 提交成功后追加；不另连数据库、不记录第二份目录。返回数组与行均冻结；缺少可信归属、Fork 未决、会话失效或关闭后拒绝读取，不能猜测只剩当前会话。
- `readDurableHistoryWindow(directory, sessionId, path, { forks?, offset?, limit?, query?, revision?, signal?, maxBytes? })` 只检索消息可见文本和压缩摘要。按从旧到新的命中位置取页，默认 40、最多 128 条；下一页需保留原身份、查询和修订，使用 `nextOffset`。超出 256 KiB 的单行由 `deferred` 报告命中位置、`entryId` 和大小，按相同查询、`revision`、该 `offset`、`limit: 1` 和 `includeLargeEntry: true` 取回。`attachments` 按 Entry ID 返回附件引用，不访问引用指向的文件。投影按 Pi 页重建，保留同轮关联与并行工具次序，不复用 JSONL 偏移；每次查询仍扫描完整历史，单条大消息、关联元数据和完整导出不保证常量内存。只读列表或历史不使用生产插件、模型、调度和旧队列旁路。
- 临时目录与受信根同域，每次按完整主库、WAL、SHM、journal 文件集总量的三倍加 1 MiB 预检磁盘，离线默认预算 512 MiB；写者重开按实际余量预检。核对复制前后及交付前的源身份、大小和修改时间，支持协作式取消；SQLite 同步检查不可抢占。复制前在唯一暂存目录排他预留空文件、登记凭据和文件身份，再原子晋级到固定恢复目录。正常返回、异常和取消时按身份清理；进程强退后由下一次同族排他获取核对凭据后回收。删除全部数据后将目录原子移出恢复位置，再注销凭据。登记或注销中断仅可能在旁边留下空占位文件、空目录或凭据，不阻塞原族；不自动删除这些无凭据残留。固定恢复位置内若凭据缺失、出现未知文件或物理身份不符则保留并拒绝。仅支持可信本机目录、合作写者和可写的控制锁，不抵抗恶意进程并发替换文件。
- 临时槽晋级或退休遇到 Windows `EPERM`、`EBUSY`、`EACCES` 时，仅对该次改名额外尝试至多四次（依次等待 10、20、30、40 ms）。每次须重新确认控制事务和族身份、原目录、凭据和空占位文件集、目标空缺；晋级还须确认取消状态和源文件集。退休后再次核验源文件集，才可交付结果。持续失败时晋级旁只留空预留及元数据，退休时固定槽保留凭据供下次排他读取核对。不重放备份、读取回调、模型请求或正式族发布。
- Windows 删除临时库及旁挂遇到上述占用错误时，等整批完成，只对仍占用的原文件按同样间隔额外尝试至多四次。每次重核原租约或存档、临时目录、凭据和剩余文件身份，不重做备份或读取。失败不交付结果。存档和独立灾备还原使用一次性槽；持续失败或强退后可能留下含会话数据的敏感副本，须由所有者单独核验，不搜索或自动清除其他轮次的目录。
- `verifyDurableFamilyBackup(directory, familyId, familyPath, { signal?, maxBytes? })` 把一致备份还原到另一份不可路由的全新库，比较 SQLite 完整性、两份全库字节摘要及全部可见分支目录。源副本、备份和还原目标写入前均复核原空文件和相邻文件身份，损坏或目标被替换时拒绝。返回还原验证后的列表，随后回收两份副本；不是持久备份、原地回滚或外部收据、插件制品的迁移工具。见[真实 SQLite 与故障注入](test/scratch-recovery.test.ts)。
- [S6](../../docs/agent/durable-runtime/07-session-migration.md) 的无损转换不开放。Pi 1.10.0 的 `EntryDraft` 不允许指定 `id`、`conversationId`、`byTaskId`，`Conversation.submit` 不提供完整历史树与任务归属导入合同。不得以复制正文、重提模型请求或改写内部表模拟迁移。不接管旧会话。停发时保留本产品族目录、标记、库及全部相邻文件与外部收据；无授权读取器时也不开放只读。

### 持久单族存档（仅受信本机宿主）

另需整族授权。`archiveDurableFamily(directory, familyId, binding, { signal?, maxBytes? })` 在原受管根内排他创建一份不可路由的 SQLite 一致映像，成功交锁后返回 `DurableArchiveReceipt`。宿主须另存收据到可信位置，不能从存档自身取得或重建。存档含完整会话数据，未加密、不上传、不随普通历史回收。每次重新生成独立文件；中断留下的无收据文件只供人工核验。

`restoreDurableArchive(directory, familyId, binding, receipt, { signal?, maxBytes? })` 需要当前工作区、Agent、修订及所有分支的可信解析权。即使原族遗失，仍可在原根中独立还原为 `{ id, history }[]`；不直接打开存档，不发布写者，不触发外部效果。恢复会在内存中收集整族可见历史，`maxBytes` 仅限制磁盘预检。原根或映像物理身份变更、复制、缺少收据、绑定变化均拒绝。附件仅还原引用；不包括外部收据、批注私有族、团队账本、插件产物或凭据。不是跨设备、整机或可写恢复。见[决策与保留边界](../../docs/adr/durable-local-archive.md)及[冷进程还原测试](test/archive.test.ts)。

### 独立根只读灾备

1. **灾前**：另行批准整族导出及独立保管位置。先按上节生成 v1 存档，再调用 `provisionDurableRecovery(directory, recoveryDirectory, familyId, binding, v1Receipt, { signal?, maxBytes? })`。原根必须仍可核验；检查原收据、映像完整性、全部分支授权与路由后才初始化灾备根。两个绝对路径不能相同、嵌套或使用别名。灾备根必须为宿主独占的全新空根或先前已预置的 `pi-square.recovery/1` 根，不能是会话根或账本根。每次排他新建独立映像，既不替换旧映像，也不交付可写族。
2. **独立保管**：将成功返回的 `DurableRecoveryReceipt`（v2）、原根绝对路径和授权目录信息保存在映像之外的可信位置。收据只用于核验，不是签名或读权；不能由映像重建，也不能与 v1 互换。收据绑定灾备根、文件物理身份、原族路径、工作区、Agent、修订、上下文格式及整库摘要。普通拷贝、换根、改名、附带 WAL 等旁挂文件均拒绝；失败时无收据的残留仅供人工核查。
3. **灾后**：`restoreDurableRecovery(directory, recoveryDirectory, familyId, binding, v2Receipt, { signal?, maxBytes? })` 再核验当前整族授权，返回 `{ id, history }[]`。原根可完全缺失；`directory` 只参与逻辑身份核对，`binding.forks.resolve` 须由宿主用独立保管的目录和当前授权纯解析，不能去原根查路径。只在灾备根内创建、核验和回收临时副本；不打开原库、不读取附件文件、不接管队列或写锁、不执行模型、插件和工具。恢复不尝试旧收据或其他根。

该能力仅保护已显式预置的单族历史，假定本机私有存储、协作式访问及灾备根完整可用。映像含完整会话数据，**不加密**；需为灾备根配置独立故障域、访问控制及恢复所需临时空间。没有自动备份、断电持久性保证、跨设备迁移、附件本体、Host 物理收据、批注私有族、团队账本或可写接管。见[独立进程与拒绝路径测试](test/archive.test.ts)。

## 失败与恢复

关闭时即使取消报错也会尝试关闭存储，只有确认关闭才交锁。Pi 1.10.0 会缓存关闭拒绝；[写者连接](src/storage/close.ts)保留原生句柄，只有写者已终止且适配器关闭失败，才直接重试原句柄。会话与协调账本均须确认 `isOpen` 为假。关闭报错后由宿主重试 `disposeSession` 完成清理，不要重发输入。装配失败且未交付会话时，若关闭重试仍失败，同进程再次取得该族租约前会先重试原清理。底层 SQLite 持续拒绝关闭时不能安全交接，必须保留现场，不能强制接管。

Pi 1.10.0 和[对应补丁](../../docs/adr/durable-inbox-admission.md)是一个版本单元。每个会话族只开一个执行库和一个 Harness。Inbox、Task 和 Entry 由 Pi 独占，零内容锁文件与格式标记不存执行事实。未声明产品与受管操作时保留 S2 沙箱入口。重开不会自动发起新的父轮推理；失败、取消和重开时遗留的用户输入应显式 `resumeQueue()`。已派发、尚未发出请求且归属与授权均可验证的后台子任务可按原 Task 继续。未核实的操作不得交给旧内核或重发。

### 可选隔离装配

- `maxQueueBytes` 是 `bind` 返回的可选正安全整数，由宿主按可交付的队列事件和草稿回执设置。仅新排队项在原事务核对当前 Inbox 的非写入内容、新请求及每项 128 字节投影预留，按 JSON 的 UTF-8 字节计；原键先核实，不重复占用预算。撤回和清空按原修订在移除前核实返回内容，旧库超额时拒绝而不丢弃草稿。`change` 的 `remove` 只确认删除，不交付正文，仍核验原修订和提交。未配置不额外限额。不是整个数据库或进程的内存上限。
- `product.acceptsPrompt` 可选，在持久准入前同步检查，不得启动工具、请求模型或执行异步授权。`true` 和 `false` 保持原语义；`"direct"` 表示仅可在本次事务立即取得产品租约，若因忙碌、暂停、压缩或已有队列需要排队则拒绝，不占原请求键。`promptWhenAvailable` 仍先等待空闲。已提交输入仍按原 ID 和摘要核实回执。`"direct"` 限制当前输入的放置，`isolateInput` 则防止其他输入合并到本轮。
- 带 `modelKey` 的排队消息仅在 `product.acceptsPrompt` 显式返回 `true` 时接纳。产品须验证完整 `provider/modelId` 在允许目录内；另行声明 `product.queuedReasoning: true` 才可随模型键排队覆盖 `reasoning`，且仅限匹配 `/^[a-z][a-z0-9_-]{0,31}$/` 的已授权级别。模型键和推理级别只随原 `pi-square.user` 的 `data` 持久化；`pi-square.inbox.modelInputs` 只标记需独立绑定的提交 ID。`steer`、立即发送及 `all` 也不能把指定模型的消息合并到另一轮。普通输入仍遵循原放置策略。
- 召回返回原模型键及可选推理级别；释放时重新核验产品开关、请求授权和租约模型。显式推理覆盖必须匹配产品实际绑定（`off` 等价于未启用，`none` 按原值核对），不允许静默降级。撤权或绑定不符时保留原排队提交，不发起模型调用。
- 普通输入可以省略逐条模型键或推理覆盖；这不允许省略会话的默认模型键。启用时宿主须以新 `revision` 绑定授权目录及可选级别。停止签发后仍应保留配套读写者，不允许旧构建接管或重投队列。
- `product.restorePromptContext?(request)` 仅用于显式继续失败轮。它是按原绑定从首条已提交用户输入投影静态 `SessionContextRecord[]` 的同步纯函数，不得调用输入或运行 Hook、读取新资源或执行工具。后端使用 Pi `runFailure.first` 及原用户提交核对身份，按上一失败轮核对 Snapshot、策略与模型，定位原消息后才在模型帧插入可见上下文。原输入缺失、位置不唯一或版本不匹配均拒绝，不补写用户消息。未装配该函数时保留原继续语义。
- `product.acquire` 原子取得当前 Snapshot 和模型租约，`catalog` 只是声明上限；产品在请求帧内提供真正的执行者和权限。`committedTool` 只在原 Task 成功提交后应用已校验的效果。`takeContinuationKey` 给出产品决定的幂等键，后端仅存摘要。`restore` 须重建原版，不能用当前配置按名代替。宿主只应传入已校验、可持久化的消息附件和产品 metadata，不得放入凭证或授权票据。
- 通过 `RuntimeHost` 的 `removeQueuedMessageAsync`、`recallQueuedMessageAsync`、`reorderQueuedMessagesAsync`、`queueSessionContextCompactionAsync`、`clearQueueAsync` 等待提交。可传读取的 `revision`；过期或失败不得改走同步入口。`attachControl` 向受信宿主提供 `read/change/forceStop/reconcile`。清空中断只核销原 ID 集合。摘要拒绝不产生压缩记录，排队压缩失败回执不阻止后续输入；核销或存储故障不能按摘要拒绝处理。
- `forks` 由可信目录分配和解析逻辑路径；根的一层 Fork 使用同库原生父边和原租约，源和分支串行打开。分支不继承受管操作和子任务绑定。启用工具的子支必须另行提供绑定本支逻辑 ID 的 `DurableOperations.sessionId`，省略仍仅可挂接根。执行、唤醒、清账和恢复核对选定 Conversation 的任务与结果；同库其他支的收据不能代替，不明操作仍阻断。`children` 由原生后台 Task 持有子会话，按独立授权、模型和预算执行。宿主以 `onNotify` 收取已认领批次，可用 `onNotifyError` 处理投递失败；原成功结果可独立查询。重开不重发未核实的子模型或工具。
- `operations` 只接受[受管物理端口](../runtime-node/README.md#隔离-operation-的使用边界)，不是通用执行函数。产品装配还须明确提供 `authorizeOperation`，仅对已激活且通过产品门的声明放行。`wait` 只通知可查询，结果取自 `get`。Worker 在工具结果提交前后退出，仅在身份、原绑定、Task 所属和收据核实后完成原批次并停止。被取消且结果不明时，先 `reconcile()` 查看物理回执，明确确认原 ID 及真实终态后才允许继续；不能改写已中断的工具历史。
- `operations.tools[].reconcileOnAbort` 仅用于明确选择逐项确认的固定同步工具。原操作键已取得终态、Pi 中止但尚未提交结果时，保留原操作引用而非直接隔离写者。`reconcile` 复核派发支、任务、原调用和物理终态，成功或失败只返回 `operationId/status/toolName`。不提供工具输出，不补写历史；不能用于插件或 `acceptanceOnly` 任务。
- `operations.tools[].stopTurnOnCancel` 只有明确声明后才将该工具的 `cancelled` 终态解释为本轮停止：阻止后续尚未进入执行的工具，在原检查点结束，不取消其他轮次。该声明参与产品修订摘要。未声明的工具保持原取消语义，无需变更历史收据。
- 受管文本插件必须显式声明原贡献和目标，Host 持有真实资源；插件原 Schema 和改参授权仍有效。`restoreOperation` 只能按原代次重建终态结果门，不得重跑调用前 Hook。任一结果门缺失或同批结果未能核实均阻断调度。普通工具效果以原 Task 成功 Entry 为唯一凭据，`stagedTool` 的同库候选不单独生效。显式继续以 `restoreTools` 在原绑定下重建，跳过已消费的续跑；下一条普通消息不开启旧效果。

这里的能力和证据均不等于生产切换，限制与回退见[总计划](../../docs/agent/durable-runtime/README.md)。

### M4-A 新隔离族

- `DurableProductLease.compaction.reserveTokens` 只用于自动摘要阈值，省略时沿用 `snapshot.reservedOutputTokens`，不改变模型回答上限。显式预算还需 `automatic` 及 `contextSummaryStrategy`，由原 Pi Generation 在超出阈值或上下文溢出时选择切点，`keepRecentTokens` 控制保留尾部，不启动后台预取。

- 仅受信产品组合根新建时可提供 `internalInput.resolve()`，由 Worker 调用 `DurableAssembly.startInternalInput()`。来源只读返回 `{source:"goal",id,text}`，不可重入当前事务。原 Owner 的 `internalInput: 1` 要与装配双向匹配，新旧族不能互换。内部 `pi-square.internal` v1 与用户提交共用一个 Pi Inbox、回执及产品租约，只在可立即放置时准入；返回表示提交完成，不表示整轮执行成功。同 ID、同正文不重投；显式恢复需另发新 ID。普通 `continue()` 仍只恢复原失败轮次。
- 仅新族将上述输入和 Pi `onYield` 续跑保留为无正文、无用户角色的透明树锚点；模型上下文仍按分支选取原始消息。用户同文或同名 metadata 不改变来源。原生续跑仍在同一 Run 内，Pi 会清零轮次计数；产品须在 `continuationPolicy.collect` 对每次可续跑回答核对预算、进展及当前授权，不得等 `turn.completed` 或把审计当成已提交事实。

- `historyTree: true` 必须由受信组合根在新建时指定，重开保持一致。编辑定位、切支、逻辑删除、替换最后一个用户轮次和分支摘要在原库追加 `pi-square.history` v1，不修改原提交身份。已改树的离线窗口先完整重放再按活动支线逐行取窗，保留来源定位、兄弟版本和双行拒绝记录；仍需在内存中核验完整逻辑树。`createDurableProductRuntime` 也接受可信 `forks` 目录。根改树后，新 Fork 在子支首条 `pi-square.history` v2 固定所选路径上的用户回合、末项和祖先，旧 v1 仍按原规则恢复。重放核对路径切点、owner、压缩边界和上下文编辑，不带入父支其他版本、后缀、跨支标签或后改的标题。先关闭原会话再按分支 ID 和逻辑路径开库。不了解 `fork` 操作的旧树读取器不可续写该分支。详见[历史决策](../../docs/adr/durable-agent-host-core.md)。
- `DurableProductLease.operationTools` 只补充本轮的受管物理工具；`operations` 必需，固定 `tools` 可为空。本轮声明、参数、目标和产品策略要配对，不能覆盖同名固定工具。动态版本进入本轮指纹，不修改旧静态指纹。成功的动态收据可由受信绑定附加经验证的 JSON `display`，写入原工具结果的 `details`，不覆盖物理身份或进入模型正文。未决操作或已过期的失败轮不能用同名新租约恢复。

- `DurableOperations.tools[].acceptanceOnly` 表示成功只确认 Host 受理，不代表物理效果完成。该语义计入产品指纹；已提交结果保留原 `taskId`。受理后中断的对账结果包含 `acceptance` 引用，控制端须另查原物理收据并经用户确认，不能凭票据文字解锁或补写历史。确认中断或分叉前，受理型操作须通过 `DurableOperations.isSettled` 复核物理结果，未装配或返回否时拒绝。分叉逐页检查所有已提交的成功受理记录，不依赖当前活动链或面板窗口；核实期间物理尾变化则拒绝。子支历史保留已提交的票据文本，不投影父支任务控制详情。

- 仅同时提供 `historyTree` 和可信 `forks` 的装配支持 `readInactiveDocument(id)`。由持锁 Worker 在已登记的同库成员内重建原提交投影，不创建第二个写者或执行资源。非活动树仍需全量重放，完整投影留在 Worker，控制端只取预览尾页。

## 验证

在仓库根目录，使用锁定的 Node 和 pnpm：

```bash
pnpm exec turbo run build --filter=@pi-square/runtime-pi-durable --filter=@pi-square/runtime-node
pnpm -C packages/runtime-pi-durable run test --maxWorkers=3
pnpm -C packages/coding-agent run test test/durable-backend
```

测试只创建临时会话，使用录制模型、注入的 HTTP 传输与受控子进程。不要指向用户状态目录。
