import type { RuntimeHostOptions } from "@pi-square/runtime-core";
import { SessionAdmissionError, type SessionAdmissionResult } from "../../shared/session-admission.js";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { type BindManagedSession, bindDesktopDurableProject, type DesktopDurableProject } from "./durable-project.js";

type Binding = ReturnType<typeof bindDesktopDurableProject>;
interface Entry {
	directory: string;
	binding: Binding;
	backend: ReturnType<Binding["options"]["createSessionBackend"]>;
	verify: () => void;
	modelKey: string;
	residents: Set<string>;
}

const ready = { status: "ready", executionMode: "sandbox" } as const;

/** 只负责普通启动；专项构建仍然在启动时独占一个不可替换的授权。 */
export class InteractiveProjects {
	private readonly entries = new Map<string, Entry>();
	private readonly pending = new Map<string, { modelKey?: string; result: Promise<SessionAdmissionResult> }>();
	private closed = false;

	constructor(
		private readonly base: RuntimeHostOptions,
		private readonly attach: (project: DesktopDurableProject) => void,
		private readonly observe?: BindManagedSession,
	) {}

	byCwd(cwd?: string) {
		const entry = cwd && this.entries.get(cwd);
		if (!entry || this.closed) throw new Error(mainT("runtime.managedProjectUnavailable"));
		entry.verify();
		return entry;
	}

	byPath(path: string) {
		for (const entry of this.entries.values()) {
			if (entry.binding.contains(path)) return entry.binding;
		}
		return undefined;
	}

	byId(id: string) {
		for (const entry of this.entries.values()) {
			if (entry.residents.has(id) || entry.binding.scopeFor(id)) return entry.binding;
		}
		return undefined;
	}

	forget(id: string) {
		for (const entry of this.entries.values()) entry.residents.delete(id);
	}

	listForSearch(cwd: string) {
		return this.entries.get(cwd)?.binding.listForSearch(cwd);
	}

	hasActive() {
		return [...this.entries.values()].some(({ residents }) => residents.size > 0);
	}

	protectedRoots() {
		return [...this.entries.values()].flatMap(({ binding }) => binding.protectedRoots());
	}

	prepare(
		cwd: string,
		choose: () => Promise<DesktopDurableProject | undefined>,
		release: (id: string) => Promise<void>,
		modelKey?: string,
	): Promise<SessionAdmissionResult> {
		const pending = this.pending.get(cwd);
		if (pending)
			return pending.modelKey === modelKey ? pending.result : Promise.resolve({ status: "blocked", reason: "busy" });
		const result = this.authorize(cwd, choose, release, modelKey)
			.catch((error: unknown): SessionAdmissionResult => {
				const reason = error instanceof SessionAdmissionError ? error.reason : "initialization-failed";
				getAppLogger("agent-runtime").warn("Interactive authorization refused", { reason });
				return { status: "blocked", reason };
			})
			.finally(() => this.pending.delete(cwd));
		this.pending.set(cwd, { modelKey, result });
		return result;
	}

	private async authorize(
		cwd: string,
		choose: () => Promise<DesktopDurableProject | undefined>,
		release: (id: string) => Promise<void>,
		modelKey?: string,
	): Promise<SessionAdmissionResult> {
		if (this.closed) return { status: "cancelled" };
		const previous = this.entries.get(cwd);
		const retire = async (entry: Entry) => {
			if (entry.binding.isOpening()) throw new SessionAdmissionError("busy");
			for (const id of entry.residents) await release(id);
			await entry.backend.dispose();
			this.entries.delete(cwd);
		};
		if (previous) {
			try {
				previous.verify();
				if (!modelKey || previous.modelKey === modelKey) return ready;
			} catch {
				// 已失效的授权必须立即交锁。仅主动换模型时，保留旧授权直到用户确认。
				await retire(previous);
			}
			if (previous.binding.isOpening()) return { status: "blocked", reason: "busy" };
		}
		if (this.closed) return { status: "cancelled" };
		const project = await choose();
		if (!project) return { status: "cancelled" };
		const text = project.desktopText;
		if (project.cwd !== cwd || !text || project.batch || project.automation || project.knowledgeRecords)
			throw new SessionAdmissionError("invalid-project");
		const binding = bindDesktopDurableProject(project, this.base, this.observe);
		const backend = binding.options.createSessionBackend();
		try {
			if (this.closed) return { status: "cancelled" };
			if (modelKey && text.modelKey !== modelKey) throw new SessionAdmissionError("model-mismatch");
			for (const other of this.entries.values()) {
				if (other === previous) continue;
				if (other.binding.contains(project.directory) || binding.contains(other.directory))
					throw new SessionAdmissionError("invalid-project");
			}
			try {
				text.verify();
			} catch (cause) {
				throw new SessionAdmissionError("authorization-revoked", { cause });
			}
			if (previous && this.entries.get(cwd) === previous) {
				await retire(previous);
				if (this.closed) return { status: "cancelled" };
				text.verify();
			}
			this.attach(project);
			this.entries.set(cwd, {
				directory: project.directory,
				binding,
				backend,
				verify: () => text.verify(),
				modelKey: text.modelKey,
				residents: new Set(),
			});
			return ready;
		} finally {
			if (this.entries.get(cwd)?.backend !== backend) await backend.dispose();
		}
	}

	options(): RuntimeHostOptions {
		const unavailable = async (): Promise<never> => {
			throw new Error(mainT("runtime.managedProjectUnavailable"));
		};
		return {
			...this.base,
			sessionBackend: undefined,
			createSessionBackend: () => ({
				createAssembly: (request) => this.byCwd(request.cwd).backend.createAssembly(request),
				dispose: async () => {
					this.closed = true;
					await Promise.allSettled([...this.pending.values()].map(({ result }) => result));
					const results = await Promise.allSettled(
						[...this.entries.values()].map(({ backend }) => backend.dispose()),
					);
					this.entries.clear();
					const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
					if (errors.length) throw new AggregateError(errors, "Interactive project shutdown failed");
				},
			}),
			resolveSessionPath: (input) =>
				this.byPath(input.sessionPath)?.options.resolveSessionPath(input) ?? unavailable(),
			sessionCatalog: {
				ownsSession: async (path) => this.byPath(path)?.options.sessionCatalog.ownsSession(path) ?? false,
				listProjects: async () =>
					(
						await Promise.all(
							[...this.entries.values()].map(({ binding }) => binding.options.sessionCatalog.listProjects()),
						)
					).flat(),
				listSessions: async (cwd, dir) =>
					this.entries.get(cwd)?.binding.options.sessionCatalog.listSessions(cwd, dir) ?? [],
				renameSession: unavailable,
				deleteSessionArtifacts: unavailable,
			},
			sessionAccessResolver: {
				resolve: async (path) => this.byPath(path)?.options.sessionAccessResolver.resolve(path),
			},
		};
	}
}
