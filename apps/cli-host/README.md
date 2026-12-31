# pi-square CLI

独立 CLI 包名为 `@pi-square-lab/cli`，运行需要 Node.js 24 或更高版本。Desktop 另带同源 CLI 和 Go 启动器，使用 Electron 自带的 Node，不需要安装全局 CLI。独立 Agent 不要求运行 Desktop；GUI Action 和开发调试命令需要对应的宿主。

打包清单使用独立的 `@pi-square-lab/cli`。当前仅用于本地 QA，打包不自动发布；不要假定已有正式发布、可信更新渠道或签名。

发布版本由 CLI Host 清单指定，独立于内部 Coding Agent 及 Desktop 应用版本。

## 模型网络

独立 CLI 和 Desktop 自带 CLI 默认使用 Node 传输，读取启动时的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（也支持小写），不读取桌面设置或浏览器 PAC。应用代理和环境代理仅支持 HTTP/HTTPS。本机和已识别的局域网地址直连。使用企业 CA 时，应按 Node 的证书信任机制配置，不要关闭证书校验。

由 Desktop 启动的 IM 使用启动时的代理配置。Windows 纯 Node 入口从侧车进程继承代理地址和无凭据的供应商排除快照，Electron RPC 则由桌面宿主装配。改变代理配置后应重启 IM 桥接以刷新已运行的子进程。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

## 运行和重开

Print、普通 RPC 和 IM 共用 Durable Worker。工作区构建及独立包包含相邻的 `text-host.mjs` 和 `text-worker.mjs`；缺失或无效时启动失败，不回退到本地 Kernel。`--cwd` 只确认实际进程工作目录，不切换目录。工作区、Agent、模型、端点及会话目录均参与身份绑定，不从历史猜测模型或凭据。

```bash
pi-square agent --list-models
pi-square agent --model provider/model --print "第一轮"
pi-square agent --model provider/model --continue "继续讨论"
```

- `PI_SQUARE_HOME` 选择本产品根。首次使用须先登记空根，再将配置写入根下固定的 `agent` 子目录，不能单独覆盖 Agent 或软件包路径。默认会话目录使用按工作区分片的新路径；显式 `--session-dir` 必须是规范绝对路径。仅新建可初始化空目录。`--continue` 只选已核实且匹配绑定的最近会话，`--session` 只接受其登记的 `session.sqlite` 路径。旧根、无标记目录和 JSONL 不导入、不续接。启动冲突返回 `session_locked`；不受支持的源路径返回 `session_incompatible`，不读取历史头。
- 普通入口只提供文本，支持管道、JSON 事件以及普通 RPC 的 `get_state`、消息、统计、命名、发送和取消。不从外部加载扩展、工具、Skill 或项目 Hook；不接受任意命令、图片、`@file`、子代理委派和跨会话替换。改变会话需要以指定新路径重新启动。模型失败不由宿主重新派发；Print 失败以非零状态退出。
- `--export` 与 RPC `export_html` 均拒绝，不读取旧历史或写入 HTML。宿主不能注入旧会话目录、文件所有权、导出器或插件运行时。
- 仅自动装配的 IM RPC 在启动和重开时可显式传一次 `--thinking <档位>`。推理模型按当前模型声明或 API 预设校验，非推理模型只接受 `off`。未知、重复或不受支持的档位拒绝启动，不降级到默认值。切换档位不改变绑定修订；普通 RPC、Print 和预绑定 Worker 不接受该覆盖。
- IM 只开放 `get_state`、`prompt`、`abort`。稳定的 `prompt.messageId` 不等于 RPC 请求 `id`；同一键须携带相同内容。已有收据仅返回 `agent_end`，附 `messageId`、`replayed: true` 和原状态 `completed`、`failed` 或 `cancelled`，不回放正文、审批和工具。内容冲突保留错误并以 `rejected: true, status: "failed"` 终止，不能当作发送成功。

## 本地打包与安装

在仓库根目录使用项目固定的 Node 和 pnpm 工具链：

