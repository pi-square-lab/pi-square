// 只给隔离验证实例的主窗口启用；不能通过 Renderer 路由或页面脚本开启。
export const CANARY_KNOWLEDGE_ARGUMENT = "--tengen-canary-knowledge=";

export function canaryKnowledgeArguments(isPackaged: boolean, env: NodeJS.ProcessEnv): string[] | undefined {
	const origin = env.TENGEN_DESKTOP_DEV_URL;
	if (
		isPackaged ||
		env.TENGEN_UI_VERIFICATION !== "1" ||
		env.TENGEN_DESKTOP_RUNTIME_CANARY !== "1" ||
		!origin ||
		!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
	)
		return undefined;
	return [CANARY_KNOWLEDGE_ARGUMENT + origin];
}
