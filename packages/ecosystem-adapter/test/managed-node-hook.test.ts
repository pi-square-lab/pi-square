import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { expect, it } from "vitest";
import { NodeHookCommandExecutor } from "../src/hooks/node-command-executor.js";

const input = {
	command: process.execPath,
	cwd: import.meta.dirname,
	stdin: "synthetic",
	timeoutMs: 8000,
};
const direct = (program: string) => ({ ...input, args: ["--permission", "-e", program] });

it("a managed Node Hook exits on owner pipe loss even when the parent process is still alive", async () => {
	const executor = new NodeHookCommandExecutor({ bindNodeLifetime: true });
	const children: ChildProcess[] = [];
	const events = channel("child_process");
	function capture(value: unknown) {
		if (value && typeof value === "object" && "process" in value && value.process instanceof ChildProcess)
			children.push(value.process);
	}
	events.subscribe(capture);
	const result = (() => {
		try {
			return executor.execute(
				direct(
					'process.stdin.resume();process.stdin.on("end",()=>{console.log("ready");setTimeout(()=>process.exit(7),5000)})',
				),
			);
		} finally {
			events.unsubscribe(capture);
		}
	})();
	try {
		expect(children).toHaveLength(1);
		const child = children[0];
		const [ready] = await once(child.stdout!, "data");
		expect(String(ready).trim()).toBe("ready");
		expect(child.exitCode).toBeNull();
		const owner = child.stdio[3];
		if (!owner) throw new Error("Missing owner pipe");
		owner.destroy();
		expect(await result).toMatchObject({ exitCode: 1 });
	} finally {
		const child = children[0];
		if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await result;
	}
});

it("only trusted direct Node invocations can opt in; ordinary commands and normal completion still work", async () => {
	const managed = new NodeHookCommandExecutor({ bindNodeLifetime: true });
	const command = direct("process.stdin.pipe(process.stdout)");
	expect(await managed.execute(command)).toMatchObject({ exitCode: 0, stdout: input.stdin });
	expect(await managed.execute({ ...command, command: "not-a-managed-command" })).toMatchObject({
		error: { code: "spawn_failed" },
	});
	expect(await managed.execute({ ...input, args: ["-e", "console.log(1)"] })).toMatchObject({
		error: { code: "spawn_failed" },
	});
	expect(await new NodeHookCommandExecutor().execute({ ...input, args: ["-e", "console.log(1)"] })).toMatchObject({
		exitCode: 0,
		stdout: "1\n",
	});
});
