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

import { backfillOwnIdentity, backfillForSeatWrite, emitBackfillEvent, sessionDirSegment } from "../domain/seat-identity-backfill.ts";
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
	test("已有 sessionId 的行不轻碰（不同会话 → 再锚定判据；无可比段拒触，ownership 结果不变）", () => {
		const { store, emitted, deps } = memDeps([rec({ sessionId: "other-sess", sessionFile: "/s/other.jsonl" })]);
		const res = backfillOwnIdentity(deps, { sessionId: "sess-1", sessionFile: "/s/sess-1.jsonl", windowId: "@1" });
		// 同窗会话轮换才可再锚定；本例行 sessionFile 无编码项目目录段可比对
		// （旧测试形态的裸路径）→ 拒触不猜（缺陷②收窄口径：拒而非覆盖）。
		assert.equal(res.backfilled, false);
		assert.equal(res.reason, "reanchor-dir-segment-unavailable");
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

describe("②' 同窗会话轮换再锚定（缺陷②，2026-11-20 拍板）", () => {
	const DIR = "--opt-workspace-projects-pi-project-switcher--";
	const ownFacts = {
		sessionId: "new-sess",
		sessionFile: `/home/agent/.pi/agent/sessions/${DIR}/2026-11-20T10-00-00Z_new-sess.jsonl`,
		windowId: "@0",
	};
	const terminatedProbe = () => (_old: string, _own: string) => true;

	test("三重判据齐备 → 更新 sessionId/sessionFile + re-anchor 事件留痕", () => {
		const { store, emitted, deps } = memDeps([
			rec({ windowId: "@0", sessionId: "old-sess", sessionFile: `/s/${DIR}/2026_old-sess.jsonl`, project: DIR }),
		]);
		const d = { ...deps, oldSessionTerminated: terminatedProbe() };
		const res = backfillOwnIdentity(d, ownFacts);
		assert.equal(res.backfilled, true);
		assert.equal(res.reason, "reanchored");
		assert.equal(store[0]!.sessionId, "new-sess");
		assert.equal(store[0]!.sessionFile, ownFacts.sessionFile);
		assert.equal(emitted.length, 0, "再锚定走 emitReanchorEvent 不走 emitBackfillEvent");
	});
	test("项目目录段不同 → 拒触（不同窗/不同项目绝不触碰）", () => {
		const { store, deps } = memDeps([
			rec({ windowId: "@0", sessionId: "old-sess", sessionFile: "/s/--opt-workspace-steward--/old.jsonl", project: "/opt/workspace/steward" }),
		]);
		const res = backfillOwnIdentity({ ...deps, oldSessionTerminated: terminatedProbe() }, ownFacts);
		assert.equal(res.backfilled, false);
		assert.equal(res.reason, "reanchor-dir-segment-mismatch");
		assert.equal(store[0]!.sessionId, "old-sess");
	});
	test("旧文件仍活跃 → 拒触（判据③）", () => {
		const { store, deps } = memDeps([
			rec({ windowId: "@0", sessionId: "old-sess", sessionFile: `/s/${DIR}/old.jsonl`, project: "p" }),
		]);
		const res = backfillOwnIdentity({ ...deps, oldSessionTerminated: () => false }, ownFacts);
		assert.equal(res.backfilled, false);
		assert.equal(res.reason, "reanchor-old-still-active");
		assert.equal(store[0]!.sessionId, "old-sess");
	});
	test("无 sessionFile / 无探针 / 无可比段 → 各自拒触不猜", () => {
		const a = memDeps([rec({ windowId: "@0", sessionId: "old", project: "p" })]);
		assert.equal(backfillOwnIdentity(a.deps, ownFacts).reason, "reanchor-dir-segment-unavailable", "无 sessionFile 不猜");
		const b = memDeps([rec({ windowId: "@0", sessionId: "old", sessionFile: `/s/${DIR}/old.jsonl` })]);
		assert.equal(backfillOwnIdentity(b.deps, ownFacts).reason, "reanchor-no-probe", "无探针不猜");
		const c = memDeps([rec({ windowId: "@0", sessionId: "old", sessionFile: "/s/plain/old.jsonl" })]);
		assert.equal(backfillOwnIdentity({ ...c.deps, oldSessionTerminated: terminatedProbe() }, ownFacts).reason, "reanchor-dir-segment-unavailable", "无编码段不猜");
	});
	test("同 id 幂等 + 首填路径不受再锚定影响（回归）", () => {
		const same = memDeps([rec({ windowId: "@0", sessionId: "new-sess", sessionFile: ownFacts.sessionFile })]);
		assert.equal(backfillOwnIdentity(same.deps, ownFacts).reason, "already-identified");
		const bare = memDeps([rec({ windowId: "@0" })]);
		const r = backfillOwnIdentity(bare.deps, { sessionId: "s1", sessionFile: undefined, windowId: "@0" });
		assert.equal(r.reason, "backfilled", "首填路径不变");
	});
	test("sessionDirSegment 编码段提取", () => {
		assert.equal(sessionDirSegment(ownFacts.sessionFile), "opt-workspace-projects-pi-project-switcher");
		assert.equal(sessionDirSegment("/s/plain/old.jsonl"), undefined);
		assert.equal(sessionDirSegment(undefined), undefined);
	});
	test("re-anchor 事件断言（落 system/subtype=seat-identity-backfill, action=re-anchor）", async () => {
		const { deps } = memDeps([
			rec({ windowId: "@0", sessionId: "old-sess", sessionFile: `/s/${DIR}/old.jsonl`, label: "steward", project: "reanchor-evtest" }),
		]);
		const dir = mkdtempSync(join(tmpdir(), "pps-reanchor-events-"));
		try {
			let evArgs: unknown;
			// 用 deps.emit 替身不能验证 emitEvent 真实落盘；直接调 emitReanchorEvent 验证事件流。
			const { emitReanchorEvent } = await import("../domain/seat-identity-backfill.ts");
			process.env.PI_PPS_EVENTS_PROJECT = "reanchor-evtest";
			emitReanchorEvent({ windowId: "@0", label: "steward", project: "reanchor-evtest", sessionId: "old-sess" } as TabRecord, "new-sess", dir);
			const ev = readEvents(resolveEventsRoot("reanchor-evtest", dir)).find((e) => (e as { subtype?: string }).subtype === "seat-identity-backfill" && (e as { action?: string }).action === "re-anchor");
			assert.ok(ev, "re-anchor 事件存在");
			assert.equal((ev as { oldSessionId?: string }).oldSessionId, "old-sess");
			assert.equal((ev as { sessionId?: string }).sessionId, "new-sess");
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