```bash
pnpm install --frozen-lockfile
pnpm --filter @pi-square/cli-host run pack:npm
```

生成的 tarball 位于 `apps/cli-host/`，没有执行发布。将以下 `<version>` 换成上一步输出的实际版本，在独立目录中安装测试：

```bash
npm install /path/to/pi-square-lab-cli-<version>.tgz
npx --no-install pi-square --help
npx --no-install pi-square agent --help
```

仅生成发行目录可使用 `pnpm --filter @pi-square/cli-host run build:npm`。不要直接发布内部 `@pi-square/cli-host` 工作区；独立包包含共享分片、Host、Worker、Photon 模块及相邻 WASM。不要单独复制入口文件。

## 制品验证

```bash
pnpm run verify:runtime-contract
pnpm run verify:artifact:installed
```

第二项会将真实 npm tarball 离线安装到仓库外的临时目录，再运行 RPC、恢复、取消、扩展及下述隔离进程合同。Desktop 使用同一编译器的单入口模式保留固定的资源布局。

### 隔离进程制品自检

`dist/durable-probe.mjs` 只验证同目录的 `durable-host.mjs`、`durable-worker.mjs` 和真实 `node:sqlite`，不是 CLI 命令或生产后端选择器。自检从独立可写的临时工作目录运行，不接受路径或其他参数。它在该目录下独占创建随机子目录，使用固定离线模型与无外部效果的受管操作，经 RuntimeHost 写入四条消息。正常关闭后换 Worker 重开，再强退持锁 Worker 并等待退出，第三代从原库核对历史，Host 从原收据库核对终态。成功后清理临时数据并输出 `{"status":"reopened","messages":4,"operation":"verified"}`。不得把它用于打开用户目录、恢复真实操作或验证真实 Provider。

Desktop 或本机开发验证可以在仓库根目录用以下命令生成三个不共享分片的同名入口；npm 的 `--package` 模式则须保留本轮所有分片。此构建与 Desktop Main 的 `node:sqlite` 别名隔离。

```bash
for entry in durable-host durable-worker durable-probe; do
  node apps/cli-host/scripts/compile-standalone.mjs --entry "$entry" --outfile "apps/cli-host/dist/durable/$entry.mjs" || exit 1
done
(cd apps/cli-host/dist/durable && node durable-probe.mjs)
```

### Debug 受管文本验证（非发行入口）

仅 Desktop 的隔离验证装配可通过上述编译器按需单独生成 `--entry managed-worker` 与 `--entry managed-host`。二者只接受父进程私有 IPC、带父 PID 标记的 `durable-model-` 临时目录、会话与修订 UUID、模型标识。Worker 仅运行无工具的单条文本请求，端点与凭据不传给 Worker；会话库限定在该目录的 `sessions` 下。它们不是用户命令，不加入 npm 或 Desktop 正式制品清单，也不能替代离线制品自检。

### 受信嵌入式 RPC（非用户入口）

[进程组构造](src/durable/cli-runtime.ts)与离线探针分开。仅受信调用方可用 `startCliDurableRuntime` 指定 `executionMode: "sandbox"`、工作区与会话目录、Host/Worker 入口、会话身份和可选审批函数。传给子进程的启动参数只有工作区路径。两个入口各自核验私有 IPC、工作区和会话授权，自行构造策略、工具和模型；凭证只在 Host 解析。不要传入探针入口，也不要从命令行、环境、项目文件或 RPC 帧解析这些选项。

