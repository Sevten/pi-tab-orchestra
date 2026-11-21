/**
 * 补录三十·席位钉死（pinned seat，方案 2，2026-11-17 拍板）：
 * registry seat 字段从记录性升格判定性。四组验收场景：
 *   ① PM 钉死后收 task:true 任务书席位仍 pm
 *   ② worker 钉死后收无任务书 route 仍 worker
 *   ③ 无 seat 字段老记录行为同现状（env+来件判定）
 *   ④ 写点幂等 / 不覆盖异值（set-if-absent）
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { seatOf } from "../board/pm-charter.ts";
import { selfTabRecordBySession, type SelfTabIdentity } from "../core/self-tab.ts";
import { openRegistry, pinnedSeatOf, pinSeat, type TabRecord } from "../domain/ownership.ts";

const TMP = mkdtempSync(join(tmpdir(), "pinned-seat-"));
const mailbox = join(TMP, "mailbox");
mkdirSync(mailbox, { recursive: true });

function deposit(sessionId: string, id: string, task: boolean): void {
	mkdirSync(mailbox, { recursive: true }); // 惰性确保（并发跑测时防外层清理竞态）
	writeFileSync(
		join(mailbox, `dl-${sessionId}-${id}.json`),
		JSON.stringify({ id, targetSessionId: sessionId, sender: { label: "x", project: "/x" }, text: "x", task, at: "t" }),
	);
}

/** 身份行替身（env 标记退役后 seatOf 的入参形态；mailbox 指向测试邮箱）。 */
const identityRow = (over: Partial<TabRecord> = {}): SelfTabIdentity => {
	const record: TabRecord = {
		windowId: "@1", label: "t-1", project: "/steward", createdAt: "t",
		originSessionId: "o-1", mailbox, ...over,
	};
	return {
		record, label: record.label, mailbox, originSessionId: "o-1",
		...(record.seat ? { seat: record.seat } : {}),
		...(record.seatExplicit ? { seatExplicit: record.seatExplicit } : {}),
	};
};

/** 钉座读点替身（不走真实 tabs.json）。 */
const pinOf = (map: Record<string, "pm" | "worker" | undefined>) =>
	(sid?: string) => (sid ? map[sid] : undefined);

describe("钉座判定（seatOf 优先读 registry）", () => {
	test("① PM 显席后收 task:true 任务书席位仍 pm", () => {
		deposit("pm-1", "tb-late", true); // 来件形态=任务书（现状会翻成 worker）
		assert.equal(seatOf(identityRow({ seatExplicit: "pm" }), "pm-1", () => [{ task: true }], pinOf({})), "pm");
	});
	test("② worker 钉死后收无任务书 route 仍 worker", () => {
		assert.equal(seatOf(identityRow({ seat: "worker" }), "w-1", () => [], pinOf({})), "worker");
	});
	test("③ 无 seat 字段老记录：保守维持邮箱来件判定（不误判）", () => {
		// 无钉 + 任务书 → worker（现状）；无钉 + 无任务书 → pm（现状）
		assert.equal(seatOf(identityRow(), "x-1", () => [{ task: true }], pinOf({ "x-1": undefined })), "worker");
		assert.equal(seatOf(identityRow(), "x-2", () => [], pinOf({ "x-2": undefined })), "pm");
		assert.equal(seatOf(identityRow(), "x-3", () => [], pinOf({})), "pm");
	});
	test("origin 席不受钉座影响：无派遣身份（null 行）恒 origin", () => {
		assert.equal(seatOf(null, "pm-1", () => [], pinOf({ "pm-1": "pm" })), "origin");
	});
});

describe("pinnedSeatOf（registry 读点，按 sessionId 匹配）", () => {
	const regFile = join(TMP, "tabs.json");
	const reg = openRegistry(regFile);
	const rec = (over: Partial<TabRecord>): TabRecord => ({
		windowId: "@1",
		label: "t",
		project: "/p",
		sessionFile: "/sessions/2026_01a1e560-3e9f-7454-b8d2-8c5ce27d6e51.jsonl",
		createdAt: "t",
		...over,
	});
	test("sessionFile 内含 uuid 段命中；attached sessionId 命中", () => {
		reg.save([rec({ windowId: "@1", seat: "pm" }), rec({ windowId: "@2", label: "a", sessionId: "aaa" })]);
		assert.equal(pinnedSeatOf(reg.load(), "01a1e560-3e9f-7454-b8d2-8c5ce27d6e51"), "pm");
		assert.equal(pinnedSeatOf(reg.load(), "aaa"), undefined); // 该记录无 seat 字段
		// attached 记录（sessionId 字段直存）：
		reg.save([rec({ windowId: "@2", label: "b", sessionId: "aaa", seat: "worker" })]);
		assert.equal(pinnedSeatOf(reg.load(), "aaa"), "worker");
	});
	test("seatExplicit 优先于钉座（⑤号修复：/seat 改席后门禁立即可解析）", () => {
		reg.save([rec({ windowId: "@4", label: "d", sessionId: "exp-1", seat: "worker", seatExplicit: "pm" })]);
		assert.equal(pinnedSeatOf(reg.load(), "exp-1"), "pm");
	});
	test("无匹配 / 无 seat 字段 / 无 sessionId → undefined（保守回退）", () => {
		reg.save([rec({ windowId: "@3", label: "c" })]);
		assert.equal(pinnedSeatOf(reg.load(), "nope"), undefined);
		assert.equal(pinnedSeatOf(reg.load(), "01a1e560-3e9f-7454-b8d2-8c5ce27d6e51" + "-x"), undefined);
		assert.equal(pinnedSeatOf(reg.load(), undefined), undefined);
	});
});

describe("pinSeat 写点（set-if-absent，幂等，不覆盖异值）", () => {
	const records: TabRecord[] = [
		{ windowId: "@1", label: "old", project: "/p", sessionFile: "/s/a.jsonl", seat: "pm", createdAt: "t" },
		{ windowId: "@2", label: "new", project: "/p", sessionFile: "/s/a.jsonl", createdAt: "t" },
	];
	test("已钉 pm 的会话再接任务书供给（incoming=worker）→ 保持 pm", () => {
		assert.equal(pinSeat(records, "/s/a.jsonl", "worker"), "pm");
	});
	test("已钉 worker 的会话再被 PM 供给 adopt（incoming=pm）→ 保持 worker", () => {
		const rs: TabRecord[] = [{ windowId: "@1", label: "old", project: "/p", sessionFile: "/s/b.jsonl", seat: "worker", createdAt: "t" }];
		assert.equal(pinSeat(rs, "/s/b.jsonl", "pm"), "worker");
	});
	test("等值重写幂等（不重复写不同值）", () => {
		assert.equal(pinSeat(records, "/s/a.jsonl", "pm"), "pm");
	});
	test("无钉会话 → 写入本次供给形态", () => {
		const rs: TabRecord[] = [{ windowId: "@1", label: "x", project: "/p", sessionFile: "/s/c.jsonl", createdAt: "t" }];
		assert.equal(pinSeat(rs, "/s/c.jsonl", "worker"), "worker");
	});
	test("首次供给（registry 无该文件记录）→ 写入供给形态", () => {
		assert.equal(pinSeat([], "/s/new.jsonl", "pm"), "pm");
	});
});

rmSync(TMP, { recursive: true, force: true });
