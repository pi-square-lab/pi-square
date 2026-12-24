# Durable 受管会话按单轮核验执行策略

状态：采用，按场景逐步接入。日期：2026-12-23。补充[宿主分层](durable-agent-host-core.md)与[单一 Inbox](durable-inbox-admission.md)。放行仍以 [M3 实测](../agent/durable-runtime/10-m3-evidence.md)为准。

## 背景与取舍

Scheduler 既可以新建，也可以在已有会话的用户轮次之后执行。原 Kernel 临时切换完全访问与计划模式，再恢复会话设置。将它直接套到受管会话，会使进程崩溃、并发发送与排队取消跨越轮次边界。统一降为沙盒改变自动化合同；允许所有受管会话切换完全访问则扩大权限。也不另建执行队列或让控制端写 Pi 数据库。

## 决策

- 会话基线与执行策略分开。受管会话继续使用 `sandbox`；只有受信宿主在核实任务版本、触发方式、目标和模型后，才能为当前运行记录签发独立 `automation / full-access / unattended` 授权。它不赋予未装配的工具、插件、网络或凭证能力，不表示允许任意文件。普通消息、设备连接、存储记录和授权描述本身均无授予权。
- Scheduler 先保存运行记录。以该记录为消息身份走原 `promptWhenAvailable`，由 Pi 在原事务内决定归属。绑定时 Worker 携实际 Turn ID、记录与输入摘要询问 Host；Host 按当前会话通道、能力及策略版本向控制端核验。只有首个匹配申请能领取；每次模型派发和受管文件操作仍需查验。无人值守操作没有明确的预授权就拒绝，不能把缺少交互端当成批准。
- 普通输入不能插进受管自动化轮次。取消只作用于本次等待或新领取的 Run，不得打断此前用户轮次。结束、撤权、关闭与进程换代使旧授权失效。持久化只留输入身份及不可恢复的快照引用；重复提交按原收据核对，不从历史重签。未决物理效果先对账，不能证明时拒绝继续，不盲目重放。通知只取本轮结果。
- 通过私有协议能力协商扩展；旧组件缺少新能力必须拒绝，控制、Host、Worker 成组部署。原 Kernel、旧 JSONL、未声明策略的受管项目保持原边界；受管路径准入失败不能改走 Kernel。不开启用户数据迁移或生产切换。

## 共存版自动化配置

共存版不按旧任务的启用标志自动签发，也不另建计时器。只有显式选择自动化入口后，原 Scheduler 才按本次启动的确认范围排程。手动执行在原生窗口展示任务、目标、计划和实际模型服务，默认取消。另行勾选重复且手动执行成功后，主进程只在内存记住该任务版本；排除最后运行时间和结果，首次绑定路径只接受真实创建的会话。调度、唤醒和实际触发均复核，重启不恢复。每次仍用新的运行记录和原 Host 单轮协议。

任务使用窗口的身份分配器和工作模式指令，不能并用本机 MCP、额外文件工具或外发通知。确认配置变更、其他项目、旧 JSONL 等不符合条件时拒绝，不能回退 Kernel。正式版调度策略不变。

## 交互 Skill 的单轮材料

不同于专属 Batch，普通交互会话不能把同一份启动材料当作之后每轮的 Skill，也不能让窗口上传正文或让 Worker 按名称读磁盘。仅对明确授权的本机交互族，受信装配可提供当前已启用的 Skill 集。真正准入时，Worker 以原引用、消息和 Turn 经 Host 请求控制端物化一次；默认只支持无 Hook 的结构化 Skill，额外授权的提交 Hook 见下节。私有数据帧不缓存正文，用户历史只保存引用，产品快照以展开材料摘要区分版本。选择 Skill 不新增任何工具或文件授权。

已开始的轮次沿用原版，下一次提交重新选择。撤销族租约中止在途请求；仅移除资源影响下一轮。未绑定版本的输入不进等待队列，普通输入不插进此轮。已提交的键仍按原收据核对；无法重建原快照时拒绝恢复，不能用同名新版继续。相比持久化全部文档，这一选择牺牲未决轮次自动恢复，不要求迁移旧历史。控制端、Host 和 Worker 须成组更新，未协商材料方法时拒绝新请求。

## 显式授权的交互提交 Hook

不允许 Worker 执行文档命令，也不在可回滚的 Inbox 事务中启动外部进程。仅限受信本机装配另行固定的一个族、一份完整 Skill 和一个独立提供的受信 Node 程序。文档只可声明与该程序完全一致的单个同步 `UserPromptSubmit`，直接参数、无 Shell；不是对项目代码的普遍信任，Node 权限开关也不是不可信代码沙盒。原静态 Batch、未授权项目保持拒绝。变更文档需重新授权。