- 向 [prepareRpcRuntimeHost](src/rpc/runtime-host/runtime-host.ts) 显式注入 `durable: { runtime }` 和该组授权的 `createSessionId`。`newSessions` 如提供只能为 `"durable"`。未注入时仅从随包入口创建单族临时许可，宿主负责释放。已注入的会话先 `capabilities.dispose()`，最后由组所有者 `runtime.close()`。
- 仅恢复时，设置 `resumeOnly: true`，文本文件或 IM 附件收据须使用 `provision: false`。无登记路径不得领取 ID 或新建。运行中同步调用 `runtime.pauseCreation()` 可停止本组全部目录的新建，分配 ID 前和预留后再次核验。现有审批、恢复与在途操作不受影响；重新开放需重启进程组。
- 受控普通 RPC 只开放 `prompt`、`abort`、`get_messages`、`get_last_assistant_text`、`get_session_stats` 和 `set_session_name`。不伪造压缩状态、执行观察或本机 Bash，不支持 IM、Host Bridge、跨会话切换或重新指定 Worker 模型和工具。审批绑定原请求、会话和租约，无审批端或绑定失效时拒绝；最终权限仍由 Host 复核。
- 受信宿主可将非 IM 绑定传给 `runAgentRuntimeCli(args, { durable: { runtime, createSessionId } })`。Print 支持文本、JSON 事件和管道输入，按原路径与 RPC 互相续问；不允许临时改模或新增工具。控制端持有独立观察生命周期的 RuntimeHost，不装配本机执行器或 JSONL 仓库。见[受管进程合同](test/durable-runtime-host.contract.test.ts)。

包根提供惰性 `startCliTextRuntime`。受信嵌入方可调用 `runCli(["agent", ...args], { durable: { runtime, createSessionId } })`，仅使用已签发的 Worker。支持 Print、RPC 及符合桥接条件的 IM；拒绝旧格式路径、控制命令、扩展和覆盖参数。空 Print 不消耗 ID，同一进程在 stdin 已结束后可用参数重试。RPC 读完输入并释放会话后返回，调用方应在 `finally` 中 `await runtime.close()`。不是命令行开关。

### 受信多轮文本 RPC

`startCliTextRuntime` 使用受信目录中同名的 `.mjs` 进程脚本，由 `compile-standalone.mjs` 的 `--entry text-host` 和 `--entry text-worker` 生成，不是用户可选的脚本路径。

