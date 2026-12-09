import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oldSessionTerminated, reanchorIdleMin, DEFAULT_REANCHOR_IDLE_MIN } from "../domain/reanchor-probe.ts";

describe("再锚定探针三态（2026-11-20 夜真机实证修正单）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-reanchor-probe-"));
	const oldFile = join(dir, "old.jsonl");
	const ownFile = join(dir, "own.jsonl");
	writeFileSync(ownFile, "{}");
	const ownBirth = statSync(ownFile).birthtimeMs;

	test("旧文件 mtime 近（<15min）且晚于 birthtime → 未终结（拒触）——真机误判场景", () => {
		// 真机场景：旧文件被交付/读端 touch，mtime 晚于新文件 birthtime。
		// own 文件刚创建（birthtime≈now），旧文件 touch 到 birthtime 之后（仍<15min）。
		const touched = ownBirth + 5 * 60_000;
		writeFileSync(oldFile, "{}");
		utimesSync(oldFile, new Date(touched), new Date(touched));
		assert.equal(oldSessionTerminated(oldFile, ownFile, touched + 1_000), false, "mtime 晚不证明活跃，但 15min 内不判终结");
	});
	test("旧文件 mtime 早于 own birthtime → 终结", () => {
		const m = ownBirth - 60_000;
		writeFileSync(oldFile, "{}");
		utimesSync(oldFile, new Date(m), new Date(m));
		assert.equal(oldSessionTerminated(oldFile, ownFile, ownBirth), true);
	});
	test("旧文件 mtime 距今 20min（虽晚于 birthtime）→ 终结（长时间不再增长）", () => {
		const m = ownBirth + 1_000; // 晚于 birthtime（复现真机形态）
		writeFileSync(oldFile, "{}");
		utimesSync(oldFile, new Date(m), new Date(m));
		// now 取 mtime 之后 20 分钟：mtime 晚于 birthtime 但长时间不再增长 → 终结。
		assert.equal(oldSessionTerminated(oldFile, ownFile, m + 20 * 60_000), true);
	});
	test("旧文件不存在 → 终结", () => {
		assert.equal(oldSessionTerminated(join(dir, "nope.jsonl"), ownFile, ownBirth), true);
	});
	test("env PI_PPS_REANCHOR_IDLE_MIN 覆盖：10min mtime 在阈值 5 下终结、阈值 30 下拒", () => {
		const m = ownBirth + 1_000;
		writeFileSync(oldFile, "{}");
		utimesSync(oldFile, new Date(m), new Date(m));
		const now = m + 10 * 60_000;
		assert.equal(oldSessionTerminated(oldFile, ownFile, now, { PI_PPS_REANCHOR_IDLE_MIN: "5" }), true);
		assert.equal(oldSessionTerminated(oldFile, ownFile, now, { PI_PPS_REANCHOR_IDLE_MIN: "30" }), false);
		assert.equal(reanchorIdleMin({}), DEFAULT_REANCHOR_IDLE_MIN);
		assert.equal(reanchorIdleMin({ PI_PPS_REANCHOR_IDLE_MIN: "3" }), 3);
		assert.equal(reanchorIdleMin({ PI_PPS_REANCHOR_IDLE_MIN: "abc" }), DEFAULT_REANCHOR_IDLE_MIN, "非法值回退缺省");
		assert.equal(reanchorIdleMin({ PI_PPS_REANCHOR_IDLE_MIN: "-1" }), DEFAULT_REANCHOR_IDLE_MIN, "负值回退缺省");
	});
	test("fs 异常（own 文件 stat 失败）→ 如实拒触（false，不猜）", () => {
		assert.equal(oldSessionTerminated(oldFile, join(dir, "missing-own.jsonl"), ownBirth), false);
	});
});
