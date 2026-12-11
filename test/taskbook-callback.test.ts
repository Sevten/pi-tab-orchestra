/**
 * 派遣上下文回带单验收（2026-11-25 拍板，BACKLOG「已决待实施」第一条）。
 *
 * 断言清单（任务书原文）：
 * ① downlink 事件落盘可重建（§11 同款：删快照前后投影/收集一致 + originSessionId 锚点）
 * ② in-reply-to 关联链端到端（认领登记 → 回执盖 inReplyTo → 事件流配对出回执数）
 * ③ view=taskbook 列表/单封两态（含 id 前缀匹配 + 兜底形态）
 * ⑤ 十列渲染与空值形态（认领窗任务列空/待处置 0/最后回复空）+ tab_note grep 零残留
 * ④ 回执头提醒行形态（全形态/降级「未关联」）
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after as afterAll } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, existsSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEvents } from "../core/events.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-taskbook-root-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = "test-junk";
afterAll(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const AT = "2026-11-25T12:00:00.000Z";

/** 向某项目 slug 直接追加事件行（绕 emitEvent 的进程 cwd 解析，测试造数用）。 */
function seedEvent(slug: string, ev: Record<string, unknown>): void {
	const dir = join(STATE_ROOT, "events", slug);
	mkdirSync(dir, { recursive: true });
	appendFileSync(
		join(dir, "events.jsonl"),
		JSON.stringify({ v: 1, id: `ev-${Math.random().toString(36).slice(2)}`, at: AT, ...ev }) + "\n",
	);
}

/** 手写 blob（正文外置 sha256，与 core/events.putBlob 同规则）。 */
async function seedBlob(slug: string, text: string): Promise<{ bodyRef: string; len: number }> {
	const { createHash } = await import("node:crypto");
	const bodyRef = createHash("sha256").update(text, "utf8").digest("hex");
	const dir = join(STATE_ROOT, "events", slug, "blobs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, bodyRef), text);
	return { bodyRef, len: Buffer.byteLength(text, "utf8") };
}

test("① downlink 事件落盘可重建：collectTaskbooks 从事件流还原任务书（含 blob 全文与 origin 锚点）", async () => {
	const text = "【任务书回带单】五件套实施\n背景一句话……";
	const slug = "taskbook-demo";
	const { bodyRef } = await seedBlob(slug, text);
	seedEvent(slug, {
		type: "downlink", tab: "tb-1", sessionId: "s-tb-1", downlinkId: "dl-001",
		task: true, originSessionId: "origin-abc", bodyRef, len: text.length, by: "origin",
	});
	// 回执配对
	seedEvent(slug, { type: "deliver", tab: "tb-1", sessionId: "s-tb-1", deliveryId: "d1", kind: "结论", settledAt: AT, inReplyTo: "dl-001" });
	seedEvent(slug, { type: "deliver", tab: "tb-1", sessionId: "s-tb-1", deliveryId: "d2", kind: "结论", settledAt: AT, inReplyTo: "dl-001" });

	const { collectTaskbooks } = await import("../domain/taskbook.ts");
	const entries = collectTaskbooks(STATE_ROOT, "s-tb-1");
	assert.equal(entries.length, 1);
	assert.equal(entries[0].id, "dl-001");
	assert.equal(entries[0].task, true);
	assert.equal(entries[0].originSessionId, "origin-abc");
	assert.equal(entries[0].deliveries, 2);
	assert.equal(entries[0].text, text);
	assert.equal(entries[0].summary, "【任务书回带单】");

	// 可重建：无独立缓存/快照依赖，二次调用结果一致
	assert.deepEqual(collectTaskbooks(STATE_ROOT, "s-tb-1"), entries);
	// 他 sessionId 零串档
	assert.deepEqual(collectTaskbooks(STATE_ROOT, "s-other"), []);
});

test("② in-reply-to 关联链端到端：认领登记 → 回执盖 inReplyTo → deliver 事件配对回执数", async () => {
	const { deliverOnSettle } = await import("../delivery/delivery.ts");
	const { lastFormalReply } = await import("../delivery/delivery.ts");
	// 会话文件造数：user 提问 + assistant 回复（带 kind 标记行），pi 会话 JSONL 结构
	const sessDir = mkdtempSync(join(tmpdir(), "pps-taskbook-sess-"));
	const sessionFile = join(sessDir, "sess.jsonl");
	writeFileSync(sessionFile, [
		JSON.stringify({ type: "session", version: 3, id: "s-x", timestamp: "t0", cwd: "/tmp" }),
		JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "任务？" }] } }),
		JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "干完了。\n\nkind: 结论" }] } }),
	].join("\n") + "\n");
	// 兑底自检（delivery.ts 的机械抓取口径）
	const reply = lastFormalReply(sessionFile);
	assert.ok(reply && reply.text.startsWith("干完了"));

	const mailbox = mkdtempSync(join(tmpdir(), "pps-taskbook-mail-"));
	const out = await deliverOnSettle({
		originSessionId: "origin-abc",
		tabSessionId: "s-tb-2",
		tabCwd: sessDir,
		sessionFile,
		mailboxDir: mailbox,
		lastClaimedDownlinkId: "dl-009",
	});
	assert.equal(out.ok, true);
	assert.equal(out.inReplyTo, "dl-009");
	// 总线统一单（2026-11-26 终态）：回执 = deliver 事件，inReplyTo 随事件（零信封）
		const slug = readdirSync(join(STATE_ROOT, "events"))[0];
	const evs = readEvents(join(STATE_ROOT, "events", slug)).filter((e) => e.type === "deliver");
	assert.equal(evs.length, 1);
	assert.equal(evs[0]["inReplyTo"], "dl-009");
	rmSync(mailbox, { recursive: true, force: true });
	rmSync(sessDir, { recursive: true, force: true });
});

