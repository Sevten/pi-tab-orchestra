/**
 * seat-identity-backfill 单（2026-11-20 拍板四项之①②③）。
 *
 * ① 残留裸行收编：本窗行缺 sessionId → 自证回填；已有 sessionId 的行绝不触碰。
 * ② 钉座写点回填：目标窗 == 本 pane 且缺身份 → 回填；他窗缺身份 → 如实拒。
 * ③ 本席自认领解禁：升格放行、降格/clear 拒绝（在 seat-tool.test.ts 亦覆盖，
 *    这里补回填×升格组合与事件留痕）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-backfill-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;

import { backfillOwnIdentity, backfillForSeatWrite, emitBackfillEvent } from "../domain/seat-identity-backfill.ts";
import { setTabSeat } from "../domain/seat-op.ts";
import { openRegistry, type TabRecord } from "../domain/ownership.ts";
import { readEvents, resolveEventsRoot } from "../core/events.ts";

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	type: "auto-adopted",
	createdAt: "t",
	...over,
});

function memDeps(tabs: TabRecord[]) {
	const store = tabs.map((t) => ({ ...t }));
	const emitted: { label: string; sessionId: string }[] = [];
	return {
		store,
		emitted,
		deps: {
			registryLoad: () => store.map((t) => ({ ...t })),
			patch: (windowId: string, fields: Partial<TabRecord>) => {
				const i = store.findIndex((t) => t.windowId === windowId);
				if (i < 0) return undefined;
				store[i] = { ...store[i]!, ...fields } as TabRecord;
				return { ...store[i]! };
			},
			emit: (record: TabRecord, sessionId: string) => emitted.push({ label: record.label, sessionId }),
		},
	};
}

describe("① 残留裸行收编（backfillOwnIdentity）", () => {
	test("本窗裸行 → 回填 sessionId/sessionFile + 事件留痕", () => {
		const { store, emitted, deps } = memDeps([rec()]);
		const res = backfillOwnIdentity(deps, { sessionId: "sess-1", sessionFile: "/s/sess-1.jsonl", windowId: "@1" });
		assert.equal(res.backfilled, true);
		assert.equal(res.reason, "backfilled");
		assert.equal(store[0]!.sessionId, "sess-1");
		assert.equal(store[0]!.sessionFile, "/s/sess-1.jsonl");
		assert.equal(emitted.length, 1);
		assert.equal(emitted[0]!.sessionId, "sess-1");
	});
	test("已有 sessionId 的行绝不触碰（ownership 不变量）", () => {
		const { store, emitted, deps } = memDeps([rec({ sessionId: "other-sess", sessionFile: "/s/other.jsonl" })]);
		const res = backfillOwnIdentity(deps, { sessionId: "sess-1", sessionFile: "/s/sess-1.jsonl", windowId: "@1" });
		assert.equal(res.backfilled, false);
		assert.equal(res.reason, "already-identified");
		assert.equal(store[0]!.sessionId, "other-sess", "已有身份不被覆盖");
		assert.equal(store[0]!.sessionFile, "/s/other.jsonl");
		assert.equal(emitted.length, 0, "无动作不留痕");
	});
	test("幂等：回填后再次执行 = already-identified", () => {
		const { store, deps } = memDeps([rec()]);
		const facts = { sessionId: "sess-1", sessionFile: "/s/sess-1.jsonl", windowId: "@1" };
		assert.equal(backfillOwnIdentity(deps, facts).backfilled, true);
		assert.equal(backfillOwnIdentity(deps, facts).reason, "already-identified");
		assert.equal(store[0]!.sessionId, "sess-1");
	});
	test("无窗 id / 无会话 id / 行不存在 → 各自如实报告不动作", () => {
		const a = memDeps([rec()]);
		assert.deepEqual(backfillOwnIdentity(a.deps, { sessionId: "s", sessionFile: undefined, windowId: undefined }), { backfilled: false, reason: "no-window-id" });
		const b = memDeps([rec()]);
		assert.deepEqual(backfillOwnIdentity(b.deps, { sessionId: undefined, sessionFile: undefined, windowId: "@1" }), { backfilled: false, reason: "no-session-id" });
		const c = memDeps([rec({ windowId: "@9" })]);
		assert.deepEqual(backfillOwnIdentity(c.deps, { sessionId: "s", sessionFile: undefined, windowId: "@1" }), { backfilled: false, reason: "no-row" });
	});
	test("emitBackfillEvent 落 system(seat-identity-backfill) 事件", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-backfill-events-"));
		try {
			process.env.PI_PPS_EVENTS_PROJECT = "test-junk";
			emitBackfillEvent(rec({ label: "w1", project: "evtest" }), "sess-ev", "session_start", dir);
			const ev = readEvents(resolveEventsRoot("evtest", dir)).find((e) => (e as { subtype?: string }).subtype === "seat-identity-backfill");
			assert.ok(ev, "事件存在");
			assert.equal(ev!.type, "system");
			assert.equal(ev!.sessionId, "sess-ev");
			assert.equal(ev!.windowId, "@1");
			assert.equal(ev!.by, "session_start");
		} finally {
			delete process.env.PI_PPS_EVENTS_PROJECT;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("② 钉座写点回填（backfillForSeatWrite）", () => {
	test("目标窗 == 本 pane 且缺身份 → 回填成功", () => {
		const { store, deps } = memDeps([rec()]);
		const res = backfillForSeatWrite(deps, { sessionId: "sess-2", sessionFile: "/s/2.jsonl", windowId: "@1" }, "@1", "user:/seat");
		assert.equal(res.backfilled, true);
		assert.match(res.message, /回填/);
		assert.equal(store[0]!.sessionId, "sess-2");
	});
	test("他窗缺身份 → 如实报「无法锚定」不猜", () => {
		const { store, deps } = memDeps([rec({ windowId: "@7", label: "w7" })]);
		const res = backfillForSeatWrite(deps, { sessionId: "sess-2", sessionFile: undefined, windowId: "@1" }, "@7", "user:/seat");
		assert.equal(res.backfilled, false);
		assert.match(res.message, /无法锚定/);
		assert.equal(store[0]!.sessionId, undefined, "他窗身份不被本进程伪造");
	});
	test("他窗已有身份 → 静默放行（空消息）", () => {
		const { deps } = memDeps([rec({ windowId: "@7", sessionId: "x" })]);
		const res = backfillForSeatWrite(deps, { sessionId: "sess-2", sessionFile: undefined, windowId: "@1" }, "@7", "user:/seat");
		assert.equal(res.backfilled, false);
		assert.equal(res.message, "");
	});
	test("组合：裸行 + setTabSeat（ownIdentity 注入）→ 门禁可解析的 sessionId 在案 + seat-set 留痕", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-backfill-seat-"));
		try {
			const reg = openRegistry(join(dir, "tabs.json"));
			reg.upsert(rec({ windowId: "@3", label: "pm-w", project: "/proj/b" }));
			const deps = {
				listTabs: () => reg.load().filter((t) => t.windowId === "@3"),
				patch: (id: string, fields: Partial<TabRecord>) => reg.patch(id, fields),
				currentWindowId: async () => "@3",
				excluded: () => false,
				readText: () => "",
				ownIdentity: { sessionId: "sess-pm", sessionFile: "/s/pm.jsonl", windowId: "@3" },
			};
			const out = await setTabSeat(deps, "@3", "pm", "agent:tab_seat");
			assert.equal(out.ok, true, "③ 升格路径经回填后放行");
			const row = reg.load().find((t) => t.windowId === "@3")!;
			assert.equal(row.sessionId, "sess-pm", "sessionId 已回填（seat 门禁可解析）");
			assert.equal(row.seatExplicit, "pm");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
