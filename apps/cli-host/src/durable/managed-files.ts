import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { RuntimeToolExecutionError } from "@pi-square/runtime-core/kernel";
import { createNodeFileReadSession, writeManagedLocalFile } from "@pi-square/runtime-node/coding";
import {
	createDurableApprovalGate,
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	type OperationHostOptions,
	type OperationIdentity,
	operationDigest,
} from "@pi-square/runtime-node/durable";
import { isDeniedSandboxPath, isPathInsideRoot } from "@pi-square/runtime-node/sandbox";
import { isDurableFamilyReserved } from "@pi-square/runtime-pi-durable";
import { managedFileHooks } from "./managed-file-hooks.js";
import { managedRead } from "./managed-read.js";
import type { managedTurn } from "./managed-turn.js";
import {
	type FileHookGrant,
	projectContent,
	projectCreateTarget,
	projectReadTarget,
	type textScope,
} from "./text-binding.js";

import { backgroundCommands } from "./workspace-background.js";
import { bindWorkspaceCommand, type WorkspaceCommand } from "./workspace-command.js";
import { type PreparedEdit, workspaceEdits } from "./workspace-edits.js";
import {
	backgroundCommandTool,
	boundFileDigest,
	workspaceApproval,
	workspaceIdentity,
	workspaceTools,
} from "./workspace-tools.js";

type FileBinding = { files: readonly string[]; provision: boolean; sourceRoot?: string };

export async function managedWorkspace(
	binding: ReturnType<typeof textScope>,
	provision: boolean,
	command?: WorkspaceCommand,
	commandTempRoot?: string,
) {
	const { scope, directory, workspaceDigest, families } = binding;
	if (
		!binding.desktopText ||
		!workspaceDigest ||
		!families ||
		workspaceIdentity(scope.cwd) !== workspaceDigest ||
		isDeniedSandboxPath(scope.cwd) ||
		isPathInsideRoot(scope.cwd, directory)
	)
		throw new Error("Invalid project workspace");
	if (provision) {
		for (const id of families)
			if (await isDurableFamilyReserved(directory, id)) throw new Error("Cannot reprovision workspace receipts");
	}
	return managedFiles(binding, undefined, undefined, undefined, { provision, command, commandTempRoot });
}

