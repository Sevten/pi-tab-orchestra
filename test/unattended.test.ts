/**
 * 无人值守（C 单，2026-11-30 用户拍板，规格 docs/TAB-IDENTITY-AND-CONCURRENCY.md §五）：
 * 显式声明替代前台门禁——idle 注入准入判据 =「unattended=on 且沉默 ≥ 阈且有变化」。
 * 断言映射：C1 off 沉默+有变化不注入；C2 on 沉默+有变化注入/无变化不注入；
 * C3 切 on 基线锚定带出积压；C4 看板头部 on 显 off 不显；C5 重启回 off；
 * C6 foreground 零残留由 grep 证据另证。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	UNATTENDED_ENV_VAR,
	initUnattendedFromEnv,
	isUnattendedForProject,
	setUnattendedForProject,
	resetUnattendedForTest,
} from "../domain/unattended.ts";
import { renderBoard } from "../domain/board/board-render.ts";
import { makeLiveHarness, cleanupLive, liveCtx, sleepMs } from "./helpers/live-harness.ts";

/* ---- 纯函数：env 初值解析 ---- */

describe("unattended env 初值（持久化单 2026-12-03：env = 无文件时首次缺省）", () => {
	test("无文件时 env=1 → on（落盘 by=env-init）；缺失/其他值 → off；非 1 一律 off", () => {
		resetUnattendedForTest();
		initUnattendedFromEnv("/tmp/unat-env-init-proj", {});
		assert.equal(isUnattendedForProject("/tmp/unat-env-init-proj"), false, "缺省 off");
		resetUnattendedForTest();
		initUnattendedFromEnv("/tmp/unat-env-init-proj", { [UNATTENDED_ENV_VAR]: "1" });
		assert.equal(isUnattendedForProject("/tmp/unat-env-init-proj"), true, "env=1 → on（无文件）");
		resetUnattendedForTest();
		initUnattendedFromEnv("/tmp/unat-env-init-proj", { [UNATTENDED_ENV_VAR]: "0" });
		assert.equal(isUnattendedForProject("/tmp/unat-env-init-proj"), false, "非 1 一律 off");
		resetUnattendedForTest();
		initUnattendedFromEnv("/tmp/unat-env-init-proj", { [UNATTENDED_ENV_VAR]: "on" });
		assert.equal(isUnattendedForProject("/tmp/unat-env-init-proj"), false, "on 字面值不算（只认 1）");
	});
});

/* ---- tick 集成：准入判据 C1/C2/C3 ---- */

process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-unattended-root-"));

const evLine = (e: Record<string, unknown>): string =>
	JSON.stringify({ v: 1, at: new Date().toISOString(), project: "unat", ...e }) + "\n";

async function boot(unattended: boolean) {
	const h = makeLiveHarness();
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	const evDir = join(h.dir, "events", "unat");
	mkdirSync(evDir, { recursive: true });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e0", type: "spawn", tab: "web-1", sessionId: "s-web1", project: process.cwd() }));
	writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
		v: 1, updatedAt: new Date().toISOString(),
		tabs: { "web-1": { label: "web-1", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
	}));
	const mod = await import("../board/board.ts");
	(mod as { resetWakeGate(): void }).resetWakeGate();
	if (unattended) process.env[UNATTENDED_ENV_VAR] = "1"; else delete process.env[UNATTENDED_ENV_VAR];
	setUnattendedForProject(unattended, process.cwd(), "test", h.dir); // session_start re-inits from disk (same value)
	(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
	await h.handlers.get("session_start")!({}, liveCtx(h, []));
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	resetWakeBudget();
	return h;
}

function appendDeliver(h: ReturnType<typeof makeLiveHarness>, deliveryId: string): void {
	const evDir = join(h.dir, "events", "unat");
	appendFileSync(join(evDir, "events.jsonl"), evLine({ id: `ev-${deliveryId}`, type: "deliver", tab: "web-1", sessionId: "s-web1", deliveryId, kind: "结论", summary: `summary-${deliveryId}` }));
}

async function waitUntil(cond: () => boolean, timeoutMs = 6000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		await sleepMs(50);
	}
	throw new Error("waitUntil 超时");
}

