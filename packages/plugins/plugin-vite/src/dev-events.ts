export const PI_SQUARE_PLUGIN_DEV_PROTOCOL_VERSION = 1;

export type PiSquarePluginDevEvent =
	| {
			type: "ready";
			protocolVersion: typeof PI_SQUARE_PLUGIN_DEV_PROTOCOL_VERSION;
			pluginId: string;
			entryUrl: string;
			origin: string;
		}
	| {
			type: "update";
			pluginId: string;
			reason: "entry" | "full-reload" | "resource";
			path?: string;
			triggeredBy?: string;
		}
	| {
			type: "error";
			pluginId?: string;
			message: string;
		};

type PiSquarePluginDevEventListener = (event: PiSquarePluginDevEvent) => void;

let listener: PiSquarePluginDevEventListener | undefined;

export function setPiSquarePluginDevEventListener(nextListener: PiSquarePluginDevEventListener | undefined): void {
	listener = nextListener;
}

export function emitPiSquarePluginDevEvent(event: PiSquarePluginDevEvent): void {
	listener?.(event);
}
