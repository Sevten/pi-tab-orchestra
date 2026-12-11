/**
 * wake-gate-log-fix 单断言（2026-11-29 用户拍板「派」）：
 * ① 放行侧落痕：真变化 push 落一条带段级 diff 的 wake-gate（reason=pushed，note 含 +seg 原文）；
 *   anchoring tick consumes the baseline (no delivery); the first real change logs pushed with a diff;
 * ② 拦截侧降噪：同刻连续 N 次渲染（无变化）后台拦截零 wake-gate 事件；
 * ③ off 时真有变化留拦截记录且带 diff（unattended-gate:off）；
 * ④ diff 段与判定段同源（diffChangeSegments 对判定用同一份段集）。
 *
 * 测试隔离纪律（C 单改写，前台门禁已退役）：事件流先落盘再 session_start（锚定基线
 * 含既存行）；idle 准入经 setUnattended 切换（on=放行，off=拦截）；每用例自建临时状态根 + harness。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdirSync, readFileSync, readdirSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setUnattendedForProject } from "../domain/unattended.ts";
import { boardChangeSegments, diffChangeSegments, changeKeyHash } from "../domain/board/board-render.ts";
import { makeLiveHarness, cleanupLive, liveCtx, sleepMs } from "./helpers/live-harness.ts";

/** 读某状态根下全部 wake-gate 事件行（含 reason/note/source）。 */
function readWakeGateEvents(root: string): { reason: string; note?: string; source?: string }[] {
	const out: { reason: string; note?: string; source?: string }[] = [];
	const evRoot = join(root, "events");
	let slugs: string[] = [];
	try {
		slugs = readdirSync(evRoot);
	} catch {
		return out;
	}
	for (const slug of slugs) {
		try {
			const t = readFileSync(join(evRoot, slug, "events.jsonl"), "utf8");
			for (const line of t.split("\n")) {
				if (!line.trim()) continue;
				try {
					const e = JSON.parse(line);
					if (e.type === "wake-gate") out.push({ reason: e.reason, note: e.note, source: e.source });
				} catch { /* 跳过坏行 */ }
			}
		} catch { /* slug 无日志 */ }
	}
	return out;
}

const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "wglf", ...e }) + "\n";

async function waitUntil(cond: () => boolean, timeoutMs = 8000, step = 40): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		await sleepMs(step);
	}
	throw new Error("waitUntil 超时");
}

/** 等锚定（首个合格 tick 留 anchored/no-change 痕）。 */
async function waitAnchored(h: ReturnType<typeof makeLiveHarness>): Promise<void> {
	await waitUntil(() => readWakeGateEvents(h.dir).some((e) => e.reason === "anchored" || e.reason === "no-change"));
}

interface Boot {
	h: ReturnType<typeof makeLiveHarness>;
	setUnattended(v: boolean): void;
}

/**
 * 场景装配（wake-gate-log-fix 自有 boot）：工人 spawn 事件**先落盘**
 * 再 session_start（首 tick 锚定基线含该行）；appendDeliver 落基线外真变化。
 */
async function boot(unattended: boolean): Promise<Boot> {
	const h = makeLiveHarness();
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	const evDir = join(h.dir, "events", "wglf");
	mkdirSync(evDir, { recursive: true });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e0", type: "spawn", tab: "web-1", sessionId: "s-web1", project: process.cwd() }));
	writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
		v: 1, updatedAt: new Date().toISOString(),
		tabs: { "web-1": { label: "web-1", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
	}));
	const mod = await import("../board/board.ts");
	(mod as { resetWakeGate(): void }).resetWakeGate(); // 进程级判变基线复位：同文件用例间互不泄漏
	if (unattended) process.env.PI_PPS_UNATTENDED = "1"; else delete process.env.PI_PPS_UNATTENDED; // session_start 会从 env 重校准
	setUnattendedForProject(unattended, process.cwd(), "test", h.dir);
	(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
	await h.handlers.get("session_start")!({}, liveCtx(h, []));
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	resetWakeBudget();
	return {
		h,
		setUnattended: (v: boolean) => setUnattendedForProject(v, process.cwd(), "test", h.dir),
	};
}

function teardown(b: Boot): void {
	delete process.env.PI_PPS_UNATTENDED;
	setUnattendedForProject(false, process.cwd(), "test", b.h.dir);
	delete process.env.PI_PPS_IDLE_PUSH_MIN;
	cleanupLive(b.h);
}

function appendDeliver(h: Boot["h"], deliveryId: string): void {
	const evDir = join(h.dir, "events", "wglf");
	appendFileSync(join(evDir, "events.jsonl"), evLine({ id: `ev-${deliveryId}`, type: "deliver", tab: "web-1", sessionId: "s-web1", deliveryId, kind: "结论", summary: `summary-${deliveryId}` }));
}

