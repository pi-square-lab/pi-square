export interface SessionAdmissionRequest {
	readonly cwd: string;
	readonly scenario: "conversation" | "project";
	readonly sessionPath?: string;
	/** 新会话只提交目录中的模型键，端点、凭据及请求头由主进程解析。 */
	readonly modelKey?: string;
}

export type SessionAdmissionReason =
	| "missing-model"
	| "missing-credential"
	| "unsupported-model"
	| "invalid-headers"
	| "unsupported-transport"
	| "invalid-endpoint"
	| "model-unavailable"
	| "model-mismatch"
	| "invalid-project"
	| "initialization-failed"
	| "busy"
	| "authorization-revoked";

/** 只传稳定原因，不跨 IPC 传原始异常、凭据引用或服务地址。 */
export type SessionAdmissionResult =
	| { status: "ready"; executionMode: "sandbox" }
	| { status: "cancelled" }
	| { status: "blocked"; reason: SessionAdmissionReason };

export class SessionAdmissionError extends Error {
	readonly reason: SessionAdmissionReason;
	constructor(reason: SessionAdmissionReason, options?: ErrorOptions) {
		super(reason, options);
		this.reason = reason;
	}
}
