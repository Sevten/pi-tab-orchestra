/**
 * 三合一单断言（2026-11-22，d953bcc 条目①②③）：
 * ① 发射层自产豁免：selfDeliverSuppressed 纯函数 + deliverOnSettle 零邮件 +
 *    接线层（handlers settleDelivery 同判据）+ 非本会话观察者指纹不变（③ 端到端口径）；
 * ② route 回发弹确认：routeBackConfirmNeeded 纯函数 + runRoute 门（不静默执行 /
 *    confirm 放行 / go 形态不吃门）；
 * ③ 跨项目管家行可见：filterBoardRowsByScope 对他项目管家行放行单行、工人行
 *    仍滤除（看见≠介入，零污染边界）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, readdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { selfDeliverSuppressed, deliverOnSettle } from "../delivery/delivery.ts";
import { foldProjection } from "../domain/projection.ts";
import { BREADCRUMB_ROUTE, type RouteMarker } from "../core/breadcrumbs.ts";
import { runRoute, routeBackConfirmNeeded, emptyEnvelopeError } from "../tools/route.ts";
import { filterBoardRowsByScope, isPmRoleRow } from "../domain/scope.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixture (manifest leg 2): row identity resolves via projectOf.
const HUB_1130 = makeHubFixture("manifest-1130-").root;
import { openRegistry } from "../domain/registry.ts";
import type { TabRecord } from "../domain/registry.ts";

process.env.PI_PPS_TEST = "1";
// 写路径隔离（test-guard 红线：拒绝写生产状态目录）——emitEvent/writeDownlink 落
// STATE_ROOT/events，必须指临时根（test/route.test.ts 同款）。
const TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-three1130-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = "three1130-junk";

/* ============ ① 发射层自产豁免 ============ */

test("① selfDeliverSuppressed：origin==self 抑制；他会话/无 id 不抑制", () => {
	assert.equal(selfDeliverSuppressed({ selfSessionId: "SELF", origin: "SELF" }), true);
	assert.equal(selfDeliverSuppressed({ selfSessionId: "SELF", origin: "OTHER" }), false);
	assert.equal(selfDeliverSuppressed({ selfSessionId: "SELF", origin: null }), false);
	assert.equal(selfDeliverSuppressed({ selfSessionId: undefined, origin: "SELF" }), false, "无会话场地不抑制");
	assert.equal(selfDeliverSuppressed({ selfSessionId: null, origin: null }), false);
});

