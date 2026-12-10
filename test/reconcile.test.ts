/**
 * 台账对账 GC 单测：reconcile-core 纯逻辑、reconcile 磁盘接线（注入存活集合）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	applyDeadRows,
	deadRowsInLedger,
	freshSessionsFromSnapshots,
	isSessionAlive,
	resolveLegacyFreshMs,
	staleSnapshotFiles,
	DEAD_REASON_DEFAULT,
	LEGACY_FRESH_MIN_ENV_VAR,
	DEFAULT_LEGACY_FRESH_MIN,
} from "../domain/reconcile-core.ts";
import { renderBoard, type TabRecord } from "../domain/board/board-render.ts";
import { selfStartTicks, writeProcDeclare } from "../domain/proc-liveness.ts";
import { livenessFixture } from "./u1-fixture.ts";

const NOW = "2026-11-09T02:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function rec(partial: Partial<TabRecord> & { label: string }): TabRecord {
	return { project: "p", status: "running", lastAt: NOW, ...partial };
}

/* ------------------------------------------------------------------ */
/* B 纯逻辑：消亡判定与标记                                              */
/* ------------------------------------------------------------------ */

test("isSessionAlive（U1 pid 模型）：四步核验通过=活；死/复用=死；无 sessionId=unknown 保守", () => {
	const fx = livenessFixture();
	fx.alive("sid-a");
	fx.dead("sid-b");
	assert.equal(isSessionAlive("sid-a", new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot }), true);
	assert.equal(isSessionAlive("sid-b", new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot }), false);
	// 无快照无申报（未知会话）：机械判据不可核验 = 死（fail-closed）
	assert.equal(isSessionAlive("sid-zzz", new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot }), false);
	// 无 sessionId（考古行）：保守 unknown（!== dead）
	assert.equal(isSessionAlive(undefined, new Map(), new Set(), undefined, { stateRoot: fx.stateRoot, procRoot: fx.procRoot }), true);
});

test("deadRowsInLedger：只扫 running；已回执/已自退/已关闭/已消亡不动；理由随路径", () => {
	const tabs = {
		run: rec({ label: "run", sessionId: "sid-run" }),
		rep: rec({ label: "rep", status: "reported", sessionId: "sid-rep" }),
		ext: rec({ label: "ext", status: "exited", sessionId: "sid-ext" }),
		cls: rec({ label: "cls", status: "closed", sessionId: "sid-cls" }),
		dead: rec({ label: "dead", status: "dead-inferred", sessionId: "sid-dead" }),
	};
	const bySid = new Map([
		["sid-run", "@9"],
		["sid-rep", "@9"],
		["sid-ext", "@9"],
		["sid-cls", "@9"],
		["sid-dead", "@9"],
	]);
	const dead = deadRowsInLedger(tabs, bySid, new Set()); // 存活集合空
	assert.deepEqual(dead, [{ label: "run", reason: DEAD_REASON_DEFAULT }]);
});

test("applyDeadRows：标记 running 行 → dead-inferred + 时间 + 理由；行保留；空集返回原引用", () => {
	const tabs = { a: rec({ label: "a" }), b: rec({ label: "b", status: "reported" }) };
	const next = applyDeadRows(tabs, ["a", "b"], NOW); // b 非 running：不动
	assert.equal(next.a.status, "dead-inferred");
	assert.equal(next.a.deadAt, NOW);
	assert.equal(next.a.deadReason, DEAD_REASON_DEFAULT);
	assert.equal(next.b.status, "reported");
	assert.ok(next !== tabs);
	// 行保留：键还在
	assert.ok("b" in next);
	assert.equal(applyDeadRows(tabs, [], NOW), tabs);
});

test("staleSnapshotFiles：只挑过期 .status.json", () => {
	const now = NOW_MS;
	const entries = [
		{ name: "a.status.json", mtimeMs: now - 25 * 3600 * 1000 },
		{ name: "b.status.json", mtimeMs: now - 1000 },
		{ name: "c.json", mtimeMs: now - 99 * 3600 * 1000 },
	];
	assert.deepEqual(staleSnapshotFiles(entries, 24 * 3600 * 1000, now), ["a.status.json"]);
});

/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* B 磁盘接线：reconcileLedgers（注入存活集合，不依赖 tmux）              */
/* ------------------------------------------------------------------ */

