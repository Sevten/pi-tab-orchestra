import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 测试隔离：事件/台账绝不写生产状态根（对齐 test/dispatch.test.ts 的做法）
const TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-coords-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT ??= TEST_STATE_ROOT;
import { sourceCoordsLine } from "../dispatch/templates.ts";
import type { DispatchPlan } from "../dispatch/dispatch.ts";

import { after } from "node:test";

process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-coords-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(TEST_STATE_ROOT, { recursive: true, force: true }));

const ORIGIN_PROJECT = "proj";

test("sourceCoordsLine：全字段齐格式可解析", () => {
	const line = sourceCoordsLine(
		{ sessionId: "abc123", file: "/tmp/s.jsonl" },
		7,
		new Date("2026-11-17T10:00:00.000Z"),
	);
	assert.match(line, /^\[源会话坐标·机械附\] /);
	assert.match(line, /sessionId=abc123/);
	assert.match(line, /file=\/tmp\/s\.jsonl/);
	assert.match(line, /turn=7/);
	assert.match(line, /at=2026-11-17T10:00:00\.000Z/);
	// 机器可解析：逐字段 key=value
	const kv = Object.fromEntries(
		line.replace("[源会话坐标·机械附] ", "").split(" ").map((p) => p.split("=", 2) as [string, string]),
	);
	assert.equal(kv.sessionId, "abc123");
	assert.equal(kv.turn, "7");
});

test("sourceCoordsLine：sessionId 缺失（理论不应发生）降级不抛错，字段如实省略", () => {
	const line = sourceCoordsLine({ file: "/tmp/s.jsonl" }, null, new Date("2026-11-17T10:00:00.000Z"));
	assert.ok(!line.includes("sessionId="));
	assert.ok(line.includes("file=/tmp/s.jsonl"));
	assert.ok(!line.includes("turn="));
	assert.ok(line.includes("at="));
	const line2 = sourceCoordsLine({}, null);
	assert.match(line2, /^\[源会话坐标·机械附\] at=/);
});

// 坐标注入在 dispatchToTab 组装处（buildDispatchMessage 不持 origin）——验证在 dispatchToTab 层。
test("dispatchToTab：clean 派遣 message 含坐标行且 turn=origin 文件实数", async () => {
	const { dispatchToTab } = await import("../dispatch/dispatch.ts");
	const { writeFileSync, mkdtempSync } = await import("node:fs");
	const { join } = await import("node:path");
	const { tmpdir } = await import("node:os");
	const dir = mkdtempSync(join(tmpdir(), "coords-"));
	const originFile = join(dir, "origin.jsonl");
	writeFileSync(
		originFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "t0", cwd: dir }),
			JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "q1" }] } }),
			JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "a1" }] } }),
			JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "q2" }] } }),
			JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "a2" }] } }),
			JSON.stringify({ type: "message", id: "e5", parentId: "e4", timestamp: "t5", message: { role: "user", content: [{ type: "text", text: "q3" }] } }),
		].join("\n"),
	);
	let mailed: string | null = null;
	const res = await dispatchToTab(
		{
			tmux: { spawnTab: async () => ({ ok: true, windowId: "@1" }), listWindows: async () => [], windowAlive: async () => true } as never,
			registry: { upsert: () => {}, load: () => [] } as never,
			tabs: [],
			origin: { cwd: dir, sessionId: "o-abc", file: originFile },
			maxTabs: 8,
			mailboxDir: join(dir, "mb"),
			onKickoff: (info) => {
				mailed = info.message;
			},
		},
		{ mode: "clean", targetCwd: dir, briefing: "任务正文" },
	);
	assert.ok(res.ok);
	assert.ok(mailed!.includes("任务正文"));
	assert.match(mailed!, /\[源会话坐标·机械附\] sessionId=o-abc file=/);
	assert.match(mailed!, /turn=3/); // 3 条 user 消息 = 3 轮
});