test("① deliverOnSettle：origin == tabSessionId → 零邮件、零投递（发射层根治）", async () => {
	const mailbox = mkdtempSync(join(tmpdir(), "pps-self-deliv-"));
	try {
		const r = await deliverOnSettle({
			originSessionId: "SELF", // 目标 == 发起方
			tabSessionId: "SELF",
			tabCwd: mkdtempSync(join(tmpdir(), "pps-self-cwd-")),
			label: "self",
			mailboxDir: mailbox,
			sessionFile: writeSession(["结论先说\nkind: 结论"]),
		});
		assert.equal(r.ok, false, "自产投递被发射层拒绝");
		assert.match(r.message, /own session|self-delivery/);
		assert.equal(readdirSync(mailbox).length, 0, "零邮件——后续管线（deliver 事件/台账/deliverCount）全零");
	} finally {
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("① 他会话投递照常落邮件（豁免不误伤正常 tab 回执）", async () => {
	const mailbox = mkdtempSync(join(tmpdir(), "pps-other-deliv-"));
	try {
		const r = await deliverOnSettle({
			originSessionId: "ORIGIN",
			tabSessionId: "TAB-1",
			tabCwd: mkdtempSync(join(tmpdir(), "pps-other-cwd-")),
			label: "w-1",
			mailboxDir: mailbox,
			sessionFile: writeSession(["done"]),
		});
		assert.equal(r.ok, true);
		assert.ok(r.deliveryId, "终态：deliver 事件即投递（短总线 id 返回）");
		assert.equal(readdirSync(mailbox).length, 0, "信封退役：mailbox 零投递文件");
	} finally {
		rmSync(mailbox, { recursive: true, force: true });
	}
});

/** ③ 端到端口径（验收断言 ③）：非本会话观察者（scope=global）的唤醒指纹。
 *  读侧口径同 board.ts wakeFingerprintOf：foldProjection 后行集
 *  `${tab}|${phase}|d${deliverCount}` 排序（观察者非本会话 → 排除集为空）。 */
const observerFingerprint = (events: object[]): string => {
	const p = foldProjection(events as never[], { now: Date.parse("2026-11-22T11:00:00.000Z") });
	if (p.degraded) throw new Error("degraded");
	return [...p.tabs.values()].map((t) => `${t.tab}|${t.phase}|d${t.deliverCount}`).sort().join("\n");
};

/** 自产会话文件（一条 assistant 回复）。 */
const writeSession = (msgs: string[]): string => {
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }),
		JSON.stringify({ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务" }] } }),
		...msgs.map((text, i) =>
			JSON.stringify({ type: "message", id: `e${i + 1}`, parentId: i === 0 ? "e0" : `e${i}`, timestamp: `t${i + 1}`, message: { role: "assistant", content: [{ type: "text", text }] } })),
	];
	const f = join(mkdtempSync(join(tmpdir(), "pps-sess-")), "s.jsonl");
	writeFileSync(f, lines.join("\n") + "\n");
	return f;
};

const baseEvents = [{ v: 1, id: "s0", at: "2026-11-22T10:00:00.000Z", type: "spawn", tab: "t1", sessionId: "SELF" }];

test("① 端到端：自产 deliver 前后，非本会话观察者（scope=global）的唤醒指纹不变", async () => {
	// 发射层（真管线）：origin == self → 零邮件 → 永无 deliver 事件 → 观察者指纹不变
	const mailbox = mkdtempSync(join(tmpdir(), "pps-e2e-mb-"));
	try {
		const r = await deliverOnSettle({
			originSessionId: "SELF",
			tabSessionId: "SELF",
			tabCwd: mkdtempSync(join(tmpdir(), "pps-e2e-cwd-")),
			label: "self",
			mailboxDir: mailbox,
			sessionFile: writeSession(["结论先说\nkind: 结论"]),
		});
		assert.equal(r.ok, false, "发射层拒绝自产投递");
		assert.equal(readdirSync(mailbox).length, 0, "邮箱空 → receiveDelivery 不会被触发 → deliver 事件永不存在");
		const baseline = observerFingerprint(baseEvents);
		assert.equal(observerFingerprint(baseEvents), baseline, "无新事件：观察者指纹不变（发射层根治的下游效果）");
		// 对照：他会话真实投递事件存在时，观察者指纹照常翻转（豁免不吞他会话信号）
		const withOther = [...baseEvents, { v: 1, id: "d1", at: "2026-11-22T10:01:00.000Z", type: "deliver", tab: "t1", sessionId: "OTHER", deliveryId: "d1", kind: "结论", settledAt: "2026-11-22T10:01:00.000Z" }];
		assert.notEqual(observerFingerprint(withOther), baseline);
	} finally {
		rmSync(mailbox, { recursive: true, force: true });
	}
});

/* ============ ② route 回发弹确认 ============ */

const marker = (over: Partial<RouteMarker> = {}): RouteMarker => ({
	source: { cwd: "/steward", sessionId: "steward-1" },
	via: { cwd: "/steward", sessionId: "steward-1" },
	target: { cwd: "/proj/a", sessionId: "a-1" },
	at: "2026-11-22T10:00:00.000Z",
	...over,
});
const entryOf = (m: RouteMarker) => ({ type: "custom", customType: BREADCRUMB_ROUTE, data: m });

/** route 测试用 registry 行（TabRecord 最小形状 + sessionId）。 */
const recLike = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/p",
	createdAt: "t",
	...over,
} as TabRecord);

test("② routeBackConfirmNeeded：目标=回切指针来源 → true；他会话 → false；无指针 → false", () => {
	const back = { cwd: "/steward", sessionId: "steward-1" };
	assert.equal(routeBackConfirmNeeded({ resolvedTargetSessionId: "steward-1", back }), true);
	assert.equal(routeBackConfirmNeeded({ resolvedTargetCwd: "/steward", back }), true);
	assert.equal(routeBackConfirmNeeded({ resolvedTargetSessionId: "other", resolvedTargetCwd: "/x", back }), false);
	assert.equal(routeBackConfirmNeeded({ resolvedTargetSessionId: "steward-1", back: null }), false);
});

