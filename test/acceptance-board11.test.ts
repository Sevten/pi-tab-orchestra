/**
 * acceptance-board11 — BOARD-EVENTS-UNIFY §11 七条验收标准的可执行验收
 * （§12 P4）。本文件每条 test 对应 §11 一条标准（§11-5 一致性涉及真实 tmux
 * 活窗对照，以验收报告现场核对 + reconcile.test.ts / watchdog.test.ts 覆盖
 * 为证，不在单测内断言）。
 *
 * 隔离纪律：一律 mkdtemp + env 覆写，禁写生产状态目录（test-guard 护栏兜底）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { foldProjection, readProjection, stateOf, stateCounts } from "../domain/projection.ts";
import { readEvents, appendEvent } from "../core/events.ts";
import { deadRowsInLedger, applyDeadRows, isSessionAlive } from "../domain/reconcile-core.ts";
import { reconcileLedgers } from "../board/reconcile.ts";
import { filterDeadSignals } from "../watchdog/watchdog.ts";
import type { WatchSignal } from "../domain/watchdog-core.ts";
import type { TabRecord } from "../domain/board/board-render.ts";
import type { TabEvent } from "../domain/projection.ts";

const CODE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AT = "2026-11-13T08:00:00.000Z";
let seq = 0;
const ev = (over: Partial<TabEvent>): TabEvent =>
	({ v: 1, id: `ev-${++seq}`, at: AT, ...over } as TabEvent);

/** 造一个隔离 stateRoot 并注册清理。 */
function isoRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "pps-acc11-"));
	return root;
}

