import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { AdmissionBridge } from "../shared/admission-dialog.js";

it("只向授权页暴露专用桥，订阅后才就绪，卸载后不接收消息", async () => {
	const ipc = new EventEmitter();
	const exposed: Record<string, AdmissionBridge> = {};
	const sent: unknown[][] = [];
	vi.doMock("electron", () => ({
		contextBridge: {
			exposeInMainWorld: (name: string, api: AdmissionBridge) => {
				exposed[name] = api;
			},
		},
		ipcRenderer: Object.assign(ipc, {
			send: (...args: unknown[]) => {
				sent.push(args);
				if (args[0] === "pi-square:admission:ready")
					ipc.emit("pi-square:admission:page", { sender: 1 }, { stepId: "first" });
			},
		}),
	}));
	await import("./admission.js");
	expect(Object.keys(exposed)).toEqual(["admission"]);
	const bridge = exposed.admission;
	expect(Object.keys(bridge).sort()).toEqual(["cancel", "onPage", "respond"]);
	const seen: unknown[][] = [];
	const off = bridge.onPage((...values) => seen.push(values));
	off();
	ipc.emit("pi-square:admission:page", {}, { stepId: "late" });
	expect(seen).toEqual([[{ stepId: "first" }]]);
	const response = { requestId: "request", stepId: "first", choice: "text", checked: false, advanced: false };
	bridge.respond(response);
	bridge.cancel();
	expect(sent).toEqual([
		["pi-square:admission:ready"],
		["pi-square:admission:respond", response],
		["pi-square:admission:cancel"],
	]);
});
