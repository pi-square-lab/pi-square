// 只给隔离验证实例的主窗口启用；不能通过 Renderer 路由或页面脚本开启。
export const CANARY_KNOWLEDGE_ARGUMENT = "--pi-square-canary-knowledge=";

export function canaryKnowledgeArguments(isPackaged: boolean, env: NodeJS.ProcessEnv): string[] | undefined {
	const origin = env.PI_SQUARE_DESKTOP_DEV_URL;
	if (
		isPackaged ||
		env.PI_SQUARE_UI_VERIFICATION !== "1" ||
		env.PI_SQUARE_DESKTOP_RUNTIME_CANARY !== "1" ||
		!origin ||
		!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
	)
		return undefined;
	return [CANARY_KNOWLEDGE_ARGUMENT + origin];
}
