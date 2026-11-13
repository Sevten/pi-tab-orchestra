/**
 * 无主快照 GC（补录二十）单测：planSnapshotGc 纯规划 + gcOrphanSnapshots
 * 磁盘接线（注入存活集合）+ 自动档开关/节流/超龄阈值。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planSnapshotGc, ORPHAN_REASON_DEFAULT, type SnapshotGcFile, type OwnershipContext, type LegacyAliveContext } from "../domain/reconcile-core.ts";
import {
	gcOrphanSnapshots,
	maybeAutoGcSnapshots,
	snapshotGcAutoEnabled,
	resolveSnapshotGcMaxAgeMs,
	SNAPSHOT_GC_AUTO_ENV_VAR,
	SNAPSHOT_GC_MAX_AGE_MIN_ENV_VAR,
	DEFAULT_SNAPSHOT_GC_MAX_AGE_MIN,
} from "../infra/gc-snapshots.ts";

const NOW = "2026-11-09T02:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function ctx(partial?: Partial<OwnershipContext>): OwnershipContext {
	return {
		windowIdByLabel: partial?.windowIdByLabel ?? new Map(),
		aliveWindowIds: partial?.aliveWindowIds ?? new Set<string>(),
		legacy: "legacy" in (partial ?? {}) ? (partial as { legacy?: LegacyAliveContext }).legacy : { windowNames: new Set<string>(), freshLabels: new Set<string>() },
		available: partial?.available ?? true,
	};
}

function snap(name: string, label: string, opts?: { lastEventAt?: string }): SnapshotGcFile {
	return { name, label, lastEventAt: opts?.lastEventAt ?? "2026-11-08T10:00:00.000Z", mtimeMs: NOW_MS - 10 * 3600 * 1000 };
}

/* ------------------------------ 纯规划 ------------------------------ */

test("planSnapshotGc ①：verdict=none 快照 → 候选；幂等重复规划零变化", () => {
	const files = [snap("a.status.json", "orphan-1"), snap("b.status.json", "orphan-2")];
	const p1 = planSnapshotGc(files, new Set(), ctx());
	assert.deepEqual(p1.candidates.map((c) => c.file), ["a.status.json", "b.status.json"]);
	assert.equal(p1.candidates[0].reason, ORPHAN_REASON_DEFAULT);
	assert.equal(p1.skipped.length, 0);
	const p2 = planSnapshotGc(files, new Set(), ctx());
	assert.deepEqual(p2.candidates.map((c) => c.file), ["a.status.json", "b.status.json"], "规划是纯函数，重复调用同结果");
});

test("planSnapshotGc ②：有主快照（窗口持有/近期活动）与 unknown 一律跳过", () => {
	const files = [
		snap("w.status.json", "held-window"),
		snap("f.status.json", "held-fresh"),
	];
	const c = ctx({
		windowIdByLabel: new Map([["held-window", "@1"]]),
		aliveWindowIds: new Set(["@1"]),
		legacy: { windowNames: new Set(), freshLabels: new Set(["held-fresh"]) },
	});
	const p = planSnapshotGc(files, new Set(), c);
	assert.deepEqual(p.candidates, []);
	assert.equal(p.skipped.find((s) => s.label === "held-window")?.reason, "有主（tmux 窗口持有）");
	assert.equal(p.skipped.find((s) => s.label === "held-fresh")?.reason, "有主（会话近期有活动）");
	// verdict=none（有 legacy 上下文且无主）→ 候选；unknown 仅在缺 legacy 时
	const pU = planSnapshotGc([snap("m.status.json", "zzz")], new Set(), ctx({ legacy: undefined }));
	assert.deepEqual(pU.candidates, []);
	assert.equal(pU.skipped[0].reason, "无从判定（tmux 不可用/上下文缺失，保守不清理）");
});

test("planSnapshotGc ⑥：台账有同名行的 label 不进候选（已回执等台账行不碰）", () => {
	const p = planSnapshotGc([snap("r.status.json", "done-tab")], new Set(["done-tab"]), ctx());
	assert.deepEqual(p.candidates, []);
	assert.equal(p.skipped[0].reason, "台账有同名行（归补录十六/十八台账 GC 管，不越界）");
});

