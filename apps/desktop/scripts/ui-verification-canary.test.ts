import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { areKnowledgeRawsUnlocked, canaryElectronLaunch, checkCanaryHandoff, desktopVerificationEnvironment, verifyCanaryElectronExit, assertCanaryOwner } from "./ui-verification-canary.ts";
import { createProfileEnvironment, resolveProfileLayout } from "./ui-verification-profile.ts";

function fixture() {
	const runtimeRoot = mkdtempSync(join(import.meta.dirname, ".launch-"));
	onTestFinished(() => rmSync(runtimeRoot, { recursive: true, force: true }));
	const workspaceId = "00112233";
	const layout = resolveProfileLayout({ runtimeRoot, workspaceId, profile: "fresh" });
	const home = join(layout.runtimeDir, "runtime-canary", `1234-${process.pid}`, "home");
	mkdirSync(home, { recursive: true });
	const env = { ...createProfileEnvironment(layout, {}), PI_SQUARE_HOME: home, PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS: "1" };
	const state = () => JSON.parse(readFileSync(layout.statePath!, "utf8"));
	function prepare(desktopGeneration: number) {
		writeFileSync(layout.statePath!, JSON.stringify({
			workspaceId, profile: "fresh", desktopPid: null, desktopGeneration, hostPid: process.pid,
			runtimeCanary: { piSquareHome: home }, cdpPort: 3150,
		}));
		return desktopVerificationEnvironment(env, "fresh", desktopGeneration);
	}
	const launch = (environment: NodeJS.ProcessEnv) => canaryElectronLaunch(environment, runtimeRoot, workspaceId);
	return { env, home, state, prepare, launch };
}

it("每次退出都必须能重新以读写模式打开原文；缺失、空目录、只读均不作交还证明", () => {
	const { home } = fixture();
	const root = join(home, "knowledges");
	const source = join(root, "raws", "runtime-canary", "source.md");
	expect(areKnowledgeRawsUnlocked(root)).toBe(false);
	mkdirSync(join(root, "raws", "runtime-canary"), { recursive: true });
	expect(areKnowledgeRawsUnlocked(root)).toBe(false);
	writeFileSync(source, "unchanged");
	expect(areKnowledgeRawsUnlocked(root)).toBe(true);
	chmodSync(source, 0o444);
	try {
		expect(areKnowledgeRawsUnlocked(root)).toBe(false);
	} finally {
		chmodSync(source, 0o644);
	}
	expect(readFileSync(source, "utf8")).toBe("unchanged");
});

it("验收只接受直接派生的 Fresh 宿主及原运行编号", () => {
	const state = { profile: "fresh", hostPid: 100, runId: "first", runtimeCanary: { workspace: "workspace" } };
	expect(() => assertCanaryOwner(state, 100, "first")).not.toThrow();
	for (const changed of [{ hostPid: 101 }, { runId: "other" }, { profile: "debug" }, { runtimeCanary: null }]) {
		expect(() => assertCanaryOwner({ ...state, ...changed }, 100, "first")).toThrow(/owner/);
	}
});

const rounds = ["success", "pending"];
const conversation = { phase: "conversation", sessions: [{ id: "chat", path: "first" }], rounds };
const scheduler = { phase: "scheduler", sessions: [...conversation.sessions, { id: "job", path: "second" }], rounds };
const batch = { phase: "batch", sessions: [...scheduler.sessions, { id: "task", path: "third" }], rounds };

const project = { phase: "project", sessions: [...batch.sessions, { id: "skill", path: "fourth" }], rounds };

