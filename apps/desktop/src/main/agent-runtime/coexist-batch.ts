import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	boundFileDigest,
	type CliTextOptions,
	projectInputs,
	projectOutputs,
} from "@pi-square/cli-host/durable/text-binding";
import { type DurableCatalogRow, operationDigest } from "@pi-square/runtime-node/durable";
import { type BrowserWindow, dialog } from "electron";
import { type BatchRuntime, batchSessionBinding } from "../batch-tasks/batch-task-executor.js";
import { type BatchProject, type BatchTask, getProject } from "../batch-tasks/batch-task-storage.js";
import { readConfigSync } from "../config/desktop-config-store.js";
import { inspectSessionPath, isSessionStorageEntry } from "../conversations/session-directory-protection.js";
import { mainT } from "../i18n/index.js";
import { DesktopRuntimeHost } from "./desktop-runtime-host.js";
import { managedDirectoryReader } from "./managed-directory-reader.js";
import { createManagedDesktopProject } from "./managed-project.js";

type Authority = Pick<CliTextOptions, "model" | "entries" | "resolveCredential" | "proxy" | "useProxy"> & {
	subject: string;
	signal: AbortSignal;
	verify(): void;
};
function refused(): never {
	throw new Error(mainT("runtime.batchUnavailable"));
}
function identity({ id, name, cwd, sourcePath, createdAt }: Readonly<BatchTask>) {
	return { id, name, cwd, sourcePath, createdAt };
}
function plan({ tasks, ...config }: Readonly<BatchProject>) {
	return { ...config, tasks: tasks.map(identity) };
}
function outside(root: string, path: string) {
	const part = relative(root, path);
	return isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`);
}

/** 只在隔离版由用户选中的原批量项目启用。任务状态仅用于定位，不恢复执行权限。 */
export async function chooseCoexistBatch(window: BrowserWindow, root: string, authority: Authority) {
	const { entries, model, signal, resolveCredential, proxy, useProxy } = authority;
	const check = () => {
		signal.throwIfAborted();
		authority.verify();
		if (window.isDestroyed() || !readConfigSync().projects.some((p) => p.path === root)) refused();
	};
	check();
	if (typeof (await inspectSessionPath(root, "directory")) === "string") refused();
	const initial = await getProject(root);
	const parent = join(root, ".pi-square", "sessions");
	if (
		!initial ||
		initial.executionMode !== "sandbox" ||
		initial.skill ||
		initial.notifyEnabled ||
		(initial.modelKey !== undefined && initial.modelKey !== `${model.provider}/${model.id}`) ||
		!Number.isInteger(initial.concurrency) ||
		initial.concurrency < 1 ||
		initial.concurrency > 4 ||
		typeof initial.prompt !== "string" ||
		!initial.prompt.trim() ||
		initial.prompt.length > 2048 ||
		!initial.tasks.length ||
		initial.tasks.length > 32 ||
		typeof (await inspectSessionPath(parent, "directory")) === "string" ||
		(await realpath(parent)) !== parent
	)
		refused();
	const snapshot = plan(initial);
	const outputs = initial.artifactPatterns === undefined ? [] : projectOutputs.parse(initial.artifactPatterns);
	const sources = new Map<string, string[]>();
	const workspaces = new Set<string>();
	for (const task of initial.tasks) {
		const { id, cwd, sourcePath } = task;
		if (
			!/^batch-task-[a-zA-Z0-9-]+$/.test(id) ||
			id.length > 128 ||
			sources.has(id) ||
			workspaces.has(cwd.toLowerCase()) ||
			dirname(cwd) !== root ||
			basename(cwd) !== task.name ||
			task.name.startsWith(".") ||
			typeof (await inspectSessionPath(cwd, "directory")) === "string" ||
			(await realpath(cwd)) !== cwd ||
			!isAbsolute(sourcePath) ||
			sourcePath.startsWith("\\\\") ||
			!outside(root, sourcePath) ||
			!outside(sourcePath, root) ||
			typeof (await inspectSessionPath(sourcePath, "directory")) === "string" ||
			(await realpath(sourcePath)) !== sourcePath ||
			(task.sessionPath && dirname(dirname(task.sessionPath)) !== join(parent, id))
		)
			refused();
		const files = (await readdir(sourcePath, { withFileTypes: true }))
			.filter(
				(f) =>
					f.isFile() && !f.name.startsWith(".") && !isSessionStorageEntry(f.name) && /\.(md|txt)$/i.test(f.name),
			)
			.map((f) => f.name)
			.sort();
		sources.set(id, files.length ? projectInputs.parse(files) : []);
		workspaces.add(cwd.toLowerCase());
	}
	const scope = initial.tasks.map((t) => `${t.name}: ${t.sourcePath} [${sources.get(t.id)!.join(", ")}]`).join("\n");
	const consent = await dialog.showMessageBox(window, {
		type: "question",
		message: mainT("runtime.batchConfirm"),
		detail: mainT("runtime.batchScope", {
			root,
			model: `${model.provider}/${model.id}`,
			endpoint: model.baseUrl,
			prompt: JSON.stringify(initial.prompt),
			sources: scope,
			outputs: outputs.join(", "),
			concurrency: initial.concurrency,
		}),
		buttons: [mainT("runtime.batchEnable"), mainT("runtime.cancelManagedProject")],
		defaultId: 1,
		cancelId: 1,
	});
	if (consent.response !== 0 || window.isDestroyed()) return;
	check();
	const reader = managedDirectoryReader(entries, signal);
	const tasks = new Map(initial.tasks.map((task) => [task.id, task]));
	function build(task: BatchTask, provision: boolean) {
		const files = sources.get(task.id)!;
		const directory = join(parent, task.id);
		return createManagedDesktopProject({
			entries,
			model,
			resolveCredential,
			proxy,
			useProxy,
			directory,
			executionMode: "sandbox",
			scope: {
				cwd: task.cwd,
				family: task.id,
				agentId: "coding-agent",
				subject: operationDigest([
					"coexist-batch-v1",
					authority.subject,
					root,
					task.id,
					boundFileDigest(task.cwd, "batch"),
				]),
				revision: operationDigest([snapshot.prompt, task.createdAt]),
			},
			leases: new Map([[task.id, signal]]),
			batch: { ...batchSessionBinding(task), source: files.length ? { files, provision } : undefined },
			projectCreate: outputs.length ? { files: outputs, provision } : undefined,
			readApproval: {
				title: mainT("runtime.batchRead"),
				message: mainT("runtime.batchReadDetail", { task: task.name }),
			},
			createApproval: {
				title: mainT("runtime.batchWrite"),
				message: mainT("runtime.batchWriteDetail", { task: task.name }),
			},
		});
	}
	// 保存已确认的原目录对象、清单顺序和指令修订。重开或排队期间替换目录不能改绑。
	const revisions = new Map(initial.tasks.map((t) => [t.id, build(t, false).resolveScope(t.id)!.revision]));
	function route(task: Readonly<BatchTask>, project: Readonly<BatchProject>): BatchRuntime {
		check();
		const original = tasks.get(task.id);
		if (
			!original ||
			!isDeepStrictEqual(snapshot, plan(project)) ||
			!isDeepStrictEqual(identity(task), identity(original))
		)
			refused();
		return {
			preserveOnStop: true,
			disableNotifications: true,
			async createDedicated() {
				const current = await getProject(root);
				if (!current || !isDeepStrictEqual(snapshot, plan(current))) refused();
				check();
				const durable = build(original, !task.sessionPath && !task.sessionId);
				if (durable.resolveScope(task.id)?.revision !== revisions.get(task.id)) refused();
				return new DesktopRuntimeHost({
					durable,
					sessionBackend: {
						async createAssembly() {
							return refused();
						},
					},
					async decoratePromptRequest(_, request) {
						check();
						return request;
					},
				});
			},
		};
	}
	function owns(path: string) {
		return (
			dirname(dirname(dirname(path))) === parent &&
			/^batch-task-[a-zA-Z0-9-]+$/.test(basename(dirname(dirname(path)))) &&
			/^[a-f0-9]{64}\.pi$/.test(basename(dirname(path))) &&
			basename(path) === "session.sqlite"
		);
	}
	async function currentProject() {
		check();
		const current = await getProject(root);
		check();
		if (!current || !isDeepStrictEqual(snapshot, plan(current))) refused();
		return current;
	}
	async function source(path: string) {
		check();
		if (!owns(path)) refused();
		const directory = dirname(dirname(path));
		const id = basename(directory);
		const original = tasks.get(id);
		const current = await currentProject();
		const task = current.tasks.find((t) => t.id === id);
		if (
			!original ||
			!task ||
			task.status === "running" ||
			task.sessionId !== id ||
			task.sessionPath !== path ||
			!isDeepStrictEqual(identity(task), identity(original)) ||
			(await realpath(directory)) !== directory
		)
			refused();
		return () => {
			check();
			return {
				directory,
				families: [id],
				binding: { cwd: original.cwd, agentId: "coding-agent", revision: revisions.get(id)! },
			};
		};
	}
	async function lookup(path: string) {
		const bound = await source(path);
		const rows = await reader.read<DurableCatalogRow[]>(
			{ kind: "list", activeFamilyPaths: [], ownershipOnly: true },
			bound,
		);
		check();
		return rows.find(
			(row) =>
				row.bound === true &&
				row.id === row.familyId &&
				row.id === bound().families[0] &&
				row.agentId === "coding-agent" &&
				row.path === path &&
				row.familyPath === path &&
				row.cwd === bound().binding.cwd,
		);
	}
	const readPage = reader.recordPages(source);
	async function list(): Promise<readonly DurableCatalogRow[]> {
		const project = await currentProject();
		const rows: DurableCatalogRow[] = [];
		// 不枚举任务目录。仅使用原计划登记的路径，串行查验，避免竞争读取槽。
		for (const task of project.tasks) {
			if (!task.sessionPath || task.status === "running") continue;
			const row = await lookup(task.sessionPath);
			if (row && row.id === task.id) rows.push({ ...row, name: task.name });
		}
		const latest = await currentProject();
		return rows.filter((row) =>
			latest.tasks.some((task) => task.id === row.id && task.sessionPath === row.path && task.sessionId === row.id),
		);
	}
	return { root, list, route, owns, lookup, readPage, signal, drain: reader.drain };
}
export type CoexistBatch = NonNullable<Awaited<ReturnType<typeof chooseCoexistBatch>>>;
