/**
 * 看板一致性三修（2026-11-23）回归单：#1 fail-closed 已在 three-in-one-1130.test.ts
 * 同步更新断言；本文件补 #2（re-anchor 进程内自证 + 安全网 + callerIsProjectPm）、
 * #4（同名新旧行让位）、#5（唤醒指纹作用域）。
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.PI_PPS_TEST = "1";
// 事件留痕走 tmp 状态根（emitReanchorEvent 落盘；测试绝不写生产状态目录）
const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-consistency-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;

import { backfillOwnIdentity, type BackfillDeps } from "../domain/role-identity-backfill.ts";
import {type TabRecord} from "../domain/registry.ts";
import {callerIsProjectPm} from "../domain/role.ts";
import { mergeSnapshots, mergeIntoLedger, emptyLedger } from "../domain/board/board-render.ts";
import { filterWakeRowsByScope } from "../domain/scope.ts";

const DIR = "--opt-workspace-projects-pi-tab-orchestra--";

/* ---------------- #2 再锚定（进程内自证 + 安全网 + 门禁命中） ---------------- */

function memDeps(tabs: TabRecord[]) {
	const store = tabs.map((t) => ({ ...t }));
	return {
		store,
		deps: {
			registryLoad: () => store.map((t) => ({ ...t })),
			patch: (windowId: string, fields: Partial<TabRecord>) => {
				const i = store.findIndex((t) => t.windowId === windowId);
				if (i < 0) return undefined;
				store[i] = { ...store[i]!, ...fields } as TabRecord;
				return { ...store[i]! };
			},
			emit: () => {},
		} as BackfillDeps,
	};
}

