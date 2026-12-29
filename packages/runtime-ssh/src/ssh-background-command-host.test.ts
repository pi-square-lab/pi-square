import { createNodeSshProcessRunner, SshConnection } from "@pi-square/ssh-transport";
import {
	buildSshHelperForTests,
	createLoopbackSshConnection,
	createLoopbackTempDir,
	unwrapLoginShellCommand,
} from "@pi-square/ssh-transport/testing";
import { describe, expect, it, vi } from "vitest";
import { createSshBackgroundCommandHost } from "./ssh-background-command-host.js";

const helperBinary = buildSshHelperForTests();

function start(connection: SshConnection, command: string) {
	const output: string[] = [];
	const onExit = vi.fn();
	const onError = vi.fn<(error: Error) => void>();
	const process = createSshBackgroundCommandHost(connection).processOperations.spawn({
		command,
		cwd: createLoopbackTempDir("pi-square-remote-task-"),
		env: {},
		onOutput: (text) => output.push(text),
		onExit,
		onError,
	});
	return { process, output, onExit, onError };
}

function cancellableConnection() {
	if (process.platform !== "win32") return createLoopbackSshConnection();
	// Git Bash 回环的同步 taskkill /T 会阻塞测试线程，还可能遗留 sleep 孙进程。
	// 用单个 Node 进程代替本机 ssh，保留真实执行器的管道、取消和退出处理。
	const runner = createNodeSshProcessRunner({ sshBinary: process.execPath });
	const host = { id: "loopback", label: "loopback", target: "loopback" };
	return new SshConnection(host, {
		runner: {
			async run(request) {
				const command = unwrapLoginShellCommand(request.argv.at(-1) ?? "");
				if (command.includes("echo up")) {
					// 首行输出是停止同步点，定时退出只防止测试异常时留下子进程。
					return runner.run({ ...request, argv: ["-e", 'console.log("up"); setTimeout(() => {}, 3000)'] });
				}
				const stdout = Buffer.from(command.startsWith("uname") ? "Linux\nx86_64\n" : "");
				return { exitCode: 0, stdout, stderr: "", aborted: false };
			},
		},
	});
}

describe("远端后台任务：没有 helper 时绑在 SSH 通道上", () => {
	it("输出与退出码照常回来", async () => {
		const finished = start(createLoopbackSshConnection(), "echo hello; exit 2");
		await vi.waitFor(() => expect(finished.onExit).toHaveBeenCalledWith(2), { timeout: 4000 });
		expect(finished.output.join("")).toBe("hello\n");
		expect(finished.onError).not.toHaveBeenCalled();
	});

	it("仅关闭通道不能确认远端已停止", async () => {
		const stopped = start(cancellableConnection(), "echo up; sleep 60");
		try {
			await vi.waitFor(() => expect(stopped.output.join("")).toBe("up\n"), { timeout: 4000 });
		} finally {
			stopped.process.stop();
		}
		await vi.waitFor(
			() =>
				expect(stopped.onError.mock.calls.map(([error]) => error.message)).toEqual([
					expect.stringMatching(/unverifiable/),
				]),
			{ timeout: 4000 },
		);
		expect(stopped.onExit).not.toHaveBeenCalled();
	});
});

describe.skipIf(!helperBinary)("远端后台任务：由 helper 托管", () => {
	const connect = () => createLoopbackSshConnection("loopback", { helper: { resolveBinary: () => helperBinary } });

	it("输出与退出码照常回来", async () => {
		const task = start(connect(), "echo hello; exit 2");
		await vi.waitFor(() => expect(task.onExit).toHaveBeenCalledWith(2), { timeout: 15_000 });
		expect(task.output.join("")).toBe("hello\n");
		expect(task.onError).not.toHaveBeenCalled();
	});

	it("连接中途断开，任务继续跑，重连后输出一行不少", async () => {
		const connection = connect();
		const task = start(connection, "echo before; sleep 1; echo after; exit 0");
		await vi.waitFor(() => expect(task.output.join("")).toBe("before\n"), { timeout: 15_000 });

		// 网络断了：helper 的通道被掐掉。任务是远端一个独立的会话，不受影响。
		(await connection.helper())?.close();

		await vi.waitFor(() => expect(task.onExit).toHaveBeenCalledWith(0), { timeout: 20_000 });
		expect(task.output.join("")).toBe("before\nafter\n");
		expect(task.onError).not.toHaveBeenCalled();
	});

	it("停止会结束远端的整棵进程树", async () => {
		const connection = connect();
		const task = start(connection, "echo up; sleep 60");
		await vi.waitFor(() => expect(task.output.join("")).toBe("up\n"), { timeout: 15_000 });

		task.process.stop();

		await vi.waitFor(() => expect(task.onExit.mock.calls.length + task.onError.mock.calls.length).toBe(1), {
			timeout: 15_000,
		});
		if (task.onError.mock.calls.length) expect(task.onError.mock.calls[0][0].message).toMatch(/unverifiable/);
		else expect(task.onExit).toHaveBeenCalledWith(undefined);
		const helper = await connection.helper();
		await vi.waitFor(
			async () => {
				const { tasks } = (await helper?.call<{ tasks: { state: string }[] }>("proc.list")) ?? { tasks: [] };
				expect(tasks.filter((item) => item.state === "live")).toEqual([]);
			},
			{ timeout: 15_000 },
		);
	});
});
