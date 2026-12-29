import { isDeepStrictEqual } from "node:util";
import { remoteTarget, remoteTool } from "@pi-square/cli-host/durable/text-binding";
import { operationDigest } from "@pi-square/runtime-node/durable";
import { isSshProjectUri, parseProjectLocation } from "@pi-square/ssh-transport";
import { type BrowserWindow, dialog } from "electron";
import { readConfigSync } from "../config/desktop-config-store.js";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { getSshConnection, getSshHost } from "../ssh/ssh-runtime.js";
import { bindDurablePageOperation, managedPageHandlers, type PageAuthority } from "./durable-page-operation.js";

export async function chooseRemoteProject(window: BrowserWindow) {
	const projects = readConfigSync()
		.projects.map((p) => p.path)
		.filter(isSshProjectUri);
	if (!projects.length) throw new Error("Missing remote project");
	const { response } = await dialog.showMessageBox(window, {
		type: "question",
		message: mainT("runtime.remoteSelect"),
		buttons: [...projects, mainT("runtime.cancelManagedProject")],
		defaultId: projects.length,
		cancelId: projects.length,
	});
	const cwd = projects[response];
	if (!cwd || window.isDestroyed()) return;
	const location = parseProjectLocation(cwd);
	if (location.kind !== "ssh") throw new Error("Invalid remote selection");
	const { hostId, remotePath } = location;
	const host = structuredClone(getSshHost(hostId));
	if (!host) throw new Error("Missing remote host");
	const target = remoteTarget(cwd),
		digest = operationDigest({});
	const connection = getSshConnection(hostId);
	const actual = connection.host;
	if (
		actual.id !== hostId ||
		(host.kind === "wsl" ? !("distro" in actual) || actual.distro !== host.target : !isDeepStrictEqual(actual, host))
	)
		throw new Error("Remote connection mismatch");
	const endpoint = host.kind === "wsl" ? `WSL · ${host.target}` : `SSH · ${host.target}:${host.port ?? 22}`;
	function verify() {
		if (!isDeepStrictEqual(host, getSshHost(hostId)) || getSshConnection(hostId) !== connection)
			throw new Error("Remote project changed");
	}
	function connect(binding: PageAuthority) {
		return managedPageHandlers(binding, target, digest, (scope) => {
			if (scope.cwd !== cwd) return;
			return bindDurablePageOperation({
				...binding,
				scope,
				authorized(key) {
					binding.verify();
					return key.target === target && key.digest === digest;
				},
				describe: () => ({
					toolName: remoteTool,
					capability: "file.read",
					target: remotePath,
					resolvedTarget: cwd,
					title: mainT("runtime.remoteApproval"),
					message: mainT("runtime.remoteDetails", { cwd, endpoint }),
				}),
				onUnavailable: () => getAppLogger("agent-runtime").warn("Remote directory approval unavailable"),
				async invoke(_key, signal) {
					binding.verify();
					const active = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
					active.throwIfAborted();
					// 只读查询的成败指是否拿到清单，不代表远端进程已退出。不要把此语义用于命令或写入。
					const entries = await connection.listDirectory(remotePath, active).catch(() => {
						getAppLogger("agent-runtime").warn("Remote directory listing unavailable");
						return undefined;
					});
					binding.verify();
					if (!entries || active.aborted) return { status: "failed" };
					const items: { name: string; kind: string }[] = [];
					let truncated = false;
					for (const { name, kind } of entries) {
						if (
							(kind !== "file" && kind !== "directory") ||
							typeof name !== "string" ||
							!name ||
							name.startsWith(".") ||
							/[\p{Cc}/\\]/u.test(name)
						)
							continue;
						if (
							items.length === 64 ||
							Buffer.byteLength(name) > 255 ||
							Buffer.byteLength(JSON.stringify([...items, { name, kind }])) > 16000
						) {
							truncated = true;
							break;
						}
						items.push({ name, kind });
					}
					return { status: "succeeded", output: JSON.stringify({ items, truncated }) };
				},
			});
		});
	}
	return { cwd, endpoint, root: operationDigest(["remote-project-v1", cwd, host]), verify, connect };
}
