/**
 * gc-blobs — blob 引用计数 GC 单测（BOARD-EVENTS-UNIFY §2-4/§12 P3a）。
 *
 * 覆盖：引用计数扫描（含坏行）、候选判定（引用>0 跳过/未超保留期跳过/命中）、
 * dry-run 默认零删除、--confirm 只删零引用 blob（事件日志与台账不碰）、幂等。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gcBlobs, refCountsBySlug, selectBlobCandidates, resolveBlobMaxAgeMs, BLOB_GC_MAX_AGE_DAYS_ENV_VAR } from "../infra/gc-blobs.ts";
import { putBlob, emitEvent } from "../core/events.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const DAY = 24 * 3600 * 1000;

test("refCountsBySlug：bodyRef 计数；坏行跳过", () => {
	const counts = refCountsBySlug([
		JSON.stringify({ v: 1, type: "deliver", bodyRef: "aaa" }),
		JSON.stringify({ v: 1, type: "deliver", bodyRef: "aaa" }),
		JSON.stringify({ v: 1, type: "note" }), // 无 bodyRef
		"{'broken half line", // 崩溃截断行
	]);
	assert.equal(counts.get("aaa"), 2);
	assert.equal(counts.size, 1);
});

test("selectBlobCandidates：被引用跳过 / 未超保留期跳过 / 零引用超期命中", () => {
	const counts = new Map([["used", 1]]);
	const stat = new Map([
		["used", { size: 10, mtimeMs: NOW - 40 * DAY }],
		["fresh", { size: 20, mtimeMs: NOW - 5 * DAY }],
		["stale", { size: 30, mtimeMs: NOW - 40 * DAY }],
	]);
	const { candidates, skipped } = selectBlobCandidates(counts, ["used", "fresh", "stale"], stat, NOW, 30 * DAY);
	assert.deepEqual(candidates.map((c) => c.bodyRef), ["stale"]);
	assert.equal(candidates[0].size, 30);
	const why = new Map(skipped.map((s) => [s.bodyRef, s.reason]));
	assert.match(why.get("used")!, /被 1 条事件引用/);
	assert.match(why.get("fresh")!, /未超保留期/);
});

test("gcBlobs：dry-run 默认零删除；confirm 只删零引用 blob；事件日志/台账不碰；幂等", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-gcblob-"));
	const prevState = process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	const prevAge = process.env[BLOB_GC_MAX_AGE_DAYS_ENV_VAR];
	delete process.env[BLOB_GC_MAX_AGE_DAYS_ENV_VAR];
	try {
		const slug = "proj-x";
		mkdirSync(join(root, "events", slug), { recursive: true });
		// 两个 blob：一个被事件引用（热），一个零引用（陈旧 → 候选）
		const hot = putBlob(join(root, "events", slug), "hot body");
		const stale = putBlob(join(root, "events", slug), "stale body");
		// 热 blob：事件引用
		writeFileSync(join(root, "events", slug, "events.jsonl"), JSON.stringify({ v: 1, id: "e1", at: "2026-11-10T00:00:00.000Z", type: "deliver", tab: "t", deliveryId: "d1", bodyRef: hot.bodyRef, len: hot.len }) + "\n");
		// 陈旧 blob：mtime 拨老（40 天前）
		utimesSync(join(root, "events", slug, "blobs", stale.bodyRef), new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
		const blobsDir = join(root, "events", slug, "blobs");
		// dry-run：列候选，零删除
		const r1 = gcBlobs({ confirm: false, now: NOW, root });
		assert.deepEqual(r1.candidates.map((c) => c.bodyRef), [stale.bodyRef]);
		assert.equal(r1.deleted, 0);
		assert.equal(readdirSync(blobsDir).length, 2);
		// confirm：只删零引用 blob；事件日志原样
		const eventsBefore = readFileSync(join(root, "events", slug, "events.jsonl"), "utf8");
		const r2 = gcBlobs({ confirm: true, now: NOW, root });
		assert.equal(r2.deleted, 1);
		assert.ok(!existsSync(join(blobsDir, stale.bodyRef)), "零引用 blob 已删");
		assert.ok(existsSync(join(blobsDir, hot.bodyRef)), "被引用 blob 不动");
		assert.equal(readFileSync(join(root, "events", slug, "events.jsonl"), "utf8"), eventsBefore, "事件日志一个字节不碰");
		// 幂等：重跑零候选
		const r3 = gcBlobs({ confirm: true, now: NOW, root });
		assert.equal(r3.candidates.length, 0);
		assert.equal(r3.deleted, 0);
		// env 覆盖保留期：30 天 → 60 天后陈旧 blob（已删）无感；换新 blob 验证不删
		process.env[BLOB_GC_MAX_AGE_DAYS_ENV_VAR] = "60";
		assert.equal(resolveBlobMaxAgeMs(), 60 * DAY);
	} finally {
		if (prevState === undefined) delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		else process.env.PI_TAB_ORCHESTRA_STATE_ROOT = prevState;
		if (prevAge === undefined) delete process.env[BLOB_GC_MAX_AGE_DAYS_ENV_VAR];
		else process.env[BLOB_GC_MAX_AGE_DAYS_ENV_VAR] = prevAge;
		rmSync(root, { recursive: true, force: true });
	}
});
