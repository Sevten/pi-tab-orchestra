/**
 * 唤醒席位门禁（idleSeatGate，补录三十·追加单，2026-11-17 拍板 B）：
 * 「派遣 tab 升格 origin 后 idle 唤醒权未升格」——board 的 idle tick 与 input
 * 搭便车两条注入线同用此纯函数判定；否决必须留痕（wake-gate 事件）。
 *
 * 验收用例：①PM 席（来源=派遣）放行 ②纯工人老记录无 seat 维持禁言
 * ③纯工人名下有自家活工人 → 放行 ④门禁否决有 wake-gate 留痕；另附搭便车线
 * （source=input）同判定用例。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { idleSeatGate, type IdleSeatGateInput } from "../domain/board/board-render.ts";

const base: IdleSeatGateInput = { dispatched: true, pinned: undefined, ownLiveWorkers: 0, ownPending: 0 };

describe("idleSeatGate（两条注入线同一判定）", () => {
	test("origin 席（无派遣标记）恒放行", () => {
		assert.deepEqual(idleSeatGate({ ...base, dispatched: false }), { allow: true, reason: "origin" });
	});
	test("① PM 席（来源=派遣，registry 钉座 pm）→ 放行（名下有无待处置均放行）", () => {
		assert.deepEqual(idleSeatGate({ ...base, pinned: "pm" }), { allow: true, reason: "pinned-pm" });
		assert.deepEqual(idleSeatGate({ ...base, pinned: "pm", ownPending: 3 }), { allow: true, reason: "pinned-pm" });
		assert.deepEqual(idleSeatGate({ ...base, pinned: "pm", ownLiveWorkers: 2 }), { allow: true, reason: "pinned-pm" });
	});
	test("② 纯工人老记录无 seat 字段 → 维持禁言（保守回退现行为）", () => {
		assert.deepEqual(idleSeatGate({ ...base, pinned: undefined }), { allow: false, reason: "legacy-no-seat" });
		// 即便有未消费残留也conservative：老记录不误放
		assert.equal(idleSeatGate({ ...base, pinned: undefined, ownPending: 5, ownLiveWorkers: 1 }).allow, false);
	});
	test("② 纯工人（钉座 worker）无名下工人/待处置 → 禁言（自唤醒回路防线）", () => {
		assert.deepEqual(idleSeatGate({ ...base, pinned: "worker" }), { allow: false, reason: "worker-pinned" });
	});
	test("③ 纯工人名下有自家活工人 → 放行（升格为派遣者）", () => {
		assert.deepEqual(idleSeatGate({ ...base, pinned: "worker", ownLiveWorkers: 1 }), { allow: true, reason: "worker-dispatcher-live" });
	});
	test("③ 纯工人名下有自家待处置投递/⚑ → 放行", () => {
		assert.deepEqual(idleSeatGate({ ...base, pinned: "worker", ownPending: 2 }), { allow: true, reason: "worker-dispatcher-pending" });
	});
	test("搭便车线（source=input）同判定：PM 放行、纯工人/老记录禁言", () => {
		// 纯函数无 source 参数——两条线调用同一判据，此用例锁定语义一致性
		const pm = idleSeatGate({ ...base, pinned: "pm" });
		const worker = idleSeatGate({ ...base, pinned: "worker" });
		const legacy = idleSeatGate({ ...base });
		assert.equal(pm.allow, true);
		assert.equal(worker.allow, false);
		assert.equal(legacy.allow, false);
	});
});

describe("④ 门禁否决留痕（wake-gate 事件）", () => {
	test("logWakeGate：否决 reason 落结构化事件，source 标明注入线", async () => {
		const dir = mkdtempSync(join(tmpdir(), "seat-gate-trace-"));
		const KEY = "PI_TAB_ORCHESTRA_STATE_ROOT";
		const prev = process.env[KEY];
		process.env[KEY] = dir;
		try {
			const { logWakeGate, resetWakeGate } = await import("../board/board.ts");
			resetWakeGate();
			logWakeGate("seat-gate:worker-pinned", undefined, "idle");
			resetWakeGate(); // 节流窗复位后落第二条（同 reason 不同 source）
			logWakeGate("seat-gate:legacy-no-seat", undefined, "input");
			const eventsRoot = join(dir, "events");
			const lines: Record<string, string>[] = [];
			for (const d of readdirSync(eventsRoot)) {
				const f = join(eventsRoot, d, "events.jsonl");
				for (const l of readFileSync(f, "utf8").split("\n")) {
					if (l.includes('"wake-gate"')) lines.push(JSON.parse(l) as Record<string, string>);
				}
			}
			assert.ok(lines.some((l) => l.reason === "seat-gate:worker-pinned" && l.source === "idle"), "idle 线否决留痕");
			assert.ok(lines.some((l) => l.reason === "seat-gate:legacy-no-seat" && l.source === "input"), "input 线否决留痕");
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
