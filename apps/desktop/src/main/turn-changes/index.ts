import { join } from "node:path";
import { getPiSquareHomePath } from "@pi-square/coding-agent/config";
import type { TurnChangesStateUpdatedEvent } from "../../shared/turn-changes.js";
import { getSshConnection } from "../ssh/ssh-runtime.js";
import { TurnChangesService } from "./turn-changes-service.js";
import { NodeTurnSnapshotStore } from "./turn-snapshot-store.js";

const TURN_SNAPSHOTS_DIR = "turn-snapshots";

let snapshotStore: NodeTurnSnapshotStore | undefined;
let service: TurnChangesService | undefined;
const stateListeners = new Set<(event: TurnChangesStateUpdatedEvent) => void>();

export function getDesktopTurnSnapshotStore(): NodeTurnSnapshotStore {
	if (!snapshotStore) {
		snapshotStore = new NodeTurnSnapshotStore({
			rootDir: join(getPiSquareHomePath(), "desktop-app", TURN_SNAPSHOTS_DIR),
		});
		// 逻辑分支没有实体文件；只有会话删除确认后才按原键回收快照。
	}
	return snapshotStore;
}

export function getDesktopTurnChangesService(): TurnChangesService {
	if (!service) {
		service = new TurnChangesService({
			snapshotStore: getDesktopTurnSnapshotStore(),
			resolveSshConnection: getSshConnection,
			onStateUpdated: (event) => {
				for (const listener of stateListeners) listener(event);
			},
		});
	}
	return service;
}

export function subscribeTurnChangesStateUpdated(listener: (event: TurnChangesStateUpdatedEvent) => void): () => void {
	stateListeners.add(listener);
	return () => {
		stateListeners.delete(listener);
	};
}

export { TurnChangesService } from "./turn-changes-service.js";
export { NodeTurnSnapshotStore } from "./turn-snapshot-store.js";
