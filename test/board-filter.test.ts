/**
 * board-filter 单测（补录二十二②）：tab_board 行级筛选纯函数。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	applyBoardFilter,
	BOARD_FIVE_STATES,
	validateBoardFilter,
	zeroHitNote,
} from "../domain/board-filter.ts";
import type { TabRecord } from "../domain/board/board-render.ts";

function rec(label: string, extra: Partial<TabRecord> = {}): TabRecord {
	return {
		label,
		project: "demo",
		status: "running",
		lastAt: "2026-11-10T00:00:00Z",
		...extra,
	};
}

const rows: TabRecord[] = [
	rec("api-abc", { outcome: "修好了 gate", changes: "a.ts", status: "reported" }),
	rec("api-def", { pendingQuestions: 1 }),
	rec("hub-xyz", { status: "exited" }),
	rec("hub-old", { status: "closed", openItems: "遗留 GC" }),
];

test("label 前缀匹配：命中多行照常返回；零命中 active 且空", () => {
	const r1 = applyBoardFilter(rows, { label: "api-" });
	assert.equal(r1.rows.length, 2);
	assert.equal(r1.total, 4);
	assert.ok(r1.active);
	const r2 = applyBoardFilter(rows, { label: "nope" });
	assert.equal(r2.rows.length, 0);
	assert.ok(r2.active);
});

test("status 五态：accepted values 过滤；非法值显式报错", () => {
	for (const s of BOARD_FIVE_STATES) {
		assert.equal(validateBoardFilter({ status: s }), null, s);
	}
	assert.match(validateBoardFilter({ status: "running" })!, /must be one of/);
	// 在跑优先于待答（board-core §5 硬约束）：api-def 虽有 pendingQuestions 仍在跑
	const running = applyBoardFilter(rows, { status: "在跑" });
	assert.deepEqual(running.rows.map((r) => r.label), ["api-def"]);
	// 已结束 = reported/exited/closed 折叠；hub-old 因非占位 openItems 落「挂账」
	const done = applyBoardFilter(rows, { status: "已结束" });
	assert.equal(done.rows.length, 2);
	const debt = applyBoardFilter(rows, { status: "挂账" });
	assert.deepEqual(debt.rows.map((r) => r.label), ["hub-old"]);
});

test("q 模糊：corpus 命中 label/project/outcome/changes/openItems；大小写不敏感（note 退役不命中）", () => {
	assert.deepEqual(applyBoardFilter(rows, { q: "gate" }).rows.map((r) => r.label), ["api-abc"]);
	assert.deepEqual(applyBoardFilter(rows, { q: "拍板" }).rows.map((r) => r.label), [], "note 退役：q 不再命中 note（hub-xyz 行已无备注）");
	assert.deepEqual(applyBoardFilter(rows, { q: "遗留" }).rows.map((r) => r.label), ["hub-old"]);
	assert.deepEqual(applyBoardFilter(rows, { q: "DEMO" }).rows.length, 4);
});

test("多条件 AND；无参 = 不过滤（active=false，默认行为不变）", () => {
	const both = applyBoardFilter(rows, { label: "hub-", q: "GC" });
	assert.deepEqual(both.rows.map((r) => r.label), ["hub-old"]);
	const none = applyBoardFilter(rows, {});
	assert.equal(none.rows.length, 4);
	assert.equal(none.active, false);
});

test("zeroHitNote：一句明示含条件回显与候选数", () => {
	const note = zeroHitNote({ label: "api-", q: "zzz" }, 4);
	assert.match(note, /筛选 0 命中/);
	assert.match(note, /label=api-/);
	assert.match(note, /候选 4 行/);
});
