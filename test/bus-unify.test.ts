/**
 * bus-unify tests — 通信总线统一单（2026-11-26）：事件+游标+投影终态。
 *
 * 覆盖验收四条：
 *  ① deliver 事件零信封依赖（写侧纯事件：正文外置 blob，投影字段全随事件）；
 *  ② 游标认领端到端（claimDownlinksFromEvents：事件流 → blob 还原 → 游标推进）；
 *  ③ 短总线 id：新 id ≤20 字符、毫秒段前缀保序（字典序 = 时间序）；
 *  ④ 迁移期双写：deliverOnSettle 同 id 落信封 + 落 deliver 事件（对账同源）。
 *
 * 隔离纪律：mkdtemp + env 覆写，禁写生产状态目录（test-guard 护栏兜底）。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emitEvent, readEvents, shortBusId, decodeBusIdMs } from "../core/events.ts";
import { writeDownlink, DOWNLINK_ENV_VAR } from "../delivery/downlink.ts";
import { claimDownlinksFromEvents } from "../core/tab-env.ts";
import { collectDeliverEvents, projectDeliverEvent } from "../domain/deliver-projection.ts";
import { writeMail, listMailFor } from "../delivery/mailbox.ts";
import { deliverOnSettle } from "../delivery/delivery.ts";

// 全文件隔离：stateRoot env 指向 tmp（writeDownlink 的 emitEvent 双写走固定根，
// test-guard 会拦生产目录）。
process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = mkdtempSync(join(tmpdir(), "pps-busunify-root-"));
const roots: string[] = [];
function tmpRoot(): string {
	const r = mkdtempSync(join(tmpdir(), "pps-busunify-"));
	roots.push(r);
	return r;
}

function sessionFile(text: string): string {
	const dir = mkdtempSync(join(tmpdir(), "pps-busunify-sess-"));
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "t0", cwd: dir }),
		JSON.stringify({ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务" }] } }),
		JSON.stringify({ type: "message", id: "e1", parentId: "e0", timestamp: "t1", message: { role: "assistant", content: [{ type: "text", text }] } }),
	];
	const f = join(dir, "s.jsonl");
	writeFileSync(f, lines.join("\n") + "\n");
	return f;
}

test("短总线 id：≤20 字符、毫秒段前缀保序（字典序 = 时间序）", () => {
	const a = shortBusId(1_800_000_000_000);
	const b = shortBusId(1_800_000_000_001);
	assert.ok(a.length <= 20, `id length ${a.length} <= 20`);
	assert.ok(b.length <= 20);
	assert.ok(a < b, "毫秒段 36 进制前缀 → 字典序 = 时间序");
	assert.equal(decodeBusIdMs(a), 1_800_000_000_000, "首段解码回毫秒");
	assert.equal(decodeBusIdMs("ju!nk"), null, "非 [0-9a-z] 段 → null（注意 junk 本身是合法 36 进制）");
});

test("下行短 id：dl-<ms36>-<hex4>，寻址只认信封字段", () => {
	const root = tmpRoot();
	const dl = writeDownlink(join(root, "mail"), {
		targetSessionId: "tab-9",
		sender: { label: "o", project: "p", sessionId: "origin-1" },
		text: "task",
		task: true,
		at: "t",
	});
	assert.ok(dl.id.startsWith("dl-"));
	assert.ok(dl.id.length <= 23, `dl id length ${dl.id.length} ≤ 23（含 dl- 前缀）`);
	assert.ok(!dl.id.includes("tab-9"), "文件 id 不再嵌会话 id（信封字段才是寻址键）");
});

test("游标认领端到端：事件流 → blob 还原 → 游标推进 → 幂等", () => {
	const root = tmpRoot();
	const prevRoot = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = root; // writeDownlink 双写落本测 events/
	const prevProject = process.env["PI_PPS_EVENTS_PROJECT"];
	process.env["PI_PPS_EVENTS_PROJECT"] = "busunify-cursor";
	const eventsDir = join(root, "events");
	const dir = join(root, "mail");
	const d1 = writeDownlink(dir, {
		targetSessionId: "tab-1",
		sender: { label: "o", project: "p", sessionId: "origin-1" },
		text: "first task",
		task: true,
		at: "t",
	});
	const d2 = writeDownlink(dir, {
		targetSessionId: "tab-1",
		sender: { label: "o", project: "p", sessionId: "origin-1" },
		text: "second task",
		at: "t",
	});
	writeDownlink(dir, {
		targetSessionId: "tab-2",
		sender: { label: "o", project: "p", sessionId: "origin-1" },
		text: "for someone else",
		at: "t",
	});
	// 从头认领：只拿本 tab 的、按事件序排好
	const r1 = claimDownlinksFromEvents({ eventsDir, sessionId: "tab-1" });
	assert.deepEqual(r1.claims.map((c) => c.id), [d1.id, d2.id], "全量认领 + 寻址过滤");
	assert.equal(r1.claims[0].text, "first task", "blob 还原正文");
	assert.equal(r1.claims[0].task, true, "task 标记随事件");
	assert.equal(r1.claims[1].task, undefined, "追加任务无 task 字段");
	assert.equal(r1.cursor, d2.id, "游标推进到最后认领的 id");
	// 游标之后认领：零重复
	const r2 = claimDownlinksFromEvents({ eventsDir, sessionId: "tab-1", cursor: r1.cursor });
	assert.deepEqual(r2.claims, [], "游标后无新事件 = 零认领");
	// 前移游标：只剩后者
	const r3 = claimDownlinksFromEvents({ eventsDir, sessionId: "tab-1", cursor: d1.id });
	assert.deepEqual(r3.claims.map((c) => c.id), [d2.id], "游标裁剪保序");
	if (prevRoot === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prevRoot;
	if (prevProject === undefined) delete process.env["PI_PPS_EVENTS_PROJECT"];
	else process.env["PI_PPS_EVENTS_PROJECT"] = prevProject;
});

test("deliver 事件零信封依赖：正文外置 blob，投影字段全随事件", () => {
	const root = tmpRoot();
	const prevRoot = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		const prevProject = process.env["PI_PPS_EVENTS_PROJECT"];
		process.env["PI_PPS_EVENTS_PROJECT"] = "busunify";
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = root;
	try {
		emitEvent(
			{
				type: "deliver",
				tab: "api-1",
				sessionId: "tab-s-1",
				by: "tab",
				deliveryId: "dlv-1",
				kind: "结论",
				summary: "任务完成",
				commit: "abc1234",
				inReplyTo: "dl-task-1",
				settledAt: "2026-11-26T00:00:00Z",
			},
			{ text: "任务完成的完整正文\nkind: 结论", stateRoot: root },
		);
		const evs = readEvents(join(root, "events", "busunify")).filter((e) => e.type === "deliver");
		assert.equal(evs.length, 1);
		const e = evs[0];
		assert.equal(e["deliveryId"], "dlv-1");
		assert.equal(e["kind"], "结论");
		assert.equal(e["summary"], "任务完成");
		assert.equal(e["inReplyTo"], "dl-task-1");
		assert.equal(e["commit"], "abc1234");
		assert.equal(typeof e.bodyRef, "string", "正文外置 blob");
		assert.ok((e.len ?? 0) > 0);
	} finally {
		if (prevRoot === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prevRoot;
		if (prevProject === undefined) delete process.env["PI_PPS_EVENTS_PROJECT"];
		else process.env["PI_PPS_EVENTS_PROJECT"] = prevProject;
	}
});

test("迁移期双写已收敛：deliverOnSettle 纯事件写——短 id + 投影字段全随事件", async () => {
	const root = tmpRoot();
	const prevRoot = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	const prevProject = process.env["PI_PPS_EVENTS_PROJECT"];
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = root;
	process.env["PI_PPS_EVENTS_PROJECT"] = "busunify";
	const mailbox = join(root, "mail");
	try {
		const r = await deliverOnSettle({
			originSessionId: "origin-9",
			tabSessionId: "tab-9",
			tabCwd: root,
			label: "api-bus",
			mailboxDir: mailbox,
			sessionFile: sessionFile("完成了\nkind: 结论"),
			git: async () => null,
		});
		assert.equal(r.ok, true);
		assert.equal(r.delivered, true);
		assert.ok(r.deliveryId, "返回短总线 deliveryId");
		// 终态：纯事件写侧（信封退役）——事件即投递
		const mails = listMailFor(mailbox, "origin-9");
		assert.equal(mails.length, 0, "信封已退役：mailbox 零投递文件");
		const evs = collectDeliverEvents(root, "tab-9");
		assert.equal(evs.length, 1, "恰好一条 deliver 事件");
		const proj = projectDeliverEvent(root, evs[0]);
		assert.ok(proj);
		assert.equal(proj.deliveryId, r.deliveryId, "返回值与事件同 id");
		assert.ok(proj.deliveryId.length <= 20, `deliveryId ${proj.deliveryId.length} ≤ 20`);
		assert.equal(proj.kind, "结论");
		assert.equal(proj.unclassified, false);
		assert.equal(proj.tabSessionId, "tab-9");
		assert.equal(proj.tabLabel, "api-bus");
		assert.ok(proj.text.includes("完成了"), "blob 还原全文");
		assert.ok(proj.summary?.includes("完成了"), "机械摘要随事件");
	} finally {
		if (prevRoot === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prevRoot;
		if (prevProject === undefined) delete process.env["PI_PPS_EVENTS_PROJECT"];
		else process.env["PI_PPS_EVENTS_PROJECT"] = prevProject;
	}
});
