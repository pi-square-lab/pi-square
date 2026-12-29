import { join } from "node:path";
import { getPiSquareHomePath, openCredentialDirectory, readStorageHomeId } from "@pi-square/action-rpc";

/** 渠道沿用明文存储模式，但不复用旧平面记录或模型加密库。 */
export function channelCredentials(channel: "im" | "webhook") {
	const home = getPiSquareHomePath();
	const homeId = readStorageHomeId(home);
	const root = join(home, "desktop-app", "channels");
	const name = `${channel}.pi-square.credential.json`;
	let directoryId: string | undefined;
	function open(create: boolean) {
		if (readStorageHomeId(home) !== homeId) throw new Error("Changed channel credential home");
		const directory = openCredentialDirectory(root, create && !directoryId);
		if (directoryId && directory?.id !== directoryId) throw new Error("Changed channel credential directory");
		directoryId = directory?.id;
		const record = directory?.read(name);
		if (
			record &&
			(record.schemaVersion !== 1 ||
				record.channel !== channel ||
				record.homeId !== homeId ||
				record.directoryId !== directoryId ||
				!record.data ||
				typeof record.data !== "object" ||
				Array.isArray(record.data))
		) {
			throw new Error("Invalid channel credential identity");
		}
		return { directory, data: record?.data ?? {} };
	}
	return {
		path: join(root, name),
		read: () => open(false).data,
		write(data: object) {
			const { directory } = open(true);
			if (!directory) throw new Error("Missing channel credential directory");
			directory.write(name, { schemaVersion: 1, homeId, directoryId, channel, data });
		},
	};
}
