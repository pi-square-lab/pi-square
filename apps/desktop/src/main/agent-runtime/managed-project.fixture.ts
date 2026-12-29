import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { entries, provider, type ToolCall } from "./managed-model.fixture.js";
import { createManagedDesktopProject } from "./managed-project.js";

export async function managedProjectFixture() {
	const tools = new Map<number, ToolCall>();
	const replies = new Map<number, string>();
	const { calls, model, held, failures, disconnected } = await provider(tools, replies);
	const root = await mkdtemp(join(import.meta.dirname, ".managed-"));
	const cwd = join(root, "workspace");
	await mkdir(cwd);
	const directory = join(root, "sessions");
	const runtimes: DesktopRuntimeHost[] = [];
	onTestFinished(async () => {
		for (const runtime of runtimes) await runtime.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	});
	await mkdir(directory);
	await writeFile(join(cwd, "notes.txt"), "private-content");
	const a = new AbortController(),
		b = new AbortController();
	let revokeDuringMerge = false;
	function project(subject = "user", provision = false, output?: string) {
		return createManagedDesktopProject({
			executionMode: "sandbox",
			entries,
			directory,
			scope: { cwd, family: "family", agentId: "coding-agent", subject, revision: "v1" },
			model,
			leases: new Map([
				["family", a.signal],
				["shared-1", b.signal],
			]),
			resolveCredential: async () => "isolated",
			useProxy: false,
			projectRead: { file: "notes.txt", provision },
			projectCreate: output ? { file: output, provision } : undefined,
			createApproval: { title: "新建产物", message: "允许新建指定文本文件？" },
			readApproval: { title: "读取文件", message: "允许读取已绑定的项目文件？" },
		});
	}
	function host(durable: ReturnType<typeof project>) {
		const runtime = new DesktopRuntimeHost({
			durable: {
				...durable,
				async listDurable(root, options) {
					const rows = await durable.listDurable(root, options);
					if (revokeDuringMerge) a.abort();
					return rows;
				},
			},
			sessionBackend: {
				async createAssembly() {
					throw new Error("Unexpected Kernel");
				},
			},
			decoratePromptRequest: async (_, r) => r,
		});
		runtimes.push(runtime);
		return runtime;
	}
	const config = { cwd, sessionDir: directory, executionMode: "sandbox" as const };
	return {
		cwd,
		directory,
		config,
		open: (...args: Parameters<typeof project>) => host(project(...args)),
		project,
		host,
		revoke: () => a.abort(),
		model,
		held,
		failures,
		disconnected,
		calls,
		tools,
		replies,
		revokeDuringMerge: () => {
			revokeDuringMerge = true;
		},
	};
}
