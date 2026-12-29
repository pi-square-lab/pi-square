# @pi-square/runtime-desktop

运行要求：Node.js 24 或更高版本。

pi-square Agent 的 Desktop 平台 Runtime。该包拥有 Desktop 进程级组合、生命周期和平台适配，位于宿主无关 Runtime 协议与 `desktop` 之间。

依赖方向：

```text
desktop -> runtime-desktop -> coding-agent + runtime-node
                              `-> runtime-core + runtime protocols
```

`runtime-desktop` 不得反向依赖 `desktop`。窗口、页面和应用级 UI 留在应用包；Runtime 所需的配置、凭证、交互和 Plugin 服务通过公开合同注入。

Desktop 组合通过 `createDesktopRuntimeHostPlatformServices` 提供 Node 路径与沙箱授权服务。队列由 Pi Inbox 独占；`runtime-core` 不感知 Electron、Node 文件系统或 OS 路径规则。
`coding-agent` 是 Node 产品组合，`runtime-desktop` 负责把它与 Desktop 生命周期及平台服务连接起来。

`createDesktopCodingAgentToolEnvironment()` 是 Desktop 的 ToolEnvironment 组合根：它把 Coding Agent 的路径拒绝
策略与 `runtime-node` 的路径、Shell、进程和工具实现连接起来。`coding-agent` 的低层 Composition 只消费工厂 Port，
不选择该默认实现。

`createDesktopCodingAgentSessionExecutionEnvironment()` 为每个 Session 创建独占的命令、后台任务与 sandbox
环境；它通过 `runtime-node` 的统一工厂提供具体 sandbox Tool 与 Host Services，Coding Agent 只叠加产品权限策略。
Session 关闭时由 Coding Agent 生命周期通过该 Port 释放，但具体 Node 资源所有权和构造仍位于平台层。

Desktop 只使用已授权的 Durable 项目。缺失模型或工作区授权时不能派发；旧目录、混合导入后端和对照池均不装配。

重开创建新的连接租约；观测订阅绑定原会话与修订，撤权时停止。工具用量按已提交事件统计，不保留工具正文、提示或凭据。

只读目录由受管项目按当前主体和连接代次授权。重开与分叉不解析或导入 JSONL。