// 在弹窗前固定最近的真实父目录；不沿链接读取或按替换后的同名目录发放新许可。
function workspaceTarget(cwd: string, directory: string, input: NonNullable<ReturnType<typeof workspaceApproval>>) {
	const path = join(cwd, input.path);
	if (!isPathInsideRoot(path, cwd) || isPathInsideRoot(path, directory) || isDeniedSandboxPath(path)) return;
	let parent = dirname(path);
	while (!lstatSync(parent, { throwIfNoEntry: false })) {
		if (parent === cwd) return;
		parent = dirname(parent);
	}
	const identity = boundFileDigest(parent, input.path);
	const leaf = lstatSync(path, { throwIfNoEntry: false });
	if (input.content !== undefined ? !!leaf : !leaf?.isFile() || leaf.nlink !== 1) return;
	return { ...input, verify: () => boundFileDigest(parent, input.path) === identity };
}
export function managedFiles(
	binding: ReturnType<typeof textScope>,
	read: FileBinding | undefined,
	create: { files: readonly string[]; provision: boolean } | undefined,
	toolHooks?: FileHookGrant,
	workspaceOptions?: { provision: boolean; command?: WorkspaceCommand; commandTempRoot?: string },
) {
	const { directory, scope, readTargets, createTargets } = binding;
	const workspace = binding.workspaceDigest;
	const { command, commandTempRoot } = workspaceOptions ?? {};
	if (
		!!workspace !== !!workspaceOptions ||
		(workspace && (read || create || toolHooks)) ||
		!!binding.workspaceCommand !== (command !== undefined) ||
		binding.workspaceBackground !== command?.background ||
		!!binding.workspaceCommand !== (commandTempRoot !== undefined)
	)
		throw new Error("Invalid workspace provision");
	const bindCommand =
		command && commandTempRoot !== undefined
			? bindWorkspaceCommand(scope.cwd, directory, command, commandTempRoot)
			: undefined;
	const tools = workspace
		? workspaceTools(workspace, binding.workspaceEdit, binding.workspaceCommand, binding.workspaceBackground)
		: undefined;
	const workspaceTargets = tools && new Set([...tools.values()].map((t) => t.target));
	const target = tools?.get(backgroundCommandTool)?.target;
	const background = target ? backgroundCommands(target) : undefined;
	const hooks = managedFileHooks(binding, toolHooks);
	const outputs = new Map(createTargets.map((target, index) => [target, create?.files[index]]));
	const currentRead = (file: string) => projectReadTarget(scope.cwd, directory, file, read?.sourceRoot);
	if (
		(read?.files.length ?? 0) !== readTargets.length ||
		read?.files.some((file, index) => currentRead(file) !== readTargets[index]) ||
		(create?.files.length ?? 0) !== createTargets.length ||
		create?.files.some((file, index) => projectCreateTarget(scope.cwd, file) !== createTargets[index]) ||
		(read && create && read.provision !== create.provision)
	)
		throw new Error("Invalid project file binding");
	if (!read && !create && !workspace) return;
	const digest = operationDigest({});
	const authorized = (key: OperationIdentity) =>
		workspaceTargets
			? (!background || (/^[a-f0-9]{64}$/.test(key.operationId) && /^[1-9][0-9]*$/.test(key.taskId))) &&
				workspaceTargets.has(key.target) &&
				workspaceIdentity(scope.cwd) === workspace
			: (readTargets.includes(key.target) && key.digest === digest) || outputs.has(key.target);
	const approvals = createDurableApprovalGate(
		(identity, item) =>
			item.revision === identity.revision &&
			authorized(item) &&
			(!workspace || !!workspaceApproval(scope.cwd, item)),
	);
	// 一组文件能力只开通一次。重开和换代不得根据收据库是否存在推断首次开通。
	createOperationHost({
		...scope,
		directory,
		provision: workspaceOptions?.provision ?? (read ?? create)?.provision,
		epoch: 1,
		currentEpoch: () => 1,
		authorize: () => false,
		async execute() {
			throw new Error("Provisioning only");
		},
	}).close();
	return {
		approvals: background
			? { ...approvals, interactions: { ...approvals.interactions, ...background.handlers } }
			: approvals,
		attach(
			epoch: number,
			control: DurablePeer,
			session: DurableProcessScope,
			turn?: ReturnType<typeof managedTurn>,
		): HostConnection {
			const grants = new WeakMap<OperationIdentity, (key: OperationIdentity) => Promise<boolean>>();
			const files = createNodeFileReadSession({ cwd: session.cwd, sessionId: session.family });
			const edits = binding.workspaceEdit && workspaceEdits(files, session);
			let commands: ReturnType<NonNullable<typeof bindCommand>> | undefined;
			const sourceFiles = read?.sourceRoot
				? createNodeFileReadSession({ cwd: read.sourceRoot, sessionId: session.family })
				: undefined;
			const readers = new Map(
				read?.files.map(
					(file, index) =>
						[
							readTargets[index],
							{ file, reader: managedRead(sourceFiles ?? files, session, file, read.sourceRoot) },
						] as const,
				),
			);
			const approved = new WeakMap<
				OperationIdentity,
				NonNullable<ReturnType<typeof workspaceTarget>> & {
					reader?: ReturnType<typeof managedRead>;
					commitEdit?: PreparedEdit;
				}
			>();
			const backgroundPermits = new WeakMap<OperationIdentity, string>();
			const physical: OperationHostOptions = {
				...session,
				directory,
				epoch,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				signal: control.signal,
				authorize: authorized,
				async approve(key, input, signal) {
					if (workspace) {
						const preview = JSON.stringify(input);
						const parsed = workspaceApproval(session.cwd, { ...key, preview });
						if (turn || !parsed) return false;
						if (parsed.command) {
							if (!commands || (parsed.background && !background)) return false;
							if (parsed.background) backgroundPermits.set(key, parsed.command.command);
							return commands.approve(
								key,
								parsed.command,
								signal,
								() => !control.signal.aborted && authorized(key),
								() => approvals.request(control, session, key, signal, preview),
							);
						}
						const target = workspaceTarget(session.cwd, directory, parsed);
						if (!target) return false;
						const commitEdit = target.edit && (await edits?.prepare(target.path, target.edit, signal));
						if (target.edit && !commitEdit) return false;
						const reader =
							target.content === undefined && !target.edit
								? (edits?.reader(target.path) ?? managedRead(files, session, target.path))
								: undefined;
						if (reader && !(await reader.prepare(key, signal))) return false;
						if (!(await approvals.request(control, session, key, signal, preview)) || !target.verify())
							return false;
						approved.set(key, { ...target, reader, commitEdit });
						return true;
					}
					const grant = turn?.capture();
					if (grant && !outputs.has(key.target)) return false;
					const source = readers.get(key.target);
					if (source) {
						if (currentRead(source.file) !== key.target || !(await source.reader.prepare(key, signal)))
							return false;
					} else {
						const file = outputs.get(key.target);
						if (
							!file ||
							!projectContent.safeParse(input).success ||
							projectCreateTarget(session.cwd, file) !== key.target
						)
							return false;
					}
					if (!grant) return approvals.request(control, session, key, signal);
					if (!(await grant(key))) return false;
					grants.set(key, grant);
					return true;
				},
				async execute(key, input, signal) {
					const target = approved.get(key);
					if (workspace && !target) {
						const execute = commands?.take(key);
						if (!execute) return { status: "failed" };
						const command = backgroundPermits.get(key);
						if (command) return tasks?.start(key, command, input, execute) ?? { status: "failed" };
						return execute(signal);
					}
					if (target?.edit)
						return target.commitEdit?.(signal, () => target.verify() && authorized(key)) ?? { status: "failed" };
					const reader = target?.reader ?? readers.get(key.target)?.reader;
					if (reader) return reader.execute(key, signal);
					const file = target?.path ?? outputs.get(key.target);
					if (!file) return { status: "failed" };
					const content = target?.content ?? projectContent.parse(input).content;
					const path = join(session.cwd, file);
					const retired = new Error("Project output binding retired");
					try {
						await writeManagedLocalFile({
							path,
							content,
							signal,
							createOnly: true,
							async authorize(actual) {
								try {
									const grant = grants.get(key);
									if (grant && !(await grant(key))) throw new Error("Automation grant retired");
									files.assertSubject(session.family);
									if (
										actual === path &&
										(target
											? target.verify() && authorized(key)
											: projectCreateTarget(session.cwd, file) === key.target)
									)
										return;
								} catch (cause) {
									// 仅此授权回调能证明尚未执行发布；工作区移走也视作授权失效。
									retired.cause = cause;
								}
								throw retired;
							},
						});
						return "created";
					} catch (error) {
						// 只有已知未发布的冲突可以明确失败。IO 失联或中止不能证明文件没有写入。
						if (
							error === retired ||
							(error instanceof RuntimeToolExecutionError && error.details.code === "file_revision_conflict")
						)
							return { status: "failed" };
						throw error;
					}
				},
			};
			let tasks: ReturnType<NonNullable<typeof background>["attach"]> | undefined;
			// 外层只负责工具结果。内部文件键由 Host 派生，Worker 无权直接查询或派发。
			const operations = createOperationHost({
				...physical,
				authorize: (key) => key.target !== hooks?.target && authorized(key),
			});
			let intercepted: typeof operations | undefined;
			try {
				commands = bindCommand?.(session);
				tasks = background?.attach(control, physical, operations.get);
				if (hooks)
					intercepted = createOperationHost({
						...session,
						directory,
						epoch,
						currentEpoch: physical.currentEpoch,
						signal: control.signal,
						authorize: (key) =>
							key.target === hooks.target &&
							/^\d+$/.test(key.taskId) &&
							/^[a-f0-9]{64}$/.test(key.operationId) &&
							authorized(key),
						execute: (key, input, signal) => hooks.execute(session, epoch, key, input, signal, physical),
					});
			} catch (error) {
				operations.close();
				commands?.close();
				sourceFiles?.dispose();
				files.dispose();
				throw error;
			}
			const endpoint = (key: OperationIdentity) =>
				intercepted && key.target === hooks?.target ? intercepted : operations;
			return {
				handlers: {
					"operation.start": ({ input, ...key }) => endpoint(key).start(key, input),
					"operation.get": (key, ctx) => endpoint(key).get(key, ctx.signal),
					"operation.cancel": (key) => endpoint(key).cancel(key),
					...(tasks && { "command.settled": tasks.settled }),
				},
				async close() {
					intercepted?.close();
					operations.close();
					await tasks?.close();
					commands?.close();
					edits?.close();
					sourceFiles?.dispose();
					files.dispose();
				},
			};
		},
	};
}
