import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createProfileEnvironment,
  resolveProfileLayout,
  resolveVerificationEnv,
  seedDebugProfile,
} from "./ui-verification-profile";

const temporaryPaths: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("UI verification profiles", () => {
  test("fresh runs never reuse their home while debug remains stable", () => {
    const root = temporaryDirectory("profiles");
    const shared = { workspaceId: "12345678", homeDirectory: root, runtimeRoot: join(root, "runtime") };
    const firstFresh = resolveProfileLayout({ ...shared, profile: "fresh", runId: "first" });
    const nextFresh = resolveProfileLayout({ ...shared, profile: "fresh", runId: "next" });
    const firstDebug = resolveProfileLayout({ ...shared, profile: "debug" });
    const nextDebug = resolveProfileLayout({ ...shared, profile: "debug" });

    expect(firstFresh.piSquareHome).not.toBe(nextFresh.piSquareHome);
    expect(firstDebug.piSquareHome).toBe(nextDebug.piSquareHome);
    expect(firstFresh.userDataDir).not.toBe(firstDebug.userDataDir);
    for (const profile of [firstFresh, nextFresh, firstDebug]) {
      const environment = createProfileEnvironment(profile, {});
      expect(environment.PI_SQUARE_ACTION_RPC_ENDPOINT_FILE).toBe(join(profile.piSquareHome, "action-server.json"));
    }
  });

  test("Fresh 仅继承启动所需环境，拒绝外部服务、模型认证与自动批准", () => {
    const layout = resolveProfileLayout({ profile: "fresh", workspaceId: "12345678", runtimeRoot: temporaryDirectory("env") });
    const inherited = {
      Path: "runtime-path", SystemRoot: "system", TEMP: "scratch", TENGEN_HOME: "retired",
      PI_SQUARE_REMOTE_DESKTOP_PAIRING_TOKEN: "unused", PI_SQUARE_REMOTE_DESKTOP_SIGNALING_URL: "unused",
      PI_SQUARE_WINDOWS_SANDBOX_HOST_PATH: "outside", PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS: "1",
      PI_SQUARE_PLUGIN_DEV: "outside", OPENAI_API_KEY: "unused", other_provider_token: "unused",
      NODE_OPTIONS: "external", HTTP_PROXY: "unused", Home: "outside", UserProfile: "outside",
      AppData: "outside", LocalAppData: "outside",
    };
    const environment = createProfileEnvironment(layout, inherited);
    expect(environment).toMatchObject({ Path: "runtime-path", SystemRoot: "system", TEMP: "scratch", PI_SQUARE_HOME: layout.piSquareHome });
    expect(Object.keys(inherited).filter(key => key in environment)).toEqual(["Path", "SystemRoot", "TEMP"]);
    const profile = join(layout.runtimeDir, "runs", layout.runId!, "profile");
    expect(environment).toMatchObject({ HOME: profile, USERPROFILE: profile, APPDATA: join(profile, "AppData", "Roaming"), LOCALAPPDATA: join(profile, "AppData", "Local") });
  });

  test("Runtime Canary publishes RPC under the fixture home without redirecting the regular profile", () => {
    const layout = resolveProfileLayout({
      profile: "fresh",
      workspaceId: "12345678",
      runtimeRoot: temporaryDirectory("canary"),
    });
    const piSquareHome = join(layout.runtimeDir, "runtime-canary", "fixture", "home");
    const runtimeCanary = { piSquareHome, agentDir: join(piSquareHome, "agent") };
    const environment = resolveVerificationEnv(layout, { runtimeCanary });
    expect(environment.PI_SQUARE_HOME).toBe(piSquareHome);
    expect(environment.PI_SQUARE_ACTION_RPC_ENDPOINT_FILE).toBe(join(piSquareHome, "action-server.json"));
    expect(environment.PI_SQUARE_DESKTOP_USER_DATA_DIR).toBe(join(piSquareHome, "electron-user-data"));
    expect(resolveVerificationEnv(layout, null).PI_SQUARE_ACTION_RPC_ENDPOINT_FILE).toBe(layout.endpointFile);
  });

  test("dev is attach-only and points to the regular development home", () => {
    const root = temporaryDirectory("dev-profile");
    const layout = resolveProfileLayout({
      profile: "dev",
      workspaceId: "12345678",
      homeDirectory: root,
      runtimeRoot: join(root, "runtime"),
    });
    const environment = createProfileEnvironment(layout, { PI_SQUARE_UI_VERIFICATION: "stale" });

    expect(layout.statePath).toBeNull();
    expect(layout.piSquareHome).toBe(join(root, ".pi-square-dev"));
    expect(environment.PI_SQUARE_UI_VERIFICATION).toBeUndefined();
  });
});

