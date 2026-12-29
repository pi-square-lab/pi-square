import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** os.homedir() 在 Windows 读取 USERPROFILE，在 POSIX 读取 HOME；只改子进程环境。 */
export function runHistoryNode(home: string, args: string[], env?: Record<string, string>) {
	return execFileAsync(process.execPath, args, {
		env: { ...process.env, ...env, HOME: home, USERPROFILE: home },
		maxBuffer: 16 * 1024 * 1024,
	});
}
