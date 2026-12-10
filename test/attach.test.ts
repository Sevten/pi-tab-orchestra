import "./setup-guard.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildAttachedRecord, matchWindowProbe, resolveAttachTarget } from "../infra/attach.ts";
import type { WindowInfo } from "../infra/tabs.ts";

function win(overrides: Partial<WindowInfo> = {}): WindowInfo {
	return {
		windowId: "@5",
		paneId: "%5",
		index: 5,
		name: "my-window",
		dead: false,
		active: false,
		currentCommand: "pi",
		currentPath: "/opt/workspace/projects/demo",
		...overrides,
	};
}

test("resolveAttachTarget: happy path — unmanaged pi window", () => {
	const r = resolveAttachTarget([win()], [], "@1", "@5");
	assert.ok(r.ok);
	assert.equal(r.ok && r.window.windowId, "@5");
});

test("resolveAttachTarget: window not found", () => {
	const r = resolveAttachTarget([], [], "@1", "@9");
	assert.ok(!r.ok);
	assert.match(!r.ok && r.error, /no tmux window @9/);
});

test("resolveAttachTarget: dead window refused", () => {
	const r = resolveAttachTarget([win({ dead: true })], [], "@1", "@5");
	assert.ok(!r.ok);
	assert.match(!r.ok && r.error, /dead/);
});

test("resolveAttachTarget: non-pi window refused", () => {
	const r = resolveAttachTarget([win({ currentCommand: "vim" })], [], "@1", "@5");
	assert.ok(!r.ok);
	assert.match(!r.ok && r.error, /not running pi/);
});

test("resolveAttachTarget: node counts as pi (launch style)", () => {
	const r = resolveAttachTarget([win({ currentCommand: "node" })], [], "@1", "@5");
	assert.ok(r.ok);
});

test("resolveAttachTarget: own window refused", () => {
	const r = resolveAttachTarget([win()], [], "@5", "@5");
	assert.ok(!r.ok);
	assert.match(!r.ok && r.error, /this window/);
});

test("resolveAttachTarget: already managed (dispatched or attached) refused — idempotent guard", () => {
	const r = resolveAttachTarget([win()], ["@5"], "@1", "@5");
	assert.ok(!r.ok);
	assert.match(!r.ok && r.error, /already managed/);
});

test("matchWindowProbe: only live probes with a matching self-reported windowId count", () => {
	const probes = [
		{ sessionId: "aaa", live: false, windowId: "@5" }, // 死 socket 不算（陈旧自报）
		{ sessionId: "bbb", live: true }, // 旧版扩展：无 windowId 字段
		{ sessionId: "ccc", live: true, windowId: "@6" },
		{ sessionId: "ddd", live: true, windowId: "@5" },
	];
	assert.equal(matchWindowProbe(probes, "@5"), "ddd");
	assert.equal(matchWindowProbe(probes, "@7"), undefined);
});

test("buildAttachedRecord: type=attached, no dispatched marker (control only, no ownership change)", () => {
	const now = "2026-11-08T04:00:00.000Z";
	const r = buildAttachedRecord(win(), "sess-uuid", "/home/x/.pi/agent/sessions/--d--/t_sess-uuid.jsonl", now);
	// manifest leg 2 (§4.3): project = declared identity ?? basename fallback
	// (fixture path is undeclared on any machine -> basename "demo"); cwd recorded.
	assert.deepEqual(r, {
		windowId: "@5",
		label: "my-window",
		project: "demo",
		cwd: "/opt/workspace/projects/demo",
		sessionId: "sess-uuid",
		sessionFile: "/home/x/.pi/agent/sessions/--d--/t_sess-uuid.jsonl",
		type: "attached",
		createdBy: { kind: "user", sessionId: "sess-uuid" },
		createdAt: now,
	});
	assert.equal(r.dispatched, undefined);
});

test("buildAttachedRecord: sessionFile optional, label falls back to windowId", () => {
	const r = buildAttachedRecord(win({ name: "" }), "s", undefined, "now");
	assert.equal(r.label, "@5");
	assert.equal(r.sessionFile, undefined);
	// 无 sessionFile 时 sessionId 仍在（steer/abort 走 socket 路径，不依赖文件）
	assert.equal(r.sessionId, "s");
});