describe("wake-gate-log-fix：放行侧落痕 + 拦截侧降噪", () => {
	test("① 真变化 push 落一条带段级 diff 的 wake-gate（reason=pushed，note 含 +seg 原文）", async () => {
		const b = await boot(true);
		try {
			await waitAnchored(b.h);
			await sleepMs(300);
			appendDeliver(b.h, "d1");
			await waitUntil(() => b.h.sent.length >= 1);
			await sleepMs(300); // 等第二个变化 tick（首投为 anchor 形态，第二个变化才有 diff 基线）
			appendDeliver(b.h, "d2");
			await waitUntil(() => readWakeGateEvents(b.h.dir).some((e) => e.reason === "pushed"));
			const withDiff = readWakeGateEvents(b.h.dir).find((e) => e.reason === "pushed");
			assert.ok(withDiff, "放行侧 pushed 留痕存在");
			assert.match(withDiff!.note!, /\+row:|\+pending:|\+live:/, "diff 是 +seg/-seg 形态");
		} finally {
			teardown(b);
		}
	});

	test("①b first real change after anchoring logs pushed with diff (inject-judge leg 2: anchoring tick consumes the baseline, baseline always present at push)", async () => {
		const b = await boot(true);
		try {
			// inject-judge leg 2 (design §3.2/§3.3): the only baseline advance point is
			// send-success; the anchoring tick also consumes the baseline (a WHEN gate, no
			// delivery) - so the "baseline missing at send" shape structurally cannot occur
			// on the idle line, and the pushed:anchor diagnostic label has no remaining use.
			// The first real change logs pushed with the segment-level diff.
			await waitAnchored(b.h);
			assert.equal(b.h.sent.length, 0, "anchoring tick only lays the baseline, no delivery");
			await sleepMs(200);
			appendDeliver(b.h, "d0");
			await waitUntil(() => b.h.sent.length >= 1);
			const pushed = readWakeGateEvents(b.h.dir).filter((e) => e.reason === "pushed");
			assert.ok(pushed.length >= 1, "first real change logs a pushed trace");
			assert.match(pushed[0]!.note!, /\+row:|\+pending:|\+live:/, "note is the verbatim segment diff");
			assert.equal(readWakeGateEvents(b.h.dir).filter((e) => e.reason === "pushed:anchor").length, 0, "no pushed:anchor after the anchoring tick");
		} finally {
			teardown(b);
		}
	});

	test("② off 无变化连续 tick：零 unattended-gate 拦截记录（降噪）", async () => {
		const b = await boot(true);
		try {
			await waitAnchored(b.h);
			await sleepMs(300);
			b.setUnattended(false); // 切 off
			const before = readWakeGateEvents(b.h.dir).filter((e) => e.reason.startsWith("unattended-gate")).length;
			await sleepMs(800); // ≥3 个 tick 全在后台、无任何变化
			const after = readWakeGateEvents(b.h.dir).filter((e) => e.reason.startsWith("unattended-gate")).length;
			assert.equal(after, before, "无变化的后台 tick 零拦截日志");
			assert.equal(b.h.sent.length, 0, "后台窗零注入");
		} finally {
			teardown(b);
		}
	});

	test("③ 后台窗真有变化：留拦截记录且带段级 diff", async () => {
		const b = await boot(true);
		try {
			await waitAnchored(b.h);
			await sleepMs(300);
			// Foreground delivers once first (establishes the segment baseline - the gate-side diff takes the same baseline as the verdict)
			appendDeliver(b.h, "d1");
			await waitUntil(() => b.h.sent.length >= 1);
			// 切后台，再落基线外真变化
			b.setUnattended(false);
			appendDeliver(b.h, "d2"); // 真变化发生在后台
			await waitUntil(() =>
				readWakeGateEvents(b.h.dir).some((e) => e.reason.startsWith("unattended-gate") && (e.note ?? "").includes("+")),
			);
			const ev = readWakeGateEvents(b.h.dir).find((e) => e.reason.startsWith("unattended-gate") && (e.note ?? "").includes("+"));
			assert.ok(ev, "拦截记录存在且带 diff");
			assert.match(ev!.note!, /\+row:|\+pending:|\+live:/, "拦截记录带段级 diff 原文");
			assert.equal(b.h.sent.length, 1, "后台窗不新增注入（变化只落拦截记录）");
		} finally {
			teardown(b);
		}
	});

	test("④ diff 段与判定段同源：diffChangeSegments(boardChangeSegments) 即事件 note 的取数口径", () => {
		const mk = (counts?: { inCount: number; inQuestions: number; outCount: number; unread: number }) =>
			({ label: "a", status: "running" as const, lastAt: "t", project: "b", ...(counts ? { counts } : {}) });
		const s1 = boardChangeSegments([mk()]);
		const s2 = boardChangeSegments([mk({ inCount: 1, inQuestions: 0, outCount: 0, unread: 1 })]);
		assert.notEqual(changeKeyHash(s1), changeKeyHash(s2), "待处置变化翻转判定键");
		const diff = diffChangeSegments(s1, s2);
		assert.ok(diff.includes("+pending:1"), "diff 含 +pending 段原文");
		assert.ok(diff.some((d) => d.startsWith("+row:") && d.includes("待处置 1")), "diff 含行段原文");
		assert.ok(diff.every((d) => d.startsWith("+") || d.startsWith("-")), "diff 段形态 +seg/-seg");
	});
});