test("③ view=taskbook 两态：列表（id/时间/摘要/回执数）与单封全文；id 前缀唯一命中；多义报错", async () => {
	const { collectTaskbooks, renderTaskbookList, renderTaskbookFull, matchTaskbookId } = await import("../domain/taskbook.ts");
	const entries = collectTaskbooks(STATE_ROOT, "s-tb-1");
	const list = renderTaskbookList(entries, "s-tb-1");
	assert.match(list, /任务书 1 封/);
	assert.match(list, /dl-001/);
	assert.match(list, /origin=origin-a/);
	assert.match(list, /回执 2/);
	assert.match(list, /【任务书回带单】/);
	const full = renderTaskbookFull(entries[0]);
	assert.match(full, /任务书 dl-001/);
	assert.match(full, /【任务书回带单】五件套实施/);
	// 前缀唯一命中
	const m = matchTaskbookId(entries, "dl-00");
	assert.ok(!("error" in m) && m.entry.id === "dl-001");
	// 零命中
	assert.ok("error" in matchTaskbookId(entries, "zzz"));
	// 空列表形态
	assert.match(renderTaskbookList([], "s-x"), /无任务书记录/);
});

test("③ 兜底：事件流缺失时工人 session 首条消息可重建（兜底形态标记）", async () => {
	const { fallbackTaskbookFromSession } = await import("../domain/taskbook.ts");
	const dir = mkdtempSync(join(tmpdir(), "pps-taskbook-fb-"));
	const f = join(dir, "x.jsonl");
	writeFileSync(f, JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: "【兜底任务书】修 bug" } }) + "\n");
	const fb = fallbackTaskbookFromSession(f);
	assert.ok(fb);
	assert.equal(fb.summary, "【兜底任务书】");
	assert.match(fb.id, /兜底/);
	rmSync(dir, { recursive: true, force: true });
});

test("⑤ 九列渲染（2026-12-01 追加③修订：任务列退役、最后回复→最新输出）：认领窗待处置 0/最新输出空；待处置列如实投影", async () => {
	const { renderBoard } = await import("../domain/board/board-render.ts");
	const rec = (label: string, extra: Partial<import("../domain/board/board-render.ts").TabRecord> = {}): import("../domain/board/board-render.ts").TabRecord =>
		({ label, project: "p", status: "running", lastAt: AT, ...extra } as import("../domain/board/board-render.ts").TabRecord);
	// 空值形态：认领窗待处置 0、最新输出空（任务列已退役）
	const empty = renderBoard([rec("empty-1")], { nowMs: 0 });
	assert.match(empty, /待处置 \| 最新输出/);
	assert.ok(!empty.includes("| 任务 |"), "任务列已退役（九列终稿）");
	assert.match(empty.split("\n")[2], /\| empty-1 \| 回合内 \| —\s+\| —\s+\| —\s+\| 0\s+\|\s*$/, "空值形态：待处置 0/最新输出空");
	// 有数形态
	const filled = renderBoard([
		rec("busy-1", { activeTaskSummary: "【任务书回带单】", pendingDeliveries: [{ id: "d1", kind: "结论" }], lastDeliverSummary: "修好了 gate", counts: { inCount: 3, inQuestions: 0, outCount: 0, unread: 0 } }),
	], { nowMs: 0 });
	assert.match(filled, /\| 待处置 3（结论）\s+\| 修好了 gate/, "待处置/最新输出列如实投影（任务列退役；lastDeliverSummary 兜底层仍生效；2026-12-11 义务收尾单：列带种类）");
});

test("④ 回执头提醒行：全形态（含 id/时间/摘要/取全文指引）与降级「未关联」形态", async () => {
	const { taskbookReminderLine } = await import("../domain/taskbook.ts");
	const full = taskbookReminderLine(
		{ inReplyTo: "dl-001", at: AT },
		(id) => (id === "dl-001" ? { id: "dl-001", at: AT, summary: "【任务书回带单】" } : undefined),
	);
	assert.match(full, /^📋 派遣任务书 dl-001·2026-11-25T12:00（【任务书回带单】）——tab_history view=taskbook dl-001 取全文$/);
	const degraded = taskbookReminderLine({ inReplyTo: null });
	assert.match(degraded, /未关联/);
	// 有关联但查不到任务书（事件流缺）：仍给 id 与取全文指引
	const noLookup = taskbookReminderLine({ inReplyTo: "dl-042", at: AT });
	assert.match(noLookup, /dl-042/);
	assert.match(noLookup, /view=taskbook dl-042/);
});

test("tab_note 退役：grep 断言零残留（工具注册/导出/渲染全链）", async () => {
	const { readdirSync, readFileSync, statSync } = await import("node:fs");
	const skip = new Set(["node_modules", ".git", "test"]);
	const offenders: string[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			if (skip.has(name)) continue;
			const p = join(dir, name);
			if (statSync(p).isDirectory()) walk(p);
			else if (p.endsWith(".ts") && /tab_note|noteStale|buildNotePatch|isNoteStale|NOTE_STALE_MS|type: "note"/.test(readFileSync(p, "utf8"))) offenders.push(p);
		}
	};
	walk(process.cwd());
	assert.deepEqual(offenders, [], `tab_note 残留：${offenders.join(", ")}`);
});
