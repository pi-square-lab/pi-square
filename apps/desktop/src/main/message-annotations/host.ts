import type { DesktopRuntimeHost } from "../agent-runtime/desktop-runtime-host.js";
import { getSharedRuntime } from "../runtime.js";
import { MessageAnnotationService } from "./service.js";

let service: MessageAnnotationService | undefined;

export function getMessageAnnotationService(): MessageAnnotationService {
	service ??= new MessageAnnotationService({
		source(runtimeId) {
			const runtime: ReturnType<typeof getSharedRuntime> &
				Partial<Pick<DesktopRuntimeHost, "captureManagedAnnotation">> = getSharedRuntime();
			const grant = runtime.captureManagedAnnotation?.(runtimeId);
			if (!grant) throw new Error("Managed annotation unavailable");
			return {
				path: grant.path,
				modelKey: grant.modelKey,
				grant,
				get history() {
					grant.check();
					return runtime.getFullHistory(runtimeId);
				},
			};
		},
		async complete(note, modelKey, signal, onText, grant, replay) {
			if (!grant || grant.modelKey !== modelKey) throw new Error("Missing annotation grant");
			return grant.run(note, signal, onText, replay);
		},
	});
	return service;
}

export async function forgetMessageAnnotations(sessionPath: string): Promise<void> {
	await getMessageAnnotationService().forget(sessionPath);
}
