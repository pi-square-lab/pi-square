import type { CodingAgentSandboxAuthorizationFunctionRequest } from "@pi-square/coding-agent/function-extensions";
import type { IpcRenderer } from "electron";
import { decodeSessionEvent } from "../../shared/session-event-codec.js";
import type { DesktopApi } from "../api.js";
import { attachById, onIpcEvent, subscribeById } from "./helper.js";
import { subscribeSessionSearch } from "./session-search.js";

const CHANNELS = {
	PREPARE: "pi-square:session:prepare",
	ADMISSION_VISIBILITY: "pi-square:session:admission-visibility",
	CREATE: "pi-square:session:create",
	LIST_PROJECTS: "pi-square:session:list-projects",
	LIST_SESSIONS: "pi-square:session:list-sessions",
	RESOLVE_ACCESS: "pi-square:session:resolve-access",
	SESSIONS_CHANGED: "pi-square:session:sessions-changed",
	PROMPT: "pi-square:session:prompt",
	CONTINUE: "pi-square:session:continue",
	RESUME_AFTER_FAILURE: "pi-square:session:resume-after-failure",
	REQUEST_STOP_AT_CHECKPOINT: "pi-square:session:request-stop-at-checkpoint",
	ABORT: "pi-square:session:abort",
	QUEUE_STATE: "pi-square:session:queue-state",
	QUEUE_CONTEXT_COMPACTION: "pi-square:session:queue-context-compaction",
	QUEUE_REMOVE: "pi-square:session:queue-remove",
	QUEUE_RECALL: "pi-square:session:queue-recall",
	QUEUE_REORDER: "pi-square:session:queue-reorder",
	QUEUE_SEND_NOW: "pi-square:session:queue-send-now",
	QUEUE_RESUME: "pi-square:session:queue-resume",
	QUEUE_CLEAR: "pi-square:session:queue-clear",
	CLEAR_TODOS: "pi-square:session:clear-todos",
	SUBSCRIBE: "pi-square:session:subscribe",
	ATTACH: "pi-square:session:attach",
	UNSUBSCRIBE: "pi-square:session:unsubscribe",
	UPDATE_SETTINGS: "pi-square:session:update-settings",
	SET_EXECUTION_MODE: "pi-square:session:set-execution-mode",
	SET_GLOBAL_EXECUTION_MODE: "pi-square:session:set-global-execution-mode",
	SET_GLOBAL_AGENT_MODE: "pi-square:session:set-global-agent-mode",
	AGENT_MODE_CHANGED: "pi-square:session:agent-mode-changed",
	GET_STATE: "pi-square:session:get-state",
	GET_MESSAGES: "pi-square:session:get-messages",
	GET_FULL_HISTORY: "pi-square:session:get-full-history",
	NAVIGATE_FOR_EDIT: "pi-square:session:navigate-for-edit",
	SWITCH_BRANCH: "pi-square:session:switch-branch",
	DELETE_MESSAGE: "pi-square:session:delete-message",
	REPLACE_LAST_USER_MESSAGE: "pi-square:session:replace-last-user-message",
	FORK_SESSION: "pi-square:session:fork-session",
	QUESTION_REQUEST: "pi-square:session:question-request",
	QUESTION_LIST_PENDING: "pi-square:session:question-list-pending",
	QUESTION_RESOLVED: "pi-square:session:question-resolved",
	QUESTION_RESPONSE: "pi-square:session:question-response",
	PENDING_QUESTION_CHANGED: "pi-square:session:pending-question-changed",
	PENDING_QUESTION_LIST: "pi-square:session:pending-question-list",
	PLAN_MODE_GET_STATE: "pi-square:session:plan-mode-get-state",
	PLAN_MODE_SET_PERMISSION_MODE: "pi-square:session:plan-mode-set-permission-mode",
	GOAL_GET_STATE: "pi-square:session:goal-get-state",
	GOAL_START: "pi-square:session:goal-start",
	GOAL_PAUSE: "pi-square:session:goal-pause",
	GOAL_RESUME: "pi-square:session:goal-resume",
	GOAL_CLEAR: "pi-square:session:goal-clear",
	PLAN_REVIEW_REQUEST: "pi-square:session:plan-review-request",
	PLAN_REVIEW_LIST_PENDING: "pi-square:session:plan-review-list-pending",
	PLAN_REVIEW_RESOLVED: "pi-square:session:plan-review-resolved",
	PLAN_REVIEW_RESPONSE: "pi-square:session:plan-review-response",
	MCP_ELICITATION_REQUEST: "pi-square:session:mcp-elicitation-request",
	MCP_ELICITATION_LIST_PENDING: "pi-square:session:mcp-elicitation-list-pending",
	MCP_ELICITATION_RESOLVED: "pi-square:session:mcp-elicitation-resolved",
	MCP_ELICITATION_RESPONSE: "pi-square:session:mcp-elicitation-response",
	MCP_TASKS_CHANGED: "pi-square:session:mcp-tasks-changed",
	MCP_TASKS_LIST: "pi-square:session:mcp-tasks-list",
	MCP_TASKS_CANCEL: "pi-square:session:mcp-tasks-cancel",
	MCP_TASKS_CLEAR_FINISHED: "pi-square:session:mcp-tasks-clear-finished",
	MCP_APP_SURFACE_GET: "pi-square:session:mcp-app-surface-get",
	MCP_APP_CALL_TOOL: "pi-square:session:mcp-app-call-tool",
	MCP_APP_READ_RESOURCE: "pi-square:session:mcp-app-read-resource",
	MCP_APP_RELEASE: "pi-square:session:mcp-app-release",
	SANDBOX_GRANT_REQUEST: "pi-square:session:sandbox-grant-request",
	SANDBOX_GRANT_RESOLVED: "pi-square:session:sandbox-grant-resolved",
	SANDBOX_GRANT_RESPONSE: "pi-square:session:sandbox-grant-response",
	SANDBOX_GRANTS_LIST: "pi-square:session:sandbox-grants-list",
	SANDBOX_GRANTS_REVOKE: "pi-square:session:sandbox-grants-revoke",
	SANDBOX_GRANTS_REVOKE_ALL: "pi-square:session:sandbox-grants-revoke-all",
	BACKGROUND_TASKS_CLEAR_FINISHED: "pi-square:session:background-tasks-clear-finished",
	BACKGROUND_TASKS_KILL: "pi-square:session:background-tasks-kill",
	BACKGROUND_TASK_OUTPUT: "pi-square:session:background-task-output",
	SUBAGENT_INTERRUPT: "pi-square:session:subagent-interrupt",
	SUBAGENT_RESULT: "pi-square:session:subagent-result",
	SET_GLOBAL_THINKING: "pi-square:session:set-global-thinking-level",
	GET_GLOBAL_THINKING: "pi-square:session:get-global-thinking-level",
	GET_PERSONAS: "pi-square:session:get-personas",
	GET_AGENT_MODES: "pi-square:session:get-agent-modes",
	GET_PERSONALIZATION: "pi-square:session:get-personalization",
	SET_PERSONALIZATION: "pi-square:session:set-personalization",
	DELETE: "pi-square:session:delete",
	RENAME: "pi-square:session:rename",
	AUTO_TITLE: "pi-square:session:auto-title",
	NEXT_PROMPT_SUGGESTIONS: "pi-square:session:next-prompt-suggestions",
	DISPOSE: "pi-square:session:dispose",
	EVENT: "pi-square:session:event",
	LIST_RUNNING: "pi-square:session:list-running",
	LIST_RUNNING_CWDS: "pi-square:session:list-running-cwds",
	RUNNING_CHANGED: "pi-square:session:running-changed",
	CLEAR_DEFAULT_CONVERSATION: "pi-square:session:clear-default-conversation",
	CLEAR_DEFAULT_ARTIFACTS: "pi-square:session:clear-default-artifacts",
	HISTORY_OPEN: "pi-square:session:history-open",
	HISTORY_PAGE: "pi-square:session:history-page",
	HISTORY_CLOSE: "pi-square:session:history-close",
	HISTORY_DETAIL: "pi-square:session:history-detail",
	VIEWER_OPEN: "pi-square:session:viewer-open",
	VIEWER_SUBSCRIBE: "pi-square:session:viewer-subscribe",
	VIEWER_UNSUBSCRIBE: "pi-square:session:viewer-unsubscribe",
	VIEWER_EVENT: "pi-square:session:viewer-event",
} as const;

