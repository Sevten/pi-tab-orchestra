/**
 * 角色单字段化（2026-11-25）——pm-charter roleOf（章程注入角色判定）：
 * registry 单字段 role 现势优先（pm 收任务书仍 pm；worker 收 route 仍 worker）；
 * 无字段（缺省 worker）时回退邮箱来件机械判据（既有口径保留）；
 * origin（无派遣身份 null 行）恒 origin。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { roleOf } from "../board/pm-charter.ts";
import type { SelfTabIdentity } from "../core/self-tab.ts";
import type { TabRecord } from "../domain/registry.ts";

const TMP = mkdtempSync(join(tmpdir(), "pinned-role-"));
const mailbox = join(TMP, "mailbox");
mkdirSync(mailbox, { recursive: true });

function deposit(sessionId: string, id: string, task: boolean): void {
	mkdirSync(mailbox, { recursive: true }); // 惰性确保（并发跑测时防外层清理竞态）
	writeFileSync(
		join(mailbox, `dl-${sessionId}-${id}.json`),
		JSON.stringify({ id, targetSessionId: sessionId, sender: { label: "x", project: "/x" }, text: "x", task, at: "t" }),
	);
}

/** 身份行替身（roleOf 的入参形态；mailbox 指向测试邮箱）。 */
const identityRow = (over: Partial<TabRecord> = {}): SelfTabIdentity => {
	const record: TabRecord = {
		windowId: "@1", label: "t-1", project: "/steward", createdAt: "t",
		originSessionId: "o-1", mailbox, ...over,
	};
	return {
		record, label: record.label, mailbox, originSessionId: "o-1",
		...(record.role ? { role: record.role } : {}),
	};
};

/** 钉定角色读点替身（不走真实 tabs.json）。 */
const pinOf = (map: Record<string, "pm" | "worker" | undefined>) =>
	(sid?: string) => (sid ? map[sid] : undefined);

describe("角色判定（roleOf：registry 单字段现势优先）", () => {
	test("① PM（role=pm）收 task:true 任务书角色仍 pm（阶段一回归钉点）", () => {
		deposit("pm-1", "tb-late", true); // 来件形态=任务书（无行时邮箱判据会翻成 worker）
		assert.equal(roleOf(identityRow({ role: "pm" }), "pm-1", () => [{ task: true }], pinOf({})), "pm");
	});
	test("② worker收无任务书 route 仍 worker", () => {
		assert.equal(roleOf(identityRow({ role: "worker" }), "w-1", () => [], pinOf({})), "worker");
	});
	test("③ 无 role 字段（缺省 worker）老记录：保守维持邮箱来件判定（不误判）", () => {
		// 无字段 + 任务书 → worker；无字段 + 无任务书 → pm（邮箱判据保留）
		assert.equal(roleOf(identityRow(), "x-1", () => [{ task: true }], pinOf({ "x-1": undefined })), "worker");
		assert.equal(roleOf(identityRow(), "x-2", () => [], pinOf({ "x-2": undefined })), "pm");
		assert.equal(roleOf(identityRow(), "x-3", () => [], pinOf({})), "pm");
	});
	test("origin不受角色字段影响：无派遣身份（null 行）恒 origin", () => {
		assert.equal(roleOf(null, "pm-1", () => [], pinOf({ "pm-1": "pm" })), "origin");
	});
});