/** 写一个 slug 事件日志（直接落盘，走 appendEvent 同款行格式）。 */
function seedEvents(root: string, slug: string, events: TabEvent[]): void {
	const dir = join(root, "events", slug);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function projectionFingerprint(root: string): string {
	const p = readProjection(root);
	if (p.degraded) throw new Error("degraded");
	const tabs = [...p.tabs.values()].map((t) => ({
		tab: t.tab, phase: t.phase, sessionId: t.sessionId,
		deliverCount: t.deliverCount, ackCount: t.ackCount,
		unacked: [...t.unacked.keys()], voided: [...t.voidedIds].sort(),
		goal: t.goal,
	})).sort((a, b) => a.tab.localeCompare(b.tab));
	return JSON.stringify({ degraded: p.degraded, tabs, debts: p.debts });
}

/* ------------------------------------------------------------------ */
/* §11-1 可重建：删 snapshot 后投影逐项一致                                             */
/* ------------------------------------------------------------------ */

test("§11-1 可重建：删 snapshot.json 后 readProjection 输出与删除前逐项一致", () => {
	const root = isoRoot();
	seedEvents(root, "proj-a", [
		ev({ type: "spawn", tab: "alpha", sessionId: "s1", goal: "做 A" }),
		ev({ type: "deliver", tab: "alpha", deliveryId: "d1", kind: "结论", settledAt: AT }),
		ev({ type: "ack", tab: "alpha", deliveryId: "d1", disposition: "已交付" }),
	]);
	seedEvents(root, "proj-b", [
		ev({ type: "spawn", tab: "beta", sessionId: "s2" }),
		ev({ type: "deliver", tab: "beta", deliveryId: "d2", kind: "提问", settledAt: AT }),
	]);
	const before = projectionFingerprint(root);
	// 首次 read 已回写快照（readProjection 的 root = stateRoot/events，快照在 events/snapshot.json）
	const snapPath = join(root, "events", "snapshot.json");
	assert.equal(existsSync(snapPath), true, "首次读应回写快照");
	rmSync(snapPath);
	const after = projectionFingerprint(root);
	assert.equal(after, before, "删快照后投影指纹必须逐项一致");
	// 再删再建仍一致（幂等）
	rmSync(snapPath);
	assert.equal(projectionFingerprint(root), before);
});

/* ------------------------------------------------------------------ */
/* §11-2 渲染不读正文：blob 全删后渲染结果不变                                          */
/* ------------------------------------------------------------------ */

test("§11-2 渲染不读正文：删除 blobs/ 全部正文后，投影+五态渲染逐项一致", () => {
	const root = isoRoot();
	const events: TabEvent[] = [];
	const idOf = (i: number) => `blob-${String(i).padStart(3, "0")}`;
	for (let i = 0; i < 5; i++) {
		// 用 appendEvent 走真实 blob 外置路径
		const e = appendEvent(join(root, "events", "proj-a"), {
			type: "deliver", tab: "alpha", deliveryId: idOf(i), kind: "结论", settledAt: AT,
		}, { text: `正文内容 ${i} `.repeat(50) });
		events.push(e);
	}
	assert.equal(existsSync(join(root, "events", "proj-a", "blobs")), true, "正文应外置为 blob");
	// 事件行不携带正文
	for (const line of readFileSync(join(root, "events", "proj-a", "events.jsonl"), "utf8").trim().split("\n")) {
		assert.ok(!line.includes("正文内容"), "事件行不得内联正文");
		assert.ok(JSON.parse(line).bodyRef, "正文事件应带 bodyRef");
	}
	const before = projectionFingerprint(root);
	// 五态视图（模拟渲染取数）
	const beforeP = readProjection(root);
	if (beforeP.degraded) throw new Error("degraded");
	const statesBefore = [...beforeP.tabs.values()].map((t) => stateOf(t, { alive: true }));
	// 全删 blob → 再读再渲染
	rmSync(join(root, "events", "proj-a", "blobs"), { recursive: true });
	assert.equal(projectionFingerprint(root), before, "删正文后投影必须不变（渲染路径不读 blob）");
	const afterP = readProjection(root);
	if (afterP.degraded) throw new Error("degraded");
	const statesAfter = [...afterP.tabs.values()].map((t) => stateOf(t, { alive: true }));
	assert.deepEqual(statesAfter, statesBefore);
});

/* ------------------------------------------------------------------ */
/* §11-3 并发：20 进程 × 100 条，无丢行/坏行、可回放                                     */
/* ------------------------------------------------------------------ */

test("§11-3 并发：20 个跨进程写者各 append 100 条 → 2000 行无丢无坏、id 唯一、可回放", async () => {
	const root = isoRoot();
	const eventsDir = join(root, "events", "conc");
	const childTs = join(root, "child-append.mts");
	// 子进程脚本：同仓 events.ts 的 appendEvent（跨进程 lockfile 互斥）
	writeFileSync(childTs, `
		const { appendEvent } = await import(${JSON.stringify(join(CODE_DIR, "core", "events.ts"))});
		const root = process.argv[2], n = Number(process.argv[3]), w = process.argv[4];
		for (let i = 0; i < n; i++) {
			appendEvent(root, { type: "system", tab: "w" + w, msg: "tick " + i, at: "2026-11-13T08:00:00.000Z" });
		}
	`);
	const N_WRITERS = 20, N_PER = 100;
	mkdirSync(eventsDir, { recursive: true });
	await Promise.all(
		Array.from({ length: N_WRITERS }, (_, w) => new Promise<void>((res, rej) => {
			const c = spawn(process.execPath, [childTs, eventsDir, String(N_PER), String(w)], { stdio: ["ignore", "pipe", "pipe"] });
			let err = "";
			c.stderr.on("data", (d) => { err += d; });
			c.on("exit", (code) => (code === 0 ? res() : rej(new Error(`writer ${w} exit ${code}: ${err}`))));
		})),
	);
	const raw = readFileSync(join(eventsDir, "events.jsonl"), "utf8");
	const lines = raw.split("\n");
	assert.equal(lines[lines.length - 1], "", "文件必须以换行结尾（无残行）");
	const body = lines.slice(0, -1);
	assert.equal(body.length, N_WRITERS * N_PER, "行数 = 20×100，无丢行");
	const parsed: TabEvent[] = [];
	const ids = new Set<string>();
	for (const line of body) {
		const e = JSON.parse(line) as TabEvent; // 坏行直接抛（无坏行判据）
		assert.ok(!ids.has(e.id), "事件 id 必须全局唯一");
		ids.add(e.id);
		parsed.push(e);
	}
	// 顺序可回放：按 at 稳定排序后 fold 不炸、计数正确
	parsed.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	const folded = foldProjection(parsed);
	assert.equal(folded.degraded, false);
	assert.equal(folded.tabs.size, N_WRITERS, "每写者一个 tab");
	folded.tabs.forEach((_, k) => assert.ok(k.startsWith("w")));
	const perTab = new Map<string, number>();
	for (const e of parsed as { tab?: string }[]) perTab.set(e.tab as string, (perTab.get(e.tab as string) ?? 0) + 1);
	assert.equal(perTab.size, N_WRITERS, "每写者一个 tab");
	assert.ok([...perTab.values()].every((n) => n === N_PER), "单 tab 事件数完整（无丢）");
});

/* ------------------------------------------------------------------ */
/* §11-4 崩溃：写入中断尾丢弃、日志可解析、无重复投影                                    */
/* ------------------------------------------------------------------ */

test("§11-4 崩溃：kill -9 半行残尾 → readEvents 丢弃尾行可解析；续写自动截尾；投影无重复", () => {
	const root = isoRoot();
	const dir = join(root, "events", "crash");
	seedEvents(dir === join(root, "events", "crash") ? root : root, "crash", [
		ev({ type: "spawn", tab: "c1", sessionId: "s1" }),
		ev({ type: "system", tab: "c1", msg: "one" }),
	]);
	const file = join(dir, "events.jsonl");
	// 模拟 kill -9 于写入中：半行 JSON、无换行
	appendFileSync(file, '{"v":1,"id":"ev-torn","at":"2026-11-13T08:00:0');
	// 崩溃后读：残尾丢弃，前两条完好
	const events = readEvents(dir);
	assert.equal(events.length, 2, "残尾必须丢弃");
	assert.ok(events.every((e) => e.id !== "ev-torn"), "残行不进投影源");
	// 重启后续写：appendEvent 先 truncateIncompleteTail 再追加 → 日志干净
	const appended = appendEvent(dir, { type: "system", tab: "c1", msg: "two" });
	const events2 = readEvents(dir);
	assert.equal(events2.length, 3, "截尾后正常追加");
	assert.ok(readFileSync(file, "utf8").endsWith("\n"), "续写后文件以换行结尾");
	assert.ok(!readFileSync(file, "utf8").includes("ev-torn"), "残行已被截掉");
	// 投影无重复：id 唯一、tab 计数正确
	const folded = foldProjection(events2);
	assert.equal(folded.tabs.size, 1);
	const ids = events2.map((e) => e.id);
	assert.equal(new Set(ids).size, ids.length, "投影源事件无重复 id");
});

/* ------------------------------------------------------------------ */
/* §11-6 性能：1 万事件 重放 < 2s；快照命中读 < 200ms                                   */
/* ------------------------------------------------------------------ */

test("§11-6 性能：1 万条事件 重放 < 2s、快照命中读+五态 < 200ms", () => {
	const root = isoRoot();
	const N = 10_000;
	const events: TabEvent[] = [];
	for (let i = 0; i < N; i++) {
		const tab = `perf-${i % 20}`;
		events.push(
			i % 5 === 0
				? ev({ type: "spawn", tab, sessionId: `s-${tab}`, at: new Date(Date.parse(AT) + i).toISOString() })
				: ev({ type: "system", tab, msg: `e${i}`, at: new Date(Date.parse(AT) + i).toISOString() }),
		);
	}
	seedEvents(root, "perf", events);
	// 重放（无快照）计时
	const t0 = performance.now();
	const p1 = readProjection(root);
	const replayMs = performance.now() - t0;
	assert.equal(p1.degraded, false);
	assert.ok(p1.tabs.size > 0);
	assert.ok(replayMs < 2000, `重放 ${replayMs.toFixed(0)}ms 应 < 2000ms`);
	// 快照命中读 + 五态判定计时
	const t1 = performance.now();
	const p2 = readProjection(root);
	if (p2.degraded) throw new Error("degraded");
	const states = [...p2.tabs.values()].map((t) => stateOf(t, { alive: true }));
	const counts = stateCounts(states);
	const snapMs = performance.now() - t1;
	assert.equal(counts.running, p2.tabs.size);
	assert.ok(snapMs < 200, `快照命中读+渲染 ${snapMs.toFixed(0)}ms 应 < 200ms`);
});

/* ------------------------------------------------------------------ */
/* §11-7 对账：日志 running、tmux 无窗 → 不出在跑、不出告警                              */
/* ------------------------------------------------------------------ */

const rec = (over: Partial<TabRecord> & { label: string }): TabRecord =>
	({ project: "p", status: "running", lastAt: AT, ...over } as TabRecord);

test("§11-7 对账：台账 running + tmux 无窗 → 标 dead-inferred；不出在跑、不出告警", async () => {
	const root = isoRoot();
	const boardDir = join(root, "board");
	mkdirSync(boardDir, { recursive: true });
	const ledgerPath = join(boardDir, "sess-gone.json");
	writeFileSync(ledgerPath, JSON.stringify({
		v: 1, updatedAt: AT,
		tabs: { gone: rec({ label: "gone", sessionId: "sid-gone" }), alive: rec({ label: "alive", sessionId: "sid-alive" }) },
	}, null, "\t"));
	// registry：gone 的窗口 @9 已消亡；alive 的 @1 仍在
	const registryFile = join(root, "registry.json");
	writeFileSync(registryFile, JSON.stringify({ v: 1, tabs: [
		{ label: "gone", sessionId: "sid-gone", windowId: "@9" },
		{ label: "alive", sessionId: "sid-alive", windowId: "@1" },
	]}));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	// U1: aliveness is the pid check - declare sid-gone on a dead pid and
	// sid-alive on THIS process's pid (the wiring reads the real /proc table).
	mkdirSync(join(root, "ctl"), { recursive: true });
	const { selfStartTicks, writeProcDeclare } = await import("../domain/proc-liveness.ts");
	const declare = (sid: string, pid: number) => {
		writeFileSync(join(root, "ctl", `${sid}.status.json`), JSON.stringify({ v: 1, sessionId: sid, pid, startedTicks: selfStartTicks() }));
		writeProcDeclare({ pid, startedAt: "t0", startedTicks: selfStartTicks()!, currentSession: sid }, root);
	};
	declare("sid-gone", 999999999);
	declare("sid-alive", process.pid);
	const r = await reconcileLedgers({ boardDir, registryFile, aliveWindowIds: new Set(["@1"]) });
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	assert.deepEqual(r.marked, ["gone"], "无窗 running 行标记消亡，存活行不动");
	const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
	assert.equal(after.tabs.gone.status, "dead-inferred");
	assert.ok(after.tabs.gone.deadReason, "带消亡理由");
	assert.equal(after.tabs.alive.status, "running");
	// 不出在跑：相位标 dead-inferred（对账终态）→ 五态非在跑（isLiveRow 亦不渲染）
	const goneTab = foldProjection([{ ...ev({ type: "spawn", tab: "gone" }) }, { ...ev({ type: "reconcile", tab: "gone", inferredPhase: "dead-inferred", reason: "窗口消亡", at: AT }) }]).tabs.get("gone")!;
	assert.equal(goneTab.phase, "dead-inferred");
	assert.notEqual(stateOf(goneTab), "在跑");
	// 事件面：reconcile 事件已落事件日志（哪个 slug 由 emitEvent 决定，此处只验台账+内存口径）
	// 不出告警：turn-hung 信号被 filterDeadSignals 过滤（isSessionAlive=none，键 = sessionId）
	// U1: the alert-side liveness check is the pid primitive; judge over the
	// same fixture state root via the wiring's liveness opts.
	const signals: WatchSignal[] = [
		{ kind: "turn-hung", tabLabel: "gone", tabSessionId: "sid-gone", severity: "warn", message: "", at: "" },
		{ kind: "turn-hung", tabLabel: "alive", tabSessionId: "sid-alive", severity: "warn", message: "", at: "" },
	] as never;
	const filtered = filterDeadSignals(signals, new Map(), new Set(), undefined, { stateRoot: root });
	assert.deepEqual(filtered.map((s) => s.tabLabel), ["alive"], "消亡 tab 不出告警");
	assert.equal(applyDeadRows({ a: rec({ label: "a" }) }, ["a"], AT).a.status, "dead-inferred", "行保留只改相位");
});