原事务仅取得材料与版本。提交后由 Worker 首次准备输入时向 Host 申请派发；Host 核对本次挂接、请求摘要与授权版本，使用原物理收据库按族和消息 ID 占位，执行后只落状态，不持久化 Hook 输出。授权程序从宿主私有启动管道取得，不由 Worker、模型或请求提供。按原 Claude 事件合同编码和解释，阻断、停止、异常、超限和未决结果均不得发起模型。上下文仅投给本轮模型，取消沿原私有通道传递。已有收据不能重新执行，丢失上下文不从新版恢复。停用时撤销原租约，保留原库和收据，成组替换三端；不迁移历史。

The managed Node command receives a separate owner pipe. Closing stdin only completes input; it does not mean the Host died. A fixed preload exits on owner EOF or error without keeping the child alive. This avoids polling a reusable PID and adds no control RPC. The declared program and permission flags remain fixed. This is cooperative cleanup for responsive trusted programs, not termination of blocked native code, a sandbox, or evidence of rollback. An unfinished receipt remains unresolved.

## 按轮披露受管工具

For an explicitly configured interactive project, the Host and Worker derive the same deferred index from the preselected file capabilities. The product retains its existing whole-token Skill selection and search scoring. Unlike the ordinary session ledger, managed disclosure is local to one isolated turn: a search changes the next model frame, never the frame that requested it. An undisclosed operation is blocked, not executed by a substitute. A listed tool still requires the original Host approval, target, parameters and receipt.

The mode is part of the session revision. Existing projects keep the original full listing and revision; mismatched reopens fail rather than changing policy. Completed messages replay by their original receipts, not by interpreting historical search text. Do not restore an interrupted progressive turn without its exact activation state. This is not a migration or a change to Batch, automation, IM or the default Kernel.

## 工具调用与文件效果

仅允许受信交互装配为单一会话族、一个预选文件工具另行固定同步的 `PreToolUse`、`PostToolUse` 和 `PostToolUseFailure` 程序。沿用产品工具拦截器与 Claude 事件语义；不从请求或 Skill 推导程序。程序版本和工作区身份进入绑定修订。没有声明时完全沿用旧路径，不能拿缺失或变更的声明接管已绑定的轮次。

不能在原批准后改参，也不能让 Worker 直接启动改参后的子操作。Host 在原物理库按外层调用键先占位，原输入经校验后进入拦截器；用独立命名空间派生内部文件键，按最终参数摘要进入既有审批与执行。外层只结算工具可交付结果，内层保留文件事实。审批拒绝或已确认的执行失败进入失败反馈，后置拒绝不能撤销文件。无法证明文件结果时外层保持未决，不重放 Hook 或文件；取消须传播至在途审批和子进程。不变更 Pi 存储或既有操作协议。

## 手机发起的单轮文件审批

不把已配对、可读历史、能发消息或能回答普通问题视为文件审批权。受信项目只可另行为一个交互族、一个配对及其固定设备身份和一个预选文件工具声明可撤销的委托；不适用于自动化、Batch 或页面插件。只在原手机带草稿键的请求收到自己的用户消息提交事件后，绑定真实 Turn 与 Host 挂接，旧收据不会再开通。桌面审批页面必须仍然存活。

沿用已有手机问答面板的多步确认，避免单问题触发锁屏快捷答复。只向原链路发出，不进入普通问答代理或多设备广播；答复时复核配对、物理代次、目录与本轮授权。桌面与手机共用一次性裁决，批准仍由原 Host 核对最终参数与文件目标。断线、撤销委托后保留桌面决定权；页面退休或 Host 取消则结束整个请求。关闭委托可回到纯桌面审批，不迁移会话或更改通用授权协议。

## 本机知识文本加工

普通 Batch 的读文件和新建产物不能替代知识加工。后者需要共享的 Wiki 写者、原页身份、按源摘要对账及独立的待办顺序。沿用桌面知识服务和轮次控制器，显式授权时一轮使用一个 Host 与一个 Worker，批次各占一族。原 diff 决定源、变更前后摘要与旧页 ID；控制端签发一次批次授权，Worker 在原 Inbox 事务内领取实际轮次。Host 私有启动管道持有整轮清单，Worker 只接收本批任务提示。两端独立装配产品指令和工具，仅 Host 可执行。任何重开都不能从旧提示重签。

复用现有单轮核验和物理操作协议，不为 Wiki 再设调度器。Host 建立一份原知识写页器，各批独立锁定 Todo，读取和写入均复验原件。写页一旦派发，异常不能充当未写证明。任一批异常先停新工作，等待在途退出后再解锁；中断后按已落页重建派生索引，不能从模型声称的成功或失败推断文件结果。下一轮重新扫描，不恢复旧待办或盲重放工具。

不迁移原 JSONL。新会话及收据在加工记录目录下按轮独立保存，普通清空操作遇受管标记须保留，不能递归删除。未显式装配时仍走原知识工厂；移除授权须先停轮询、结束在途请求并保留受管目录。当前仅限固定文本模型和本机 Markdown、纯文本，不代表任意文档、命令、后台任务或历史侧栏已迁移。

