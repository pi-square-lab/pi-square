import assert from "node:assert/strict";
import test from "node:test";
import { resolveDevProcessEnvironment } from "./run-dev-electron.mjs";

test("development Electron requires local action approval by default", () => {
	assert.equal(resolveDevProcessEnvironment({}).PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS, "0");
});

test("Fresh Canary 不继承开发态自动审批，普通开发保留原配置", () => {
	const development = { PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS: "1" };
	const canary = resolveDevProcessEnvironment({
		...development,
		PI_SQUARE_UI_VERIFICATION: "1",
		PI_SQUARE_DESKTOP_RUNTIME_CANARY: "1",
		PI_SQUARE_DESKTOP_CANARY_GENERATION: "3",
	});
	assert.equal(canary.PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS, "0");
	assert.equal(canary.PI_SQUARE_DESKTOP_CANARY_GENERATION, undefined);
	assert.equal(resolveDevProcessEnvironment(development).PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS, "1");
});

test("development approval does not inherit old product state", () => {
	assert.deepEqual(resolveDevProcessEnvironment({ TENGEN_HOME: "old", tengen2_token: "prior", PI_SQUARE_HOME: "new" }), { PI_SQUARE_HOME: "new", PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS: "0" });
});