test("planSnapshotGc：tmux 不可用 → 空规划；缺 label 跳过；自动档超龄阈值生效", () => {
	assert.deepEqual(planSnapshotGc([snap("a.status.json", "x")], new Set(), ctx({ available: false })), { candidates: [], skipped: [] });
	const p = planSnapshotGc([{ name: "bad.status.json" }], new Set(), ctx());
	assert.deepEqual(p.candidates, []);
	assert.equal(p.skipped[0].reason, "快照缺 label 字段，跳过");
	// 自动档：maxAgeMs 内 → 未超龄跳过；超过 → 候选
	const young = planSnapshotGc([snap("y.status.json", "recent-orphan")], new Set(), ctx(), { maxAgeMs: 7 * 24 * 3600 * 1000, nowMs: NOW_MS });
	assert.deepEqual(young.candidates, []);
	assert.equal(young.skipped[0].reason, "无主但未超龄（自动档阈值未到）");
	const old = snap("o.status.json", "old-orphan");
	old.lastEventAt = "2026-11-01T00:00:00.000Z";
	const aged = planSnapshotGc([old], new Set(), ctx(), { maxAgeMs: 7 * 24 * 3600 * 1000, nowMs: NOW_MS });
	assert.equal(aged.candidates.length, 1);
});

/* ------------------------------ 磁盘接线 ------------------------------ */

interface GcFixture {
	root: string;
	boardDir: string;
	ctlDir: string;
	opts: Record<string, unknown>;
}

function mkGcFixture(): GcFixture {
	const root = mkdtempSync(join(tmpdir(), "pps-gcsnap-"));
	const boardDir = join(root, "board");
	const ctl = join(root, "ctl");
	mkdirSync(boardDir, { recursive: true });
	mkdirSync(ctl, { recursive: true });
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
	process.env.PI_PROJECT_SWITCHER_BOARD_DIR = boardDir;
	// 台账：done-tab 已回执行（历史总账，不得碰）；orphan-1 无台账行
	writeFileSync(join(boardDir, "origin.json"), JSON.stringify({
		v: 1, updatedAt: NOW,
		tabs: { "done-tab": { project: "p", status: "reported", outcome: "ok", lastAt: NOW } },
	}, null, "\t"));
	const mkSnap = (name: string, label: string) => {
		const p = join(ctl, name);
		writeFileSync(p, JSON.stringify({ v: 1, sessionId: name.replace(".status.json", ""), label, project: "p", dispatched: true, phase: "idle", lastEventAt: "2026-11-08T10:00:00.000Z" }, null, "\t"));
		utimesSync(p, new Date(NOW_MS - 10 * 3600 * 1000), new Date(NOW_MS - 10 * 3600 * 1000));
	};
	mkSnap("sess-orphan-1.status.json", "orphan-1");
	mkSnap("sess-done.status.json", "done-tab");
	mkSnap("sess-live.status.json", "live-tab");
	const opts = {
		registryFile: join(root, "tabs.json"),
		aliveWindowIds: new Set<string>(),
		legacy: { windowNames: new Set(), freshLabels: new Set(["live-tab"]) },
		now: new Date(NOW),
	};
	return { root, boardDir, ctlDir: ctl, opts };
}

function rmGcFixture(f: GcFixture): void {
	delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	delete process.env.PI_PROJECT_SWITCHER_BOARD_DIR;
	rmSync(f.root, { recursive: true, force: true });
}

test("gc-snapshots ①③⑤：dry-run 不动盘；confirm 入 trash 可找回；台账行不受影响", async () => {
	const fx = mkGcFixture();
	try {
		const { gcOrphanSnapshots } = await import("../infra/gc-snapshots.ts");
		// dry-run：只算不写
		const dry = await gcOrphanSnapshots(fx.opts);
		assert.equal(dry.written, false);
		assert.deepEqual(dry.candidates.map((c) => c.label), ["orphan-1"], "只有无主且无台账行者在候选");
		assert.equal(dry.skipped.find((s) => s.label === "done-tab")?.reason.includes("台账"), true);
		assert.equal(dry.skipped.find((s) => s.label === "live-tab")?.reason, "有主（会话近期有活动）");
		assert.equal(existsSync(join(fx.ctlDir, "sess-orphan-1.status.json")), true, "dry-run 不动盘");
		// confirm：入 trash，可找回
		const wet = await gcOrphanSnapshots({ ...fx.opts, confirm: true });
		assert.equal(wet.written, true);
		assert.equal(wet.trashDir?.includes(join(fx.boardDir, ".trash")), true);
		assert.equal(existsSync(join(fx.ctlDir, "sess-orphan-1.status.json")), false, "ctl 原文件已搬走");
		const trashFiles = readdirSync(wet.trashDir!);
		assert.equal(trashFiles.includes("sess-orphan-1.status.json"), true, "trash 内保留原文件");
		assert.equal(trashFiles.includes("manifest.jsonl"), true, "manifest 记录去向");
		const manifest = JSON.parse(readFileSync(join(wet.trashDir!, "manifest.jsonl"), "utf8").trim());
		assert.equal(manifest.label, "orphan-1");
		assert.equal(manifest.at, NOW);
		const restored = JSON.parse(readFileSync(join(wet.trashDir!, "sess-orphan-1.status.json"), "utf8"));
		assert.equal(restored.label, "orphan-1");
		// 台账历史总账不受影响
		const ledger = JSON.parse(readFileSync(join(fx.boardDir, "origin.json"), "utf8"));
		assert.equal(ledger.tabs["done-tab"].status, "reported");
		// 有主/台账者的快照文件不搬
		assert.equal(existsSync(join(fx.ctlDir, "sess-done.status.json")), true);
		assert.equal(existsSync(join(fx.ctlDir, "sess-live.status.json")), true);
	} finally {
		rmGcFixture(fx);
	}
});

