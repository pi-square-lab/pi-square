import {
	RUNTIME_HOST_LIFECYCLE_OBSERVATION,
	type RuntimeHostLifecycleObservation,
	type RuntimeObservationRecord,
} from "@pi-square/runtime-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodingAgentHostFromSessionFactory } from "../../src/host/coding-agent-host.js";
import type { CodingAgentSession, CreateCodingAgentSessionResult } from "../../src/public-api/sdk/index.js";
import { type CodingAgentHost, createCodingAgentHost } from "../../src/public-api/sdk.js";
import { managedSdk } from "../fixtures/managed-sdk.js";

describe("Coding Agent Host", () => {
	const hosts: Pick<CodingAgentHost, "close">[] = [];

	afterEach(async () => {
		await Promise.allSettled(hosts.map((host) => host.close()));
	});

	it("waits for an admitted Session creation and then closes the created Session", async () => {
		let finishCreation: ((result: CreateCodingAgentSessionResult) => void) | undefined;
		const closeSession = vi.fn(async () => undefined);
		const host = createCodingAgentHostFromSessionFactory<void>(async () => {
			return new Promise<CreateCodingAgentSessionResult>((resolve) => {
				finishCreation = resolve;
			});
		});
		hosts.push(host);

		const creation = host.createSession();
		const closing = host.close();
		finishCreation?.({ session: fakeSession(closeSession), diagnostics: [] });

		await expect(creation).resolves.toBeDefined();
		await expect(closing).resolves.toBeUndefined();
		expect(closeSession).toHaveBeenCalledOnce();
		await expect(host.createSession()).rejects.toThrow("CodingAgentHost is closing or closed");
	});

	it("retries only Sessions whose close operation failed", async () => {
		const firstClose = vi.fn(async () => undefined);
		const secondClose = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error("close failed"))
			.mockResolvedValueOnce(undefined);
		let created = 0;
		const host = createCodingAgentHostFromSessionFactory<void>(async (_options, lifecycle) => {
			created += 1;
			const close = created === 1 ? firstClose : secondClose;
			return {
				session: fakeSession(async () => {
					await close();
					lifecycle.onClosed();
				}),
				diagnostics: [],
			};
		});
		hosts.push(host);
		await host.createSession();
		await host.createSession();

		await expect(host.close()).rejects.toThrow("CodingAgentHost failed to close all Sessions");
		expect(firstClose).toHaveBeenCalledOnce();
		expect(secondClose).toHaveBeenCalledOnce();

		await expect(host.close()).resolves.toBeUndefined();
		expect(firstClose).toHaveBeenCalledOnce();
		expect(secondClose).toHaveBeenCalledTimes(2);
	});

	it("adapts shared host services without exposing them on Session", async () => {
		const observationRecords: RuntimeObservationRecord[] = [];
		const { options, runtime } = await managedSdk();
		const host = createCodingAgentHost();
		hosts.push(host);
		const input = options();
		const first = await host.createSession({
			...input,
			composition: {
				...input.composition,
				observationHub: {
					routes: [
						{
							port: {
								record(record) {
									observationRecords.push(record);
								},
							},
							route: { id: "test.sdk-observation" },
						},
					],
				},
			},
		});
		const second = await host.createSession(options());
		expect(runtime.snapshot().instances).toHaveLength(2);
		await first.session.prompt("one");
		expect(second.session.messages).toEqual([]);
		for (const concrete of ["modelRegistry", "settingsManager", "sessionManager", "resourceLoader"]) {
			expect(Reflect.has(first.session, concrete)).toBe(false);
		}

		await first.session.close();
		expect(runtime.snapshot().instances).toHaveLength(1);
		expect(
			observationRecords
				.filter((record) => record.token === RUNTIME_HOST_LIFECYCLE_OBSERVATION)
				.map((record) => record.payload as RuntimeHostLifecycleObservation),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ operation: "host.close", phase: "started" }),
				expect.objectContaining({ operation: "host.close", phase: "completed" }),
			]),
		);
		await host.close();
		await expect(second.session.prompt("closed")).rejects.toThrow("AgentSession is closed");
	});
});

function fakeSession(close: () => Promise<void>): CodingAgentSession {
	return { close } as unknown as CodingAgentSession;
}
