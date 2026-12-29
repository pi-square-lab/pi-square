import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RemoteQuestionRequest } from "@pi-square/remote-control";
import type { MobileApprovalOffer } from "../agent-runtime/durable-approvals.js";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import type { DesktopRemoteDeviceHub } from "./desktop-remote-device-hub.js";
import { RemoteOperationError } from "./remote-error-mapping.js";

export type ApprovalLink = NonNullable<ReturnType<DesktopRemoteDeviceHub["approvalLink"]>>;
export interface ApprovalOrigin {
	pairing: string;
	current(): boolean;
	link: ApprovalLink;
}

interface Pending {
	origin: ApprovalOrigin;
	request: RemoteQuestionRequest;
	decide: (allowed: boolean) => boolean;
	verify(): Promise<void>;
	remove(): void;
}

/** 只复用手机上的问答面板，不通过普通问题代理、会话广播或通知快捷答复授权。 */
export class RemoteFileApprovals {
	private readonly pending = new Map<string, Pending>();

	offer(key: string, origin: ApprovalOrigin, verify: () => Promise<void>): MobileApprovalOffer {
		return (item, signal, decide) => {
			if (item.capability !== "file.read" && item.capability !== "file.write") return;
			const requestId = `file-approval:${randomUUID()}`;
			const deny = mainT("remote.deny");
			const options = (label: string) => [
				{ label, description: "" },
				{ label: deny, description: "" },
			];
			const request: RemoteQuestionRequest = {
				requestId,
				questions: [
					{
						header: mainT("remote.fileTarget"),
						question: `${item.title}\n${item.target}`,
						options: options(mainT("remote.confirmTarget")),
					},
					{
						header: mainT("remote.fileApproval"),
						question: `${item.message}\n${item.target}`,
						options: options(mainT("remote.allowOnce")),
					},
				],
			};
			const remove = () => {
				if (this.pending.get(key)?.request !== request) return;
				this.pending.delete(key);
				signal.removeEventListener("abort", remove);
				if (origin.current()) void origin.link.send(key, { kind: "resolved", requestId }).catch(reportUnavailable);
			};
			void verify()
				.then(async () => {
					if (signal.aborted || !origin.current() || this.pending.has(key)) return;
					this.pending.set(key, { origin, request, decide, remove, verify });
					signal.addEventListener("abort", remove, { once: true });
					await origin.link.send(key, { kind: "question", request });
				})
				.catch(() => {
					remove();
					reportUnavailable();
				});
		};
	}

	visible(key: string, origin?: ApprovalOrigin) {
		const pending = this.pending.get(key);
		if (
			origin &&
			pending &&
			pending.origin.link.epoch === origin.link.epoch &&
			pending.origin.pairing === origin.pairing &&
			pending.origin.current() &&
			origin.current()
		)
			return pending.request;
	}

	async respond(key: string, origin: ApprovalOrigin | undefined, payload: Record<string, unknown>) {
		const pending = this.pending.get(key);
		if (!pending || this.visible(key, origin) !== pending.request || payload.requestId !== pending.request.requestId)
			throw new RemoteOperationError("not_found", "Approval is no longer available");
		const expected = (first: number, second: number) =>
			pending.request.questions.map((item, index) => ({
				question: item.question,
				answers: [item.options[index === 0 ? first : second].label],
			}));
		const allowed = payload.cancelled === false && isDeepStrictEqual(payload.answers, expected(0, 0));
		const denied =
			(payload.cancelled === true && isDeepStrictEqual(payload.answers, [])) ||
			(payload.cancelled === false &&
				[
					[0, 1],
					[1, 0],
					[1, 1],
				].some(([a, b]) => isDeepStrictEqual(payload.answers, expected(a, b))));
		if (!allowed && !denied) throw new RemoteOperationError("invalid_frame", "Invalid approval response");
		await pending.verify();
		if (this.visible(key, origin) !== pending.request || !pending.decide(allowed))
			throw new RemoteOperationError("not_found", "Approval is no longer available");
		pending.remove();
		return { responded: true };
	}

	clear() {
		for (const item of this.pending.values()) item.remove();
	}
}

function reportUnavailable() {
	getAppLogger("remote-mirror").warn("Mobile file approval unavailable; desktop retains the decision");
}