test("reconcileLedgers：registry 有行但 tmux 无窗 → 台账 running 行标已消亡(推断)，行保留；reported 不动；过期快照缓存可删", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-rec-"));
	const boardDir = join(root, "board");
	const ctl = join(root, "ctl");
	mkdirSync(boardDir, { recursive: true });
	mkdirSync(ctl, { recursive: true });
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = boardDir;
	try {
		// 台账：一行 running（窗口 @9 已消亡）、一行 reported（不动）
		const ledgerPath = join(boardDir, "s-origin.json");
		writeFileSync(ledgerPath, JSON.stringify({
			v: 1,
			updatedAt: NOW,
			tabs: {
				gone: rec({ label: "gone", sessionId: "sid-gone" }),
				done: rec({ label: "done", status: "reported", outcome: "ok", sessionId: "sid-done" }),
			},
		}, null, "\t"));
		// registry：label→windowId 映射（@9 不在存活集合）
		const registryFile = join(root, "tabs.json");
		writeFileSync(registryFile, JSON.stringify({ tabs: [
			{ windowId: "@9", label: "gone", sessionId: "sid-gone", project: "p" },
			{ windowId: "@8", label: "done", sessionId: "sid-done", project: "p" },
		] }, null, "\t"));
		// 快照缓存：一过期一新鲜
		const oldSnap = join(ctl, "old.status.json");
		const newSnap = join(ctl, "new.status.json");
		writeFileSync(oldSnap, "{}");
		writeFileSync(newSnap, "{}");
		const oldT = (NOW_MS - 48 * 3600 * 1000) / 1000;
		utimesSync(oldSnap, oldT, oldT);

		const { reconcileLedgers } = await import("../board/reconcile.ts");
		const res = await reconcileLedgers({
			boardDir,
			registryFile,
			aliveWindowIds: new Set(["@8"]), // @9 已消亡
		});
		assert.deepEqual(res.marked, ["gone"]);
		assert.deepEqual(res.prunedSnapshots.sort(), ["old.status.json"]);
		assert.ok(!existsSync(oldSnap));
		assert.ok(existsSync(newSnap));

		const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
		assert.equal(after.tabs.gone.status, "dead-inferred");
		assert.equal(after.tabs.gone.deadReason, DEAD_REASON_DEFAULT);
		assert.ok(after.tabs.gone.deadAt); // 时间记录在案
		assert.equal(after.tabs.done.status, "reported", "已回执相位不得改写");

		// 幂等：再跑一轮不再改
		const res2 = await reconcileLedgers({ boardDir, registryFile, aliveWindowIds: new Set() });
		assert.deepEqual(res2.marked, []);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(root, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* C watchdog 存活核对                                                   */
/* ------------------------------------------------------------------ */

test("watchdog 存活核对：窗口已关的 tab 不再 turn-hung 告警；未派遣行不进扫描（信号面=纯异常五信号）", async () => {
	const { evaluateSignals } = await import("../domain/watchdog-core.ts");
	const { filterDeadSignals } = await import("../watchdog/watchdog.ts");
	const th = { turnHungMin: 20, errBurst: 3, cooldownMin: 60, globalCooldownMin: 0, outStuckMin: 30, toolVoidBurstMax: 3, silenceGraceMin: 10, silenceMaxMin: 120, toolLoopExactMin: 8, toolLoopRepeatMin: 5, outputRepetitionMin: 10 };
	const now = NOW_MS;
	// 状态提醒类（overdue/轮次/运行龄/ctx/未答）已移入看板信息层：台账信号不再产生
	const ledgers = [{
		originSessionId: "s-origin",
		updatedAt: NOW,
		tabs: {
			gone: { label: "gone", project: "p", status: "running", lastAt: new Date(now - 120 * 60000).toISOString() },
		},
	}];
	assert.deepEqual(evaluateSignals(ledgers, [], th, now), [], "状态类不再告警（移入看板信息层）");
	// turn-hung（快照信号）：窗口不在存活集合 → 过滤（filterDeadSignals，与 GC 共享 isSessionAlive，键 = sessionId）
	const snapView = {
		sessionId: "s1", label: "gone", project: "p", dispatched: true, phase: "streaming",
		lastEventAt: new Date(now - 45 * 60000).toISOString(),
	} as never;
	const hung = evaluateSignals([], [snapView], th, now).filter((x) => x.kind === "turn-hung");
	assert.equal(hung.length, 1);
	// U1: filterDeadSignals judges via the pid primitive (no tmux maps involved).
	const fx = livenessFixture();
	fx.dead("s1");
	const deadOpts = { stateRoot: fx.stateRoot, procRoot: fx.procRoot };
	assert.deepEqual(filterDeadSignals(hung, new Map(), new Set(), undefined, deadOpts), [], "dead session: no turn-hung alert");
	fx.alive("s1");
	assert.equal(filterDeadSignals(hung, new Map(), new Set(), undefined, deadOpts).length, 1, "alive session: alert kept");
	// deps without a state root: no declaration found -> fail-closed dead (U1)
	assert.deepEqual(filterDeadSignals(hung, undefined, undefined), []);
});

/* ------------------------------------------------------------------ */
/* D 补录十八：无 windowId 历史行第二条存活判定路径                       */
/* ------------------------------------------------------------------ */

test("无映射行存活路径①：四步核验不过 → 消亡（U1：pid 说话）", () => {
	const fx = livenessFixture();
	fx.dead("sid-ghost");
	const opts = { stateRoot: fx.stateRoot, procRoot: fx.procRoot };
	assert.equal(isSessionAlive("sid-ghost", new Map(), new Set(), undefined, opts), false);
	const tabs = { ghost: rec({ label: "ghost", sessionId: "sid-ghost" }) };
	const dead = deadRowsInLedger(tabs, new Map(), new Set(), undefined, opts);
	assert.deepEqual(dead, [{ label: "ghost", reason: DEAD_REASON_DEFAULT }]);
	const next = applyDeadRows(tabs, dead, NOW);
	assert.equal(next.ghost.status, "dead-inferred");
	assert.equal(next.ghost.deadReason, DEAD_REASON_DEFAULT);
	assert.ok("ghost" in next, "行保留");
});

test("无映射行存活路径②：四步核验通过 → 存活（U1：新鲜度不再参与判定）；无 sessionId 考古行 → unknown 保守", () => {
	const fx = livenessFixture();
	fx.alive("sid-live2");
	const opts = { stateRoot: fx.stateRoot, procRoot: fx.procRoot };
	assert.equal(isSessionAlive("sid-live2", new Map(), new Set(), undefined, opts), true);
	const tabs = { live2: rec({ label: "live2", sessionId: "sid-live2" }) };
	assert.deepEqual(deadRowsInLedger(tabs, new Map(), new Set(), undefined, opts), []);
});

test("freshSessionsFromSnapshots：mtime 或 lastEventAt 在阈值内即新鲜；无 sessionId 跳过", () => {
	const now = NOW_MS;
	const freshMs = resolveLegacyFreshMs({ [LEGACY_FRESH_MIN_ENV_VAR]: "60" });
	assert.equal(freshMs, 60 * 60000);
	assert.equal(resolveLegacyFreshMs({}), DEFAULT_LEGACY_FRESH_MIN * 60000);
	const entries = [
		{ sessionId: "sid-a", mtimeMs: now - 30 * 60000 },
		{ sessionId: "sid-b", lastEventAt: new Date(now - 10 * 60000).toISOString() },
		{ sessionId: "sid-c", mtimeMs: now - 3 * 3600 * 1000, lastEventAt: new Date(now - 2 * 3600 * 1000).toISOString() },
		{ mtimeMs: now - 1000 }, // 无 sessionId：跳过
	];
	assert.deepEqual([...freshSessionsFromSnapshots(entries, 60 * 60000, now)].sort(), ["sid-a", "sid-b"]);
});

test("watchdog 同源判定：已关闭/无 windowId 的消亡行 turn-hung 零告警（五信号面）", async () => {
	const { filterDeadSignals } = await import("../watchdog/watchdog.ts");
	const mk = (kind: "turn-hung" | "err-burst") => [{
		kind,
		originSessionId: "o",
		tabSessionId: "",
		tabLabel: "ghost",
		tabProject: "p",
		detail: "x",
		at: NOW,
	}];
	// 信号行身份（tabSessionId）：mk() 置空 → unknown 保守保留；带 sid 无窗无活动 → 过滤
	const withSid = [{ ...mk("turn-hung")[0], tabSessionId: "sid-gone" }];
	const fx = livenessFixture();
	fx.dead("sid-gone");
	const opts = { stateRoot: fx.stateRoot, procRoot: fx.procRoot };
	assert.deepEqual(filterDeadSignals(withSid, new Map(), new Set(), undefined, opts), [], "dead session signal filtered");
	// 无 sessionId 行（考古）：unknown 保守保留
	assert.equal(filterDeadSignals(mk("turn-hung"), new Map(), new Set(), undefined, opts).length, 1);
	// 非 turn-hung 信号不受判定影响
	const other = [{ ...mk("turn-hung")[0], kind: "err-burst" as const, tabSessionId: "sid-gone" }];
	assert.equal(filterDeadSignals(other, new Map(), new Set(), undefined, opts).length, 1);
});

test("prune-legacy ⑤：dry-run 不写盘只报数；confirm 才写盘；⑥ 幂等二次跑零变化", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-prune-"));
	const boardDir = join(root, "board");
	mkdirSync(boardDir, { recursive: true });
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = boardDir;
	try {
		const ledgerPath = join(boardDir, "s-origin.json");
		const ledger = {
			v: 1,
			updatedAt: NOW,
			tabs: {
				ghost: rec({ label: "ghost", sessionId: "sid-ghost" }), // 无映射、无活动 → 将标记
				live: rec({ label: "live", sessionId: "sid-live" }), // 会话近期有活动 → 跳过
				done: rec({ label: "done", status: "reported", outcome: "ok" }), // 非 running：不动
			},
		};
		writeFileSync(ledgerPath, JSON.stringify(ledger, null, "\t"));
		// Same root: snapshots + declarations colocated. sid-live is declared on
		// THIS process's pid (the production wiring reads the real /proc table,
		// no procRoot injection), sid-ghost on a pid that never lived.
		const writeSnap = (sid: string, pid: number) => {
			writeFileSync(join(root, "ctl", `${sid}.status.json`), JSON.stringify({ v: 1, sessionId: sid, pid, startedTicks: selfStartTicks() }));
			writeProcDeclare({ pid, startedAt: "t0", startedTicks: selfStartTicks()!, currentSession: sid }, root);
		};
		mkdirSync(join(root, "ctl"), { recursive: true });
		writeSnap("sid-live", process.pid);
		writeSnap("sid-ghost", 999999999);
		const opts = {
			boardDir,
			registryFile: join(root, "tabs.json"),
		};
		const { pruneLegacyLedgers } = await import("../board/reconcile.ts");
		// dry-run（默认）：只算不写
		const dry = await pruneLegacyLedgers(opts);
		assert.equal(dry.written, false);
		assert.deepEqual(dry.planned.map((r) => r.label), ["ghost"]);
		assert.equal(dry.planned[0].reason, DEAD_REASON_DEFAULT);
		assert.deepEqual(dry.skipped.map((r) => r.label), ["live"]);
		const afterDry = JSON.parse(readFileSync(ledgerPath, "utf8"));
		assert.equal(afterDry.tabs.ghost.status, "running", "dry-run 不写盘");
		// confirm：写盘
		const wet = await pruneLegacyLedgers({ ...opts, confirm: true });
		assert.equal(wet.written, true);
		const afterWet = JSON.parse(readFileSync(ledgerPath, "utf8"));
		assert.equal(afterWet.tabs.ghost.status, "dead-inferred");
		assert.equal(afterWet.tabs.live.status, "running");
		assert.equal(afterWet.tabs.done.status, "reported", "已回执相位不改写");
		// 幂等：二次跑（confirm）零变化
		const again = await pruneLegacyLedgers({ ...opts, confirm: true });
		assert.deepEqual(again.planned, []);
		assert.equal(again.written, false);
		const afterAgain = JSON.parse(readFileSync(ledgerPath, "utf8"));
		assert.deepEqual(afterAgain, afterWet);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(root, { recursive: true, force: true });
	}
});

test("tmux 失败 → reconcile 整轮跳过，台账一字不动", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-notmux-"));
	const boardDir = join(root, "board");
	mkdirSync(boardDir, { recursive: true });
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = boardDir;
	const savedPath = process.env.PATH;
	try {
		const ledgerPath = join(boardDir, "s-origin.json");
		writeFileSync(ledgerPath, JSON.stringify({ v: 1, updatedAt: NOW, tabs: { ghost: rec({ label: "ghost" }) } }, null, "\t"));
		process.env.PATH = root; // 空 PATH：execFile("tmux") ENOENT → 对账跳过
		const { reconcileLedgers } = await import("../board/reconcile.ts");
		const res = await reconcileLedgers({ boardDir, registryFile: join(root, "tabs.json") });
		assert.equal(res.skipped, "tmux list-windows failed");
		assert.deepEqual(res.marked, []);
		const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
		assert.equal(after.tabs.ghost.status, "running", "tmux 不可用：不动任何行");
	} finally {
		process.env.PATH = savedPath;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(root, { recursive: true, force: true });
	}
});
