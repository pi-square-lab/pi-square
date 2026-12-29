/**
 * Hello Tool - Minimal custom tool example
 */

import { Type } from "@pi-square/ai";
import type { ExtensionAPI } from "@pi-square/coding-agent";

export default function (api: ExtensionAPI) {
	api.registerTool({
		name: "hello",
		label: "Hello",
		description: "A simple greeting tool",
		parameters: Type.Object({
			name: Type.String({ description: "Name to greet" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const { name } = params as { name: string };
			return {
				content: [{ type: "text", text: `Hello, ${name}!` }],
				details: { greeted: name },
			};
		},
	});
}
