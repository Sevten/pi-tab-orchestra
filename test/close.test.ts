/**
 * tab_close 纯判定单测（close.ts）：红线、两档语义、强制转挂账。
 * tmux 执行与台账写入是 index.ts 接线（薄胶水），此处只测决策。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideClose, quitTabMechanically, cleanupAfterClose, type CloseDecisionInput, type QuitTmux } from "../infra/close.ts";

// origin-created fixture (close rights follow the creator,
// reopen-creator-rights): the happy-path close cases all use this.
const tab = { windowId: "@5", label: "api-1", project: "/proj/api", sessionFile: "/x/a.jsonl", createdBy: { kind: "origin" as const, sessionId: "me" } };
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

test("tab_close: foreground / own-window refused", () => {
	const fg = decideClose({ ...base, tab: { ...tab, windowId: "@1" }, force: false, reason: "x" });
	assert.equal(fg.ok, false);
	if (!fg.ok) assert.match(fg.error, /foreground window/);
	const own = decideClose({ ...base, tab: { ...tab, windowId: "@2" }, force: true, reason: "x" });
	assert.equal(own.ok, false);
	if (!own.ok) assert.match(own.error, /foreground window/);
	// user-created tab: protected regardless of the manual flag.
	const manual = decideClose({ ...base, tab: { ...tab, manual: true, createdBy: { kind: "user", sessionId: "me" } }, force: true, reason: "x" });
	assert.equal(manual.ok, false);
	if (!manual.ok) assert.match(manual.error, /created by the user/);
	// unknown creator (no first-hand evidence, incl. legacy rows without the field): protected.
	const unknown = decideClose({ ...base, tab: { ...tab, createdBy: { kind: "unknown" } }, force: true, reason: "x" });
	assert.equal(unknown.ok, false);
	if (!unknown.ok) assert.match(unknown.error, /no creator evidence/);
	const legacy = decideClose({ ...base, tab: { windowId: "@6", label: "old" }, force: true, reason: "x" });
	assert.equal(legacy.ok, false);
	if (!legacy.ok) assert.match(legacy.error, /no creator evidence/);
});

test("tab_close: reopen-origin row closable by its origin (creator fact, not the manual flag)", () => {
	// reopen rows carry manual: true but createdBy origin — closable.
	const reopen = decideClose({ ...base, tab: { ...tab, manual: true, createdBy: { kind: "origin", sessionId: "me" } }, isIdle: true, ledgerStatus: "running", force: false, reason: "x" });
	assert.equal(reopen.ok, true);
	if (reopen.ok) assert.equal(reopen.mode, "graceful");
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

/* ------------------------------------------------------------------ */
/* 机械退出（2026-11-11 修复：退出指令泄漏成对话输入）                   */
/* ------------------------------------------------------------------ */

function fakeQuitTmux(over: { dieAfter?: number; sentOk?: boolean; killOk?: boolean } = {}) {
	const calls: string[] = [];
	let alive = true;
	let pastes = 0;
	const tmux: QuitTmux = {
		async sendKeys(_w, key) { calls.push(`keys:${key}`); return true; },
		async sendText(_w, text) {
			calls.push(`text:${text}`);
			pastes++;
			return over.sentOk !== false;
		},
		async windowAlive() { return alive; },
		async killTab() { calls.push("kill"); alive = false; return over.killOk !== false; },
	};
	return { tmux, calls, get alive() { return alive; }, get pastes() { return pastes; } };
}

test("机械退出：先 Esc 清场再送 /quit，窗口按时死亡 → graceful-quit（不 kill、不起回合）", async () => {
	const f = fakeQuitTmux();
	// windowAlive 首次查询即死（模拟 /quit 生效）
	const tmux: QuitTmux = { ...f.tmux, async windowAlive() { return false; } };
	const r = await quitTabMechanically(tmux, "@5", { waitMs: 1000, sleepMs: 100 });
	assert.deepEqual(r, { ok: true, closedBy: "graceful-quit" });
	assert.deepEqual(f.calls, ["keys:Escape", "text:/quit"], "Esc 在前、/quit 在后、无 kill");
});

test("机械退出：/quit 后窗口仍存活（被当用户消息起了回合）→ 立即 kill 兜底", async () => {
	const f = fakeQuitTmux(); // windowAlive 恒 true
	const r = await quitTabMechanically(f.tmux, "@5", { waitMs: 300, sleepMs: 100, sleep: async () => {} });
	assert.deepEqual(r, { ok: true, closedBy: "kill-window" });
	assert.ok(f.calls.includes("kill"), "存活则 kill");
});

test("机械退出：发送失败也走 kill；kill 失败则 ok=false（两种手段都失败）", async () => {
	const f = fakeQuitTmux({ sentOk: false });
	const r = await quitTabMechanically(f.tmux, "@5", { waitMs: 100, sleepMs: 100, sleep: async () => {} });
	assert.deepEqual(r, { ok: true, closedBy: "kill-window" });
	const f2 = fakeQuitTmux({ sentOk: false, killOk: false });
	const r2 = await quitTabMechanically(f2.tmux, "@5", { waitMs: 100, sleepMs: 100, sleep: async () => {} });
	assert.equal(r2.ok, false);
});


/* 机械对账拍板 A（2026-11-24）：两种 closedBy 同步清场（registry 行 + 快照文件） */

test("cleanupAfterClose：graceful 与 kill 同口径——删行 + 删快照；幂等", () => {
	const removed: string[] = [];
	const snapshots: (string | undefined)[] = [];
	cleanupAfterClose(
		{
			removeRegistryRow: (wid) => removed.push(wid),
			removeSnapshotFile: (sf) => snapshots.push(sf),
		},
		{ windowId: "@5", sessionFile: "/x/a.jsonl" },
	);
	assert.deepEqual(removed, ["@5"]);
	assert.deepEqual(snapshots, ["/x/a.jsonl"]);
	// 无 sessionFile：只删行，快照步骤安全跳过
	cleanupAfterClose(
		{
			removeRegistryRow: (wid) => removed.push(wid),
		},
		{ windowId: "@7" },
	);
	assert.deepEqual(removed, ["@5", "@7"]);
});