// Preload 先于 React 挂载。只投影当前文档尚未结算的请求，最终裁决和超时仍由 Main 持有。
function observeSandboxRequests(ipc: IpcRenderer): DesktopApi["session"]["onSandboxGrantRequest"] {
	type Request = CodingAgentSandboxAuthorizationFunctionRequest;
	const pending = new Map<string, Request>();
	const listeners = new Set<(request: Request) => void>();
	onIpcEvent<Request>(ipc, CHANNELS.SANDBOX_GRANT_REQUEST, (request) => {
		if (pending.has(request.requestId)) return;
		pending.set(request.requestId, request);
		for (const listener of listeners) listener(request);
	});
	onIpcEvent<Pick<Request, "requestId" | "sessionId">>(
		ipc,
		CHANNELS.SANDBOX_GRANT_RESOLVED,
		({ requestId, sessionId }) => {
			if (pending.get(requestId)?.sessionId === sessionId) pending.delete(requestId);
		},
	);
	return (handler) => {
		for (const request of pending.values()) handler(request);
		listeners.add(handler);
		return () => {
			listeners.delete(handler);
		};
	};
}

export function createSessionApi(ipc: IpcRenderer): Pick<DesktopApi, "session"> {
	const onSandboxGrantRequest = observeSandboxRequests(ipc);
	return {
		session: {
			async prepare(request, onVisibility) {
				// 仅在本次调用期间转发等待状态，不把回调或授权凭证放进 IPC 请求。
				let shown = false;
				const off =
					onVisibility &&
					onIpcEvent<{ cwd: string; visible: boolean }>(ipc, CHANNELS.ADMISSION_VISIBILITY, (event) => {
						if (event.cwd !== request.cwd || shown === event.visible) return;
						shown = event.visible;
						onVisibility(shown);
					});
				try {
					return await ipc.invoke(CHANNELS.PREPARE, request);
				} finally {
					off?.();
					if (shown) onVisibility?.(false);
				}
			},
			create: (config, kind, traceContext) => ipc.invoke(CHANNELS.CREATE, config, kind, traceContext),
			listProjects: () => ipc.invoke(CHANNELS.LIST_PROJECTS),
			listSessions: (cwd) => ipc.invoke(CHANNELS.LIST_SESSIONS, cwd),
			resolveSessionAccess: (cwd, sessionPath) => ipc.invoke(CHANNELS.RESOLVE_ACCESS, cwd, sessionPath),
			searchSessions: (request, onEvent) => subscribeSessionSearch(ipc, request, onEvent),
			onSessionsChanged: (handler) => onIpcEvent(ipc, CHANNELS.SESSIONS_CHANGED, handler),
			prompt: (sessionId, request, traceContext, inlineSkillNames) =>
				inlineSkillNames === undefined
					? ipc.invoke(CHANNELS.PROMPT, sessionId, request, traceContext)
					: ipc.invoke(CHANNELS.PROMPT, sessionId, request, traceContext, inlineSkillNames),
			continue: (sessionId) => ipc.invoke(CHANNELS.CONTINUE, sessionId),
			resumeAfterFailure: (sessionId) => ipc.invoke(CHANNELS.RESUME_AFTER_FAILURE, sessionId),
			requestStopAtCheckpoint: (sessionId, turnId) =>
				ipc.invoke(CHANNELS.REQUEST_STOP_AT_CHECKPOINT, sessionId, turnId),
			abort: (sessionId, turnId) =>
				turnId === undefined
					? ipc.invoke(CHANNELS.ABORT, sessionId)
					: ipc.invoke(CHANNELS.ABORT, sessionId, turnId),
			getQueueState: (sessionId) => ipc.invoke(CHANNELS.QUEUE_STATE, sessionId),
			queueContextCompaction: (sessionId) => ipc.invoke(CHANNELS.QUEUE_CONTEXT_COMPACTION, sessionId),
			removeQueuedMessage: (sessionId, itemId) => ipc.invoke(CHANNELS.QUEUE_REMOVE, sessionId, itemId),
			recallQueuedMessage: (sessionId, itemId) => ipc.invoke(CHANNELS.QUEUE_RECALL, sessionId, itemId),
			reorderQueuedMessages: (sessionId, itemIds) => ipc.invoke(CHANNELS.QUEUE_REORDER, sessionId, itemIds),
			sendQueuedMessageNow: (sessionId, itemId) => ipc.invoke(CHANNELS.QUEUE_SEND_NOW, sessionId, itemId),
			resumeQueue: (sessionId) => ipc.invoke(CHANNELS.QUEUE_RESUME, sessionId),
			clearQueue: (sessionId) => ipc.invoke(CHANNELS.QUEUE_CLEAR, sessionId),
			clearTodos: (sessionId) => ipc.invoke(CHANNELS.CLEAR_TODOS, sessionId),
			subscribe: (sessionId, handler) =>
				subscribeById(
					ipc,
					CHANNELS.SUBSCRIBE,
					CHANNELS.EVENT,
					CHANNELS.UNSUBSCRIBE,
					handler,
					[sessionId],
					decodeSessionEvent,
				),
			attach: (sessionId, handlers, previewId) =>
				attachById(
					ipc,
					CHANNELS.ATTACH,
					CHANNELS.EVENT,
					CHANNELS.UNSUBSCRIBE,
					handlers,
					previewId ? [sessionId, previewId] : [sessionId],
					decodeSessionEvent,
				),
			onQuestionRequest: (handler) => onIpcEvent(ipc, CHANNELS.QUESTION_REQUEST, handler),
			listPendingQuestions: () => ipc.invoke(CHANNELS.QUESTION_LIST_PENDING),
			onQuestionResolved: (handler) => onIpcEvent(ipc, CHANNELS.QUESTION_RESOLVED, handler),
			respondToQuestion: (requestId, result) => ipc.invoke(CHANNELS.QUESTION_RESPONSE, requestId, result),
			onPendingQuestionChanged: (handler) => onIpcEvent(ipc, CHANNELS.PENDING_QUESTION_CHANGED, handler),
			listPendingQuestionPaths: () => ipc.invoke(CHANNELS.PENDING_QUESTION_LIST),
			getPlanModeState: (sessionId) => ipc.invoke(CHANNELS.PLAN_MODE_GET_STATE, sessionId),
			setPermissionMode: (sessionId, permissionMode) =>
				ipc.invoke(CHANNELS.PLAN_MODE_SET_PERMISSION_MODE, sessionId, permissionMode),
			getGoalState: (sessionId) => ipc.invoke(CHANNELS.GOAL_GET_STATE, sessionId),
			startGoal: (sessionId, objective) => ipc.invoke(CHANNELS.GOAL_START, sessionId, objective),
			pauseGoal: (sessionId, goalId) => ipc.invoke(CHANNELS.GOAL_PAUSE, sessionId, goalId),
			resumeGoal: (sessionId, goalId) => ipc.invoke(CHANNELS.GOAL_RESUME, sessionId, goalId),
			clearGoal: (sessionId, goalId) => ipc.invoke(CHANNELS.GOAL_CLEAR, sessionId, goalId),
			onPlanReviewRequest: (handler) => onIpcEvent(ipc, CHANNELS.PLAN_REVIEW_REQUEST, handler),
			listPendingPlanReviews: () => ipc.invoke(CHANNELS.PLAN_REVIEW_LIST_PENDING),
			onPlanReviewResolved: (handler) => onIpcEvent(ipc, CHANNELS.PLAN_REVIEW_RESOLVED, handler),
			respondToPlanReview: (requestId, result) => ipc.invoke(CHANNELS.PLAN_REVIEW_RESPONSE, requestId, result),
			onMcpElicitationRequest: (handler) => onIpcEvent(ipc, CHANNELS.MCP_ELICITATION_REQUEST, handler),
			listPendingMcpElicitations: () => ipc.invoke(CHANNELS.MCP_ELICITATION_LIST_PENDING),
			onMcpElicitationResolved: (handler) => onIpcEvent(ipc, CHANNELS.MCP_ELICITATION_RESOLVED, handler),
			respondToMcpElicitation: (requestId, result) =>
				ipc.invoke(CHANNELS.MCP_ELICITATION_RESPONSE, requestId, result),
			onMcpTasksChanged: (handler) => onIpcEvent(ipc, CHANNELS.MCP_TASKS_CHANGED, handler),
			listMcpTasks: (sessionId) => ipc.invoke(CHANNELS.MCP_TASKS_LIST, sessionId),
			cancelMcpTask: (id) => ipc.invoke(CHANNELS.MCP_TASKS_CANCEL, id),
			clearFinishedMcpTasks: (sessionId) => ipc.invoke(CHANNELS.MCP_TASKS_CLEAR_FINISHED, sessionId),
			getMcpAppSurface: (id) => ipc.invoke(CHANNELS.MCP_APP_SURFACE_GET, id),
			callMcpAppTool: (request) => ipc.invoke(CHANNELS.MCP_APP_CALL_TOOL, request),
			readMcpAppResource: (request) => ipc.invoke(CHANNELS.MCP_APP_READ_RESOURCE, request),
			releaseMcpAppSurface: (id) => ipc.invoke(CHANNELS.MCP_APP_RELEASE, id),
			onSandboxGrantRequest,
			onSandboxGrantResolved: (handler) => onIpcEvent(ipc, CHANNELS.SANDBOX_GRANT_RESOLVED, handler),
			respondToSandboxGrant: (requestId, decision) =>
				ipc.invoke(CHANNELS.SANDBOX_GRANT_RESPONSE, requestId, decision),
			listSandboxGrants: (sessionId) => ipc.invoke(CHANNELS.SANDBOX_GRANTS_LIST, sessionId),
			revokeSandboxGrant: (sessionId, grantId) => ipc.invoke(CHANNELS.SANDBOX_GRANTS_REVOKE, sessionId, grantId),
			revokeAllSandboxGrants: (sessionId) => ipc.invoke(CHANNELS.SANDBOX_GRANTS_REVOKE_ALL, sessionId),
			clearFinishedBackgroundTasks: (sessionId) => ipc.invoke(CHANNELS.BACKGROUND_TASKS_CLEAR_FINISHED, sessionId),
			killBackgroundTask: (sessionId, taskId) => ipc.invoke(CHANNELS.BACKGROUND_TASKS_KILL, sessionId, taskId),
			readBackgroundTaskOutput: (sessionId, taskId) =>
				ipc.invoke(CHANNELS.BACKGROUND_TASK_OUTPUT, sessionId, taskId),
			interruptSubagent: (sessionId, target) => ipc.invoke(CHANNELS.SUBAGENT_INTERRUPT, sessionId, target),
			readSubagentResult: (sessionId, target) => ipc.invoke(CHANNELS.SUBAGENT_RESULT, sessionId, target),
			getSessionPath: (sessionId) => ipc.invoke("pi-square:session:get-session-path", sessionId),
			updateSettings: (sessionId, partialSettings) =>
				ipc.invoke(CHANNELS.UPDATE_SETTINGS, sessionId, partialSettings),
			setExecutionMode: (sessionId, mode) => ipc.invoke(CHANNELS.SET_EXECUTION_MODE, sessionId, mode),
			setGlobalExecutionMode: (mode) => ipc.invoke(CHANNELS.SET_GLOBAL_EXECUTION_MODE, mode),
			setGlobalAgentMode: (mode) => ipc.invoke(CHANNELS.SET_GLOBAL_AGENT_MODE, mode),
			onAgentModeChanged: (handler) => onIpcEvent(ipc, CHANNELS.AGENT_MODE_CHANGED, handler),
			setGlobalThinkingLevel: (level) => ipc.invoke(CHANNELS.SET_GLOBAL_THINKING, level),
			getGlobalThinkingLevel: () => ipc.invoke(CHANNELS.GET_GLOBAL_THINKING),
			getPersonas: () => ipc.invoke(CHANNELS.GET_PERSONAS),
			getAgentModes: () => ipc.invoke(CHANNELS.GET_AGENT_MODES),
			getPersonalization: () => ipc.invoke(CHANNELS.GET_PERSONALIZATION),
			setPersonalization: (input) => ipc.invoke(CHANNELS.SET_PERSONALIZATION, input),
			getState: (sessionId) => ipc.invoke(CHANNELS.GET_STATE, sessionId),
			getMessages: (sessionId) => ipc.invoke(CHANNELS.GET_MESSAGES, sessionId),
			getFullHistory: (sessionId) => ipc.invoke(CHANNELS.GET_FULL_HISTORY, sessionId),
			navigateForEdit: (sessionId, entryId) => ipc.invoke(CHANNELS.NAVIGATE_FOR_EDIT, sessionId, entryId),
			switchBranch: (sessionId, entryId) => ipc.invoke(CHANNELS.SWITCH_BRANCH, sessionId, entryId),
			deleteMessage: (sessionId, entryId) => ipc.invoke(CHANNELS.DELETE_MESSAGE, sessionId, entryId),
			replaceLastUserMessage: (sessionId, entryId) =>
				ipc.invoke(CHANNELS.REPLACE_LAST_USER_MESSAGE, sessionId, entryId),
			forkSession: (sessionId, entryId) => ipc.invoke(CHANNELS.FORK_SESSION, sessionId, entryId),
			delete: (sessionPath) => ipc.invoke(CHANNELS.DELETE, sessionPath),
			rename: (sessionPath, name) => ipc.invoke(CHANNELS.RENAME, sessionPath, name),
			autoTitle: (sessionId, userText, assistantText) =>
				ipc.invoke(CHANNELS.AUTO_TITLE, sessionId, userText, assistantText),
			nextPromptSuggestions: (sessionId, conversation) =>
				ipc.invoke(CHANNELS.NEXT_PROMPT_SUGGESTIONS, sessionId, conversation),
			dispose: (sessionId) => ipc.invoke(CHANNELS.DISPOSE, sessionId),
			listRunning: () => ipc.invoke(CHANNELS.LIST_RUNNING),
			listRunningCwds: () => ipc.invoke(CHANNELS.LIST_RUNNING_CWDS),
			onRunningChanged: (handler) => onIpcEvent(ipc, CHANNELS.RUNNING_CHANGED, handler),
			clearDefaultConversation: (scope) => ipc.invoke(CHANNELS.CLEAR_DEFAULT_CONVERSATION, scope),
			clearDefaultArtifacts: (scope) => ipc.invoke(CHANNELS.CLEAR_DEFAULT_ARTIFACTS, scope),
			openHistoryWindow: (path, runtimeId) => ipc.invoke(CHANNELS.HISTORY_OPEN, path, runtimeId),
			readHistoryPage: (id, page) => ipc.invoke(CHANNELS.HISTORY_PAGE, id, page),
			readHistoryToolText: (id, toolCallId) => ipc.invoke(CHANNELS.HISTORY_DETAIL, id, toolCallId),
			closeHistoryWindow: (id) => ipc.invoke(CHANNELS.HISTORY_CLOSE, id),
			openViewer: (path, mode) =>
				mode ? ipc.invoke(CHANNELS.VIEWER_OPEN, path, mode) : ipc.invoke(CHANNELS.VIEWER_OPEN, path),
			subscribeViewer: (path, handler) =>
				subscribeById(ipc, CHANNELS.VIEWER_SUBSCRIBE, CHANNELS.VIEWER_EVENT, CHANNELS.VIEWER_UNSUBSCRIBE, handler, [
					path,
				]),
		},
	};
}
