# 模型调用失败：保留主错误码，分离诊断与重试决策

状态：采用

## 背景

网关返回 502 及 `upstream_protocol_error` 时，客户端无法判断网关内部是超时、格式异常还是其他故障。把所有这类错误都改判为超时会引导用户排查错误的环节。直接更换主错误码还会使已有的[模型路由回退策略](../../packages/ai/src/runtime/model-router.ts)不再匹配。

## 决策

- [AI 错误合同](../../packages/ai/src/protocol/errors.ts)保留主码。`origin` 表示报告失败的边界；`faultLocation` 表示可观察的网关、服务、网络或上游信号，不推断服务内部根因。请求诊断只在有证据时填入。首事件时间以校验通过的流事件为准，不以 SDK 开始或首个文本为准。
- HTTP 和无状态码的流内错误在 [Provider 边界](../../packages/ai/src/provider-kit/provider-error.ts)统一判定。单独的 `upstream_protocol_error` 不足以触发自动重试。显式禁止重放以及已有输出优先于瞬时故障判断；取消、计费等不因诊断字段变化而重试。
- [受管模型桥](../../packages/runtime-pi-durable/src/model.ts)区分原始取消与模型或凭据不可用。宿主不再装配旧会话重试装饰器；诊断和重试资格不是重发许可。
- [当前记录校验](../../packages/runtime-storage/src/conversation/record-schema.ts)只接受当前消息、诊断和文档命令合同；不读取、转换或恢复旧文件记录。
- Desktop 的[错误卡](../../apps/desktop/src/renderer/domains/conversation/components/blocks/ErrorBlock.tsx)优先依据结构化信号，旧数据才依赖文本。复制使用独立白名单，不复用本地详情原文、请求 ID、模型名、供应商名、地址或原始响应。

## 取舍

不为每个 HTTP 状态建立新主码，也不按错误文案猜测重试策略。传输未暴露时不显示；无请求 ID 时仍需供应商按时间关联日志。需要跨版本降级时应先确认会话读取能力。