### 共存版知识记录回看

共存版须单独确认知识根、模型、服务与后台轮询范围，复用原知识服务和轮询器。原批次授权仍由控制端逐次签发。普通项目选择不授予知识访问权。读取不重新计算当前原文，也不从数据库自报的修订推断当前用户有权访问。

每轮目录首次独占写入 `knowledge-history-v1.json`，仅含版本 1、原材料摘要和该轮批次 ID。它是定位提示，不是凭证、操作状态或第二份历史。读端用当前可信主体、模型及轮次重算原修订，原目录线程在静止副本上核对真实存储身份、修订及族路径。不同主体、目录别名、缺失或损坏的索引均不授权。沿用 Team 过滤与查看器撤权逻辑，不挂接写者。旧实验库不回填，旧 JSONL 不转换；停用后保留整轮目录。

## 共存版项目窗口

仅共存测试版允许通过原生目录选择和显式确认，将已登记的一个本机项目接入共享 RuntimeHost。与单独启动一个演示宿主相比，这条路径复用原目录、会话服务、窗口订阅和关闭顺序，避免另一个写者。选项本身不含项目路径、模型、权限或程序入口。取消选择或启动失败即退出，不把原请求改送 Kernel。冷启动重新确认；不允许运行时换绑。

主进程按目录对象、凭据引用和模型端点派生至多 32 个候选身份，先排除已有与本地在途身份，再走原跨进程预留；已有会话必须按原路径、Agent、授权和修订复核。只有 Desktop 项目窗口能用这条路径新建。旧 JSONL 和其他项目保持原策略。模型与工作模式指令共同绑定修订；固定模型选择只在核对一致后从请求归一化为默认值，避免 Inbox 将其误认为排队换模。该文本授权不带其他项目上下文或文件能力，模型配置变更撤销租约。退出并取消启动选项即可停用，不转换旧记录或删除新库。

### 显式本机 MCP

项目文本授权不自动开启工具。仅在启动时另行选择项目配置中的本机 HTTP 服务与一个可见工具，并把端点及声明摘要绑定至修订。不同于把现有协调器、全局服务和自动批准配置整体带入，发现只读取用户选定服务的目录，不启动命令或转用模型凭据。仅支持简单标量输入和短文本输出，调用前需重新核验同名声明和配置。

审批只显示摘要不能让用户核对即将传出的数据。因此由 Host 从最终参数生成可选 `preview`，主进程核对摘要后显示全文，Peer 验证整份一次性请求。旧审批不携带此字段，旧版对新字段拒绝，成组发布和回退。Worker 不持有 MCP 服务配置，始终通过原 Operation 身份请求调用。

审批前取消后，由桌面向用户展示原 Host 核实的 `cancelled` 收据。仅对原挂接上的同一操作和终态显式确认，不授予新调用权限。已发未决不得确认或重放。停用时保留原数据库、收据及身份标记，不能以缺库推断首次使用。

## 共存版批量项目

批量执行和普通窗口共享模型选择，不共享会话写者。用户显式确认已登记批量项目、任务、来源清单、产物和模型后，原服务在入队时比较整批配置；取得并发槽后重读配置并复核原目录对象和绑定修订。每个任务独立持有 Host、Worker 和操作收据，关闭成功后才让出槽位。启动参数、项目元数据和历史记录不授予文件权限，真实读写仍逐项审批。此入口禁用外发通知，不附加普通交互工具或动态 Skill。

停止保留原会话和产物，不把保护性删除失败当成任务未停止。继续必须回到任务队列。共享窗口只使用离线目录读者核对原绑定，不用批量路径新建普通会话。移除显式选择不转换已有 JSONL 或受管库。

## 受管 IM 附件

保留原聊天反向 RPC，但不直接注册能按模型指定路径读取文件的普通工具。受信嵌入方提供固定聊天、文件名、字节快照及本次批准端口；目标摘要进入受管修订。Host 持有唯一物理收据，控制端在原连接消费一次已确认的授权。附件与页面作业不同，平台没有可依赖的查询或撤回接口，因此独立协商 `operation.deliver` 而不使用页面查询回调。丢失平台回执时停在未决，不从文件存在性、模型回答或新管道补签。停用显式选择即恢复新会话原路由，不转换已有受管会话。

## 后果与回退

首个接入限显式装配的本机项目、已签发会话族和固定文本模型，按目标与最终参数核验宿主预选的新建文件。未绑定 Profile、动态 Skill、Hook、交互工具和远程环境不能据此视为通过。需要完整装配时逐项扩展所需能力与验收证据，不把自动化授权授予旁观、Batch 或手机。

回退时停止签发与新提交，撤销在途租约，核对操作收据，等原写者交锁后成组替换。保留现有库、预留、任务历史和操作凭据；缺少兼容写者时只读保护。不会把旧自动化任务批量转为受管授权。
