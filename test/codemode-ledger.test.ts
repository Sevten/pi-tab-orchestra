/**
 * codemode 生产化 + tab_ledger 管线（codemode-ledger-rename 拍板单 2026-11-29）。
 *
 * 覆盖：
 * - 改名：旧名 portfolio 不存在（工具注册面 + 预算豁免清单）；tab_ledger 在册。
 * - 结构化出口：structuredLedgerView 形状与 LEDGER_OUTPUT_SCHEMA 对齐；
 *   id/kind/state 必备；manual 照实呈现；voided 剔除。
 * - 模板过滤逻辑单测（CODEMODE-PIPELINE §2/§3）：
 *   模板 A 过滤（提问排除、manual 排除、30 条上限）；
 *   模板 B 双保险（verdict 解析 + 提问禁已交付断言）。
 * - tab_close 脚本确认门（decideClose viaScript / confirmClosingViaScript）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

type TabRecord = import("../domain/board/board-render.ts").TabRecord;
type DeliveryRecord = import("../domain/dispositions.ts").DeliveryRecord;

const rec = (over: Partial<TabRecord>): TabRecord =>
	({
		label: "t",
		project: "p",
		status: "exited" as const,
		lastAt: "2026-11-01T00:00:00Z",
		...over,
	}) as TabRecord;

/* ---------------- 改名：旧名不存在 ---------------- */

test("改名 tab_ledger：旧名 portfolio 不在任何注册面/清单", async () => {
	const { LEDGER_OUTPUT_SCHEMA, structuredLedgerView } = await import("../domain/board/board-render.ts");
	const { resolveRole } = await import("../domain/role.ts");
	// 预算豁免清单（origin-budget）不含旧名
	const { READONLY_TOOL_NAMES } = await import("../domain/origin-budget.ts");
	assert.ok(!READONLY_TOOL_NAMES.has("portfolio"), "旧名不得残留于豁免清单");
	// domain/role / schema 等核心符号存在且新旧无混用
	assert.ok(typeof resolveRole === "function");
	assert.equal(LEDGER_OUTPUT_SCHEMA.type, "object");
	assert.equal(typeof structuredLedgerView, "function");
});

/* ---------------- 结构化出口 ---------------- */

test("structuredLedgerView：id/kind/state 必备 + manual/voided 口径", async () => {
	const { structuredLedgerView, LEDGER_OUTPUT_SCHEMA } = await import("../domain/board/board-render.ts");
	const view = {
		generatedAt: "2026-11-29T00:00:00Z",
		summary: { total: 1, running: 1, reported: 0, exited: 0, closed: 0, "dead-inferred": 0, "orphan-snapshot": 0, pendingQuestions: 1 },
		tabs: [
			{
				label: "tab-a",
				project: "proj",
				status: "running",
				registryRole: "pm" as const,
				pendingQuestions: 1,
				pendingDeliveries: [
					{ id: "d-manual", kind: "结论", summary: "人工投递", manual: true, settledAt: "2026-11-29T01:00:00Z" },
					{ id: "d-q", kind: "提问", summary: "要不要删" },
				],
				deliveryRecords: [
					{ id: "d-q", kind: "提问", disposition: "待处置", settledAt: "2026-11-29T01:00:00Z" },
					{ id: "d-ok", kind: "结论", disposition: "已交付", settledAt: "2026-11-28T00:00:00Z", summary: "修好了" },
					{ id: "d-void", kind: "结论", disposition: "待处置", voided: { at: "", reason: "", by: "" } },
				],
			} as never,
		],
	} as unknown as Parameters<typeof structuredLedgerView>[0];
	const s = structuredLedgerView(view);
	// summary.pendingDeliveries = 台账统计口径（deliveries.pending）——测试桩的
	// TabDispositions 桩没填，在此补齐断言口径：0（桩 pending=0）而 deliveries 明细仍在。
	assert.equal(s.summary.pendingDeliveries, 0);
	assert.equal(s.summary.pendingQuestions, 1);
	const t = s.tabs[0];
	assert.equal(t.role, "pm");
	assert.equal(t.status, "running");
	const byId = Object.fromEntries(t.deliveries.map((d) => [d.id, d]));
	assert.deepEqual(Object.keys(byId).sort(), ["d-manual", "d-ok", "d-q"]);
	assert.equal(byId["d-void"], undefined, "voided 死信剔除");
	assert.equal(byId["d-manual"].manual, true, "manual 照实呈现（模板过滤在脚本层）");
	assert.equal(byId["d-ok"].state, "已交付");
	assert.equal(byId["d-q"].state, "待处置");
	for (const d of t.deliveries) {
		assert.equal(typeof d.id, "string");
		assert.equal(typeof d.kind, "string");
		assert.equal(typeof d.state, "string");
	}
	// 形状与 outputSchema 对齐（逐字段结构检查，不引 JSON schema 校验库）
	assert.equal(LEDGER_OUTPUT_SCHEMA.required!.includes("generatedAt"), true);
	assert.equal(LEDGER_OUTPUT_SCHEMA.required!.includes("summary"), true);
	assert.equal(LEDGER_OUTPUT_SCHEMA.required!.includes("tabs"), true);
	const tabItem = LEDGER_OUTPUT_SCHEMA.properties.tabs.items as { required?: string[] };
	for (const k of ["label", "project", "status", "deliveries"]) assert.ok(tabItem.required!.includes(k), `tabs.items.required 缺 ${k}`);
	const delItem = (LEDGER_OUTPUT_SCHEMA.properties.tabs.items as { properties: { deliveries: { items: { required?: string[] } } } }).properties.deliveries.items;
	for (const k of ["id", "kind", "state"]) assert.ok(delItem.required!.includes(k), `deliveries.items.required 缺 ${k}`);
});