test("gc-snapshots ④：--confirm 幂等（二次跑零候选零写盘）；⑤ 恢复演练可找回", async () => {
	const fx = mkGcFixture();
	try {
		const { gcOrphanSnapshots } = await import("../infra/gc-snapshots.ts");
		const wet = await gcOrphanSnapshots({ ...fx.opts, confirm: true });
		assert.equal(wet.written, true);
		const again = await gcOrphanSnapshots({ ...fx.opts, confirm: true });
		assert.deepEqual(again.candidates, [], "已清理的文件二次跑不在候选（幂等）");
		assert.equal(again.written, false);
		// ⑤ 恢复演练：trash 文件搬回 ctl 后，再次 confirm 又能识别并清理
		const trashDir = wet.trashDir!;
		for (const name of readdirSync(trashDir)) {
			if (name === "manifest.jsonl") continue;
			const src = readFileSync(join(trashDir, name));
			writeFileSync(join(fx.ctlDir, name), src);
		}
		const again2 = await gcOrphanSnapshots({ ...fx.opts, confirm: true });
		assert.deepEqual(again2.candidates.map((c) => c.label), ["orphan-1"], "trash 找回的文件可重新识别为候选");
		assert.equal(again2.written, true);
	} finally {
		rmGcFixture(fx);
	}
});

test("gc-snapshots：legacy 未注入时新鲜度取自快照扫描；台账/有主保护仍生效", async () => {
	const fx = mkGcFixture();
	try {
		const { gcOrphanSnapshots } = await import("../infra/gc-snapshots.ts");
		// 注入 aliveWindowIds 为空、legacy 缺省：接线层新鲜度取自快照扫描——
		// 快照 lastEventAt 均在 now 前 16h（不新鲜）→ live-tab 也判 none
		const res = await gcOrphanSnapshots({ ...fx.opts, legacy: undefined, aliveWindowIds: new Set<string>() });
		assert.equal(res.skippedRound, undefined);
		assert.deepEqual(res.candidates.map((c) => c.label).sort(), ["live-tab", "orphan-1"], "无台账行且不新鲜者均候选；done-tab 受台账保护跳过");
		assert.equal(res.skipped.find((s) => s.label === "done-tab")?.reason.includes("台账"), true);
	} finally {
		rmGcFixture(fx);
	}
});

test("gc-snapshots 自动档：默认关；开启后超龄阈值默认 7 天；env 可覆盖", () => {
	// 默认关
	assert.equal(snapshotGcAutoEnabled({}), false);
	assert.equal(snapshotGcAutoEnabled({ [SNAPSHOT_GC_AUTO_ENV_VAR]: "0" }), false);
	assert.equal(snapshotGcAutoEnabled({ [SNAPSHOT_GC_AUTO_ENV_VAR]: "1" }), true);
	assert.equal(snapshotGcAutoEnabled({ [SNAPSHOT_GC_AUTO_ENV_VAR]: "true" }), true);
	// 阈值默认 7 天，env 分钟可覆盖
	assert.equal(resolveSnapshotGcMaxAgeMs({}), DEFAULT_SNAPSHOT_GC_MAX_AGE_MIN * 60000);
	assert.equal(resolveSnapshotGcMaxAgeMs({ [SNAPSHOT_GC_MAX_AGE_MIN_ENV_VAR]: "60" }), 3600_000);
	// 关闭时 maybeAutoGcSnapshots 零开销直接返回（不抛即可）
	maybeAutoGcSnapshots();
});
