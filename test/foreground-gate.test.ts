// 前台门禁专项测试（2026-11-19 用户实证单）：ticker idle 注入线只在
// 「前台激活窗 + attach 会话」时触发。真值表 + tick 集成两夹层。
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FOREGROUND_GATE_ENV_VAR,
	parseForegroundProbe,
	foregroundGateDecision,
	type ForegroundProbe,
} from "../domain/foreground.ts";
import { makeLiveHarness, cleanupLive, liveCtx, sleepMs } from "./helpers/live-harness.ts";

/* ---- 纯函数真值表 ---- */

const probe = (o: Partial<ForegroundProbe>): ForegroundProbe => ({
	insideTmux: true,
	found: true,
	windowActive: true,
	sessionAttached: true,
	...o,
});

test("foregroundGateDecision 真值表：前台+attach 放行；后台/detach/非tmux/探测失败/逃生口否决", () => {
	const envOff = { [FOREGROUND_GATE_ENV_VAR]: "off" };
	assert.equal(foregroundGateDecision(probe({}), envOff).allow, true, "逃生口：env off 无条件放行");
	assert.equal(foregroundGateDecision(probe({ insideTmux: false })).allow, false, "非 tmux 托管（无窗可看）→ 不注入");
	assert.equal(foregroundGateDecision(probe({ insideTmux: false })).reason, "no-tmux");
	assert.equal(foregroundGateDecision(probe({ found: false })).allow, false, "探测失败（窗没了/命令失败）→ 保守不注入");
	assert.equal(foregroundGateDecision(probe({ found: false })).reason, "probe-failed");
	assert.equal(foregroundGateDecision(probe({ sessionAttached: false })).allow, false, "detach → 不注入");
	assert.equal(foregroundGateDecision(probe({ sessionAttached: false })).reason, "detached");
	assert.equal(foregroundGateDecision(probe({ windowActive: false })).allow, false, "后台窗 → 不注入");
	assert.equal(foregroundGateDecision(probe({ windowActive: false })).reason, "background");
	const d = foregroundGateDecision(probe({}));
	assert.equal(d.allow, true, "前台 + attach → 注入");
	assert.equal(d.reason, "foreground");
});

test("parseForegroundProbe：按 pane_id 定位本窗；无匹配行=探测失败；多客户端 attach 数判 attach", () => {
	const out = [
		"%0\t1\t3", // 别的窗：active=1, attached=3
		"%2\t0\t0", // 本窗（后台 + detach）
	].join("\n");
	const p = parseForegroundProbe(out, "%2");
	assert.deepEqual(p, { insideTmux: true, found: true, windowActive: false, sessionAttached: false });
	const p2 = parseForegroundProbe(out, "%0");
	assert.deepEqual(p2, { insideTmux: true, found: true, windowActive: true, sessionAttached: true });
	assert.equal(parseForegroundProbe(out, "%9").found, false, "找不到本窗 → probe-failed 口径");
	assert.equal(parseForegroundProbe(out, undefined).found, false, "无 TMUX_PANE → 探测失败");
	assert.equal(parseForegroundProbe("%2\t1", "%2").sessionAttached, false, "attached 列缺失 → 按 0 判");
});

test("parseForegroundProbe：attached≥1 即算 attach（数值列非布尔）", () => {
	assert.equal(parseForegroundProbe("%2\t1\t2", "%2").sessionAttached, true);
	assert.equal(parseForegroundProbe("%2\t1\t0", "%2").sessionAttached, false);
});

/* ---- tick 集成：真值表驱动 ticker idle 注入线 ---- */

// 本文件全部用例的模块级状态根隔离（同 board.test.ts 口径）
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-fg-gate-root-"));

const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "fg-gate", ...e });

async function bootHarness(mod: Record<string, unknown>, stub?: ForegroundProbe, waitForAnchor = true) {
	const h = makeLiveHarness();
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001"; // 空闲阈 60ms：首个合格 tick 即判
	process.env.PI_PPS_BOARD_TICK_MS = "250"; // tick 周期 250ms（默认 30s 不适配测试节奏）
	(mod as { setForegroundProbeStub(f: (() => ForegroundProbe) | undefined): void }).setForegroundProbeStub(
		stub === undefined ? undefined : () => stub,
	);
	(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
	const ctx = liveCtx(h, []);
	writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
		v: 1, updatedAt: new Date().toISOString(),
		tabs: { "web-1": { label: "web-1", project: "b", status: "reported", lastAt: new Date().toISOString() } },
	}));
	const evDir = join(h.dir, "events", "fg-gate");
	mkdirSync(evDir, { recursive: true });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "web-1", sessionId: "s-web1", originSessionId: "sess-live-1" }) + "\n");
	await h.handlers.get("session_start")!({}, ctx);
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	resetWakeBudget();
	if (waitForAnchor) {
		// 确定性等待首个合格 tick 真正锚定基线（250ms tick 相位有抖动）。注：anchored 留痕
		// 有进程级节流，跨用例的后续 boot 不再重复留痕——只对首个 boot 等待。
		await waitAnchored(h);
		assert.equal(h.sent.length, 0, "锚定基线：不假唤醒");
	} else {
		await sleepMs(300); // 让至少一个 tick 流过（后续 boot 复用进程级判变状态，不重锚定）
	}
	appendDeliver(h, "d1");
	return { h };
}