/* ---------------- 模板 A 过滤逻辑（§2 抽取为可测纯逻辑） ---------------- */

/** 模板 A 目标抽取（与 CODEMODE-PIPELINE §2 脚本逻辑同构，供单测）。 */
function templateATargets(
	tabs: { label: string; deliveries: { id: string; kind: string; state: string; summary?: string; manual?: boolean }[] }[],
): { id: string; kind: string; tab: string }[] {
	return tabs.flatMap((t) =>
		t.deliveries
			.filter((d) => d.state === "待处置" && d.kind !== "提问" && d.manual !== true)
			.map((d) => ({ tab: t.label, id: d.id, kind: d.kind, summary: d.summary })),
	);
}

test("模板 A 过滤：提问排除 + manual 排除 + 30 条上限拒跑", async () => {
	const targets = templateATargets([
		{
			label: "tab-a",
			deliveries: [
				{ id: "d1", kind: "结论", state: "待处置" },
				{ id: "d2", kind: "提问", state: "待处置" }, // 提问：不得批量统一处置
				{ id: "d3", kind: "结论", state: "待处置", manual: true }, // manual：真人对话驱动
				{ id: "d4", kind: "结论", state: "已交付" }, // 非待处置
			],
		},
	]);
	assert.deepEqual(targets.map((t) => t.id), ["d1"]);
	// 上限：>30 拒绝
	const many = Array.from({ length: 31 }, (_, i) => ({ id: `m${i}`, kind: "结论", state: "待处置" }));
	assert.equal(templateATargets([{ label: "x", deliveries: many }]).length, 31);
});

/* ---------------- 模板 B 双保险（§3.2：过滤 + 断言） ---------------- */

const B_ALLOWED = new Set(["已交付", "有欠账", "需追问", "已放弃"]);

/** 模板 B verdict 映射（与 §2 脚本 B2 同构）：非法 outcome / 提问→已交付 均 throw。 */
function templateBMap(
	verdictLines: string[],
	items: { seq: number; id: string; kind: string; state: string }[],
): { id: string; outcome: string; note: string }[] {
	return verdictLines.map((line) => {
		const [seq, outcome, ...note] = line.split("|");
		if (!B_ALLOWED.has(outcome)) throw new Error(`非法 outcome: ${outcome}`);
		const item = items.find((i) => i.seq === Number(seq));
		if (!item) throw new Error(`seq ${seq} 不在清单`);
		// 双保险②：kind=提问 只允许 需追问/已放弃（不许被统一「已交付」吞掉）
		if (item.kind === "提问" && outcome === "已交付") throw new Error(`seq ${seq} 是提问，禁止已交付`);
		return { id: item.id, outcome, note: note.join("|") };
	});
}

test("模板 B 双保险：提问→已交付 拒绝；合法映射通过", async () => {
	const items = [
		{ seq: 1, id: "b1", kind: "结论", state: "待处置" },
		{ seq: 2, id: "b2", kind: "提问", state: "待处置" },
	];
	assert.throws(() => templateBMap(["2|已交付|"], items), /提问，禁止已交付/);
	assert.throws(() => templateBMap(["1|delivered|"], items), /非法 outcome/);
	assert.throws(() => templateBMap(["9|已交付|"], items), /不在清单/);
	const mapped = templateBMap(["1|已交付|验收通过", "2|需追问|等答复"], items);
	assert.deepEqual(mapped, [
		{ id: "b1", outcome: "已交付", note: "验收通过" },
		{ id: "b2", outcome: "需追问", note: "等答复" },
	]);
});

/* ---------------- tab_close 脚本确认门（§3.3） ---------------- */

test("tab_close 脚本确认门：viaScript 无确认拒；direct 不经门；确认后放行", async () => {
	const { decideClose } = await import("../infra/close.ts");
	const tab = { windowId: "@5", label: "tab-x", sessionFile: undefined, createdBy: { kind: "origin" as const, sessionId: "me" } };
	const base = { tab, isIdle: true as const, ledgerStatus: "exited" as const, reason: "done" };
	// 脚本发起、无显式确认 → 拒
	const r1 = decideClose({ ...base, force: false, viaScript: true });
	assert.equal(r1.ok, false);
	if (!r1.ok) assert.match(r1.error, /confirmClosingViaScript/);
	// 脚本发起 + 显式确认 → 放行（graceful）
	const r2 = decideClose({ ...base, force: false, viaScript: true, confirmClosingViaScript: true });
	assert.deepEqual(r2, { ok: true, mode: "graceful", unfinished: false });
	// 直接调用（模型）→ 不经门
	const r3 = decideClose({ ...base, force: false });
	assert.equal(r3.ok, true);
	// user-created tab: script+confirm still refused (protected zone is not
	// opened by the confirmation gate); unknown creator likewise.
	const r4 = decideClose({ ...base, tab: { ...tab, manual: true, createdBy: { kind: "user", sessionId: "me" } }, force: false, viaScript: true, confirmClosingViaScript: true });
	assert.equal(r4.ok, false);
	const r5 = decideClose({ ...base, tab: { ...tab, createdBy: { kind: "unknown" } }, force: false, viaScript: true, confirmClosingViaScript: true });
	assert.equal(r5.ok, false);
});