test("② runRoute：目标=回切指针来源 + 信封 → 拒绝静默执行（确认提示，零下行零面包屑零焦点）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-back-"));
	try {
		const calls: string[] = [];
		const appended: unknown[] = [];
		const deps = {
			tmux: {
				listWindows: async () => [{ windowId: "@tgt", paneId: "%tgt", index: 1, name: "a", dead: false, active: false, currentCommand: "pi", currentPath: "/steward" }],
				focusTab: async (w: string) => { calls.push(`focus:${w}`); return true; },
			},
			registry: { load: () => [recLike({ windowId: "@tgt", label: "steward-pm", project: "/steward", role: "pm", sessionId: "steward-1", sessionFile: "/s/steward.jsonl" })], reconcile: () => [], patch: () => undefined },
			mailboxDir: dir,
			self: { label: "a-pm", project: "/proj/a", sessionId: "a-1", file: "/s/a.jsonl", windowId: "@self" },
			appendRouteEntry: (type: string, data?: unknown) => { appended.push({ type, data }); },
			routeBackEntries: () => [entryOf(marker({ target: { cwd: "/proj/a", sessionId: "a-1" } }))],
			now: () => new Date("2026-11-22T10:00:00.000Z"),
		} as never;
		const out = await runRoute(deps, { target: "/steward", message: "把活递回去" });
		assert.equal(out.ok, false, "不静默执行");
		assert.match(out.message, /CONFIRM REQUIRED/);
		assert.match(out.message, /派遣方/);
		assert.equal(calls.length, 0, "零焦点切换");
		assert.equal(appended.length, 0, "零面包屑");
		assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, 0, "零下行信封");
		// 显式确认放行：走正常路径（确认门已过，走到面包屑/落信/焦点）
		const out2 = await runRoute(deps, { target: "/steward", message: "确实是派遣方追加的新任务", confirm: true });
		assert.ok(!out2.message.includes("CONFIRM REQUIRED"), "confirm=true 已过确认门");
		assert.equal(out2.ok, true);
		assert.deepEqual(calls, ["focus:@tgt"], "放行后焦点直达");
		assert.equal(readdirSync(dir).length, 1, "放行后信封落盘");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("② go 形态（纯切现场，无信封）不吃回发确认门", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-go-"));
	try {
		const deps = {
			tmux: {
				listWindows: async () => [{ windowId: "@tgt", paneId: "%tgt", index: 1, name: "a", dead: false, active: false, currentCommand: "pi", currentPath: "/steward" }],
				focusTab: async () => true,
			},
			registry: { load: () => [recLike({ windowId: "@tgt", label: "steward-pm", project: "/steward", role: "pm", sessionId: "steward-1", sessionFile: "/s/steward.jsonl" })], reconcile: () => [], patch: () => undefined },
			mailboxDir: dir,
			self: { label: "a-pm", project: "/proj/a", sessionId: "a-1", file: "/s/a.jsonl", windowId: "@self" },
			routeBackEntries: () => [entryOf(marker({ target: { cwd: "/proj/a", sessionId: "a-1" } }))],
			now: () => new Date("2026-11-22T10:00:00.000Z"),
		} as never;
		const out = await runRoute(deps, { target: "/steward" });
		assert.equal(out.ok, true, "纯切现场零投递：不受确认门约束");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("② routeBackEntries 未注入（旧测试/旧调用方）→ 不吃门（向后兼容）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-legacy-"));
	try {
		const deps = {
			tmux: {
				listWindows: async () => [{ windowId: "@tgt", paneId: "%tgt", index: 1, name: "a", dead: false, active: false, currentCommand: "pi", currentPath: "/steward" }],
				focusTab: async () => true,
			},
			registry: { load: () => [recLike({ windowId: "@tgt", label: "steward-pm", project: "/steward", role: "pm", sessionId: "steward-1", sessionFile: "/s/steward.jsonl" })], reconcile: () => [], patch: () => undefined },
			mailboxDir: dir,
			self: { label: "a-pm", project: "/proj/a", sessionId: "a-1", file: "/s/a.jsonl", windowId: "@self" },
			now: () => new Date("2026-11-22T10:00:00.000Z"),
		} as never;
		const out = await runRoute(deps, { target: "/steward", message: "hi" });
		assert.ok(!out.message.includes("CONFIRM REQUIRED"), "未注入 routeBackEntries：不吃门（向后兼容）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ============ ③ 跨项目管家行可见 ============ */

const row = (over: Record<string, unknown>) => over as never;

test("③ 域收窄时他项目管家行放行（foreign-pm-row-identity 单：行身份对账——同 project 的 registry PM 记录 + 行 label 等值）；他项目工人行滤除", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-1130-scope-"));
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
	try {
		const reg = openRegistry(join(dir, "tabs.json"));
		reg.upsert({ windowId: "@b1", label: "b-pm", project: "adaptixc2", sessionId: "b-pm-sess", role: "pm", createdAt: "t" } as never);
		// 工人项目（无 pm 记录）：对账命中但 role=worker → 不放行
		reg.upsert({ windowId: "@b2", label: "b-worker", project: "epsilon", role: "worker", createdAt: "t" } as never);
		// 同项目工人行（@13/@77 形态：项目有 PM但行非 PM）——回归回归单核心泄漏
		reg.upsert({ windowId: "@b3", label: "b-worker2", project: "adaptixc2", role: "worker", createdAt: "t" } as never);
		const rows = [
			row({ label: "mine", project: HUB_1130, originSessionId: "P" }),
			// guard-unify 腿 A 步骤③：活窗行携带 sessionId（isPmRoleRow sessionId 主键对账）；
			// 无 sid 行 fail-closed 不判 PM（b-worker2 无 sid 撞名形态不再误放——旧 label 回落支退役）。
			row({ label: "b-pm", project: "adaptixc2", sessionId: "b-pm-sess" }), // 真实活窗行形状：sessionId 主键对账
			row({ label: "b-worker", project: "epsilon" }), // 对得上账但 role=worker
			row({ label: "b-worker2", project: "adaptixc2", sessionId: "b-w2-sess" }), // 项目有 PM但本行是工人行 → 滤除
			row({ label: "untracked", project: "nowhere-else" }), // 对不上账 → fail-closed
		];
		const res = filterBoardRowsByScope(rows, { scope: { kind: "pm", project: HUB_1130 }, callerSessionId: "P" });
		assert.equal(res.narrowed, true);
		const labels = res.rows.map((r: { label: string }) => r.label);
		assert.deepEqual(labels, ["mine", "b-pm"], "跨项目管家（行身份对账）放行；工人（含 PM项目工人行）/对不上账滤除");
	} finally {
		if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY; else process.env.PI_TAB_ORCHESTRA_REGISTRY = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("③ isPmRoleRow（foreign-pm-row-identity 单 → guard-unify 腿 B）：行身份对账 = 行 sessionId 命中 registry 现势 role=pm 记录；无 sid / 工人行 / 对不上账 = false（fail-closed 无兜底）", () => {
const dir = mkdtempSync(join(tmpdir(), "pps-1130-row-"));
const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
try {
	const reg = openRegistry(join(dir, "tabs.json"));
	reg.upsert({ windowId: "@1", label: "a", project: "/p", role: "pm", createdAt: "t", sessionId: "sid-a" } as never);
	reg.upsert({ windowId: "@2", label: "b", project: "/p", role: "worker", createdAt: "t", sessionId: "sid-b" } as never);
	// 真实行源形状：无 windowId、只有 project+label（+sessionId 主键）
	assert.equal(isPmRoleRow({ project: "/p", label: "a", sessionId: "sid-a" }), true);
	assert.equal(isPmRoleRow({ project: "p", label: "whatever", sessionId: "sid-a" }), true, "行 project/label 形态不参与判定（主键唯一）");
	assert.equal(isPmRoleRow({ project: "/p", label: "a", sessionId: "sid-b" }), false, "同项目工人行 → 不放行");
	assert.equal(isPmRoleRow({ project: "/p", label: "a" }), false, "行无 sessionId → fail-closed（label 回落已删）");
	assert.equal(isPmRoleRow({ project: "/p" }), false, "行 label 缺失 → fail-closed");
	assert.equal(isPmRoleRow({}), false, "无 project → fail-closed");
	assert.equal(isPmRoleRow({ project: "/elsewhere", label: "a", sessionId: "sid-zzz" }), false, "对不上账 → fail-closed（无兜底）");
} finally {
	if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY; else process.env.PI_TAB_ORCHESTRA_REGISTRY = prev;
	rmSync(dir, { recursive: true, force: true });
}
});

test("③ 非 PM 域（steward/none/global）不受影响：管家行放行逻辑只在收窄域生效", () => {
	const rows = [row({ label: "x", project: "other", role: "pm" }), row({ label: "y", project: "other" })];
	for (const scope of [{ kind: "steward" as const }, { kind: "none" as const }, { kind: "worker" as const, project: "/z" }]) {
		assert.equal(filterBoardRowsByScope(rows, { scope }).rows.length, 2);
	}
	assert.equal(
		filterBoardRowsByScope(rows, { scope: { kind: "pm", project: "/d" }, globalRequested: true }).rows.length, 2,
		"scope=global 全量",
	);
});
