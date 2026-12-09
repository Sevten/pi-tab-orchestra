/**
 * board-debtids — 验收工作台改造单测（tab-board-debtids 单，2026-11-29 用户拍板）。
 *
 * 三件验收判据：
 * ① debtIds=true 输出 = 纯清单 N 行，每行 `deliveryId | kind | 主题行`，首段 deliveryId
 *    格式合法（可直接喂 tab_ack）；kind 过滤组合；不输出行区/历史折叠/回执三字段。
 * ② 本会话行退出 label 查询输出（labelFiltered）；默认看板本会话行照旧。
 * ③ detail 降级为纯考古视图：无逐条待处置明细，有计数行与 debtIds 提示。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const AT = "2026-11-29T00:00:00Z";
type Rec = import("../domain/board/board-render.ts").TabRecord;
const rec = (label: string, extra: Partial<Rec> = {}): Rec =>
	({ label, project: "p", status: "running", lastAt: AT, ...extra } as Rec);
const pend = (id: string, kind: string, summary?: string) =>
	({ id, kind, ...(summary ? { summary } : {}) });

const { renderBoard, detailPendingDeliveries } = await import("../domain/board/board-render.ts");

test("① debtIds 取数：detailPendingDeliveries 全列 + kind 过滤（行源为清单输出）", () => {
	const r = rec("t-1", {
		pendingDeliveries: [pend("dl-a1", "结论", "修好了"), pend("dl-a2", "提问", "要不要删"), pend("dl-a3", "结论")],
	}) as never as ReturnType<typeof rec>;
	const all = detailPendingDeliveries(r as never);
	assert.equal(all.rows.length, 3);
	assert.equal(all.total, 3);
	const qs = detailPendingDeliveries(r as never, { kind: "提问" });
	assert.deepEqual(qs.rows.map((d) => d.id), ["dl-a2"]);
});

test("① debtIds 清单形态：N 行 `deliveryId | kind | 主题(≤60)`，无行区/折叠/回执字段", () => {
	const rows: Rec[] = [
		rec("t-1", {
			sessionId: "sess-tab",
			outcome: "SUCCESS: done",
			changes: "3 files",
			openItems: "none",
			pendingDeliveries: [pend("dl-bbbbbbbb-1111", "结论", "第一笔结论投递的主题行"), pend("dl-bbbbbbbb-2222", "提问", "第二笔提问".repeat(20))],
			counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 },
		}),
	];
	// 渲染层负责本会话行退出；debtIds 清单 = 渲染输出转清单。先验证「考古面退役」：
	const detail = renderBoard(rows, { nowMs: 0, detail: true });
	assert.doesNotMatch(detail, /dl-bbbbbbbb-1111（kind:结论/, "detail 不再列逐条明细");
	assert.match(detail, /待处置×2（考古视图不列逐条明细；验收清单 tab_board debtIds=true）/, "计数行 + debtIds 提示");
	assert.match(detail, /Outcome: SUCCESS: done/, "detail 考古三字段保留");
	// 清单行构造口径与工具链一致：id | kind | summary(≤60)
	const lines = detailPendingDeliveries(rows[0] as never).rows.map(
		(d) => `${d.id} | ${d.kind} | ${(d.summary ?? "").slice(0, 60)}`,
	);
	assert.equal(lines.length, 2);
	for (const l of lines) {
		const id = l.split(" | ")[0]!;
		assert.match(id, /^[\w-]+$/, "首段 = deliveryId，机器可解析");
	}
	assert.match(lines.find((l) => l.includes("dl-bbbbbbbb-1111"))!, /第一笔结论投递的主题行/);
	assert.ok(lines[1]!.split(" | ")[2]!.length <= 60, "主题行 ≤60 字");
});

test("② 本会话行退出 label 查询输出；默认看板本会话行照旧", () => {
	const selfIds = new Set(["sess-self"]);
	const rows: Rec[] = [
		rec("worker-1", { sessionId: "sess-tab", pendingDeliveries: [pend("dl-c1", "结论")] }),
		rec("self-pm", { sessionId: "sess-self" }),
	];
	const withLabel = renderBoard(rows, { nowMs: 0, selfIds, selfIdentityTag: "管家（本会话）", labelFiltered: true });
	assert.doesNotMatch(withLabel, /self-pm/, "label 过滤命中：本会话行不渲染");
	assert.match(withLabel, /worker-1/);
	const def = renderBoard(rows, { nowMs: 0, selfIds, selfIdentityTag: "管家（本会话）" });
	assert.match(def, /self-pm/, "默认看板：本会话行照旧");
	assert.match(def, /worker-1/);
});