describe("#2 再锚定（2026-11-23 三修②）", () => {
	test("c) 进程内同窗轮换（prevSessionId 铁证）→ 直接重锚，不经 fs 探针", () => {
		const { store, deps } = memDeps([
			{ windowId: "@0", label: "pps-pm", project: "/p", role: "pm", sessionId: "old-sess", sessionFile: `/s/${DIR}/2026_old-sess.jsonl`, createdAt: "t" },
		]);
		// 探针缺失（reanchor-no-probe）也必须成功——铁证是进程内旧 id，不靠 fs。
		const res = backfillOwnIdentity(deps, { sessionId: "new-sess", sessionFile: `/s/${DIR}/2026_new-sess.jsonl`, tmuxWindowId: "@0", prevSessionId: "old-sess" });
		assert.equal(res.backfilled, true, "进程内轮换铁证直接重锚");
		assert.equal(res.reason, "reanchored");
		assert.equal(store[0]!.sessionId, "new-sess");
		assert.equal(store[0]!.sessionFile, `/s/${DIR}/2026_new-sess.jsonl`);
	});
	test("c-负例) prevSessionId 不命中行旧值 → 仍走 fs 探针判据（不因传了 prev 就乱锚）", () => {
		const { store, deps } = memDeps([
			{ windowId: "@0", label: "w", project: "/p", sessionId: "other-sess", sessionFile: `/s/${DIR}/old.jsonl`, createdAt: "t" },
		]);
		const res = backfillOwnIdentity(deps, { sessionId: "new-sess", sessionFile: `/s/${DIR}/new.jsonl`, tmuxWindowId: "@0", prevSessionId: "unrelated" });
		assert.equal(res.backfilled, false, "非本轮换：回 fs 判据（无探针 → 拒触）");
		assert.equal(res.reason, "reanchor-no-probe");
		assert.equal(store[0]!.sessionId, "other-sess");
	});
	test("d) 安全网路径：行锚旧 id + 老文件静默 >15min → backfillOwnIdentity 经探针重锚", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-reanchor-net-"));
		try {
			// sessionFile 必须带编码项目目录段（--<encoded>--/），否则判据②拒触不猜
			const sessDir = join(dir, DIR);
			mkdirSync(sessDir, { recursive: true });
			const oldFile = join(sessDir, "old.jsonl");
			writeFileSync(oldFile, "x");
			// mtime 拨回 20 分钟前（>15min 静默阈值）
			const past = new Date(Date.now() - 20 * 60_000);
			utimesSync(oldFile, past, past);
			const newFile = join(sessDir, "new.jsonl");
			writeFileSync(newFile, "y");
			const { store: store2, deps: deps2 } = memDeps([
				{ windowId: "@0", label: "pps-pm", project: "/p", role: "pm", sessionId: "old-sess", sessionFile: oldFile, createdAt: "t" },
			]);
			// 安全网 = 重跑 backfillOwnIdentity（真实探针在 handlers 注入；这里直接用同口径 fs 判定）
			const terminated = oldSessionTerminated(oldFile, newFile);
			assert.equal(terminated, true, "老文件静默 >15min 判终结");
			const deps = { ...deps2, oldSessionTerminated: () => terminated };
			const res = backfillOwnIdentity(deps as BackfillDeps, { sessionId: "new-sess", sessionFile: newFile, tmuxWindowId: "@0" });
			assert.equal(res.backfilled, true, "res=" + JSON.stringify(res));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("e2) 行锚新 id 后 callerIsProjectPm 命中（PM 门禁恢复）", () => {
		// Declared hub fixture (manifest leg 2): callerIsProjectPm resolves the
		// target via projectOf; undeclared /proj/x would be FOREIGN by design.
		const HUBF = makeHubFixture("manifest-e2-");
		const rows: TabRecord[] = [
			{ windowId: "@0", label: "pps-pm", project: HUBF.root, role: "pm", sessionId: "new-sess", sessionFile: `/s/${DIR}/new.jsonl`, createdAt: "t" },
		];
		assert.equal(callerIsProjectPm(rows, HUBF.root, "new-sess"), true, "新 id 锚定后门禁命中");
		assert.equal(callerIsProjectPm(rows, HUBF.root, "old-sess"), false, "旧 id 不命中（行已重锚）");
		HUBF.cleanup();
	});
});

import { oldSessionTerminated } from "../domain/reanchor-probe.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

/* ---------------- #4 同名新旧行让位 ---------------- */

describe("#4 同名新旧行让位（2026-11-23 三修④）", () => {
	const snap = (label: string, sessionId: string) => ({
		label, sessionId, project: "/p", phase: "running", lastEventAt: new Date().toISOString(),
	});
	test("e) 旧行终态（台账 exited，同名）+ 新行快照（活 registry）→ 新行行存活、旧终态让位", () => {
		const ledgerRec = { label: "llm-pm", project: "/p", status: "exited" as const, lastAt: new Date(Date.now() - 3600_000).toISOString() };
		const out = mergeSnapshots([ledgerRec], [snap("llm-pm", "new-pm-sess")]);
		const row = out.find((r) => r.label === "llm-pm")!;
		assert.ok(row, "新行行在列");
		assert.equal(row.status, "running", "新行不被旧终态覆盖");
		assert.equal(row.sessionId, "new-pm-sess");
	});
	test("e-负例) 同 id（同会话重放）→ 台账相位为准的既有语义不变", () => {
		const ledgerRec = { label: "w", project: "/p", status: "exited" as const, lastAt: new Date().toISOString(), sessionId: "same-sess" };
		const out = mergeSnapshots([ledgerRec], [snap("w", "same-sess")]);
		assert.equal(out.find((r) => r.label === "w")!.status, "exited", "同会话不轮换：台账为准");
	});
	test("mergeIntoLedger 同步守一道：终态旧行 × 新 id 新行 → 旧行让位", () => {
		const ledger = emptyLedger("now");
		ledger.tabs["llm-pm"] = { label: "llm-pm", project: "/p", status: "exited", lastAt: "t0" };
		mergeIntoLedger(ledger, [{ label: "llm-pm", project: "/p", status: "running", lastAt: "t1", sessionId: "new-sess" }], "now");
		assert.equal(ledger.tabs["llm-pm"]!.status, "running");
		assert.equal(ledger.tabs["llm-pm"]!.sessionId, "new-sess");
	});
	test("mergeIntoLedger 同 id 合并语义不变（回归）", () => {
		const ledger = emptyLedger("now");
		ledger.tabs["w"] = { label: "w", project: "/p", status: "exited", lastAt: "t0", sessionId: "s1" };
		mergeIntoLedger(ledger, [{ label: "w", project: "/p", status: "reported", lastAt: "t1", sessionId: "s1" }], "now");
		assert.equal(ledger.tabs["w"]!.status, "reported", "同 id 正常合并");
	});
});

/* ---------------- #5 唤醒指纹作用域 ---------------- */

describe("#5 唤醒指纹作用域（可见 ≠ 可打扰，2026-11-23 三修⑤）", () => {
	// Declared hub fixture (manifest leg 2): identity = declaration; the old
	// fake path /opt/workspace/projects/demo resolves nowhere -> FOREIGN.
	const HUBF = makeHubFixture("manifest-wake-f5-");
	const pmScope = { kind: "pm" as const, project: HUBF.root };
	const row = (tab: string, over: Record<string, unknown> = {}) => ({ tab, phase: "running", deliverCount: 0, ...over });
	test("f) PM 默认域：他项目 worker 行相位翻转 → 指纹行集不含它（不唤醒）", () => {
		const rows = [row("other-w", { sessionId: "s-other" })];
		const out = filterWakeRowsByScope(rows, { scope: pmScope, ownSessionId: "pm-1", projectByLabel: new Map([["other-w", "/opt/workspace/projects/other"]]) });
		assert.deepEqual(out, [], "他项目行不进指纹");
	});
	test("f-正例) 本域行（project 反查命中归属项目）相位翻转 → 进指纹（唤醒）", () => {
		const rows = [row("my-w", { sessionId: "w-1" })];
		const out = filterWakeRowsByScope(rows, { scope: pmScope, ownSessionId: "pm-1", projectByLabel: new Map([["my-w", HUBF.root]]) });
		assert.equal(out.length, 1, "归属行进指纹（origin-retire 单：出身支退役）");
	});
	test("f-正例2) 同项目行（project 反查命中归属项目）进指纹", () => {
		const rows = [row("demo-w", { sessionId: "w-2" })];
		const out = filterWakeRowsByScope(rows, { scope: pmScope, ownSessionId: "pm-1", projectByLabel: new Map([["demo-w", HUBF.root + "/"]]) });
		assert.equal(out.length, 1, "归属项目行进指纹（尾斜杠归一）");
	});
	test("f-回归) 本会话自身行全域剔除（P0 防线不随域变）", () => {
		const rows = [row("self", { sessionId: "pm-1" })];
		const out = filterWakeRowsByScope(rows, { scope: pmScope, ownSessionId: "pm-1" });
		assert.deepEqual(out, []);
		const out2 = filterWakeRowsByScope(rows, { ownSessionId: "pm-1" });
		assert.deepEqual(out2, [], "非 pm 域同样剔除");
	});
	test("steward/global 域维持全量（除本会话行）", () => {
		const rows = [row("self", { sessionId: "pm-1" }), row("other-w", { sessionId: "s-o" })];
		const out = filterWakeRowsByScope(rows, { scope: { kind: "steward" }, ownSessionId: "pm-1" });
		assert.equal(out.length, 1, "只剔本会话行，他项目行保留");
		const out2 = filterWakeRowsByScope(rows, { ownSessionId: "pm-1" });
		assert.equal(out2.length, 1, "scope 缺省 = 旧口径");
	});
});
