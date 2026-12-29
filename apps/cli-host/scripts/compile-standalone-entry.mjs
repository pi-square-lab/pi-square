import { createRequire } from "node:module";

const agentRoot = new URL("../../../packages/coding-agent/", import.meta.url);
const agentRequire = createRequire(new URL("package.json", agentRoot));
export const photonModule = agentRequire.resolve("@silvia-odwyer/photon-node");
export const photonWasm = agentRequire.resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm");

/** 入口在 cli-host 的临时子目录中生成；同一份代码用于 npm、Desktop 和进程合同测试。 */
export function createStandaloneEntry(entry, { runtime = "node" } = {}) {
	if (runtime !== "node") throw new Error(`Unsupported standalone runtime: ${runtime}`);
	// 独立 Node 入口不走用户命令分发、Photon 引导或 Desktop Main 的 SQLite 替身。
	if (entry === "text-host" || entry === "text-worker") {
		const role = entry === "text-host" ? "host" : "worker";
		return `import { runText } from "../src/durable/managed-${role}.ts";\nawait runText();\n`;
	}
	if (["durable-probe", "durable-host", "durable-worker", "ledger", "durable-directory", "managed-host", "managed-worker"].includes(entry)) {
		return `import { run } from "../src/durable/${entry}.ts";\nawait run(import.meta.url);\n`;
	}
	if (!["cli", "agent", "rpc"].includes(entry)) throw new Error(`Unsupported standalone entry: ${entry}`);
	const bootstrap = [
		"#!/usr/bin/env node",
		'import { fileURLToPath } from "node:url";',
		'import { installPhotonModuleLoader, installPhotonWasmPath } from "@pi-square/runtime-node/coding";',
		'const photonWasmAsset = "./photon_rs_bg.wasm";',
		"installPhotonWasmPath(fileURLToPath(new URL(photonWasmAsset, import.meta.url)));",
		`installPhotonModuleLoader(() => import(${JSON.stringify(photonModule.replaceAll("\\", "/"))}));`,
	];
	// RPC 独立入口负责在宿主初始化前安装 stdout 守卫，不能转入普通 CLI 参数解析。
	if (entry === "rpc") return [...bootstrap, 'await import("../src/agent-rpc-cli.ts");', ""].join("\n");
	return [
		...bootstrap,
		entry === "agent"
			? 'import { runAgentCli } from "../src/run-agent-cli.ts";'
			: 'import { runCli } from "../src/run-cli.ts";',
		entry === "agent"
			? "await runAgentCli(process.argv.slice(2));"
			: "await runCli(process.argv.slice(2));",
		"",
	].join("\n");
}
