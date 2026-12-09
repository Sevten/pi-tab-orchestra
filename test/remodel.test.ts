import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRegistryModel } from "../domain/remodel-core.ts";

const CAT = [
	{ provider: "zai", id: "glm-4.5-air" },
	{ provider: "anthropic", id: "claude-sonnet-4" },
	{ provider: "openai", id: "gpt-5" },
	{ provider: "zai", id: "gpt-5" }, // 歧义 id：跨 provider 重名
];

test("provider/id 精确寻址；裸 id 唯一命中", () => {
	assert.deepEqual(resolveRegistryModel(CAT, "zai/glm-4.5-air"), { ok: true, model: CAT[0] });
	assert.deepEqual(resolveRegistryModel(CAT, "claude-sonnet-4"), { ok: true, model: CAT[1] });
});

test("歧义 id：优先当前 provider；无偏好可依时如实报错并要求 provider/id", () => {
	const byZai = resolveRegistryModel(CAT, "gpt-5", "zai");
	assert.equal(byZai.ok && byZai.model.provider, "zai");
	const byOpenai = resolveRegistryModel(CAT, "gpt-5", "openai");
	assert.equal(byOpenai.ok && byOpenai.model.provider, "openai");
	const ambiguous = resolveRegistryModel(CAT, "gpt-5");
	assert.equal(ambiguous.ok, false);
	assert.match((ambiguous as { error: string }).error, /ambiguous.*provider\/id/);
});

test("目录查无 / 空名 / 非法 thinking 后缀：各自如实报错", () => {
	assert.match((resolveRegistryModel(CAT, "nope") as { error: string }).error, /not found in this session's model catalog/);
	assert.equal((resolveRegistryModel(CAT, "  ") as { error: string }).error.includes("non-empty"), true);
	assert.match((resolveRegistryModel(CAT, "gpt-5:ultra") as { error: string }).error, /invalid thinking level suffix/);
});

test(":level 后缀随结果返回（pi setThinkingLevel 自行 clamp）", () => {
	const r = resolveRegistryModel(CAT, "glm-4.5-air:high");
	assert.equal(r.ok && r.model.id, "glm-4.5-air");
	assert.equal((r as { thinkingLevel: string }).thinkingLevel, "high");
});