- 传入 `executionMode: "sandbox"`、规范绝对路径 `directory` 和 `entries`、项目 `scope`、`leases: ReadonlyMap<string, AbortSignal>`、`model`、`resolveCredential` 和适用的代理配置。每组绑定一个主体、工作区、Agent、模型与 1–32 个族，签发后不能通过修改原 Map 追加授权。`createSessionId` 必须为新建返回预授权 ID。RPC 的模型目录须选择相同模型、端点、预算与费率，不能用 `--model` 覆写。
- 普通受信文本配置使用无自定义头的 OpenAI Responses SSE；随包单族 CLI 可按模型绑定支持 Completions 和推理配置。须有明确上下文窗口、最大输出和费率，使用 HTTPS 或 IPv4 回环 HTTP。`workerCount` 可显式设置 1–8，默认 1。通过 `@pi-square/cli-host/durable/text-binding` 共享受信绑定，不依赖 CLI 命令装配。
- 私有控制端与文本 Worker 的单条提示词请求按完整 UTF-8 信封限 1 MiB；待发队列按 3 MiB 预算准入，含投影预留，超限不拆轮次。撤回和清空回执按原请求分片；失联不能据此重投。必须配套升级 Host、Worker 和控制端。模型窗口、RPC 入口和产品类型限制独立生效，见[进程协议](../../docs/agent/durable-runtime/05-operation-protocol.md)。
- `imText: true` 只供受信 IM 嵌入者使用，绑定独立场景修订，要求 `--enable-host-bridge --scenario im-claw`。支持 `get_state`、`prompt` 和 `abort`。默认仅文本，不接受受管项目文件、图片或未支持的排队输入。
- 仅单族、单 Worker 的受信 IM 调用方可另外传 `imAttachment: { name, recipient, bytes, provision }` 和逐次 `approve`。调用方必须将 `recipient` 绑定到该 RPC 管道唯一的聊天，不能复用跨聊天连接；原网关协议不会独立证明聊天身份。只接受简单的 `.txt`、`.md` 文件名和 1–65536 字节的 `Uint8Array` 快照，首次开通收据库显式设 `provision: true`，重开传 `false` 并提供相同材料。`approve` 的 `preview` 含接收方、名称、长度和 SHA-256。附件内容和接收方不进入模型声明；模型只能请求 `im_send_attachment({})`。
- [原桥交付](src/durable/im-delivery.ts)使用私有会话根下的临时副本，原调用返回或断连后清理。进程硬退出或文件被占用可能残留副本；不得据此判断已发送。仅以平台返回的非空消息 ID 确认成功。派发后未确认须保留原收据，不按新请求重试，也不能切回旧 Kernel 接管。
- 普通受信项目可独立装配 `projectRead: { file, provision }` 和 `projectCreate: { file, provision }`。两者共用原收据库，同时装配须使用不同文件名与相同 `provision`。只在首次开通时设 `true`，之后重开设 `false`，缺库不得补建。每次新调用独立审批，无处理器即拒绝。输入和输出都由宿主预选，模型不能给出路径。
- `read_project_file` 在审批前锁定目标修订，按原许可交付最多 16 KiB 单段文本。`create_project_file` 只接受 `{ content }`，上限 16 KiB UTF-8；只允许新建工作区顶层简单名称的 `.txt` 或 `.md`，不覆盖、不追随链接。目标绑定工作区物理身份；批准只适用于原调用与原内容摘要，成功返回 `created`。未确认的发布结果保留为未知，不因文件存在推断成功。IM 和单次验证均不接受新建能力。
- 仅 Desktop 专属受管 Batch 可通过同一绑定入口传 `projectCreate: { files, provision }`，按顺序指定 1–8 个互不重名的输出。首项目标用 `create_project_file`，后续按序使用 `create_project_file_2` 等独立工具，逐项审批；模型只得到编号，不得到文件清单。顺序计入修订。普通 RPC 保持 `file` 单项格式，拒绝 `files`，不可与 `file` 混用。
- 专属 Batch 的 `textBinding` 第四个参数为 `{ root, file, provision }` 或 `{ root, files, provision }`，与输出共用收据库但单独审批。`files` 按顺序预选同一源目录下 1–8 个互不重名的顶层文件，不能与 `file` 混传。首项 `read_project_file`，其余使用 `read_project_file_2` 等，均只接受空参数。单项清单与原单文件修订相同；换序、更换目录对象或增删目标不能恢复原绑定。源目录必须独立于任务和会话目录。普通 `projectRead` 仍只接受单项。见[源材料实测](../../docs/agent/durable-runtime/10-m3-evidence.md#批次多份源材料)。
- 取消某族授权后，本组不再为它提供正文、续问或恢复。调用者须释放 RPC 会话后再关闭组；撤权本身不代表已交锁或外部请求未发生。离线选路在同一静止副本核实工作区、Agent 和绑定修订，目录仅提供归属和排序信息；不匹配时不能恢复。见[受管 RPC 合同](test/durable-runtime-host.contract.test.ts)。

### Desktop 单轮受管自动化

`text-host` 与 `text-worker` 支持[受信单轮授权](../../docs/adr/durable-turn-authorization.md)，不新增 CLI、用户 RPC 或配置开关。固定文本模型的自动化输入必须匹配原记录、任务、模型与正文，Worker 在原 Inbox 事务中用实际 Turn ID 经 Host 领取。未装配控制端、连接换代、过期或仅带 `unattended` 标记均不能授权。每次模型调用前查权，自动化新建文件只接受宿主事先指定的目标，首次核准后固定原操作身份与参数摘要，发布前复核。普通交互仍经原审批，未决自动化租约不在重开时复活。此入口不等于已支持任意文件、命令或完整产品配置。

### Desktop 共存版项目窗口

本机普通、工作区和逐轮工具项目按需分配 `p2-` 工作模式或 `p2c-` 编程模式身份；另行启用项目上下文的新会话分别使用支持计划权限的 `p3-`、`p3c-`，均使用版本化历史树。后者还绑定已授权编程指令的摘要；原固定和 `p1-` 身份不升级。`desktopDynamic` 只允许窗口在插件或 MCP 中选择一个来源，每轮领取目录，每次操作另行批准；不将原 handler、MCP client 或凭据交给 Worker。支持历史树的受管项目按 Main 领取时的桌面设置决定是否按需加载；开启时 Host 和 Worker 分别从可见声明生成只按来源类型分组的索引。搜索不取得调用权限，仅在本轮下一帧提供已加载工具的参数格式。仅插件项目另行勾选后才有 `productContext.pluginEffects`。每次组帧从 Main 读取指令块与隐藏工具，Host 依据独立快照重编译提示并拒绝隐藏工具执行；不提供 argv 自签入口。`desktopWorkspace` 中的 `command` 与 `commandTempRoot` 仅传给独立 Host，不能从文件能力推断。命令要求 Windows 真实隔离平台和逐次 S1 许可；缺少证明拒绝运行。当前边界与回退见[授权决策](../../docs/adr/durable-turn-authorization.md)。

勾选独立的 `desktopWorkspace.command.background` 后，另提供 `start_project_command`。Host 持有一次性 S1 前台执行，每次挂接最多一项在运行、32 项未清理任务。工具只返回受理票据，后台结果不会注入模型；关闭即请求中止，重开只按原键查状态。完整输出不落盘，最多 16 KiB 尾部仅在原挂接供本机用户手动查看。

受信组合根可以在另行确认后为新项目族提供 `productContext`。它不来自命令行、模型或普通 RPC。Host 与 Worker 使用同一份私有材料核对产品指令，只在该范围内协商目标控制和内部启动，不从已有文本权限推导。缺少材料、版本不符或不匹配的旧库均拒绝。

按需本机项目另支持 `openai-completions`、`openai-completions-deepseek`。默认模型和同服务备选均可声明推理，档位与默认值逐模型绑定修订。`reasoningFor(key)` 按完整模型键查询；非推理候选沿用旧修订。工具轮只向原模型回放匹配的原生推理项，跨模型和压缩不传递私有签名。不支持把思考当正文的兼容模式。`additionalModels` 必须同协议、同 Provider 和同端点，复用同一凭据。

普通 Desktop 会话及按需本机项目可通过 `projectHeaders` 为主服务提供字面客户端元数据（`User-Agent`、`Referer`、`HTTP-Referer`、`Origin`、`Accept-Language`、`X-Title` 及受限 `X-` 扩展）。`projectRequestHeaders` 规范化名称、排序并拒绝重名、控制字符、动态命令、认证、代理或路由覆盖等。最多 32 项，名称最长 64 字符、值最长 1024 个可打印 ASCII 字符，键值合计不超过 8192 字符。控制端须把规范化快照的摘要纳入授权身份。原值只经独立 Host 私有输入提供，在选路后注入主服务请求；不放进模型目录、命令行或 Worker。不能与单轮预检的 `verificationHeaders` 混用，CLI 和 IM 不接受 `projectHeaders`。

`additionalService` 只用于单独批准的本机项目，可增加一个不同 Provider、同协议的非推理模型。按完整 `provider/id` 选路，地址摘要进入修订，端点和独立凭据仅进 Host 私有输入；副服务不继承主服务请求头，仍禁用网关、自定头和重定向。缺失凭据、拒绝或失败时绝不回退。包含推理模型或跨服务的范围不得启用独立后台子代理。普通 CLI、IM、自动化和 Batch 不因此获得新授权。

本机项目另选 `productContext.manualChildren` 时，父模型可通过 `subagent_master` 申请一次独立审阅（`reviewer`）、分析（`analyst`）或规划（`planner`）。按需加载插件或 MCP 时无需先搜索子代理；计划模式不提供该工具。每次只允许一项，不排队、不批量。原窗口逐项确认角色、模型、摘要、正文与输出上限，Host 只为当前连接签发 30 秒有效的一次许可。首次子请求仅含获批正文和固定指令，无父历史、工具、推理或重试。正确票据与请求内容不匹配时立即失效。

`append` 仅限当前支线上全部已成功且可见的同模型任务；独立展示和确认原问答及新问题。Host 复核每一条问答并按获批纯文本重建消息，不转发原签名和私有字段。前文最多 4 轮、24 KiB；拒绝或超限不派发。失败不覆盖上次成功。

项目身份仍沿用 `manual-review-v1` 绑定，原审阅指令不变。可核实的旧审阅终态可继续查看；新任务采用 `manual-team-v1` 策略，必须重新审批。恢复不重建票据、不重放请求，未决旧操作不能跨工具声明版本接管。控制端、Host 与 Worker 须配套升级；回退时保留能识别新任务的读取版本。

远端是另行选定的受管场景。只有显式绑定 `desktopRemote` 的桌面工作模式可将规范 `ssh://` 项目主键作为 `cwd`；`directory` 仍为真实本机目录。Host 和 Worker 不持有 SSH 口令或远端执行器。固定的 `list_remote_project({})` 经原页面操作和逐次审批访问桌面连接，不能叠加文件、MCP、插件或无人值守能力。私有启动输入 `pageProvision` 供内容摘要和远程清单共用，升级须成组替换，不改变旧会话修订。见[远端决策](../../docs/adr/durable-turn-authorization.md#共存版远程项目)。

仅受信 Desktop 组合根可以绑定工作模式指令和本次项目租约。`desktopText` 与 Batch 使用不同修订，指令通过 Worker 私有通道传送。普通本机项目用 `projectFamilies` 按需分配 ID，历史不占用活动槽；静态清单继续用于旧身份和专项授权。`additionalModels` 仅供明确确认的同服务文本模型，共用原鉴权和传输策略，持久修订绑定目录与预算。原单模型声明保持兼容。见[项目窗口决策](../../docs/adr/durable-turn-authorization.md#共存版项目窗口)。

本机按需项目支持同库一层分支，包含文件工具、单独批准的 Windows 命令、逐轮插件和逐轮 MCP。启用后台命令时，Worker 只能通过 `command.settled` 向原 Host 核实已受理操作是否结算，不能获取后台输出、停止或清除任务。每次挂接按独立逻辑会话 ID 重建 Host 操作端口；既有结果只供历史使用，编辑前须重新读取，每次执行重新确认。分支 ID 携带经核实的 `p2-`、`p2c-`、`p3-` 或 `p3c-` 根 ID 和独立随机后缀。项目上下文须明确签发 `productForks`，计划能力仍取决于原根版本。`storageFamily` 决定物理槽，`canFork(id)` 只表示原版本与根身份支持分叉，不代替当前授权或覆盖宿主停发策略。独立会话 ID 决定每次挂接；只有原项目租约、精确路径和库内登记同时匹配时才可重开。`.branch` 是逻辑路径，不创建第二个文件。普通 CLI、IM 和专项入口不获分支权限。

`desktopWorkspace` 允许项目相对文件读取和仅新建；`edit: true` 另行授权单次精确编辑。文件操作在 Host 内独立审批，读取回执、修改许可和原始字节均不从模型或历史推断。项目文件附件只提供相对引用。普通本机项目可在模式材料中提供 `imageCacheRoot`，仅用于将 `draft`、当前会话和已核验父支的缓存图片投影为 `local-image:` 文件名引用。不读取或上传图片字节，不为模型增加文件能力。普通项目和工作区可按单轮 Skill 合同另行确认静态材料。这些授权不能从 CLI、IM 或用户 RPC 指定。

普通项目和工作区可通过原会话端口手动压缩或生成临时摘要。手动压缩只处理 Pi 选定的历史范围，提交成功才更新会话；临时摘要只接收调用方提供的模型可见文本，不写入历史。两者复用工作模式、会话模型和 Host 授权，单次请求不带工具，不在模型错误或摘要不合格时自动重发。中止会传给 Host。不会向固定 MCP、远程、画布、Batch、IM 或直接 RPC 开放摘要能力。受信窗口确认 `autoCompaction` 后，本机按需项目每轮经 Host 读取桌面当轮预算；禁用时不触发额外摘要，未启用或预算缺失时不改用 Pi 默认模型。

可另行绑定一个经本机确认的 MCP 工具。`desktopMcp` 的服务 URL 仅进入 Host 私有输入，Worker 私有材料只含工具声明和目标摘要。Host 从原物理收据入口发起逐次审批，批准后用原 SDK 重查声明再执行。仅限无凭据的本机 Streamable HTTP、简单标量参数和短文本结果，不支持远程、stdio、任务转交或自动批准。

### Desktop 受管知识文本加工

[知识计划](src/durable/knowledge-plan.ts)仅供 Desktop 主进程按轮绑定。每批一个独立会话，计划和指令摘要进入修订，完整来源清单只发往 Host 的私有启动管道。只允许 `todo`、`kb_read_source`、`kb_list_available_tags`、`kb_write_page`；[独立 Host](src/durable/managed-knowledge.ts)执行，Worker 不读原文或写页。限本机 `.md` / `.txt`，每批至多 20 项，每轮至多 32 批，受原 64 KiB 启动信封、128 KiB 操作帧和 16 KiB 工具回执限制。没有新的命令行参数或用户 RPC，不能与普通文件、自动化或 Hook 组合。详见[授权与回退](../../docs/adr/durable-turn-authorization.md#本机知识文本加工)。

### Managed file tool disclosure

Only the trusted text runtime can set `progressiveTools: true`. It requires at least one preselected file capability, excludes Batch and single-dispatch profiles, and changes the session revision. Desktop additionally requires an interactive lease for every family and excludes automation. The default listing and existing session revisions do not change.

The model gets a fixed index and `tool_search`. Search makes matching schemas available from the next model request of this turn. A structured Skill can preload exact tool names from its body, never from the user's text, path or frontmatter. Guessed names cannot start file operations. The Host still checks the original file, arguments, receipt and approval. New turns start afresh; old requests retain their receipts, not permission to replay a search or resume an interrupted turn. See the [decision](../../docs/adr/durable-turn-authorization.md#按轮披露受管工具).

### Desktop 交互 Skill

The independently approved Node submit Hook also watches a private lifetime pipe. The executor installs the fixed watcher outside the approved program; it neither consumes the prompt nor changes the Skill declaration. A responsive Hook exits if the Host disappears. An unresolved operation is not marked successful or retried.

仅显式装配的本机交互会话可在普通文本请求中提供 `promptRef: { kind: "skill", name }`。Worker 在实际准入时经 Host 领取一份匹配的材料，按[原产品输入语义](../../docs/adr/durable-turn-authorization.md#交互-skill-的单轮材料)展开。工具返回后保持相同材料和原审批策略，下一轮重新选择。行内 `@skill:` 仍为普通文本。没有授权、名称不唯一、材料超限、需要排队或不能确认原版本时拒绝，不改用其他 Skill，不自动继续未决轮次。

默认拒绝带 Hook 的文档。Desktop 受信装配可为一个族单独指定 `submitHook`，其完整 Skill、当前运行时可执行文件和参数必须与独立预选的程序精确匹配。仅支持一个同步 `UserPromptSubmit`，直接使用当前 Node 的 `--permission -e` 参数，不能通过普通 CLI、RPC 输入或 Skill 自行授权。程序文本会作为子进程参数，必须是宿主审查的无秘密代码；不得把项目脚本、用户提示或凭据拼入程序。提示通过标准输入传递。权限开关不构成运行不可信程序的隔离保证。

Host 按原物理库首次开通标记存储操作状态，不保存输出。只在本次实际派发时按 Claude 事件合同交付上下文，30 秒超时，标准输出和错误输出合计上限 16 KiB。失败、阻断、停止、丢失收据或重放均不派发模型。已有未决操作需人工核实；不自动补跑。见[私有提交决策](../../docs/adr/durable-turn-authorization.md#显式授权的交互提交-hook)。

### 受管文件工具 Hook

仅供受信 Desktop 交互宿主。`toolHooks` 选择 `create_project_file` 或 `read_project_file`，并为 `PreToolUse`、`PostToolUse`、`PostToolUseFailure` 中至少一项预选同步 Node 程序。一个族绑定一个目标；不从项目或模型读取命令，禁止与批次、自动化及单次探针混用。程序不得包含秘密。审批发生在改参和重验后，不能改文件目标。拒绝或明确失败不变成成功，后置拦截不回滚文件。仅按原事件语义交付可公开的短反馈，不支持 `additionalContext`，含此字段的有效附加上下文会阻止结果交付。`continue:false` 结束当前轮次，已经派发且结果不明的外部操作不自动重试。见[工具调用与文件效果](../../docs/adr/durable-turn-authorization.md#工具调用与文件效果)。

### Desktop 协调账本

`ledger` 是私有监督入口，不是用户命令或 npm bin。两种角色经匿名管道接收一次绑定，Host 不提供模型、工具或物理操作；只有 Worker 获得专用账本目录。`durable-directory` 的 `ledger` 请求只接受单族、精确路径和 `team-coordination` 身份，关闭静止副本后交付文档。普通项目目录、授权、历史和默认路由不变。

### Desktop 专属 Batch 与目录线程

`textBinding(options, instructions, skill?)` 的产品材料只供受信宿主装配，不是 RPC 输入选项。纯指令保留原字节格式；带静态 Skill 时，指令与 `{ name, injection }` 一起经匿名 `workerInput` 发送，合计不超过 64 KiB UTF-8。完整材料摘要参与修订，系统指令单独核对。Worker 只展开精确引用，不按模型提供的名称加载文档，也不执行 Skill Hook。无文本继续仅向专属 Batch 开放，不表示失败后可自动重试。

`--entry durable-directory` 通过独立的 `@pi-square/runtime-pi-durable/offline` 与 `@pi-square/runtime-node/durable-ownership` 读取，不捆绑产品模型服务 SDK。私有 `history` 查询可带 `tail`（1–128）。私有 `window` 请求只接受 `id`、精确 `path` 和 `window`（首读 `{tail: true, limit}`、前页 `{offset, limit, revision}`）。仅查询已授权根及已登记分支，页长 1–128；窗口与预览在发出前按每行 JSON 的 UTF-8 字节数检查，单行超过 256 KiB、累计超过 3 MiB 或有延后行则拒绝。窗口返回 `entries`、`total`、`revision` 和空 `deferred`；翻页游标由上层目录按主体租约、附着代次和修订核验，不得用完整历史补页。线程退出后释放名额，宿主再次校验授权；这不是新 CLI 命令。私有 `list` 默认仍返回行数组且严格失败。只有显式请求 `reportUnavailable: true` 时返回 `{ rows, problems }`，按物理族报告占锁、损坏或容量问题，供 Durable 目录决定只读权限。按需项目由目录线程在同一静止副本上核对根身份后决定是否预览，不再预先扫描整份目录。旧目录线程会拒绝新请求；须配套部署。`pending` 只接受原绑定可认领的按需项目根或其已登记分支，返回本支未提交操作的数量及最多 8 个短编号，不查询 Host 或输出正文。

## 内部工作区 `@pi-square/cli-host`

CLI and process composition roots around `@pi-square/coding-agent`.

## What It Owns

- process entrypoint for the CLI app
- the `pi-square`, `pi-square-agent`, and `pi-square-agent-rpc` executable entrypoints
- host-profile selection for Print, RPC, and IM RPC execution
- dedicated JSONL RPC sidecar entrypoint
- Node RPC Client and child-process lifecycle
- argument handoff into `coding-agent`

## Runtime Entry

All Agent commands use the single production runtime. IM capabilities are enabled by the host profile rather than a runtime selector:

```text
pi-square-agent-rpc --mode rpc \
  --enable-host-bridge \
  --scenario im-claw \
  --session-dir <conversation-directory>
```

The dedicated RPC entry keeps stdout reserved for JSONL protocol frames; startup diagnostics use stderr. Historical
session files remain readable through the explicit pre-open import boundary, but they do not select a different runtime.

## What It Does Not Own

- agent behavior
- model/provider logic
- terminal UI primitives
- RPC wire semantics, validation, and command dispatch

## Who Depends On It

- shell users and packaging targets that want a dedicated CLI package
