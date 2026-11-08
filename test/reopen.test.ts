import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReopenPiArgs, decideReopen, reopenLabel } from "../reopen-core.ts";

test("buildReopenPiArgs: --session 定点打开既有会话（--resume 是无参选择器）", () => {
	assert.deepEqual(buildReopenPiArgs("/home/agent/.pi/agent/sessions/x/main.jsonl"), [
		"--session",
		"/home/agent/.pi/agent/sessions/x/main.jsonl",
	]);
});

test("reopenLabel: 会话名优先；无会话名退化为 reopen-<id8>；非法字符归一", () => {
	assert.equal(reopenLabel("summary-v2-sorter", "abcdef123456"), "summary-v2-sorter");
	assert.equal(reopenLabel(undefined, "abcdef1234567890"), "reopen-abcdef12");
	assert.equal(reopenLabel("  ", "abcdef1234567890"), "reopen-abcdef12");
	assert.equal(reopenLabel("看板 收敛 v2", "x"), "v2"); // 非法字符归一且首尾 - 被剥
});

test("decideReopen: 单写者守门——被存活 tab 持有的会话拒绝", () => {
	const held = decideReopen({ holderLabel: "p8-handoff" });
	assert.equal(held.ok, false);
	assert.match((held as { error: string }).error, /already held by live tab/);
});

test("decideReopen: label 冲突拒绝；干净即放行", () => {
	const clash = decideReopen({ labelClash: true });
	assert.equal(clash.ok, false);
	assert.match((clash as { error: string }).error, /label already exists/);
	assert.deepEqual(decideReopen({}), { ok: true });
});