describe("debug profile seeding", () => {
  test("copies models and only referenced encrypted model credentials", () => {
    const root = temporaryDirectory("seed");
    const sourceHome = join(root, "source");
    const targetHome = join(root, "target");
    const credentialDir = join(sourceHome, "desktop-app", "credentials");
    mkdirSync(join(sourceHome, "agent"), { recursive: true });
    mkdirSync(credentialDir, { recursive: true });
    writeJson(join(sourceHome, "agent", "models.json"), {
      providers: {
        openai: { credentialRef: "openai-ref", apiKey: "plaintext-secret" },
        local: { apiKey: "env:LOCAL_MODEL_KEY" },
		command: { apiKey: "cmd:read-secret" },
      },
    });
    writeJson(join(sourceHome, "desktop-config.json"), {
      projects: ["C:/private-project"],
      language: "zh",
      defaultExecutionMode: "sandbox",
		defaultAgentMode: "coding",
      knowledgeBase: { enabled: true },
    });
    writeCredential(credentialDir, "referenced", "models", "openai-ref", "secret-ciphertext");
    writeCredential(credentialDir, "unreferenced", "models", "other-ref", "other-secret");
    writeCredential(credentialDir, "unrelated", "mcp", "server-ref", "mcp-secret");
    writeJson(join(sourceHome, "action-server.json"), { token: "must-not-copy" });

    const result = seedDebugProfile({
      sourceHome,
      targetHome,
      workspacePath: "C:/workspace/pi-square",
    });

    expect(result).toMatchObject({ seeded: true, modelsCopied: true, credentialsCopied: 1 });
    expect(JSON.stringify(result)).not.toContain("secret-ciphertext");
    expect(readJson(join(targetHome, "agent", "models.json"))).toMatchObject({
      providers: {
			openai: { credentialRef: "openai-ref" },
			local: { apiKey: "env:LOCAL_MODEL_KEY" },
			command: {},
		},
    });
		expect(readFileSync(join(targetHome, "agent", "models.json"), "utf8")).not.toContain(
			"plaintext-secret",
		);
    expect(readJson(join(targetHome, "desktop-app", "credentials", "referenced.credential.json")))
      .toMatchObject({ ciphertext: "secret-ciphertext" });
    expect(() => readFileSync(join(targetHome, "desktop-app", "credentials", "unrelated.credential.json")))
      .toThrow();
    expect(() => readFileSync(join(targetHome, "action-server.json"))).toThrow();

    const desktopConfig = readJson(join(targetHome, "desktop-config.json")) as Record<string, unknown>;
    expect(desktopConfig).toMatchObject({
      projects: [resolve("C:/workspace/pi-square")],
      notificationsEnabled: false,
      debugMode: true,
      language: "zh",
      defaultExecutionMode: "sandbox",
		defaultAgentMode: "coding",
      knowledgeBase: { enabled: false },
      appshot: { enabled: false },
    });
    expect(JSON.stringify(desktopConfig)).not.toContain("private-project");
  });

  test("initial seeding preserves debug edits while sync refreshes model data only", () => {
    const root = temporaryDirectory("sync");
    const sourceHome = join(root, "source");
    const targetHome = join(root, "target");
    const sourceCredentialDir = join(sourceHome, "desktop-app", "credentials");
    mkdirSync(join(sourceHome, "agent"), { recursive: true });
    mkdirSync(sourceCredentialDir, { recursive: true });
    writeJson(join(sourceHome, "agent", "models.json"), {
      providers: { openai: { credentialRef: "ref-v1" } },
    });
    writeCredential(sourceCredentialDir, "v1", "models", "ref-v1", "cipher-v1");

    seedDebugProfile({ sourceHome, targetHome, workspacePath: "C:/workspace" });
    writeJson(join(targetHome, "desktop-config.json"), { marker: "debug-edit" });
    writeJson(join(sourceHome, "agent", "models.json"), {
      providers: { openai: { credentialRef: "ref-v2" } },
    });
    writeCredential(sourceCredentialDir, "v2", "models", "ref-v2", "cipher-v2");

    expect(seedDebugProfile({ sourceHome, targetHome, workspacePath: "C:/workspace" }).seeded)
      .toBe(false);
    const synced = seedDebugProfile({
      sourceHome,
      targetHome,
      workspacePath: "C:/workspace",
      sync: true,
    });

    expect(synced.credentialsCopied).toBe(1);
    expect(readJson(join(targetHome, "desktop-config.json"))).toEqual({ marker: "debug-edit" });
    expect(() => readFileSync(join(targetHome, "desktop-app", "credentials", "v1.credential.json")))
      .toThrow();
    expect(readJson(join(targetHome, "desktop-app", "credentials", "v2.credential.json")))
      .toMatchObject({ ciphertext: "cipher-v2" });
  });
});

function temporaryDirectory(name: string): string {
  const path = join(tmpdir(), `pi-square-ui-profile-${name}-${crypto.randomUUID()}`);
  mkdirSync(path, { recursive: true });
  temporaryPaths.push(path);
  return path;
}

function writeCredential(
  directory: string,
  fileName: string,
  namespace: string,
  ownerId: string,
  ciphertext: string,
): void {
  writeJson(join(directory, `${fileName}.credential.json`), {
    schemaVersion: 1,
    ref: { namespace, ownerId, name: "api-key" },
    backend: "electron-safe-storage",
    ciphertext,
  });
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}