function appendDeliver(h: ReturnType<typeof makeLiveHarness>, deliveryId: string): void {
	const evDir = join(h.dir, "events", "fg-gate");
	// 结论 kind：PM 域行键剥离提问维度（2026-11-26 拍板⑤），结论投递才翻转指纹。
	appendFileSync(join(evDir, "events.jsonl"), evLine({ id: `ev-${deliveryId}`, type: "deliver", tab: "web-1", sessionId: "s-web1", deliveryId, kind: "结论", summary: `summary-${deliveryId}` }) + "\n");
}


/** 轮询等待 pushBoard 首 tick 锚定（wake-gate anchored 留痕出现在 events 下任一 slug）。 */
async function waitAnchored(h: ReturnType<typeof makeLiveHarness>, timeoutMs = 3000): Promise<void> {
	const { readdirSync, readFileSync } = await import("node:fs");
	const root = join(h.dir, "events");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			for (const slug of readdirSync(root)) {
				try {
					const t = readFileSync(join(root, slug, "events.jsonl"), "utf8");
					if (t.includes('"reason":"anchored"')) return;
				} catch { /* slug 无日志：继续 */ }
			}
		} catch { /* events 根未建：继续 */ }
		await sleepMs(50);
	}
	{ const f = await import("node:fs"); const walk = (d: string, pre: string): void => { try { for (const e of f.readdirSync(d, { withFileTypes: true })) { console.log("DBGW", pre + e.name, e.isDirectory() ? "/" : ((): string => { try { return f.readFileSync(join(d, e.name), "utf8").slice(0, 400); } catch { return "?"; } })()); if (e.isDirectory()) walk(join(d, e.name), pre + e.name + "/"); } } catch (err) { console.log("DBGW err", String(err)); } }; console.log("DBGW root", root); walk(root, ""); }
	throw new Error("waitAnchored 超时：首个合格 tick 未锚定基线");
}

test("前台门禁·后台窗：有变化也不定时注入（零 token）；回前台后下一 tick 照常带出（变化不丢）", async () => {
	const mod = await import("../board/board.ts");
	const setStub = (p: ForegroundProbe): void =>
		(mod as { setForegroundProbeStub(f: () => ForegroundProbe): void }).setForegroundProbeStub(() => p);
	// 先前台锚定基线（首 tick anchor 语义），再切后台注入变化
	const { h } = await bootHarness(mod as never, probe({}));
	try {
		setStub(probe({ windowActive: false }));
		appendDeliver(h, "d1");
		await sleepMs(300);
		assert.equal(h.sent.length, 0, "后台窗：有变化零注入");
		// 回前台：基线未推进 → 同一变化下一 tick 带出
		setStub(probe({}));
		await sleepMs(300);
				assert.equal(h.sent.length, 1, "回前台后变化照常带出（变化不丢）");
		assert.equal((h.sent[0] as unknown as { customType: string }).customType, "user-message", "仍走 sendUserMessage 起回合");
	} finally {
		(mod as { setForegroundProbeStub(f: (() => ForegroundProbe) | undefined): void }).setForegroundProbeStub(undefined);
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

for (const [name, p, reason] of [
	["detach", probe({ sessionAttached: false }), "detached"],
	["非 tmux", probe({ insideTmux: false, found: false }), "no-tmux"],
	["探测失败", probe({ found: false }), "probe-failed"],
] as const) {
	test(`前台门禁·${name}：不定时注入`, async () => {
		const mod = await import("../board/board.ts");
		const { h } = await bootHarness(mod as never, p, false);
		try {
			await sleepMs(300);
			assert.equal(h.sent.length, 0, `${name}：有变化零注入`);
		} finally {
			(mod as { setForegroundProbeStub(f: (() => ForegroundProbe) | undefined): void }).setForegroundProbeStub(undefined);
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
		assert.ok(reason, "reason 口径已由真值表用例覆盖");
	});
}

test("前台门禁·逃生口 env off：后台窗也照常注入（向后兼容老部署）", async () => {
	const mod = await import("../board/board.ts");
	process.env[FOREGROUND_GATE_ENV_VAR] = "off";
	const { h } = await bootHarness(mod as never, probe({ windowActive: false, insideTmux: false, found: false }), false);
	try {
		await sleepMs(300);
		assert.equal(h.sent.length, 1, "env off：门禁退役，行为同旧版");
	} finally {
		delete process.env[FOREGROUND_GATE_ENV_VAR];
		(mod as { setForegroundProbeStub(f: (() => ForegroundProbe) | undefined): void }).setForegroundProbeStub(undefined);
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

/* cleanupLive 引用兜底（live-harness 未导出时的占位防呆） */
if (typeof cleanupLive !== "function") {
	rmSync(join(tmpdir(), "pps-fg-gate-root-"), { recursive: true, force: true });
}