describe("unattended tick 准入", () => {
	test("C1 off：沉默满且有变化 → 不注入", async () => {
		const h = await boot(false);
		try {
			await sleepMs(500); // 等锚定 tick 流过
			const before = h.sent.length;
			appendDeliver(h, "d1");
			await sleepMs(700); // ≥2 个 tick 全在 off
			assert.equal(h.sent.length, before, "off：有变化零注入");
		} finally {
			delete process.env[UNATTENDED_ENV_VAR];
			setUnattendedForProject(false, process.cwd(), "test", h.dir);
			resetUnattendedForTest(h.dir);
			cleanupLive(h);
		}
	});

	test("C2 on：沉默满且有变化 → 注入；无变化 → 不注入", async () => {
		const h = await boot(true);
		try {
			await sleepMs(500);
			const before = h.sent.length;
			await sleepMs(400); // 无变化再等几个 tick
			assert.equal(h.sent.length, before, "on 无变化零注入");
			appendDeliver(h, "d2");
			await waitUntil(() => h.sent.length >= before + 1);
			assert.equal((h.sent[h.sent.length - 1] as unknown as { content: string }).content.includes("[tab 看板]"), true, "注入内容是看板");
		} finally {
			delete process.env[UNATTENDED_ENV_VAR];
			setUnattendedForProject(false, process.cwd(), "test", h.dir);
			resetUnattendedForTest(h.dir);
			cleanupLive(h);
		}
	});

	test("C3 切 on 瞬间：基线锚定带出积压变化（变化不丢）", async () => {
		const h = await boot(false);
		try {
			await sleepMs(500); // off 期间锚定基线
			appendDeliver(h, "d3"); // off 期间积压变化
			await sleepMs(500);
			assert.equal(h.sent.length, 0, "off 期间积压不注入");
			// 切 on（生产 = /unattended on；此处直设模块态；root 注入本 harness 盘，
			// 不写真实状态根——per-project 单后 setUnattendedForProject 落盘本项目条目）
			process.env[UNATTENDED_ENV_VAR] = "1";
			setUnattendedForProject(true, process.cwd(), "user:/unattended", h.dir);
			await waitUntil(() => h.sent.length >= 1);
			assert.equal((h.sent[h.sent.length - 1] as unknown as { content: string }).content.includes("[tab 看板]"), true, "on 后下一合格 tick 带出积压");
		} finally {
			delete process.env[UNATTENDED_ENV_VAR];
			setUnattendedForProject(false, process.cwd(), "test", h.dir);
			resetUnattendedForTest(h.dir);
			cleanupLive(h);
		}
	});
});

/* ---- C4：看板头部标记 ---- */

describe("unattended 头部标记", () => {
	const row = { label: "a-1", project: "a", status: "running" as const, lastAt: new Date().toISOString() };
	test("C4 on 时头部含「无人值守」、off 时不含", () => {
		const on = renderBoard([row], { nowMs: Date.parse("2026-11-30T00:00:00Z"), unattended: true });
		assert.match(on.split("\n")[0]!, /· 无人值守$/, "on：头部计数行带标记");
		const off = renderBoard([row], { nowMs: Date.parse("2026-11-30T00:00:00Z") });
		assert.ok(!off.includes("无人值守"), "off：头部不显（省字符）");
	});
});

/* ---- C5：重启（新会话）回 off / env 初值 ---- */

describe("unattended 生命周期（持久化单改版：盘为真值源）", () => {
	test("C5 重启回盘上值：文件 on 时 init 不静默回 off；无文件无 env → off fail-safe", () => {
		const root = mkdtempSync(join(tmpdir(), "pps-unat-c5-"));
		const P = "/tmp/unat-c5-proj";
		setUnattendedForProject(true, P, "user:/unattended", root);
		assert.equal(isUnattendedForProject(P), true, "运行时可 on");
		delete process.env[UNATTENDED_ENV_VAR];
		initUnattendedFromEnv(P, {}, root);
		assert.equal(isUnattendedForProject(P), true, "重启（session_start init）读盘仍 on——静默重置已消灭");
		resetUnattendedForTest(root); // 删盘
		initUnattendedFromEnv(P, {}, root);
		assert.equal(isUnattendedForProject(P), false, "无文件无 env → off（fail-safe）");
	});
});

void readFileSync; // 防呆：保持 import 面最小
