export interface PluginDevProject {
	id: string;
	projectDir: string;
}

/** 不读取环境变量指定的源码根；开发版也只加载本次 staging 的包。 */
export async function startConfiguredPluginDevWatches(
	_desktopAppDir: string,
	_environment?: NodeJS.ProcessEnv,
): Promise<{
	ready: PluginDevProject[];
	failures: { project: PluginDevProject; error: Error }[];
}> {
	return { ready: [], failures: [] };
}
