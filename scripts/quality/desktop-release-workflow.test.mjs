import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { desktopReleaseMatrix } from "../release/desktop-release-targets.mjs";

const workflow = readFileSync(join(import.meta.dirname, "../../.github/workflows/desktop-release.yml"), "utf8");
const packagedWorkflow = readFileSync(
	join(import.meta.dirname, "../../.github/workflows/desktop-packaged.yml"),
	"utf8",
);
const upgradeWorkflow = readFileSync(
	join(import.meta.dirname, "../../.github/workflows/desktop-upgrade-e2e.yml"),
	"utf8",
);

const require = createRequire(join(import.meta.dirname, "../../apps/desktop/package.json"));
const { parse } = require("yaml");
const releaseWorkflow = parse(workflow);
const jobs = releaseWorkflow.jobs;
const packagedJobs = parse(packagedWorkflow).jobs;
const fullMatrix = desktopReleaseMatrix({ clientBuildProfile: "full", shouldPublish: true }).include;
function actionSteps(name) {
	return parse(readFileSync(join(import.meta.dirname, `../../.github/actions/${name}/action.yml`), "utf8")).runs.steps;
}

describe("Desktop release workflow contracts", () => {
	it("在 GitHub 托管 Windows x64 上为已审核的提交构建 Inno QA，且仅上传三件制品", () => {
		const source = readFileSync(
			join(import.meta.dirname, "../../.github/workflows/desktop-windows-inno-qa.yml"),
			"utf8",
		);
		const qa = parse(source);
		expect(Object.keys(qa.on)).toEqual(["workflow_dispatch"]);
		expect(qa.permissions).toEqual({ contents: "read" });
		expect(Object.keys(qa.jobs)).toEqual(["build"]);
		const job = qa.jobs.build;
		for (const guard of [
			"PI_SQUARE_INNO_QA_ENABLED == 'true'",
			"github.ref_protected",
			"github.event.repository.default_branch",
			"inputs.commit == github.sha",
		])
			expect(job.if).toContain(guard);
		expect(job["runs-on"]).toBe("windows-2025");
		expect(job.steps[0].if).toContain("runner.environment != 'github-hosted'");
		expect(job.steps[0].if).toContain("runner.arch != 'X64'");
		expect(job.steps[0].run).toContain("throw");
		expect(source).not.toMatch(/self-hosted|pi-square-g0-ephemeral|IsInRole|Start-Process .* -Verb RunAs/i);
		const uses = job.steps.filter((step) => step.uses);
		expect(uses.map((step) => step.uses)).toEqual([
			expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
			expect.stringMatching(/^actions\/setup-go@[a-f0-9]{40}$/),
			"./.github/actions/install-pnpm-dependencies",
			"./.github/actions/prepare-windows-sandbox",
			expect.stringMatching(/^actions\/upload-artifact@[a-f0-9]{40}$/),
		]);
		expect(uses[0].with["persist-credentials"]).toBe(false);
		const [, go, , sandbox, upload] = uses;
		expect(go.with).toMatchObject({ "go-version": "1.25.3", cache: false });
		const compiler = job.steps.find((step) => step.id === "inno");
		expect(job.steps.indexOf(compiler)).toBeGreaterThan(job.steps.indexOf(go));
		expect(job.steps.indexOf(compiler)).toBeLessThan(job.steps.indexOf(sandbox));
		expect(compiler.shell).toBe("pwsh");
		expect(compiler.run).toContain(
			"https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe",
		);
		expect(compiler.run).toContain("$env:RUNNER_TEMP");
		expect(compiler.run).toContain("/PORTABLE=1");
		expect(compiler.run).toContain("/CURRENTUSER");
		const install = compiler.run.indexOf("Start-Process");
		for (const guard of [
			"a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c",
			"Get-AuthenticodeSignature",
		]) {
			expect(compiler.run.indexOf(guard)).toBeGreaterThanOrEqual(0);
			expect(compiler.run.indexOf(guard)).toBeLessThan(install);
		}
		expect(compiler.run).toMatch(/ExitCode -ne 0[\s\S]*throw/);
		expect(compiler.run).toMatch(
			/f02fa0e5f237b47d7ed1edae9b991866ec94fe02af61eb6a73e94f92fe8e0604[\s\S]*throw[\s\S]*PI_SQUARE_INNO_SETUP_COMPILER=[^\n]*GITHUB_ENV/,
		);
		expect(sandbox.with.mode).toBe("test");
		expect(job.steps.filter((step) => JSON.stringify(step).includes("secrets.")).map((step) => step.uses)).toEqual([
			sandbox.uses,
		]);
		expect(job.steps.map((step) => step.run)).toContain("pnpm -C apps/desktop run package:win:inno:test");
		expect(upload.with["retention-days"]).toBe(3);
		const output = "$" + "{{ steps.output.outputs.exe }}";
		expect(upload.with.path.trim().split("\n")).toEqual([output, `${output}.sha256`, `${output}.qa.json`]);
		expect(source).not.toMatch(
			/: write|gh release|git push|--publish|latest\.yml|\.blockmap|\.files\.json|environment:/,
		);
	});
	it("downloads packaging inputs directly instead of restoring Actions caches", () => {
		expect(actionSteps("install-pnpm-dependencies").some((step) => step.uses?.startsWith("actions/cache"))).toBe(
			false,
		);
		expect(workflow).not.toContain("actions/cache");
		expect(workflow).not.toContain("desktop-download-cache");
		expect(workflow).not.toContain("prepare-desktop-resources");
		for (const job of [jobs.quality, jobs.build]) {
			const setupGo = job.steps.find((step) => step.uses === "actions/setup-go@v5");
			expect(setupGo.with.cache).toBe(false);
		}
	});

	it("triggers tag builds only when the tag commit is on main and matches the desktop version", () => {
		expect(releaseWorkflow.on.push).toEqual({ tags: ["v*"] });
		const scopeStep = jobs.prepare.steps.find((step) => step.id === "scope");
		expect(scopeStep.env).toEqual({
			EVENT_NAME: "$" + "{{ github.event_name }}",
			REF_TYPE: "$" + "{{ github.ref_type }}",
			REF_NAME: "$" + "{{ github.ref_name }}",
		});
		expect(scopeStep.run).toContain("node scripts/release/resolve-desktop-release-scope.mjs --github-output");
	});

	it("publishes each platform's installers as soon as it is built", () => {
		expect(jobs.build.strategy["fail-fast"]).toBe(false);
		expect(Object.keys(jobs)).toEqual([
			"prepare",
			"quality",
			"build",
			"publish-macos-adhoc",
			"android",
			"promote",
			"publish-github-metadata",
		]);
		expect(workflow).not.toContain("release-build-");
		expect(workflow).not.toContain("test:e2e:packaged");
		expect(workflow).not.toContain("merge:updates:mac");
		const buildSteps = jobs.build.steps;
		const index = (name) => buildSteps.findIndex((step) => step.name === name);
		const build = index("Build desktop installers");
		const verify = index("Verify updater artifacts");
		const rename = index("Name macOS update metadata per architecture");
		const renameWindows = index("Name Windows update metadata per architecture");
		const upload = index("Upload updater artifacts");
		const r2 = index("Publish installers to R2 and stage update metadata");
		const github = index("Add installers to GitHub Release");
		expect(build).toBeLessThan(verify);
		expect(verify).toBeLessThan(rename);
		expect(rename).toBeLessThan(upload);
		expect(verify).toBeLessThan(renameWindows);
		expect(renameWindows).toBeLessThan(upload);
		expect(buildSteps[renameWindows].run).toContain("latest-win-$" + "{{ matrix.winArch }}.yml");
		expect(upload).toBeLessThan(r2);
		expect(r2).toBeLessThan(github);
		expect(buildSteps[upload].with.name).toBe("desktop-$" + "{{ matrix.platform }}");
		expect(buildSteps[verify].if).toContain("runner.os != 'Windows'");
		expect(jobs.build.permissions).toEqual({ contents: "write" });
	});

	// 构建任务只上传安装包与暂存清单；清单上线集中在 desktop-promote。
	it("never publishes update metadata from a platform build", () => {
		const buildSteps = jobs.build.steps;
		const r2 = buildSteps.find((step) => step.name === "Publish installers to R2 and stage update metadata");
		expect(r2.if).toContain("needs.prepare.outputs.release_target == 'r2'");
		expect(r2.run).toBe("node scripts/publish-update-artifacts-r2.mjs --stage-metadata");
		expect(workflow).not.toContain("publish:updates:r2");
		const github = buildSteps.find((step) => step.name === "Add installers to GitHub Release");
		expect(github.run).toContain("publish-github-installers.mjs --platform desktop");
		expect(github.run).not.toContain(".yml");
		expect(github.run).not.toContain("--draft");
		expect(workflow).not.toContain("verify-update-feed");
	});

	// 上线清单会让用户开始收到新版本：全部平台成功后自动调用，也保留手动入口，
	// 并与构建使用同一套 R2 目标解析。
	it("promotes staged update metadata through one reusable workflow", () => {
		const promote = parse(
			readFileSync(join(import.meta.dirname, "../../.github/workflows/desktop-promote.yml"), "utf8"),
		);
		expect(Object.keys(promote.on).sort()).toEqual(["workflow_call", "workflow_dispatch"]);
		for (const trigger of ["workflow_call", "workflow_dispatch"]) {
			expect(promote.on[trigger].inputs.version.required).toBe(true);
			expect(promote.on[trigger].inputs.dry_run.default).toBe(false);
			expect(promote.on[trigger].inputs.platforms.default).toBe("");
		}
		expect(promote.jobs.promote.concurrency.group).toBe("desktop-promote-$" + "{{ inputs.channel }}");
		const steps = promote.jobs.promote.steps;
		const resolve = steps.find((step) => step.name === "Resolve R2 update target");
		expect(resolve.env.INPUT_RELEASE_TARGET).toBe("r2");
		expect(resolve.env.VAR_RELEASE_CHANNEL).toBe("$" + "{{ vars.PI_SQUARE_RELEASE_CHANNEL }}");
		expect(resolve.env.VAR_CLIENT_BUILD_PROFILE).toBe("$" + "{{ vars.PI_SQUARE_CLIENT_BUILD_PROFILE }}");
		expect(resolve.run).toContain("resolve-desktop-release-config.mjs --promotion-output");
		expect(resolve.run).toContain("resolve-desktop-release-config.mjs --export-env");
		const run = steps.find((step) => step.name === "Promote staged update metadata");
		expect(run.env.PROMOTE_PLATFORMS).toBe("$" + "{{ steps.target.outputs.platforms }}");
		expect(run.run).toContain("node scripts/promote-update-metadata-r2.mjs");
		expect(run.run).toContain("--dry-run");
		const attach = steps.find((step) => step.name === "Attach promoted metadata to GitHub Release");
		expect(attach.if).toContain("!inputs.dry_run");
		expect(attach.if).toContain("steps.target.outputs.channel != 'test'");
		expect(attach.env.PROMOTE_PLATFORMS).toBe(run.env.PROMOTE_PLATFORMS);
		expect(attach.run).toContain(`"\${RUNNER_TEMP}/promoted/latest.yml"`);
		expect(JSON.stringify(promote)).not.toContain("github.event.inputs");
	});

	it("promotes automatically only after every platform build succeeds", () => {
		expect(jobs.promote.needs).toEqual(["prepare", "build"]);
		expect(jobs.promote.uses).toBe("./.github/workflows/desktop-promote.yml");
		expect(jobs.promote.if).toContain("needs.prepare.outputs.should-publish == 'true'");
		expect(jobs.promote.if).toContain("needs.prepare.outputs.release_target == 'r2'");
		expect(jobs.promote.if).toContain("github.event.inputs.auto_promote != 'false'");
		expect(jobs.promote.if).not.toContain("always()");
		expect(jobs.promote.if).not.toContain("failure()");
		expect(jobs.promote.with.version).toBe("$" + "{{ needs.prepare.outputs.release-version }}");
		expect(jobs.promote.with.channel).toBe("$" + "{{ needs.prepare.outputs.channel }}");
		expect(jobs.promote.with.platforms).toBe("$" + "{{ needs.prepare.outputs.promotion-platforms }}");
		expect(jobs.promote.secrets).toBe("inherit");
		expect(jobs.promote.permissions).toEqual({ contents: "write" });
		expect(parse(workflow).on.workflow_dispatch.inputs.auto_promote.default).toBe(true);
	});

	it("uploads GitHub update metadata for built platforms and promotes the release to latest", () => {
		const job = jobs["publish-github-metadata"];
		expect(job.needs).toEqual(["prepare", "build"]);
		expect(job.if).toContain("always()");
		expect(job.if).toContain("needs.prepare.result == 'success'");
		expect(job.if).toContain("needs.prepare.outputs.should-publish == 'true'");
		expect(job.if).toContain("needs.prepare.outputs.release_target == 'github'");
		expect(job.if).toContain("needs.build.result == 'success' || needs.build.result == 'failure'");
		expect(job.permissions).toEqual({ contents: "write" });
		const upload = job.steps.find(
			(step) => step.name === "Merge per-architecture metadata and upload to GitHub Release",
		);
		expect(upload.env.BUILD_RESULT).toBe("$" + "{{ needs.build.result }}");
		expect(upload.run).toContain("merge-mac-update-metadata.mjs");
		expect(upload.run).toContain("merge-windows-update-metadata.mjs");
		expect(upload.run.indexOf("merge-windows-update-metadata.mjs")).toBeLessThan(
			upload.run.indexOf("gh release upload"),
		);
		expect(upload.run.indexOf("gh release upload")).toBeLessThan(
			upload.run.indexOf(`gh release edit "\${TAG}" --prerelease=false --latest`),
		);
		expect(upload.run).toContain("latest*.yml");
		expect(upload.run).toContain(`if [[ "\${BUILD_RESULT}" != "success" ]]`);
		const download = job.steps.find((step) => step.name === "Download update metadata");
		expect(download.with.pattern).toContain("'full' && 'desktop-*' || 'desktop-windows*'");
		const windowsOnly = upload.run.split("\nelse\n")[1];
		expect(windowsOnly).not.toContain("latest-win-arm64.yml");
		expect(windowsOnly).toContain(`if [[ ! -s "\${METADATA}/latest.yml" ]]`);
		expect(windowsOnly).toContain(`"\${METADATA}/latest.yml" --clobber`);
		expect(windowsOnly).not.toMatch(/latest\*|merge-mac/);
		const buildGithub = jobs.build.steps.find((step) => step.name === "Add installers to GitHub Release");
		expect(buildGithub.env.RELEASE_TARGET).toBe("$" + "{{ needs.prepare.outputs.release_target }}");
		expect(buildGithub.run).toContain("--prerelease");
	});

	it("verifies both isolated macOS artifacts before a separate DMG-only pre-release", () => {
		const inputs = releaseWorkflow.on.workflow_dispatch.inputs;
		expect(inputs.artifacts_only).toMatchObject({ type: "boolean", default: false });
		expect(inputs.publish_macos_adhoc).toMatchObject({ type: "boolean", default: false });
		const steps = jobs.build.steps;
		const index = (name) => steps.findIndex((step) => step.name === name);
		const build = steps[index("Build desktop installers")];
		expect(build.env.PI_SQUARE_MAC_SIGNING_MODE).toBe("$" + "{{ matrix.macSigningMode }}");
		expect(build.env.PI_SQUARE_UPDATE_GITHUB_OWNER).toBe("$" + "{{ github.repository_owner }}");
		expect(build.env.PI_SQUARE_UPDATE_GITHUB_REPO).toBe("$" + "{{ github.event.repository.name }}");
		expect(steps.find((step) => step.uses === "actions/checkout@v4").with["persist-credentials"]).toBe(false);
		for (const name of [
			"Configure macOS signing and notarization",
			"Verify updater artifacts",
			"Name macOS update metadata per architecture",
			"Upload updater artifacts",
			"Publish installers to R2 and stage update metadata",
		]) {
			expect(steps[index(name)].if).toContain("matrix.macSigningMode != 'adhoc'");
		}
		expect(steps[index("Add installers to GitHub Release")].if).toBe(
			"needs.prepare.outputs.should-publish == 'true' && needs.prepare.outputs.channel != 'test'",
		);
		for (const step of steps.filter((step) => JSON.stringify(step.env ?? {}).includes("secrets."))) {
			expect(step.if).toContain("matrix.macSigningMode != 'adhoc'");
		}
		for (const name of ["Publish installers to R2 and stage update metadata", "Add installers to GitHub Release"]) {
			expect(steps[index(name)].if).toContain("needs.prepare.outputs.should-publish == 'true'");
		}
		const verify = index("Verify and name the ad-hoc macOS DMG");
		const upload = index("Upload the verified ad-hoc macOS DMG");
		const github = index("Add installers to GitHub Release");
		expect(index("Build desktop installers")).toBeLessThan(verify);
		expect(verify).toBeLessThan(upload);
		expect(upload).toBeLessThan(github);
		expect(steps[verify].run).toContain(`node scripts/verify-mac-adhoc-dmg.mjs --arch "\${MAC_ARCH}"`);
		expect(steps[verify]["working-directory"]).toBe("apps/desktop");
		expect(steps[upload].with.path).toMatch(/^apps\/desktop\/release\/pi-square-.*-macos-.*\.dmg$/);
		expect(steps[upload].with["if-no-files-found"]).toBe("error");

		const publishJob = jobs["publish-macos-adhoc"];
		expect(publishJob.needs).toEqual(["prepare", "build"]);
		expect(publishJob.if).toBe(
			"needs.prepare.outputs.publish-macos-adhoc == 'true' && needs.prepare.outputs.should-publish == 'false'",
		);
		expect(publishJob).not.toHaveProperty("environment");
		const downloads = publishJob.steps.filter((step) => step.uses === "actions/download-artifact@v4");
		expect(downloads.map((step) => [step.with.name, step.with.path])).toEqual([
			["desktop-macos-arm64", "$" + "{{ runner.temp }}/macos-adhoc/arm64"],
			["desktop-macos-x64", "$" + "{{ runner.temp }}/macos-adhoc/x64"],
		]);
		expect(publishJob.steps.at(-1).run).toContain(
			`publish-macos-adhoc-release.mjs --publish "\${RUNNER_TEMP}/macos-adhoc"`,
		);
	});

	it("runs quality and packaging tests before the platform matrix", () => {
		expect(workflow).toContain("  quality:");
		expect(workflow).toMatch(/run: pnpm run check:full\r?\n/);
		expect(workflow).toContain("run: pnpm run test:quality");
		expect(workflow).toContain("run: pnpm run verify:desktop:contracts");
		expect(workflow).toContain("run: pnpm run test:desktop:packaging");
		expect(jobs.quality.steps.find((step) => step.name === "Test macOS ad-hoc pre-release publishing").run).toBe(
			"node scripts/quality/run-vitest.mjs --run scripts/release/publish-macos-adhoc-release.test.mjs",
		);
		expect(workflow).toContain("needs: [prepare, quality]");
	});

	it("verifies locked sandbox artifacts after dependencies and never grants release access to G0", () => {
		const steps = actionSteps("prepare-windows-sandbox");
		expect(steps.map((step) => step.run)).toEqual([
			"node apps/desktop/scripts/windows-sandbox-artifact.mjs",
			"pnpm -C apps/desktop run prepare:sandbox:windows",
		]);
		expect(steps[1].env.PI_SQUARE_SANDBOX_ACTIONS_TOKEN).toBeUndefined();
		for (const step of steps) expect(step.env.PI_SQUARE_BUILD_ENV).toMatch(/^\$\{\{ inputs\.mode \}\}$/);
		expect(JSON.stringify(steps)).not.toMatch(/cargo|rust-toolchain|actions\/checkout|releases\/download/);
		for (const buildSteps of [jobs.build.steps, packagedJobs.smoke.steps]) {
			const sandbox = buildSteps.findIndex((step) => step.uses === "./.github/actions/prepare-windows-sandbox");
			const install = buildSteps.findIndex((step) => step.uses === "./.github/actions/install-pnpm-dependencies");
			expect(install).toBeGreaterThanOrEqual(0);
			expect(sandbox).toBeGreaterThan(install);
			expect(buildSteps[sandbox].if).toBe("runner.os == 'Windows'");
			expect(buildSteps[sandbox].with).toEqual({ mode: buildSteps === jobs.build.steps ? "production" : "test" });
		}
	});

	it("uses Desktop marketplace defaults without injecting an unauthorized update provider", () => {
		const build = packagedJobs.smoke.steps.find((step) => step.name === "Build unpacked Desktop package");
		expect(build.env.PI_SQUARE_BUILD_ENV).toBe("test");
		expect(Object.keys(build.env).filter((key) => /^PI_SQUARE_(UPDATE_|OPEN_MARKETPLACE_)/.test(key))).toEqual([]);
	});

	it("runs packaged E2E on the resolved runners, with xvfb for Linux", () => {
		expect(packagedJobs.smoke["runs-on"]).toBe(`\${{ matrix.runner }}`);
		expect(packagedWorkflow).toContain("pnpm run test:e2e:packaged");
		expect(packagedWorkflow).toContain("xvfb-run --auto-servernum");
	});

	it("installs Linux bubblewrap build dependencies in packaged and release builds", () => {
		for (const workflowSource of [packagedWorkflow, workflow]) {
			expect(workflowSource).toContain("Install Linux packaging dependencies");
			expect(workflowSource).toContain("if: runner.os == 'Linux'");
			expect(workflowSource).toContain("build-essential libcap-dev meson ninja-build pkg-config xz-utils");
		}
	});

	it("builds and uploads all Linux release formats", () => {
		expect(fullMatrix.find(({ platform }) => platform === "linux")).toMatchObject({
			runner: "ubuntu-latest",
			command: "dist:linux",
		});
		expect(workflow).toContain("pkg-config xz-utils rpm");
		expect(workflow).toContain("apps/desktop/release/*.AppImage");
		expect(workflow).toContain("apps/desktop/release/*.deb");
		expect(workflow).toContain("apps/desktop/release/*.rpm");
	});

	it("keeps pull-request Linux packaging on the AppImage smoke target", () => {
		expect(packagedJobs.smoke.steps.some((step) => step.run === `pnpm run \${{ matrix.build-command }}`)).toBe(true);
		const desktopPackage = JSON.parse(
			readFileSync(join(import.meta.dirname, "../../apps/desktop/package.json"), "utf8"),
		);
		expect(desktopPackage.scripts["dist:linux:test"]).toContain("dist:linux:appimage");
	});

	it("builds and uploads all Windows release formats", () => {
		expect(fullMatrix.find(({ platform }) => platform === "windows")?.command).toBe("dist:win");
		expect(workflow).toContain("apps/desktop/release/*.exe");
		expect(workflow).toContain("apps/desktop/release/*.msi");
		expect(workflow).toContain("apps/desktop/release/*.zip");

		const desktopPackage = JSON.parse(
			readFileSync(join(import.meta.dirname, "../../apps/desktop/package.json"), "utf8"),
		);
		expect(desktopPackage.scripts["dist:win"]).toBe("pnpm run package:win");
		expect(desktopPackage.scripts["package:win"]).toMatch(/--platform win$/);
	});

	it("keeps pull-request Windows packaging on the unpacked smoke target", () => {
		const desktopPackage = JSON.parse(
			readFileSync(join(import.meta.dirname, "../../apps/desktop/package.json"), "utf8"),
		);
		expect(desktopPackage.scripts["pack:win:test"]).toContain("pack:win");
	});

	it("installs the Electron audio runtime required by Ubuntu 24.04", () => {
		const packagedSmokeJob = packagedWorkflow.split("\n  smoke:\n")[1];
		expect(packagedSmokeJob).toBeDefined();
		expect(packagedSmokeJob).toContain("Install Linux Electron runtime dependencies");
		expect(packagedSmokeJob).toContain("libasound2t64");
	});

	it("installs the IM gateway Go toolchain from its module declaration", () => {
		const packagedSmokeJob = packagedWorkflow.split("\n  smoke:\n")[1];
		const releaseBuildJob = workflow.split("\n  build:\n")[1];
		for (const jobSource of [packagedSmokeJob, releaseBuildJob]) {
			expect(jobSource).toBeDefined();
			expect(jobSource).toContain("Set up Go for IM gateway");
			expect(jobSource).toContain("uses: actions/setup-go@v5");
			expect(jobSource).toContain("go-version-file: apps/im-gateway/go.mod");
		}
		expect(packagedSmokeJob).toContain("cache-dependency-path: apps/im-gateway/go.sum");
	});

	it("uses the same publish jobs for tagged stable and dispatched test/stable releases", () => {
		expect(workflow).toContain("build_version:");
		expect(workflow).toContain("should-publish: $" + "{{ steps.config.outputs.should_publish }}");
		expect(workflow).toContain("needs.prepare.outputs.should-publish == 'true'");
		expect(workflow).toContain("'desktop-test'");
		expect(workflow).toContain("environment: $" + "{{");
		expect(workflow).toContain("'desktop-production' }}");
		expect(workflow).toContain("OUTPUT_BUILD_VERSION");
		expect(workflow).toContain("REQUIRE_RELEASE_SIGNATURE");
		expect(workflow).toContain("needs.prepare.outputs.should-publish == 'true'");
		const github = jobs.build.steps.find((step) => step.name === "Add installers to GitHub Release");
		expect(github.env.RELEASE_VERSION).toBe("$" + "{{ needs.prepare.outputs.release-version }}");
	});

	// im-gateway 的 sidecar 由 prepare-pack.js 交叉编译进发布包，但它的 Go 测试
	// 既不在 `pnpm run check` 里，im-gateway.yml 也不 gate 本流水线。少了这道门禁，
	// 测试失败的 sidecar 会被静默打包发布。
	it("gates the release on the IM gateway Go tests", () => {
		const qualityJob = workflow.slice(workflow.indexOf("\n  quality:"), workflow.indexOf("\n  build:"));
		expect(qualityJob).toContain("go test ./...");
		expect(qualityJob).toContain("working-directory: apps/im-gateway");
		expect(qualityJob).toContain("go-version-file: apps/im-gateway/go.mod");
	});

	it("builds each Windows architecture on a matching hosted runner", () => {
		expect(jobs.build.strategy.matrix).toBe("$" + "{{ fromJSON(needs.prepare.outputs.matrix) }}");
		const windowsBuilds = fullMatrix.filter((entry) => entry.winArch);
		expect(windowsBuilds.map(({ runner, command, winArch }) => ({ runner, command, winArch }))).toEqual([
			{ runner: "windows-latest", command: "dist:win", winArch: "x64" },
			{ runner: "windows-11-arm", command: "dist:win:arm64", winArch: "arm64" },
		]);
	});

	it("builds each macOS architecture on a matching hosted runner", () => {
		expect(workflow).toContain("runs-on: $" + "{{ matrix.runner }}");
		expect(
			fullMatrix
				.filter(({ macArch }) => macArch)
				.map(({ runner, macArch, command }) => ({ runner, macArch, command })),
		).toEqual([
			{ runner: "macos-26", macArch: "arm64", command: "dist:mac:arm64" },
			{ runner: "macos-26-intel", macArch: "x64", command: "dist:mac:x64" },
		]);
		expect(workflow).not.toContain("pi-square-mac");
	});

	it("allows enough wall clock for signing and notarizing both macOS architectures", () => {
		const buildJob = workflow.slice(workflow.indexOf("\n  build:"));
		const timeout = Number(buildJob.match(/timeout-minutes: (\d+)/)?.[1]);
		expect(timeout).toBeGreaterThanOrEqual(120);
	});

	// R2 是更新源，GitHub Release 是对外的下载入口和版本说明归档。早先两个发布 job
	// 按 release_target 互斥，商业版发版在 GitHub 上什么都看不到。
	it("publishes a GitHub Release alongside R2 for every non-test channel", () => {
		expect(workflow).toContain("- name: Add installers to GitHub Release");
		expect(workflow).toContain("needs.prepare.outputs.channel != 'test'");
		expect(workflow).not.toContain("needs.prepare.outputs.release_target != 'r2'");
	});

	it("uses the versioned release note as the GitHub Release body", () => {
		expect(workflow).toContain("node scripts/release/release-notes.mjs --check");
		expect(workflow).toContain("node scripts/release/publish-github-installers.mjs");
		expect(workflow).not.toContain("--generate-notes");
		// 正文缺失要在质量阶段就失败，而不是等平台矩阵签名公证跑完。
		const gate = jobs.quality.steps.find((step) => step.name === "Verify release notes exist");
		expect(gate.run).toBe("node scripts/release/release-notes.mjs --check");
		expect(gate.if).toBe("needs.prepare.outputs.should-publish == 'true'");
	});

	it("分离期禁止发行、推广、真实升级及 npm 发布，不向执行器签发生产权限", () => {
		const readJobs = (name) =>
			parse(readFileSync(join(import.meta.dirname, `../../.github/workflows/${name}.yml`), "utf8")).jobs;
		for (const job of [jobs.prepare, readJobs("desktop-promote").promote, parse(upgradeWorkflow).jobs.upgrade]) {
			expect(job.if).toBe("$" + "{{ false }}");
		}
		expect(readJobs("npm-release").publish.if).toMatch(/^false && /);
		for (const [key, job] of Object.entries(jobs)) {
			if (key === "prepare") continue;
			expect([job.needs].flat()).toContain("prepare");
			if (job.if.includes("always()")) expect(job.if).toContain("needs.prepare.result == 'success'");
		}
	});

	it("Android 只允许未签名 QA，保留停用的独立发行配置合同", () => {
		const android = jobs.android;
		expect(android.needs).toEqual(["prepare", "quality"]);
		expect(android.if).toBe(
			"needs.prepare.outputs.client-build-profile == 'full' && needs.prepare.outputs.should-publish == 'true' && needs.prepare.outputs.channel != 'test'",
		);
		expect(android.environment).toBe("desktop-production");
		expect(android.permissions).toEqual({ contents: "write" });
		const steps = android.steps;
		const index = (name) => steps.findIndex((step) => step.name === name);
		const prepare = steps[index("Prepare Android release signing")];
		expect(prepare.env).not.toHaveProperty("RELEASE_VERSION");
		for (const name of [
			"PI_SQUARE_ANDROID_KEYSTORE_BASE64",
			"PI_SQUARE_ANDROID_KEYSTORE_PASSWORD",
			"PI_SQUARE_ANDROID_KEY_ALIAS",
			"PI_SQUARE_ANDROID_KEY_PASSWORD",
		]) {
			expect(prepare.env[name]).toBe(`${"$"}{{ secrets.${name} }}`);
		}
		expect(steps.find((step) => step.uses === "gradle/actions/setup-gradle@v4").with["cache-disabled"]).toBe(true);
		expect(steps[index("Test Android host logic")].run).toContain(":shared:testAndroidHostTest");
		expect(steps[index("Build signed Android release APK")].run).toContain(
			"-PpiSquareSplitApks=true :androidApp:assembleRelease",
		);
		expect(steps[index("Verify and name signed Android APK")].run).toContain('apksigner" verify');
		expect(steps[index("Upload signed Android APK")].with.path).toBe("$" + "{{ env.PI_SQUARE_ANDROID_APK_PATH }}");
		const publish = steps[index("Add Android APK to GitHub Release")];
		expect(publish.env.RELEASE_VERSION).toBe("$" + "{{ needs.prepare.outputs.release-version }}");
		expect(publish.run).toContain("publish-github-installers.mjs --platform android");
		expect(index("Test Android host logic")).toBeLessThan(index("Build signed Android release APK"));
		expect(index("Build signed Android release APK")).toBeLessThan(index("Verify and name signed Android APK"));
		expect(index("Verify and name signed Android APK")).toBeLessThan(index("Add Android APK to GitHub Release"));
		expect(steps[index("Clean Android signing key")].if).toBe("always()");
		const gradle = readFileSync(
			join(import.meta.dirname, "../../apps/mobile/client-android/androidApp/build.gradle.kts"),
			"utf8",
		);
		expect(gradle).toContain('applicationId = "dev.pi_square.mobile"');
		expect(gradle).toMatch(/debug\s*\{[^}]*signingConfig = null/);
		expect(gradle).toMatch(/release\s*\{[^}]*signingConfig = null/);
		expect(gradle).not.toMatch(/signingConfigs|storePassword|keyPassword/);
		expect(gradle).toContain('beforeVariants(selector().withBuildType("release")) { it.enable = false }');
		expect(gradle).toContain('providers.gradleProperty("piSquareAndroidVersionName")');
		expect(gradle).toContain('providers.gradleProperty("piSquareAndroidVersionCode")');
		expect(gradle).toContain('include(providers.gradleProperty("piSquareAndroidAbi").get())');
		expect(
			readFileSync(join(import.meta.dirname, "../../apps/mobile/client-android/gradle.properties"), "utf8"),
		).toMatch(/^piSquareAndroidAbi=arm64-v8a\r?$/m);
		expect(gradle).toContain('providers.gradleProperty("piSquareSplitApks").orElse("false")');
		expect(gradle).not.toContain("PI_SQUARE_ANDROID_VERSION_NAME");
	});

	it("provides an isolated test-channel workflow for real install and restart upgrades", () => {
		expect(upgradeWorkflow).toContain("baseline_version:");
		expect(upgradeWorkflow).toContain("candidate_version:");
		expect(upgradeWorkflow).toContain("environment: desktop-test");
		expect(upgradeWorkflow).toContain("pnpm run test:e2e:upgrade");
		expect(upgradeWorkflow).toContain("xvfb-run --auto-servernum");
		expect(upgradeWorkflow).toContain("upgrade-e2e-diagnostics");
	});
});
