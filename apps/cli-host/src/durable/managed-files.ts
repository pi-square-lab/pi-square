import { join } from "node:path";
import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { createNodeFileReadSession, writeManagedLocalFile } from "@tengen/runtime-node/coding";
import {
	createDurableApprovalGate,
	createOperationHost,
	type DurablePeer,
	type DurableProcessScope,
	type HostConnection,
	type OperationHostOptions,
	type OperationIdentity,
	operationDigest,
} from "@tengen/runtime-node/durable";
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

type FileBinding = { files: readonly string[]; provision: boolean; sourceRoot?: string };
export function managedFiles(
	binding: ReturnType<typeof textScope>,
	read: FileBinding | undefined,
	create: { files: readonly string[]; provision: boolean } | undefined,
	toolHooks?: FileHookGrant,
) {
	const { directory, scope, readTargets, createTargets } = binding;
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
	if (!read && !create) return;
	const digest = operationDigest({});
	const authorized = (key: OperationIdentity) =>
		(readTargets.includes(key.target) && key.digest === digest) || outputs.has(key.target);
	const approvals = createDurableApprovalGate(
		(identity, item) => item.revision === identity.revision && authorized(item),
	);
	// 一组文件能力只开通一次。重开和换代不得根据收据库是否存在推断首次开通。
	createOperationHost({
		...scope,
		directory,
		provision: (read ?? create)?.provision,
		epoch: 1,
		currentEpoch: () => 1,
		authorize: () => false,
		async execute() {
			throw new Error("Provisioning only");
		},
	}).close();
	return {
		approvals,
		attach(
			epoch: number,
			control: DurablePeer,
			session: DurableProcessScope,
			turn?: ReturnType<typeof managedTurn>,
		): HostConnection {
			const grants = new WeakMap<OperationIdentity, (key: OperationIdentity) => Promise<boolean>>();
			const files = createNodeFileReadSession({ cwd: session.cwd, sessionId: session.family });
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
			const physical: OperationHostOptions = {
				...session,
				directory,
				epoch,
				currentEpoch: () => (control.signal.aborted ? -1 : epoch),
				signal: control.signal,
				authorize: authorized,
				async approve(key, input, signal) {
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
					const source = readers.get(key.target);
					if (source) return source.reader.execute(key, signal);
					const file = outputs.get(key.target);
					if (!file) return { status: "failed" };
					const { content } = projectContent.parse(input);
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
									if (actual === path && projectCreateTarget(session.cwd, file) === key.target) return;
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
			// 外层只负责工具结果。内部文件键由 Host 派生，Worker 无权直接查询或派发。
			const operations = createOperationHost({
				...physical,
				authorize: (key) => key.target !== hooks?.target && authorized(key),
			});
			let intercepted: typeof operations | undefined;
			try {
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
				},
				close() {
					intercepted?.close();
					operations.close();
					sourceFiles?.dispose();
					files.dispose();
				},
			};
		},
	};
}
