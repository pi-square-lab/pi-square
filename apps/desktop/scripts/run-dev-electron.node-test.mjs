import assert from "node:assert/strict";
import test from "node:test";
import { resolveDevProcessEnvironment } from "./run-dev-electron.mjs";

test("development Electron requires local action approval by default", () => {
	assert.equal(resolveDevProcessEnvironment({}).PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS, "0");
});

test("development approval does not inherit old product state", () => {
	assert.deepEqual(resolveDevProcessEnvironment({ TENGEN_HOME: "old", tengen2_token: "prior", PI_SQUARE_HOME: "new" }), { PI_SQUARE_HOME: "new", PI_SQUARE_DEV_AUTO_APPROVE_ACTIONS: "0" });
});
