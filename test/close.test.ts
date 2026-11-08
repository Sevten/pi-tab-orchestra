/**
 * tab_close 纯判定单测（close.ts）：红线、两档语义、强制转挂账。
 * tmux 执行与台账写入是 index.ts 接线（薄胶水），此处只测决策。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { decideClose, type CloseDecisionInput } from "../close.ts";

const tab = { windowId: "@5", label: "api-1", project: "/proj/api", sessionFile: "/x/a.jsonl" };
const base: Omit<CloseDecisionInput, "tab" | "force" | "reason"> = {
	foregroundWindowId: "@1",
	ownWindowId: "@2",
	isIdle: null,
	ledgerStatus: undefined,
};

test("tab_close: reason 必填（审计红线）", () => {
	const d = decideClose({ ...base, tab, force: false, reason: "  " });
	assert.equal(d.ok, false);
	if (!d.ok) assert.match(d.error, /reason is required/);
});

test("tab_close: 非受管窗口拒绝", () => {
	const d = decideClose({ ...base, tab: undefined, force: false, reason: "done" });
	assert.equal(d.ok, false);
	if (!d.ok) assert.match(d.error, /not a managed tab/);
});

test("tab_close: 前台/本会话窗口与手动 tab 拒绝", () => {
	const fg = decideClose({ ...base, tab: { ...tab, windowId: "@1" }, force: false, reason: "x" });
	assert.equal(fg.ok, false);
	if (!fg.ok) assert.match(fg.error, /foreground window/);
	const own = decideClose({ ...base, tab: { ...tab, windowId: "@2" }, force: true, reason: "x" });
	assert.equal(own.ok, false);
	if (!own.ok) assert.match(own.error, /foreground window/);
	const manual = decideClose({ ...base, tab: { ...tab, manual: true }, force: true, reason: "x" });
	assert.equal(manual.ok, false);
	if (!manual.ok) assert.match(manual.error, /manually/);
});

test("tab_close: attached（/attach 纳管）窗口拒绝——attach 只授权干预不授权处置", () => {
	const d = decideClose({ ...base, tab: { ...tab, type: "attached" }, force: true, reason: "x" });
	assert.equal(d.ok, false);
	if (!d.ok) assert.match(d.error, /attach authorizes steer\/abort only/);
});

test("tab_close: 已交付（reported/exited/closed）→ 优雅关闭", () => {
	for (const ledgerStatus of ["reported", "exited", "closed"] as const) {
		const d = decideClose({ ...base, tab, isIdle: false, ledgerStatus, force: false, reason: "cleanup" });
		assert.equal(d.ok, true);
		if (d.ok) assert.equal(d.mode, "graceful");
	}
});

test("tab_close: idle 确认 → 优雅关闭；运行中/不可达 → 拒绝并提示 force", () => {
	const idle = decideClose({ ...base, tab, isIdle: true, ledgerStatus: "running", force: false, reason: "x" });
	assert.equal(idle.ok, true);
	if (idle.ok) assert.equal(idle.mode, "graceful");
	const busy = decideClose({ ...base, tab, isIdle: false, ledgerStatus: "running", force: false, reason: "x" });
	assert.equal(busy.ok, false);
	if (!busy.ok) assert.match(busy.error, /mid-run.*force/);
	const dead = decideClose({ ...base, tab, isIdle: null, ledgerStatus: "running", force: false, reason: "x" });
	assert.equal(dead.ok, false);
	if (!dead.ok) assert.match(dead.error, /unreachable.*force/);
});

test("tab_close: force 直接 kill；运行中强制关闭 → unfinished 转挂账", () => {
	const forced = decideClose({ ...base, tab, isIdle: false, ledgerStatus: "running", force: true, reason: "user abort" });
	assert.equal(forced.ok, true);
	if (forced.ok) {
		assert.equal(forced.mode, "kill");
		assert.equal(forced.unfinished, true);
	}
	const forcedDone = decideClose({ ...base, tab, isIdle: null, ledgerStatus: "reported", force: true, reason: "x" });
	assert.equal(forcedDone.ok, true);
	if (forcedDone.ok) assert.equal(forcedDone.unfinished, false);
});