it("Fresh Canary 依次启动五个独立代次；只采信直接启动器回填的 PID 和实际退出码", () => {
	const { home, state, prepare, launch } = fixture();
	const requests = [conversation, scheduler, batch, project, null];
	const received: string[] = [];
	for (let i = 0; i < requests.length; i++) {
		const generation = i + 1;
		const environment = prepare(generation);
		expect(environment.PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS).toBe("0");
		const electron = launch(environment)!;
		received.push(electron.argument);
		const pid = 10001 + i;
		electron.started(pid);
		expect(state()).toMatchObject({ desktopPid: pid, desktopGeneration: generation, cdpPort: 3150 });
		expect(() => launch(environment)).toThrow(/already started/);
		expect(() => verifyCanaryElectronExit(state(), home, generation, 0)).toThrow();
		electron.exited(pid, 0);
		expect(verifyCanaryElectronExit(state(), home, generation, 0)).toBe(pid);
		checkCanaryHandoff(generation, requests[i], requests[i - 1] ?? undefined);
	}
	expect(received).toEqual([
		"--pi-square-managed-knowledge", "--pi-square-managed-automation", "--pi-square-managed-batch",
		"--pi-square-managed-project", "--pi-square-managed-knowledge",
	]);
});

it("普通启动清除遗留 Canary 状态；非 Fresh、无主机登记和任意参数不可进入受管启动", () => {
	const { env, launch, prepare } = fixture();
	const stale = prepare(1);
	for (const profile of ["fresh", "dev", "debug"]) {
		const ordinary = desktopVerificationEnvironment(stale, profile);
		expect(ordinary.PI_SQUARE_DESKTOP_RUNTIME_CANARY).toBeUndefined();
		expect(ordinary.PI_SQUARE_DESKTOP_CANARY_GENERATION).toBeUndefined();
		expect(launch(ordinary)).toBeUndefined();
	}
	for (const profile of ["dev", "debug"]) expect(() => desktopVerificationEnvironment(env, profile, 1)).toThrow();
	for (const value of [undefined, "", "0", "2", "01", "1 --no-sandbox", "--pi-square-managed-remote", "5"]) {
		expect(() => launch({ ...stale, PI_SQUARE_DESKTOP_CANARY_GENERATION: value })).toThrow();
	}
	expect(() => launch({ ...stale, PI_SQUARE_CONFIG_DIR: ".pi-square-dev" })).toThrow();
	expect(() => launch({ ...stale, PI_SQUARE_HOME: "outside" })).toThrow();
	expect(() => desktopVerificationEnvironment(env, "fresh", 6)).toThrow();
});

it("过期的进程不能登记或退出，包装成功不能替代 Electron 退出", () => {
	const { home, state, prepare, launch } = fixture();
	const first = launch(prepare(1))!;
	const second = launch(prepare(2))!;
	expect(() => first.started(10)).toThrow();
	second.started(20);
	expect(() => first.exited(10, 0)).toThrow();
	expect(() => second.exited(21, 0)).toThrow();
	second.exited(20, 1);
	expect(() => verifyCanaryElectronExit(state(), home, 2, 0)).toThrow();
	const third = launch(prepare(3))!;
	third.started(30);
	third.exited(30, 0);
	expect(() => verifyCanaryElectronExit(state(), home, 3, 1)).toThrow();
	expect(() => verifyCanaryElectronExit({ ...state(), desktopPid: 31 }, home, 3, 0)).toThrow();
});

it("拒绝缺失、重复、越代、替换会话或知识轮次及第四次交接后的再次重启", () => {
	expect(() => checkCanaryHandoff(1, null)).toThrow();
	expect(() => checkCanaryHandoff(1, { ...conversation, phase: "scheduler" })).toThrow();
	expect(() => checkCanaryHandoff(2, conversation, conversation)).toThrow();
	expect(() => checkCanaryHandoff(2, { ...scheduler, sessions: scheduler.sessions.slice().reverse() }, conversation)).toThrow();
	expect(() => checkCanaryHandoff(3, { ...batch, rounds: rounds.slice().reverse() }, scheduler)).toThrow();
	expect(() => checkCanaryHandoff(4, batch, batch)).toThrow();
	expect(() => checkCanaryHandoff(4, null, batch)).toThrow();
	expect(() => checkCanaryHandoff(4, { ...project, sessions: project.sessions.slice().reverse() }, batch)).toThrow();
	expect(() => checkCanaryHandoff(5, project, project)).toThrow();
	expect(() => checkCanaryHandoff(6, null)).toThrow();
});
