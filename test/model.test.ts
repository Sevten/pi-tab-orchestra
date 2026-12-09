import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	effectiveModel,
	MODEL_ENV_VAR,
	modelSearchSpec,
	validateModelSpec,
	type ModelListRunner,
} from "../core/model.ts";

test("MODEL_ENV_VAR naming follows the PI_TAB_ORCHESTRA_* family", () => {
	assert.equal(MODEL_ENV_VAR, "PI_TAB_ORCHESTRA_MODEL");
});

test("effectiveModel: explicit param wins, env default next, blank = unset", () => {
	assert.equal(effectiveModel("sonnet", "haiku"), "sonnet");
	assert.equal(effectiveModel(undefined, "haiku"), "haiku");
	assert.equal(effectiveModel("  ", "haiku"), "haiku");
	assert.equal(effectiveModel(undefined, "   "), undefined);
	assert.equal(effectiveModel(undefined, undefined), undefined);
});

test("modelSearchSpec: strips :thinking suffix, keeps provider/id", () => {
	assert.equal(modelSearchSpec("sonnet:high"), "sonnet");
	assert.equal(modelSearchSpec("openai/gpt-4o:low"), "openai/gpt-4o");
	assert.equal(modelSearchSpec("anthropic/*"), "anthropic/*");
	assert.equal(modelSearchSpec("deepseek-flash"), "deepseek-flash");
});

const catalog: ModelListRunner = async (spec) =>
	/^bogus/.test(spec)
		? { ok: true, stdout: `No models matching "${spec}"\n`, stderr: "" }
		: { ok: true, stdout: `provider  ${spec}\n`, stderr: "" };

test("validateModelSpec: catalog hit passes", async () => {
	assert.deepEqual(await validateModelSpec(catalog, "sonnet:high"), { ok: true });
});

test("validateModelSpec: no match rejects with a clear error", async () => {
	const r = await validateModelSpec(catalog, "bogus-nonexistent");
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /not found in the model catalog/);
});

test("validateModelSpec: runner failure rejects without throwing", async () => {
	const failing: ModelListRunner = async () => ({ ok: false, stdout: "", stderr: "boom" });
	const r = await validateModelSpec(failing, "sonnet");
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /catalog check failed/);
	const throwing: ModelListRunner = async () => {
		throw new Error("ENOENT");
	};
	const r2 = await validateModelSpec(throwing, "sonnet");
	assert.equal(r2.ok, false);
});
