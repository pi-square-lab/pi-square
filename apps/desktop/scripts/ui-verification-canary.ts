import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export function areKnowledgeRawsUnlocked(knowledgeRoot: string) {
	// Windows 不执行 POSIX chmod 锁。每代退出后，验证原文仍在且可写打开，不改动其内容。
	const raws = join(knowledgeRoot, "raws");
	if (!existsSync(raws) || realpathSync.native(raws) !== raws) return false;
	const source = join(raws, "runtime-canary", "source.md");
	let observed = false;
	const pending = [raws];
	while (pending.length) {
		const current = pending.pop()!;
		const info = lstatSync(current);
		if ((info.mode & 0o200) === 0) return false;
		if (info.isDirectory()) {
			for (const entry of readdirSync(current)) pending.push(join(current, entry));
		} else {
			if (!info.isFile() || info.nlink !== 1) return false;
			closeSync(openSync(current, "r+"));
			if (current === source) observed = true;
		}
	}
	return observed;
}

const stages = [
	{ scope: "knowledge", handoff: "conversation" },
	{ scope: "automation", handoff: "scheduler" },
	{ scope: "batch", handoff: "batch" },
	{ scope: "project", handoff: "project" },
	{ scope: "knowledge", handoff: null },
] as const;

function stage(generation: number) {
	if (!Number.isInteger(generation) || generation < 1 || generation > stages.length)
		throw new Error("Invalid Runtime Canary generation");
	return stages[generation - 1];
}

type Handoff = { phase: string; sessions: readonly unknown[]; rounds: readonly string[] };

// 交接文件只能证明本代已交还哪些写者，不能选择下一代的启动参数。
export function checkCanaryHandoff(generation: number, request: Handoff | null, prior?: Handoff) {
	const expected = stage(generation).handoff;
	if (expected === null && request === null) return;
	if (
		!expected || !request || request.phase !== expected ||
		!Array.isArray(request.sessions) || request.sessions.length !== generation ||
		!Array.isArray(request.rounds) || request.rounds.length !== 2 ||
		(generation > 1 && (!prior || !isDeepStrictEqual(request.rounds, prior.rounds) ||
			!isDeepStrictEqual(request.sessions.slice(0, -1), prior.sessions)))
	) throw new Error("Unexpected Runtime Canary handoff");
}

export function desktopVerificationEnvironment(env: NodeJS.ProcessEnv, profile: string, generation?: number) {
	const result = { ...env };
	for (const key of Object.keys(result)) {
		if (/^PI_SQUARE_DESKTOP_(?:RUNTIME_CANARY|CANARY_GENERATION)$/i.test(key)) delete result[key];
	}
	if (generation !== undefined) {
		if (profile !== "fresh") throw new Error("Runtime Canary requires a fresh profile");
		stage(generation);
		result.PI_SQUARE_DESKTOP_RUNTIME_CANARY = "1";
		result.PI_SQUARE_DESKTOP_CANARY_GENERATION = String(generation);
		result.PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS = "0";
	}
	return result;
}

const pid = z.number().int().positive();

export function assertCanaryOwner(state: unknown, hostPid: number | undefined, runId: string) {
	if (!hostPid || !runId || !z.looseObject({
		profile: z.literal("fresh"), hostPid: z.literal(hostPid), runId: z.literal(runId), runtimeCanary: z.object({}),
	}).safeParse(state).success) throw new Error("Unexpected Runtime Canary owner");
}
const launchState = z.looseObject({
	profile: z.literal("fresh"), workspaceId: z.string(), hostPid: pid,
	desktopGeneration: z.number().int(), desktopPid: pid.nullable(),
	runtimeCanary: z.looseObject({ piSquareHome: z.string() }),
});

// pnpm 和 concurrently 不会转交 Electron 的进程句柄。只有直接 spawn 的脚本能报告 PID 和退出码。
export function canaryElectronLaunch(env: NodeJS.ProcessEnv, runtimeRoot: string, workspaceId: string) {
	if (env.PI_SQUARE_UI_VERIFICATION !== "1" || env.PI_SQUARE_DESKTOP_RUNTIME_CANARY !== "1") return;
	const raw = env.PI_SQUARE_DESKTOP_CANARY_GENERATION;
	if (!raw || !/^[1-9]$/.test(raw) || env.PI_SQUARE_CONFIG_DIR !== `.pi-square-ui-fresh-${workspaceId}`)
		throw new Error("Invalid Runtime Canary launch");
	const generation = Number(raw);
	const { scope } = stage(generation);
	const directory = join(runtimeRoot, "fresh");
	const statePath = join(directory, "host.json");
	function read() {
		const state = launchState.parse(JSON.parse(readFileSync(statePath, "utf8")));
		const home = state.runtimeCanary.piSquareHome;
		const fixture = basename(dirname(home));
		if (state.workspaceId !== workspaceId || state.desktopGeneration !== generation ||
			home !== env.PI_SQUARE_HOME || !/^\d+-\d+$/.test(fixture) || !fixture.endsWith(`-${state.hostPid}`) ||
			home !== join(directory, "runtime-canary", fixture, "home"))
			throw new Error("Unbound Runtime Canary launch");
		return state;
	}
	const initial = read();
	if (initial.desktopPid !== null) throw new Error("Runtime Canary already started");
	return {
		argument: `--pi-square-managed-${scope}`,
		started(desktopPid: number) {
			const current = read();
			if (!isDeepStrictEqual(current, initial)) throw new Error("Stale Runtime Canary launch");
			const tmp = `${statePath}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify({ ...current, desktopPid: pid.parse(desktopPid) }), { flag: "wx", mode: 0o600 });
			renameSync(tmp, statePath);
		},
		exited(desktopPid: number, code: number | null) {
			const current = read();
			if (current.hostPid !== initial.hostPid || current.desktopPid !== desktopPid)
				throw new Error("Stale Runtime Canary exit");
			writeFileSync(exitPath(current.runtimeCanary.piSquareHome, generation), JSON.stringify({ desktopPid, code }), {
				flag: "wx", mode: 0o600,
			});
		},
	};
}

function exitPath(home: string, generation: number) {
	return join(dirname(home), `electron-exit-${generation}.json`);
}

export function verifyCanaryElectronExit(state: unknown, home: string, generation: number, wrapperCode: number) {
	const current = launchState.parse(state);
	if (!current.desktopPid || current.hostPid !== process.pid || current.desktopGeneration !== generation ||
		current.runtimeCanary.piSquareHome !== home) throw new Error("Missing Runtime Canary Electron identity");
	const exit = z.strictObject({ desktopPid: pid, code: z.number().int() }).parse(
		JSON.parse(readFileSync(exitPath(home, generation), "utf8")),
	);
	if (exit.desktopPid !== current.desktopPid || wrapperCode !== 0 || exit.code !== 0)
		throw new Error("Unconfirmed Runtime Canary Electron exit");
	return exit.desktopPid;
}
