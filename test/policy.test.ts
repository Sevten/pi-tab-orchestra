import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, validatePolicy, PolicyEnforcer, describePolicy, policyClause, READONLY_TOOLS } from "../policy.ts";
import { buildDispatchMessage } from "../dispatch.ts";

test("无 policy：一切放行", () => {
	assert.equal(decide(null, "edit", { path: "/x" }).block, false);
	assert.equal(decide({}, "bash", { command: "rm -rf /" }).block, false);
});

test("readonly：白名单集放行、bash/edit 拦、return_project 硬豁免", () => {
	const p = { readonly: true };
	assert.equal(decide(p, "read", { path: "/x" }).block, false);
	assert.equal(decide(p, "grep", { pattern: "x" }).block, false);
	assert.equal(decide(p, "ls", {}).block, false);
	assert.equal(decide(p, "tab_history", {}).block, false);
	assert.equal(decide(p, "bash", { command: "git log" }).block, true); // 只读命令也不行
	assert.equal(decide(p, "edit", {}).block, true);
	assert.equal(decide(p, "return_project", {}).block, false); // 回报通道豁免
	const d = decide(p, "bash", { command: "git log" });
	assert.ok(d.block && d.reason.includes("read-only"));
});

test("allow 白名单：只看名单，readonly 被覆盖；return_project 仍豁免", () => {
	const p = { readonly: true, allow: ["bash"] };
	assert.equal(decide(p, "bash", { command: "ls" }).block, false); // bash 放行（readonly 被覆盖）
	assert.equal(decide(p, "read", {}).block, true); // 不在白名单
	assert.equal(decide(p, "return_project", {}).block, false);
});

test("denyRules：一票否决、子串匹配 command 字段、覆盖 allow", () => {
	const p = { allow: ["bash"], denyRules: [{ tool: "bash", pattern: "rm -rf" }] };
	assert.equal(decide(p, "bash", { command: "echo rm -rf /tmp/x" }).block, true);
	assert.equal(decide(p, "bash", { command: "ls -la" }).block, false);
	// 大小写敏感
	assert.equal(decide(p, "bash", { command: "RM -RF x" }).block, false);
	// 命中 reason 带规则
	const d = decide(p, "bash", { command: "rm -rf /" });
	assert.ok(d.block && d.reason.includes("rm -rf"));
});

test("validatePolicy：denyRules 限命令工具、pattern 非空", () => {
	assert.equal(validatePolicy({ denyRules: [{ tool: "bash", pattern: "x" }] }), null);
	assert.ok(validatePolicy({ denyRules: [{ tool: "edit", pattern: "x" }] }));
	assert.ok(validatePolicy({ denyRules: [{ tool: "bash", pattern: "" }] }));
	assert.ok(validatePolicy({ allow: [""] }));
	assert.equal(validatePolicy({ readonly: true }), null);
});

test("回合归属制：interactive 回合不受限，extension/rpc 回合受限", () => {
	const e = new PolicyEnforcer({ readonly: true });
	e.onTurnSource("interactive");
	assert.equal(e.onToolCall("edit", {}), null); // 人开车：无限制
	e.onTurnSource("extension");
	assert.ok(e.onToolCall("edit", {})?.block); // 派遣指令回合受限
	e.onTurnSource("interactive");
	assert.equal(e.onToolCall("bash", { command: "x" }), null); // 交还后再接管：又不受限
	e.onTurnSource("rpc");
	assert.ok(e.onToolCall("edit", {})?.block); // rpc 视同派遣
});

test("撞墙计数：同回合第 3 次 block 起 terminate", () => {
	const e = new PolicyEnforcer({ readonly: true });
	e.onTurnSource("extension");
	for (let i = 1; i <= 4; i++) {
		const d = e.onToolCall("edit", {});
		assert.ok(d?.block);
		assert.equal(Boolean(d.terminate), i >= 3);
	}
	e.onTurnSource("extension"); // 新回合清零
	const d = e.onToolCall("edit", {});
	assert.ok(d?.block && !d.terminate);
});

test("describePolicy / policyClause：自然语言边界", () => {
	assert.ok(describePolicy({ readonly: true }).includes("read-only"));
	assert.ok(describePolicy({ allow: ["bash"] }).includes("bash"));
	assert.ok(describePolicy({ denyRules: [{ tool: "bash", pattern: "rm -rf" }] }).includes("rm -rf"));
	assert.equal(describePolicy(null), "");
	const clause = policyClause({ readonly: true });
	assert.ok(clause.includes("Tool boundary"));
	assert.ok(clause.includes("blocked"));
});

test("kickoff 任务书带边界段（透明度 ▲已决⑤）", () => {
	const msg = buildDispatchMessage(
		{ mode: "clean", targetCwd: "/tmp/x", briefing: "调研一下", onComplete: "stay", toolPolicy: { readonly: true } },
		"origin-proj",
	);
	assert.ok(msg.includes("Tool boundary"));
	assert.ok(msg.includes("read-only"));
	const noPolicy = buildDispatchMessage(
		{ mode: "clean", targetCwd: "/tmp/x", briefing: "调研一下", onComplete: "stay" },
		"origin-proj",
	);
	assert.ok(!noPolicy.includes("Tool boundary"));
});

test("readonly 白名单集与设计一致（不含 bash）", () => {
	assert.ok(READONLY_TOOLS.has("read"));
	assert.ok(READONLY_TOOLS.has("return_project") === false); // return_project 是硬豁免不在集合
	assert.ok(!READONLY_TOOLS.has("bash"));
	assert.ok(!READONLY_TOOLS.has("edit"));
	assert.ok(!READONLY_TOOLS.has("write"));
});
