import { createHash } from "node:crypto";
import type {
	RuntimeHostSessionAssembly,
	RuntimeSessionExtensionHost,
	RuntimeSessionObservationEvent,
} from "@pi-square/runtime-core";
import type {
	SessionExtensionEndpointToken,
	SessionExtensionObservationToken,
} from "@pi-square/runtime-core/session-extensions";
import type { DurableJson } from "../durable-protocol/index.js";
import { dto, record, type Scope } from "./wire.js";

type Check = (value: unknown) => boolean;

/** 仅受信组合根可提供。校验规则变更必须更换版本；令牌与校验函数不进入私有通道。 */
export interface DurableSessionExtensions {
	readonly version: string;
	readonly endpoints: readonly {
		readonly token: SessionExtensionEndpointToken<unknown, unknown>;
		readonly input: Check;
		readonly output: Check;
	}[];
	readonly observations: readonly {
		readonly token: SessionExtensionObservationToken<unknown>;
		readonly payload: Check;
		/** 仅当来源明确约定 null 代表空状态时，在观察缺口后补发清除。 */
		readonly emptyPayload?: null;
	}[];
	readonly startInternalInput?: true;
	/** 仅控制端使用。未提供时不允许交还扩展会话的驻留写者。 */
	readonly canHandoff?: (events: readonly RuntimeSessionObservationEvent[]) => boolean;
}
export type ResolveExtensions = (scope: Readonly<Scope>) => DurableSessionExtensions | undefined;

function invalid(): never {
	throw new Error("Invalid session extension contract");
}

export function checked(value: unknown, check: Check) {
	const data = value === undefined ? undefined : dto(value);
	if (check(data) !== true) invalid();
	return data;
}

export function internalStarter(session: RuntimeHostSessionAssembly) {
	if (!("startInternalInput" in session) || typeof session.startInternalInput !== "function") invalid();
	return session.startInternalInput.bind(session) as () => Promise<void>;
}

export function captureExtensions(declared?: DurableSessionExtensions) {
	if (declared === undefined) return;
	const { version, startInternalInput, canHandoff } = declared;
	const endpoints = declared.endpoints.map((entry) => ({ ...entry }));
	const observations = declared.observations.map((entry) => ({ ...entry }));
	if (
		!version.trim() ||
		endpoints.length === 0 ||
		new Set(endpoints.map((e) => e.token.id)).size !== endpoints.length ||
		new Set(observations.map((e) => e.token.id)).size !== observations.length
	)
		invalid();
	for (const { token, input, output } of endpoints) {
		if (!token.extensionId || !token.id || typeof input !== "function" || typeof output !== "function") invalid();
	}
	for (const { token, payload, emptyPayload } of observations) {
		if (
			!token.extensionId ||
			!token.event ||
			typeof payload !== "function" ||
			(emptyPayload !== undefined && (emptyPayload !== null || payload(null) !== true))
		)
			invalid();
	}
	const digest = createHash("sha256")
		.update(
			JSON.stringify([
				version,
				endpoints.map(({ token }) => [token.extensionId, token.id]),
				observations.map(({ token, emptyPayload }) => [
					token.extensionId,
					token.id,
					token.event,
					emptyPayload === null,
				]),
				startInternalInput === true,
			]),
		)
		.digest("hex");

	function observationSlot(value: { extensionId?: unknown; event?: unknown }) {
		return observations.findIndex(
			({ token }) => token.extensionId === value.extensionId && token.event === value.event,
		);
	}
	function encode(host: RuntimeSessionExtensionHost): DurableJson {
		const states: DurableJson[] = [];
		for (const event of host.readInitialObservations()) {
			if (event.type !== "session.extension") continue;
			const slot = observationSlot(event);
			if (slot < 0) continue;
			const payload = checked(event.payload, observations[slot].payload);
			if (payload === undefined) invalid();
			states.push({ slot, payload });
		}
		return states;
	}
	function decode(value: unknown, gap = false): RuntimeSessionObservationEvent[] {
		if (!Array.isArray(value)) invalid();
		const result: RuntimeSessionObservationEvent[] = [];
		const seen = new Set<number>();
		for (const item of value) {
			if (
				!record(item) ||
				typeof item.slot !== "number" ||
				!Number.isSafeInteger(item.slot) ||
				!observations[item.slot] ||
				seen.has(item.slot) ||
				!Object.hasOwn(item, "payload") ||
				Object.keys(item).length !== 2
			)
				invalid();
			const { token, payload } = observations[item.slot];
			seen.add(item.slot);
			result.push({
				source: "extension",
				type: "session.extension",
				extensionId: token.extensionId,
				event: token.event,
				payload: checked(item.payload, payload),
			});
		}
		if (gap)
			observations.forEach(({ token, emptyPayload }, index) => {
				if (!seen.has(index) && emptyPayload === null)
					result.push({
						source: "extension",
						type: "session.extension",
						extensionId: token.extensionId,
						event: token.event,
						payload: null,
					});
			});
		return result;
	}
	return {
		digest,
		endpoints,
		startInternalInput,
		encode,
		decode,
		canHandoff: (state: unknown) => canHandoff?.(decode(state)) === true,
		allowed(event: { extensionId?: unknown; event?: unknown; payload?: unknown }) {
			const slot = observationSlot(event);
			return slot >= 0 && event.payload !== undefined && observations[slot].payload(event.payload) === true;
		},
	};
}
