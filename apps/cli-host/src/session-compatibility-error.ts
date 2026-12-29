import { RPC_FAILURE_CODES, type RpcSessionIncompatibilityFailure } from "@pi-square/coding-agent/rpc";

/** 路径未获授权时不检查文件头，也不能由内容猜测版本和损坏原因。 */
export class SessionCompatibilityError extends Error {
	readonly errorCode = RPC_FAILURE_CODES.SESSION_INCOMPATIBLE;

	constructor(readonly sessionPath: string) {
		super("Session does not belong to the authorized Durable directory");
		this.name = "SessionCompatibilityError";
	}

	toRpcStartupFailure(): RpcSessionIncompatibilityFailure {
		return {
			type: "response",
			command: "startup",
			success: false,
			errorCode: this.errorCode,
			phase: "startup",
			recoverability: "user_action",
			error: this.message,
			sessionPath: this.sessionPath,
		};
	}
}
