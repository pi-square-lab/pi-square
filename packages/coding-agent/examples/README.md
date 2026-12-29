# Examples

示例代码：稳定 SDK 与 Extension。

## Directories

### [sdk/](sdk/)

示例只导出函数，不在导入时运行。由受信宿主提供完整绑定后再调用，覆盖发送与重提、工具事件观察、目录查询和冷重开。不能直接运行脚本来取得默认模型、用户凭据或执行权限。

详见 [sdk/README.md](sdk/README.md) 与 [docs/sdk.md](../docs/sdk.md)。

### [extensions/](extensions/)

Extension 示例（钩子、自定义工具、命令、Git 集成、自定义 provider 等）。

详见 [extensions/README.md](extensions/README.md) 与 [docs/extensions.md](../docs/extensions.md)。

### [runtime-agents/](runtime-agents/)

基于多主 Agent 底座组合 MCP、Skill、Tool 与 Session Extension 的进阶开发示例。覆盖 Turn generation、
Agent/Session 隔离、Host Port、资源所有权与功能测试，不需要真实 Provider。

详见 [runtime-agents/README.md](runtime-agents/README.md)。

## Documentation

- [文档索引](../docs/README.md)
- [SDK](../docs/sdk.md)
- [Extensions](../docs/extensions.md)
- [Skills](../docs/skills.md)
- [RPC](../docs/rpc.md)
