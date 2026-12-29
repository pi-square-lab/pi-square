import { createEmptyConversationDocument } from "@pi-square/runtime-core/conversation";
import { describe, expect, it } from "vitest";
import { createCodingAgentExtensionSessionViewFromSource } from "../../../src/adapters/extensions/runtime-session-view-adapter.js";

describe("createCodingAgentExtensionSessionViewFromSource", () => {
	it("projects the host-owned session directory without parsing the session path", () => {
		const view = createCodingAgentExtensionSessionViewFromSource(
			createSource({
				sessionDirectory: "virtual://session-artifacts",
				sessionPath: "opaque-session-location",
			}),
		);

		expect(view.getSessionDir()).toBe("virtual://session-artifacts");
		expect(view.getSessionFile()).toBe("opaque-session-location");
	});

	it("falls back to the working directory for non-persistent sessions", () => {
		const view = createCodingAgentExtensionSessionViewFromSource(createSource({}));

		expect(view.getSessionDir()).toBe("C:/workspace");
		expect(view.getSessionFile()).toBeUndefined();
	});
});

function createSource(location: { readonly sessionDirectory?: string; readonly sessionPath?: string }) {
	const document = createEmptyConversationDocument({
		sessionId: "session-1",
		createdAt: 1,
		cwd: "C:\\document-workspace",
	});
	return {
		sessionDirectory: location.sessionDirectory,
		sessionPath: location.sessionPath,
		readDocument: () => document,
		readWorkingDirectory: () => "C:/workspace",
	};
}
