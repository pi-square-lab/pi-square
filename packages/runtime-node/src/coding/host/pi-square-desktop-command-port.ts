import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import nodePath from "node:path";
import { getPiSquareHomePath } from "@pi-square/action-rpc";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
	type CommandProcessPort,
	DesktopCommandAbortedError,
	type DesktopCommandPort,
} from "../shared/desktop-command.js";
import { createNodeCommandProcessHost, NodeCommandProcessAbortedError } from "./command-process.js";

const DesktopConfigSchema = Type.Object(
	{ piSquareAppPath: Type.Optional(Type.String({ minLength: 1 })) },
	{ additionalProperties: true },
);

export interface NodePiSquareDesktopCommandPortOptions {
	readonly commandProcess?: CommandProcessPort;
	readonly platform?: NodeJS.Platform;
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly piSquareHomePath?: string;
	readonly fileExists?: (filePath: string) => Promise<boolean>;
	readonly readTextFile?: (filePath: string) => Promise<string>;
}

export function createNodePiSquareDesktopCommandPort(
	options: NodePiSquareDesktopCommandPortOptions = {},
): DesktopCommandPort {
	const commandProcess = options.commandProcess ?? createNodeCommandProcessHost();
	const locationOptions: PiSquareExecutableLocationOptions = {
		platform: options.platform ?? process.platform,
		environment: options.environment ?? process.env,
		piSquareHomePath: options.piSquareHomePath,
		fileExists: options.fileExists ?? defaultFileExists,
		readTextFile: options.readTextFile ?? defaultReadTextFile,
	};
	return {
		locate: () => findPiSquareExecutable(locationOptions),
		async run(executable, args, options) {
			try {
				return await commandProcess.run(executable, args, options);
			} catch (error) {
				if (error instanceof NodeCommandProcessAbortedError) throw new DesktopCommandAbortedError();
				throw error;
			}
		},
	};
}

let sharedDesktopCommandPort: DesktopCommandPort | undefined;

/** 进程级共享的桌面端命令端口：工具与图片文字识别器复用同一份定位与执行实现。 */
export function getNodePiSquareDesktopCommandPort(): DesktopCommandPort {
	sharedDesktopCommandPort ??= createNodePiSquareDesktopCommandPort();
	return sharedDesktopCommandPort;
}

interface PiSquareExecutableLocationOptions {
	readonly platform: NodeJS.Platform;
	readonly environment: Readonly<Record<string, string | undefined>>;
	readonly piSquareHomePath?: string;
	readonly fileExists: (filePath: string) => Promise<boolean>;
	readonly readTextFile: (filePath: string) => Promise<string>;
}

async function findPiSquareExecutable(
	options: PiSquareExecutableLocationOptions,
): Promise<{ path: string; staleConfiguredPath?: string }> {
	const environmentPath = options.environment.PI_SQUARE_DESKTOP_EXE;
	if (environmentPath && (await options.fileExists(environmentPath))) return { path: environmentPath };
	const configuredPath = await readConfiguredPiSquareAppPath(options);
	if (configuredPath && (await options.fileExists(configuredPath))) return { path: configuredPath };
	const candidates =
		options.platform === "win32"
			? [
					nodePath.join(options.environment.LOCALAPPDATA ?? "", "Programs", "pi-square", "pi-square.exe"),
					nodePath.join(options.environment.ProgramFiles ?? "C:\\Program Files", "pi-square", "pi-square.exe"),
				]
			: ["/Applications/pi-square.app/Contents/MacOS/pi-square", "/usr/local/bin/pi-square-desktop"];
	for (const candidate of candidates) {
		if (candidate && (await options.fileExists(candidate))) {
			return { path: candidate, staleConfiguredPath: configuredPath };
		}
	}
	const staleNote = configuredPath ? ` Configured piSquareAppPath is stale: ${configuredPath}` : "";
	throw new Error(
		`pi-square Desktop executable not found. Set PI_SQUARE_DESKTOP_EXE or start pi-square Desktop once to write piSquareAppPath.${staleNote}`,
	);
}

async function readConfiguredPiSquareAppPath(options: PiSquareExecutableLocationOptions): Promise<string | undefined> {
	try {
		const raw = await options.readTextFile(
			nodePath.join(options.piSquareHomePath ?? getPiSquareHomePath(), "desktop-config.json"),
		);
		const parsed: unknown = JSON.parse(raw);
		return Value.Check(DesktopConfigSchema, parsed) ? parsed.piSquareAppPath : undefined;
	} catch {
		return undefined;
	}
}

async function defaultFileExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.X_OK);
		return true;
	} catch {
		try {
			await access(filePath, constants.F_OK);
			return true;
		} catch {
			return false;
		}
	}
}

function defaultReadTextFile(filePath: string): Promise<string> {
	return readFile(filePath, "utf8");
}
