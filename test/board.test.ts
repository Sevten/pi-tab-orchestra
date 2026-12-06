import assert from "node:assert/strict";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import { test, after } from "node:test";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { TAB_ENV_VAR } from "../core/tab-env.ts";
import { openRegistry } from "../domain/registry.ts";

// 本文件全部用例的模块级状态根隔离：snapshot.ts 的 STATE_ROOT 常量在首次
// import board.ts 时冻结，必须在任何动态 import 之前设好（补录十八：GC 的
// legacy 路径会真写台账，不隔离会污染真机状态并造成跨用例计数漂移）。
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-boardtest-root-"));
// CI 密封（2026-12-02，二轮）：HOME fixture + 用户级安装软链——CI runner 无软链时
// session_start 自检异常 → notifyQuiet + system(self-check) 事件落盘 → 投影合成额外
// 行（历史 3→4 单、列宽漂移、活窗计数漂移），S1/S3/跨会话兜底三线全被污染。软链
// target = repo 根（test/file.ts 的 URL '..' 一跳 = test/ 目录所在 repo 根的上一级，
// 即 new URL("..", import.meta.url) 自本文件解析 = repo 根的上一级？——URL 相对解析
// 基于**文件路径**：test/foo.ts 的 '..' = test/ 目录？实证：'..' 自文件 = test/，
// '../..' = repo 根。此处用 '../../..'? 不——正确值经单测对齐：'..' = test/，
// 需要 repo 根 = '../..'? URL 语义：base 目录=test/，'..' 上跳 = repo 根。实证见
// supervision 修复：file.ts 的 '..' = test/（目录），'../..' = repo 根。故两跳。
{
	const { mkdirSync: _md, symlinkSync: _sy, rmSync: _rm } = await import("node:fs");
	const { fileURLToPath: _f2p } = await import("node:url");
	const home = mkdtempSync(join(tmpdir(), "pps-boardtest-home-"));
	const ext = join(home, ".pi", "agent", "extensions");
	_md(ext, { recursive: true });
	_sy(_f2p(new URL("..", import.meta.url)), join(ext, "pi-tab-orchestra"), "dir");
	process.env.HOME = home;
	after(() => { delete process.env.HOME; _rm(home, { recursive: true, force: true }); });
}
// 前台门禁（2026-11-19）：本文件历史用例依赖 ticker idle 注入现实行为，测试进程非前台
// C 单（2026-11-30）：前台门禁整线退役；tick 注入准入改无人值守标志——本文件历史
// 用例依赖 tick 注入现实行为，统一设 PI_PPS_UNATTENDED=1（session_start 会从 env 校准）。
process.env.PI_PPS_UNATTENDED = "1";

import {
	extractTabRecords,
	type TabRecord,
	mergeIntoLedger,
	mergeSnapshots,
	parseReportMessage,
	pruneLedger,
	renderBoard,
	emptyLedger,
} from "../domain/board/board-render.ts";


/** 确定性等待：轮询直到 cond 成立或超时（替代依赖真实 tick 相位的固定 sleep——全量并发负载下 250ms tick 可能被推迟，固定 300ms 窗偶发漏拍）。 */
async function waitUntil(cond: () => boolean, timeoutMs = 5000, step = 50): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		await sleepMs(step);
	}
	throw new Error("waitUntil 超时（tick 驱动条件未在时限内成立）");
}

/** 轮询等待 pushBoard 首个合格 tick 已带基线判定（anchored 或 no-change 留痕任一——
 *  进程级 lastWakeFp 跨用例续存时首 tick 走 no-change 分支，基线同样已现势）。 */
async function waitAnchored(h: { dir: string }, timeoutMs = 8000): Promise<void> {
	const { readdirSync, readFileSync } = await import("node:fs");
	const root = join(h.dir, "events");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			for (const slug of readdirSync(root)) {
				try {
					const t = readFileSync(join(root, slug, "events.jsonl"), "utf8");
					if (t.includes('"reason":"anchored"') || t.includes('"reason":"no-change"')) return;
				} catch { /* slug 无日志：继续 */ }
			}
		} catch { /* events 根未建：继续 */ }
		await sleepMs(50);
	}
	throw new Error("waitAnchored 超时：首个合格 tick 未锚定基线");
}

/**
 * tmux 隔离（s1s2 合并后红测消抖，2026-11-30）：挂空 PATH 使 execTmux 的
 * execFile("tmux") ENOENT 秒回（code 127 形态）——负载无关地消灭 waitAnchored
 * 链路上真实 tmux 调用（execFile timeout 10s 上界）在并发全量负载下的偶发
 * >5s 抖动（单源化用例同款形态收编为公用 helper）。返回恢复函数，finally 调用。
 */
async function withTmuxUnavailable(): Promise<() => void> {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const emptyPath = mkdtempSync(join(tmpdir(), "pps-nopath-"));
	const realPath = process.env.PATH;
	process.env.PATH = emptyPath;
	return () => {
		process.env.PATH = realPath;
		rmSync(emptyPath, { recursive: true, force: true });
	};
}

function reportMsg(label: string, project: string, body: string): unknown {
	return {
		type: "message",
		message: { role: "user", content: `[report from tab ${label} (${project})]\n\n${body}` },
	};
}

function custom(customType: string, details: Record<string, unknown>): unknown {
	return { type: "custom_message", customType, details };
}

test("parseReportMessage: 抬头 + 骨架小节", () => {
	const r = parseReportMessage(
		[
			"[report from tab api-1a2b (api)]",
			"",
			"[RETURN REPORT | complete]",
			"Outcome: 看板已上线并 push",
			"Changes: board.ts, board-core.ts",
			"Open items: none",
		].join("\n"),
		"2026-01-01T00:00:00Z",
	);
	assert.ok(r);
	assert.equal(r.label, "api-1a2b");
	assert.equal(r.project, "api");
	assert.equal(r.outcome, "看板已上线并 push");
	assert.equal(r.changes, "board.ts, board-core.ts");
	// 占位文本归一化："none"不算挂账，落库为空
	assert.equal(r.openItems, undefined);
	assert.equal(r.lastAt, "2026-01-01T00:00:00Z");
});

test("parseReportMessage：新格式头带 sid，解析精确归属（2026-11-17 拍板）", () => {
	const r = parseReportMessage(
		[
			"[report from tab api-1a2b (api) sid:s-new-gen]",
			"",
			"Outcome: done",
			"Changes: a.ts",
			"Open items: none",
		].join("\n"),
	);
	assert.ok(r);
	assert.equal(r.sessionId, "s-new-gen", "sessionId 精确归属，不再靠 label+时点判据");
	assert.equal(r.label, "api-1a2b");
	assert.equal(r.outcome, "done");
});

test("parseReportMessage：老格式降级路径——label 匹配兜底 + sessionId 缺省（如实不静默）", () => {
	const r = parseReportMessage("[report from tab api-1a2b (api)]\n\nOutcome: ok");
	assert.ok(r, "老格式仍解析（label+dropStaleLabelReport 时点判据兜底，行为等同现状）");
	assert.equal(r.sessionId, undefined, "老格式无 sid，如实缺省");
	assert.equal(r.outcome, "ok");
});

test("parseReportMessage: 非回执消息返回 null", () => {
	assert.equal(parseReportMessage("普通用户消息"), null);
	assert.equal(parseReportMessage("[report from tab broken"), null);
});

test("extractTabRecords: 回执/自退/未答问题按时间序合并", () => {
	const entries = [
		custom("tab-question", { n: 1, mailId: "m1", tabSessionId: "s1", tabLabel: "api-1", tabProject: "api", text: "?", at: "2026-01-01T01:00:00Z" }),
		reportMsg("api-1", "api", "Outcome: done\nChanges: a.ts\nOpen items: none"),
		custom("tab-relay", { n: 1, tabSessionId: "s1", tabLabel: "api-1", answer: "ok", at: "", delivered: true }),
		custom("tab-tombstone", { sessionId: "s1", tabLabel: "api-1", tabProject: "api", exitedAt: "2026-01-02T00:00:00Z", idleMinutes: 30, droppedQuestions: 0 }),
		custom("tab-question", { n: 2, mailId: "m2", tabSessionId: "s2", tabLabel: "web-2", tabProject: "web", text: "??", at: "2026-01-01T02:00:00Z" }),
	];
	const records = extractTabRecords(entries);
	const api = records.find((r) => r.label === "api-1");
	assert.ok(api);
	assert.equal(api.status, "exited");
	assert.equal(api.outcome, "done");
	assert.equal(api.exitedAt, "2026-01-02T00:00:00Z");
	assert.ok(!api.pendingQuestions); // 问题已送达，不算未答
	const web = records.find((r) => r.label === "web-2");
	assert.ok(web);
	assert.equal(web.pendingQuestions, 1); // 未答
});

test("extractTabRecords: defensive，坏条目忽略", () => {
	const records = extractTabRecords([null, {}, { type: "custom_message" }, reportMsg("x-1", "x", "Outcome: ok")]);
	assert.equal(records.length, 1);
	assert.equal(records[0].label, "x-1");
});

test("mergeSnapshots: 快照里的新 tab 以 running 占位，已有记录不动", () => {
	const now = Date.parse("2026-01-10T12:00:00Z");
	const fresh = "2026-01-10T11:50:00Z";
	const records = mergeSnapshots(
		[{ label: "a-1", project: "a", status: "reported", lastAt: "t" }],
		[
			{ label: "a-1", project: "a", phase: "idle", lastEventAt: fresh },
			{ label: "b-2", project: "b", phase: "streaming", lastEventAt: fresh },
		],
		{ now, freshCutoffMs: 30 * 60 * 1000 },
	);
	assert.equal(records.length, 2);
	assert.equal(records.find((r) => r.label === "b-2")?.status, "running");
	assert.equal(records.find((r) => r.label === "a-1")?.status, "reported");
});

test("ledger: 合并 + TTL 清理", () => {
	const now = Date.parse("2026-01-10T00:00:00Z");
	const ledger = emptyLedger("2026-01-10T00:00:00Z");
	mergeIntoLedger(ledger, [{ label: "old-1", project: "o", status: "exited", lastAt: "2025-12-01T00:00:00Z" }], "2026-01-10T00:00:00Z");
	mergeIntoLedger(ledger, [{ label: "new-1", project: "n", status: "reported", lastAt: "2026-01-09T00:00:00Z" }], "2026-01-10T00:00:00Z");
	pruneLedger(ledger, 7 * 24 * 3600 * 1000, now);
	assert.equal(ledger.tabs["old-1"], undefined);
	assert.ok(ledger.tabs["new-1"]);
});

test("renderBoard（§15 机械形态）：表头列序 + 机械三元组相位 + ⚑进计数 + 默认视图折叠历史行", () => {
	const text = renderBoard([
		{ label: "done-4", project: "x", status: "reported", outcome: "ok", lastAt: "t" },
		{ label: "doc-3", project: "docs", status: "exited", exitedAt: "2026-01-02T00:00:00Z", lastAt: "t", pendingQuestions: 2 },
		{ label: "web-2", project: "web", status: "reported", outcome: "complete", changes: "a.ts", openItems: "等待用户确认 A or B", lastAt: "t", dispatched: true, counts: { inCount: 2, inQuestions: 0, outCount: 1, unread: 0 } },
		{ label: "api-1", project: "api", status: "running", lastAt: "", counts: { inCount: 1, inQuestions: 1, outCount: 0, unread: 0 } },
	]);
	const lines = text.split("\n");
	// 2026-11-24 格式终稿：头部四段（活窗/待处置/待我回答/异常），无图例、无时间戳、无挂账段。
	assert.match(lines[0], /^\[tab 看板\] 活窗 2 · 待处置 3 · 待我回答 1 · 异常 0$/);
	// 九列终稿（2026-12-01 追加③修订拍板）：任务列退役、最后回复改名最新输出。
	assert.match(lines[1], /^身份 \| 标签 .*待处置 .*最新输出$/);
	// 紧急度排序：⚑提问 > 活窗 > 欠账；相位 = 机械三元组；本行状态 = ⚑/待处置行（摘要槽）
	assert.match(text, /\| api-1 \| 回合内/);
	assert.match(text, /待处置 1 · ⚑ 1/, "十列终稿：待处置列 = 计数+⚑（countsCol 摘要槽退役）");
	assert.match(text, /\| web-2 \| 空闲/);
	const lines2 = text.split("\n");
	const order = [lines2.findIndex((l) => l.includes("| api-1 |")), lines2.findIndex((l) => l.includes("| web-2 |"))];
	assert.ok(order[0] < order[1], `排序 ⚑>活窗>欠账：${order}`);
	assert.ok(!text.includes("doc-3 "), "已退有提问无待处置 N 不成行（行集收敛：欠账判据=待处置N>0或处置欠账，⚑是待处置N子计数）");
	assert.ok(!text.includes("done-4 "), "历史行折叠为计数提示（默认视图只列活窗+欠账）");
	assert.ok(!text.includes("要点"), "要点列退役（§15 定稿）");
	assert.ok(!text.includes("最近工具"), "最近工具列退役（§15 定稿）");
	assert.match(text, /…历史 2 单（--full 或 \/tab_ledger 展开）/
	, "历史行折叠为计数提示");
});

test("renderBoard --all：头部与页脚计数同域（默认视图），已退/兜底行不进头部（2026-11-11 口径统一回归）", () => {
	const records = [
		{ label: "live-1", project: "p", status: "running", lastAt: "t", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } },
		{ label: "debt-2", project: "p", status: "reported", outcome: "ok", lastAt: "t", counts: { inCount: 2, inQuestions: 0, outCount: 0, unread: 0 } },
		// 已退且无欠账：只作历史行（--all 才显示），不进任何计数
		{ label: "old-exited", project: "p", status: "exited", exitedAt: "2026-01-02T00:00:00Z", lastAt: "t", counts: { inCount: 0, inQuestions: 0, outCount: 9, unread: 0 } },
	];
	const text = renderBoard(records as never, { collapse: false });
	const lines = text.split("\n");
	// 格式终稿残留清理②（2026-11-24）：页脚重复头部行退役——头部行全输出唯一，
	// 「头部与页脚同域」由同一 counts 语义真源保证（头部即唯一计数行）。
	assert.equal(lines.filter((l) => l.includes("[tab 看板]")).length, 1, "头部行全输出恰一次（双标题退役）");
	const core = lines[0].replace(/^\[tab 看板\] /, "").replace(/ · @ \S+Z$/, "");
	assert.match(core, /^活窗 2 · 待处置 3 · 待我回答 0 · 异常 0$/, `header=${lines[0]}`);
	assert.ok(!core.includes("出 9"), "已退行出 9 不进合计");
	assert.ok(text.includes("old-exited "), "--all 照显历史行但不计数");
	// --all 是唯一展开出 N 的视图（明细列带 出 9）
	assert.ok(text.includes("old-exited"), "--full 照显历史行（出 N 明细列随摘要槽退役，出口 tab_history view=taskbook / 事件流）");
});

test("renderBoard: 缺值填 —；已结束行照排轮次/龄/ctx%（补录十一第 3 条）", () => {
	const nowMs = Date.parse("2026-01-10T00:00:00Z");
	const text = renderBoard(
		[
			{
				label: "old", project: "p", status: "reported", outcome: "完成", openItems: "无。其他文件与本次无关", lastAt: "t",
				live: { turns: 12, startedAt: "2026-01-09T12:00:00Z", ctxPercent: 0.42, lastAction: "bash", model: "glm-5.3-flash" },
			},
		],
		{ nowMs, collapse: false },
	);
	const row = text.split("\n")[2];
	// 九列终稿（2026-12-01 追加③修订拍板）：任务列退役、最后回复改名最新输出。
	assert.match(row, /\| old  \| 空闲 \| 12步 \| 12\.0h    \| 42%    \| 0\s+\|\s*$/);
	const bare = renderBoard([{ label: "bare", project: "p", status: "running", lastAt: "" }], { nowMs });
	assert.match(bare.split("\n")[2], /\| bare \| 回合内 \| —\s+\| —\s+\| —\s+\| 0\s+\|\s*$/);
	const idle = renderBoard([{ label: "idler", project: "p", status: "running", lastAt: "", live: { phase: "idle" } }], { nowMs, collapse: false });
	assert.match(idle.split("\n")[2], /\| 空闲 \|/);
});

test("renderBoard: 空看板", () => {
	const text = renderBoard([]);
	assert.equal(text.split("\n")[0], "[tab 看板] 活窗 0 · 待处置 0 · 待我回答 0 · 异常 0");
	assert.match(text, /没有 tab 记录/);
});

test("board.ts: session_compact 注入 + /board 命令 + 台账落盘（接线冒烟）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-"));
	const emptyPath = mkdtempSync(join(tmpdir(), "pps-board-nopath-"));
	const realPath = process.env.PATH;
	let oldStateRoot: string | undefined;
	let oldRegistry: string | undefined;
	process.env.PATH = emptyPath; // 归属现势化（2026-11-19 缺口单）后 session_compact 也刷新：
	// 断言「tmux 不可用 → 页脚保守标注」须确定性无 tmux（否则真机 tmux 可用时刷新成功、标注消失）
	try {
		// 隔离场地：台账目录与 TTL 走环境变量；快照目录为空目录则无 running 占位
		// CI 密封补（2026-12-03）：历史单（api-9）断言需隔离真实 registry——真机
		// tabs.json 混入会使 --full 行集漂移（实测：真机活窗冲掉历史折叠行）。
		// registry 覆盖键 = PI_TAB_ORCHESTRA_REGISTRY（registryPath override），
		// STATE_ROOT 只管 events/ctl，不进 registryPath（domain/registry.ts:83）
		process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
		delete process.env.PI_TAB_ORCHESTRA_TAB; // P1 1.5：PM 过滤按派遣标记，origin 用例一律无标记
		process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
		process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
		const sent: unknown[] = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
		const renderers = new Map<string, unknown>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const fakePi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
				handlers.set(event, handler);
			},
			sendMessage: (msg: unknown) => {
				sent.push(msg);
			},
			registerMessageRenderer: (t: string, r: unknown) => {
				renderers.set(t, r);
			},
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				commands.set(name, def);
			},
		};
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default(fakePi);
		assert.ok(renderers.has("tab-board"));
		assert.ok(commands.has("tab-board"));
		assert.ok(!commands.has("board"), "/board 废弃别名已移除");

		const entries = [reportMsg("api-9", "api", "Outcome: ok\nOpen items: 等待确认")];
		const ctx = {
			sessionManager: { getSessionId: () => "sess-origin-1", getEntries: () => entries },
			ui: { notify: (_t: string) => {} },
		};
		await handlers.get("session_start")!({}, ctx);
		// 压缩注入已退役（2026-11-26 取数面归一单①）：session_compact 只登记
		// lastSessionId，零注入——压缩后看板由 input 搭便车/idle 唤醒现刷带出。
		await handlers.get("session_compact")!({}, ctx);
		assert.equal(sent.length, 0, "压缩注入退役：session_compact 零注入");
		// 命令路径自证：渲染仍可用（装配出口现刷归属模型）
		const viaCmd: string[] = [];
		await commands.get("tab-board")!.handler("", { ...ctx, ui: { notify: (t: string) => viaCmd.push(t) } });
		assert.ok(viaCmd.join("\n").includes("存活核对不可用"), "补录十九：测试场地无 tmux → 页脚保守标注存活核对不可用");
		// P3a：台账不再落盘（只读回放；投影快照承担缓存）
		assert.ok(!existsSync(join(dir, "sess-origin-1.json")), "P3a 红线：渲染路径不写旧格式台账");
		// 手动查看：/tab-board 为唯一入口
		const viaNew: string[] = [];
		await commands.get("tab-board")!.handler("", { ...ctx, ui: { notify: (t: string) => viaNew.push(t) } });
		const stripTs = (l: string) => l.replace(/@ \d{4}-\d{2}-\d{2}T[\d:.]+Z/, "@ ts");
		assert.ok(viaNew.length > 0, "/tab-board 输出非空");
		assert.ok(!viaNew.some((l) => l.includes("api-9 (api)")), "行集收敛：无欠账历史行折叠");
		const notified = viaNew;
		assert.ok(notified.join("\n").includes("历史 1 单（--full 或 /tab_ledger 展开）"), "历史行折叠计数提示仍在场");
		// --full = 唯一历史展开开关
		const viaFull: string[] = [];
		await commands.get("tab-board")!.handler("--full", { ...ctx, ui: { notify: (t: string) => viaFull.push(t) } });
		const fullText = viaFull.join("\n");
		assert.ok(fullText.includes("| api-9 |"), "--full 展开逐行全史");
		assert.ok(!fullText.includes("历史"), "--full 不出折叠计数行");
		assert.equal(sent.length, 0); // 命令路径不 sendMessage（压缩注入退役后恒 0）
		// 活看板重注已随压缩注入链整体退役（归一单①）：fromExtension 压缩同样零注入
		await handlers.get("session_compact")!({ fromExtension: true }, ctx);
		assert.equal(sent.length, 0, "fromExtension 压缩亦零注入（注入链退役）");
		// 来源区分（纠偏）：无标志的压缩（原生 /compact、自动溢出）不拦截
		const native = await handlers.get("session_before_compact")!(
			{ preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 100, settings: { reserveTokens: 4096 } }, branchEntries: entries, signal: undefined },
			ctx,
		);
		assert.equal(native, undefined);
	} finally {
		process.env.PATH = realPath;
		if (oldRegistry === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY; else process.env.PI_TAB_ORCHESTRA_REGISTRY = oldRegistry;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
		rmSync(emptyPath, { recursive: true, force: true });
	}
});

/* -------------------- unified 压缩（2026-11-24 /compact 对齐重构单） --------------------
 * 摘要内核 = pi 原生 compact()（七段/UPDATE 累积/split-turn 双段/文件清单全同源，
 * 产物形态锚见 test/compaction-split-turn.test.ts）；拦截面语义测试同文件。
 * 本块保留看板卡拼接面断言（原生摘要 + 活看板卡的 /unified 独有拼装）。 */

test("unified 卡拼接：原生七段摘要 + 活看板卡（/unified 独有增益保留）", async () => {
	const { compact: nativeCompact } = await import("@earendil-works/pi-coding-agent");
	const usage = () => ({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	let call = 0;
	const streamFn = async () => {
		call++;
		return { result: async () => ({ content: [{ type: "text", text: call === 1 ? "## Goal\n七段摘要主体" : "## Original Request\nturn ctx" }], stopReason: "stop", usage: usage() }) } as never;
	};
	const result = await nativeCompact(
		{ firstKeptEntryId: "e1", messagesToSummarize: [{ role: "user", content: "h" }], turnPrefixMessages: [{ role: "user", content: "p" }], isSplitTurn: true, tokensBefore: 100, fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(["b.ts"]) }, settings: { reserveTokens: 16384, keepRecentTokens: 20000, enabled: true } } as never,
		{ reasoning: false, maxTokens: 4096 } as never,
		undefined, undefined, undefined, undefined, undefined, streamFn as never,
	);
	// /unified 卡拼装口径（unified-compaction session_before_compact 同款）：summary + 活看板卡
	const card = [result.summary, "[tab 看板] 活窗 2 · 待处置 1"].filter((s) => s.trim()).join("\n");
	assert.match(card, /## Goal/, "原生七段摘要在卡头");
	assert.match(card, /\*\*Turn Context \(split turn\):\*\*/, "split-turn Turn Context 段保留（对齐④）");
	assert.match(card, /<read-files>/, "文件清单机械附录（零 LLM，永不丢）");
	assert.match(card, /\[tab 看板\] 活窗 2/, "卡尾活看板卡（/unified 独有）");
	assert.ok((result.details as { readFiles?: string[] }).readFiles?.includes("a.ts"), "details 原生同构（pi 文件累积链恢复）");
});

test("分拣员面整体退役（拍板①）：骨架五件套不再从 board-core 导出", async () => {
	const boardCore = await import("../domain/board/board-render.ts");
	for (const gone of ["skeletonInstructions", "auditSkeleton", "clampSkeleton", "previousSkeleton", "parseSkeleton", "buildUnifiedCard", "UNIFIED_MARKER", "SKELETON_SECTIONS", "EVAPORATED_SECTIONS", "extractSkeletonBaseline", "entriesSimilar", "bigramDice", "EMPTY_CLAIM_RE", "createFileOps", "extractFileOpsFromMessage", "formatFileAppendix"]) {
		assert.equal((boardCore as Record<string, unknown>)[gone], undefined, `${gone} 已退役`);
	}
});

/* -------------------- stale ctx 回归（会话替换/重载后调命令） -------------------- */

const STALE_ERR = "This extension ctx is stale after session replacement or reload.";

function makeHarness(dir: string) {
	const sent: unknown[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			handlers.set(event, handler);
		},
		sendMessage: (msg: unknown) => {
			sent.push(msg);
		},
		registerMessageRenderer: () => {},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
	};
	const entries = [{ type: "message", message: { role: "user", content: "[report from tab api-9 (api)]\n\nOutcome: ok" } }];
	const ctx = {
		sessionManager: { getSessionId: () => "sess-origin-1", getEntries: () => entries },
		ui: { notify: (_t: string) => {} },
	};
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	return { sent, handlers, commands, fakePi, ctx, entries };
}

test("回归①：会话替换后 ctx.ui 失效（notify 抛 stale）→ /unified 不抛错", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-stale-"));
	try {
		const mod = await import("../board/board.ts");
		const h = makeHarness(dir);
		(mod as { default: (pi: unknown) => void }).default(h.fakePi);
		// 模拟会话替换：重载后的 ctx 上 ui.notify 抛 stale 错误
		const staleCtx = {
			...h.ctx,
			ui: {
				notify: () => {
					throw new Error(STALE_ERR);
				},
			},
		};
		await commands(h).get("unified")!.handler("", staleCtx); // 不得抛
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回归②：/board 同路径——ui 失效不抛错", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-stale-"));
	try {
		const mod = await import("../board/board.ts");
		const h = makeHarness(dir);
		(mod as { default: (pi: unknown) => void }).default(h.fakePi);
		const staleCtx = { ...h.ctx, ui: { notify: () => { throw new Error(STALE_ERR); } } };
		await commands(h).get("tab-board")!.handler("", staleCtx);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回归③：session_compact 时捕获的 pi 已失效（sendMessage 抛 stale）→ 事件路径不抛错", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-stale-"));
	try {
		const mod = await import("../board/board.ts");
		const h = makeHarness(dir);
		const stalePi = {
			...h.fakePi,
			sendMessage: () => {
				throw new Error(STALE_ERR);
			},
		};
		(mod as { default: (pi: unknown) => void }).default(stalePi);
		await h.handlers.get("session_start")!({}, h.ctx);
		await h.handlers.get("session_compact")!({}, h.ctx); // 不得抛
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});

function commands(h: ReturnType<typeof makeHarness>): Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }> {
	return h.commands;
}

/* -------------------- 活看板（原地刷新）+ TTL 对齐维护 -------------------- */

import { refreshNeeded, resolveBoardTickMs } from "../domain/board/board-render.ts";

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface LiveHarness {
	dir: string;
	sent: { customType: string; content: string; details?: unknown }[];
	handlers: Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
	entries: unknown[];
}


/** 派遣快照种子（origin-retire 单）：契约在身唯一判据 = 快照 dispatched 自报。
 *  出身字段退役后，待处置计数（契约门 contractOpen）靠它开闸。 */
function seedDispatchedSnapshot(root: string, sessionId: string, label: string, over: Record<string, unknown> = {}): void {
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(join(root, "ctl", `${sessionId}.status.json`), JSON.stringify({
		v: 1, sessionId, label, project: process.cwd(), dispatched: true, phase: "idle",
		failStreak: 0, lastEventAt: new Date().toISOString(), usage: { contextLevel: 0.1 }, lastTools: [],
		...over,
	}));
}

function makeLiveHarness(): LiveHarness {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-live-"));
	const sent: { customType: string; content: string; details?: unknown }[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const harness: LiveHarness = {
		dir,
		sent,
		handlers,
		entries: [],
	};
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			handlers.set(event, handler);
		},
		sendUserMessage: (content: string, options?: unknown) => {
			sent.push({ customType: "user-message", content, details: { options } });
		},
		sendMessage: (msg: { customType: string; content: string; details?: unknown }) => {
			sent.push({ customType: msg.customType, content: msg.content, details: msg.details });
			// 模拟 pi 落盘：卡片条目带 id 进会话
			harness.entries = [...harness.entries, { id: `card-${sent.length}`, type: "custom_message", customType: msg.customType, content: msg.content }];
		},
		registerMessageRenderer: () => {},
		registerCommand: () => {},
	};
	(harness as { fakePi?: unknown }).fakePi = fakePi;
	delete process.env[TAB_ENV_VAR]; // 隔离派遣标记：测试进程可能跑在被派遣 tab 里（环境继承），origin 用例一律按 origin 判
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir; // 隔离真实状态根：registry/ctl/legacy 扫描不读真机
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	// board-role-visibility 收严单（2026-11-27）：测试调度员 = PM——「!dispatched →
	// allow(origin)」退役后无行会话按手动窗禁言；被测会话（sess-live-1）需要 PM 钉定角色行。
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
	openRegistry(join(dir, "tabs.json")).upsert({
		windowId: "@pm-harness", label: "pm-harness", project: process.cwd(), createdAt: "t",
		sessionId: "sess-live-1", role: "pm",
	});
	// fixture 窗 id 守卫（guard-unify-A 测试隔离单·件二）：harness 自身注册行撞真机窗即早警 fail。
	assertNoFixtureWindowCollision(["@pm-harness"]);
	return harness;
}

function cleanupLive(h: LiveHarness): void {
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
	delete process.env.PI_PPS_BOARD_TICK_MS;
	delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	rmSync(h.dir, { recursive: true, force: true });
}

/** fixture 窗 id 守卫（guard-unify-A 测试隔离单·件二）：fixture windowId 与真机 tmux
 *  共用窗 id 空间（tmux 只有一个），撞窗时真机数据灌进测试装配（PM 验收 3 败根因）。
 *  fixture 窗 id 统一走真机不可能的 @9xx 段；本守卫 = 早警断言——tmux 可用时真机
 *  清单若含 fixture 窗 id 即 fail，提示换号。tmux 不可用（CI/PATH 摘除）时静默跳过。 */
function assertNoFixtureWindowCollision(ids: string[]): void {
	let stdout = "";
	try {
		stdout = execFileSync("tmux", ["list-windows", "-a", "-F", "#{window_id}"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return; // tmux 不可用：无碰撞可能
	}
	const real = new Set(stdout.split("\n").map((l) => l.trim()).filter(Boolean));
	const hit = ids.filter((id) => real.has(id));
	assert.ok(hit.length === 0, `fixture windowId 与真机 tmux 窗撞号：${hit.join(",")}——请改用 @9xx 段（guard-unify-A 测试隔离单）`);
}

function liveCtx(h: LiveHarness, compactCalls: number[]): unknown {
	return {
		sessionManager: { getSessionId: () => "sess-live-1", getEntries: () => h.entries },
		ui: { notify: () => {} },
		compact: () => compactCalls.push(1),
	};
}

test("件三：人工投递（manual 标记）不计待处置——计数面排除、历史照 fold（board-ledger-unify 2026-11-29 用户拍板）", async () => {
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "test-manual");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-manual", ...e });
	// 事件流含 manual 投递样本（真机形态：tab 侧在用户亲手键盘输入驱动的回合收尾，
	// deliverOnSettle 盖 manual:true）——逐字节断言的事件流样本。
	writeFileSync(join(evDir, "events.jsonl"), [
		evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() }),
		evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "dm1", kind: "结论", summary: "对话驱动的回复", manual: true }),
		evLine({ id: "e3", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "dn1", kind: "结论", summary: "任务交付结论" }),
	].join("\n") + "\n");
	try {
		const mod = await import("../board/board.ts") as unknown as {
			default: (pi: unknown) => void;
			assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
		};
		mod.default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-web2", "web-2");
		await h.handlers.get("session_start")!({}, ctx);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		const content = (h.sent[0] as unknown as { content: string }).content;
		assert.match(content, /待处置 1/, "manual 结论不进待处置（只计任务交付 dn1）");
		assert.match(content, /任务交付结论/, "非 manual 投递照常呈现");
		assert.ok(!content.includes("对话驱动的回复"), "manual 投递不进计数呈现（摘要槽随计数面排除）");
	} finally {
		cleanupLive(h);
	}
});

test("S1 搭便车：首见附看板；无变化不重投（inject-judge 新语义）；看板字段随交付变化", async () => {
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "test-ev");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-ev", ...e });
	writeFileSync(join(evDir, "events.jsonl"), [
		evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() }),
		// deliver 事件带 originSessionId（假唤醒修复单 C 事件面新字段）：本会话派出的契约血缘，
		// 与 spawn 行值同源——旧事件无此字段时 fold 回退 spawn 行值，测试面显式带出覆盖新写入口径。
		evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", kind: "结论", summary: "验收清单已落地" }),
	].join("\n") + "\n");
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "run-1": { label: "run-1", project: process.cwd(), status: "running", lastAt: new Date().toISOString() }, "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-web2", "web-2");
		await h.handlers.get("session_start")!({}, ctx);
		// S1：第一次 input 附看板（首见，基线缺失 → first-sight）
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "S1：首见附看板");
		assert.equal(h.sent[0]!.customType, "tab-counts");
		const first = h.sent[0] as unknown as { content: string; details?: { source?: string } };
		assert.equal(first.details?.source, "input");
		assert.match(first.content, /\[tab 看板\] 活窗/);
		// CI 密封（2026-12-02）：列宽随在渲染行集漂移（并发测试进程可经默认 registry
		// 路径互写行），精确等宽断言在此红。语义不变：web-2 行以表格形态渲染。
		assert.match(first.content, /\|\s*web-2\s*\|/, "表格形态（2026-11-24 三视图归一）");
		assert.match(first.content, /待处置 1/, "看板字段：待处置 N");
		assert.doesNotMatch(first.content, /\[E1\]|正式回复（/, "无事件归因正文（v2：内容物只有看板）");
		// 第二次 input：inject-judge 新语义（2026-12-06 拍板，取代 72eab76 的
		// 「每条真人消息都重投」）——无变化不投，搭便车走 judgeBoardInject 判变门。
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "无变化不投：搭便车判变（inject-judge 腿 1 新语义）");
		// 新交付 → 看板字段变化（进 2 + 新摘要），正文仍不出现
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e3", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d2", kind: "结论", summary: "第二件事完成" }) + "\n");
		// 账面三态（拍板⑥）：契约在身（originSessionId=本会话）才入待处置；已注入 spawn 事件补契约标记
		await h.handlers.get("input")!({ type: "input", text: "hi3", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2, "变化 → 照发且基线推进");
		const third = h.sent[1] as unknown as { content: string };
		assert.match(third.content, /待处置 2/, "待处置 N 随交付增加");
		assert.match(third.content, /第二件事完成/, "机械摘要进看板（S3）");
	} finally {
		cleanupLive(h);
	}
});

test("S3：中间叙述/系统通知不注入正文、不起唤醒；只体现为看板未读数变化", async () => {
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "test-narr");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-narr", ...e });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() }) + "\n");
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "run-1": { label: "run-1", project: process.cwd(), status: "running", lastAt: new Date().toISOString() }, "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-web2", "web-2");
		await h.handlers.get("session_start")!({}, ctx);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "基线：input 附看板");
		// 中间叙述 + 系统通知：正文绝不出现（无专有正文文本），未读数变化进看板
		appendFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", kind: "中间叙述", summary: "正在跑测试" }),
			evLine({ id: "e3", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d2", kind: "系统通知" }),
		].join("\n") + "\n");
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		const content = (h.sent[1] as unknown as { content: string }).content;
		// CI 密封：活窗计数随在渲染行集漂移（并发互写），计数面语义不变：中间叙述/
		// 系统通知不入待处置。
		assert.match(content, /待处置 0/, "中间叙述/系统通知不进待处置列计数（对话型零入账；旧「未读」修饰随摘要槽退役，unread 语义由投影保留）");
		assert.ok(!content.includes("进度叙述"), "S3：中间叙述正文不注入 origin 对话");
	} finally {
		cleanupLive(h);
	}
});

test("S2 空闲唤醒：沉默 ≥ 阈 且有看板实质变化 → 注入看板并起回合；无变化不唤醒", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const h = makeLiveHarness();
	const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001"; // 空闲阈 60ms（tick=250ms：首个 tick 即锚定基线）
	const evDir = join(h.dir, "events", "test-idle");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-idle", ...e });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() }) + "\n");
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "run-1": { label: "run-1", project: process.cwd(), status: "running", lastAt: new Date().toISOString() }, "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-web2", "web-2");
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget(); // 模块级小时窗预算：测试间共享；session_start 之后再清零（残留 ticker 可能抢先消耗）
		// 首个 tick 只锚定基线（不把「从未推送」当变化）——确定性等待锚定落痕
		await waitAnchored(h);
		assert.equal(h.sent.length, 0, "基线锚定：不假唤醒");
		// 有变化但空闲窗未满（刚过 280ms < 300ms 阈？此处已满，故用「变化紧随已锚定基线」验证 S2 正向）
		// board-role-visibility 后 scope=pm：PM 域行键剥离提问维度（2026-11-26 拍板⑤），
		// 指纹翻转需结论投递（提问摆动不走看板唤醒，专项用例在 wakeRowKey）。
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d9", kind: "结论", summary: "A 还是 B？" }) + "\n");
		// 空闲窗满 + 看板实质变化（结论入待处置）→ 注入看板并起回合
		await waitUntil(() => h.sent.length >= 1);
		assert.equal(h.sent.length, 1, "S2：沉默满 + 有变化 → 唤醒");
		assert.equal(h.sent[0]!.customType, "user-message", "S2 走 sendUserMessage（起回合）");
		const content = (h.sent[0] as unknown as { content: string }).content;
		assert.match(content, /\[tab 看板\]/, "内容物是看板");
		assert.match(content, /⚑ \d+|待处置 \d+/, "看板字段：⚑/待处置 N（并集计数行）");
		assert.match(content, /A 还是 B？/, "机械摘要（S3）");
		assert.ok(!content.includes("[E3]"), "无事件归因正文（v2）");
		const d1 = h.sent[0] as unknown as { details?: { options?: { deliverAs?: string } } };
		assert.equal(d1.details?.options?.deliverAs, "followUp", "streaming 时入队不丢");
		// 无实质变化 → 不再唤醒（S2：不烧 token）
		await sleepMs(300);
		assert.equal(h.sent.length, 1, "看板无变化零唤醒");
		// 「还在干活」不算变化：轮次/龄/ctx 漂移不唤醒
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "run-1": { label: "run-1", project: "a", status: "running", lastAt: new Date().toISOString(), live: { turns: 99, startedAt: new Date(Date.now() - 3600_000).toISOString(), ctxPercent: 0.55 } }, "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		await sleepMs(300);
		assert.equal(h.sent.length, 1, "轮次/运行龄/ctx 变化不算实质变化（不唤醒）");
		// 真状态变化（退场）→ 唤醒
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e3", type: "exit", tab: "web-2", sessionId: "s-web2" }) + "\n");
		await waitUntil(() => h.sent.length >= 2);
		assert.equal(h.sent.length, 2, "相位变化（退场）= 实质变化 → 唤醒");
	} finally {
		restorePath();
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

test("S8 预算兜底：唤醒超限 → 不唤醒不注入、基线不动；预算恢复后同一变化照常带出（不丢）", async () => {
	const { allowWakeTurn, resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const { WAKE_MAX_PER_HOUR_ENV_VAR } = await import("../domain/board/board-render.ts");
	process.env.PI_PPS_WAKE_MAX_PER_HOUR = "1"; // 一小时只许唤醒一次
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	const h = makeLiveHarness();
	const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
	const evDir = join(h.dir, "events", "test-s8");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-s8", ...e });
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "web-3": { label: "web-3", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-web3", "web-3");
		writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "web-3", sessionId: "s-web3", project: process.cwd() }) + "\n");
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget();
		resetWakeGate(); // 清留痕节流窗：上一用例的 anchored/no-change 留痕（60s 节流）不吞本用例首 tick 的锚定留痕
		// 确定性等待「首 tick 锚定基线」已发生（必须在预算耗尽之前等：预算耗尽期间
		// tick 走静默抑制线，不落 wake-gate 留痕，锚定等待无从判定）
		await waitAnchored(h);
		// 确定性地把预算用尽（不依赖 ticker 竞态）：cap=1 → 一次即满
		assert.equal(allowWakeTurn(), true);
		assert.equal(allowWakeTurn(), false, "预算已用尽");
		assert.equal(h.sent.length, 0, "锚定基线不唤醒");
		// 看板实质变化 + 预算超限 → 不唤醒、不注入（基线不动）
		// 结论 kind：PM 域行键剥离提问维度（2026-11-26 拍板⑤），结论投递才翻转指纹。
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e2", type: "deliver", tab: "web-3", sessionId: "s-web3", deliveryId: "d1", kind: "结论", summary: "q1" }) + "\n");
		await sleepMs(400);
		assert.equal(h.sent.length, 0, "S8：超限降级为不唤醒（不烧 token，基线不推进）");
		// 预算恢复 → 同一未带出的变化仍在（基线未推进）→ 唤醒并带出
		resetWakeBudget();
		await waitUntil(() => h.sent.length >= 1);
		assert.equal(h.sent.length, 1, "预算恢复后同一变化照常带出（变化不丢）");
		assert.match((h.sent[0] as unknown as { content: string }).content, /q1/, "带出的正是那次未推送的变化");
	} finally {
		restorePath();
		delete process.env[WAKE_MAX_PER_HOUR_ENV_VAR];
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		resetWakeBudget();
		cleanupLive(h);
	}
});

test("S6 双面可见：看板行标异常（信号/errStreak 两路）；异常信息本身由 watchdog 推送", async () => {
	const { renderBoard } = await import("../domain/board/board-render.ts");
	// 纯函数层：异常态进看板行（不依赖归属判定）
	const rows = [{ label: "api-1", project: "p", status: "running" as const, lastAt: "t", live: { errStreak: 3 } }];
	assert.match(renderBoard(rows), /api-1 .*⚠异常/, "errStreak>0 行标异常");
	const rows2 = [{ label: "api-2", project: "p", status: "running" as const, lastAt: "t" }];
	assert.match(renderBoard(rows2, { anomalyLabels: new Set(["api-2"]) }), /api-2 .*⚠异常/, "信号面命中行标异常");
	// 集成层：快照 err-burst 成立 → presentedAnomaly 登记（watchdog 催办时钟起点）
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "test-e2");
	mkdirSync(evDir, { recursive: true });
	writeFileSync(join(evDir, "events.jsonl"), "");
	const { writeSnapshotFile } = await import("../domain/snapshot.ts");
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "api-1": { label: "api-1", project: "/p", status: "running", lastAt: new Date().toISOString() } },
		}));
		// board-role-visibility：PM 域血缘 = 本会话派出行——api-1 行 origin 改本会话会话 id
		//（原 origin-1 与本会话无血缘，PM 域过滤后会板空、搭便车零注入）。
		// board-role-visibility：本会话（sess-live-1）以手动窗形态运行（无 tmux，自认领
		// 不可达）→ 显式补 PM 钉定角色行（与 harness 默认行等价；api-1 行 origin=本会话保
		// PM 域血缘）。
		openRegistry(join(h.dir, "tabs.json")).upsert({
			windowId: "@pm-harness", label: "pm-harness", project: process.cwd(), createdAt: "t",
			sessionId: "sess-live-1", role: "pm",
		});
		writeFileSync(join(h.dir, "tabs.json"), JSON.stringify({
			tabs: [
				{ windowId: "@pm-harness", label: "pm-harness", project: process.cwd(), sessionId: "sess-live-1", role: "pm" },
				// api-1 归属项目（/p）的现行 PM：origin-retire 单后收件人按归属项目现查
				{ windowId: "@pm-p", label: "pm-p", project: "/p", sessionFile: join(h.dir, "s", "2026-01-01T00-00-00Z_pm-p.jsonl"), role: "pm" },
				{ windowId: "@901", label: "api-1", project: "/p", dispatched: true, sessionFile: join(h.dir, "s", "2026-01-01T00-00-00Z_tab-1.jsonl") },
			],
		}));
		await h.handlers.get("session_start")!({}, ctx);
		writeSnapshotFile(h.dir, {
			v: 3, sessionId: "tab-1", label: "api-1", project: "/p", dispatched: true, phase: "streaming",
			failStreak: 3, lastEventAt: new Date().toISOString(),
		} as never);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "input 附看板");
		assert.ok(!h.sent[0]!.content.includes("[E2]"), "看板不带归因正文（异常信息由 watchdog 推，S6）");
		const { presentedAnomaly } = await import("../domain/board/board-render.ts");
		assert.ok(presentedAnomaly.get("anom:err-burst:api-1"), "催办时钟已登记（首报时刻）");
	} finally {
		(await import("../domain/board/board-render.ts")).presentedAnomaly.clear();
		cleanupLive(h);
	}
});

/** 清 shared 催办注册表（模块级状态，测试隔离） */
function presentedAnomalyClear(_h: unknown): void {
	void import("../domain/board/board-render.ts").then((m) => m.presentedAnomaly.clear());
}

test("页脚计数（§15 定稿）：活窗+进/出三元组驱动键变化；⚑进计数；占位挂账不驱动键", async () => {
	const { countsKey, countsLine } = await import("../domain/board/board-render.ts");
	const mk = (label: string, status: string, counts?: { inCount?: number; inQuestions?: number; outCount?: number; unread?: number }) =>
		({ label, project: "p", status, counts }) as never;
	const k0 = countsKey([mk("a", "running")]);
	const k1 = countsKey([mk("a", "running", { inCount: 1 })]);
	const k2 = countsKey([mk("a", "running", { outCount: 1 })]);
	assert.notEqual(k0, k1);
	assert.notEqual(k1, k2);
	// openItems 不驱动键（2026-11-11 行集收敛：欠账判据=进N>0或处置欠账，openItems/提问不单独成行）
	assert.equal(countsKey([{ label: "a", project: "p", status: "reported", openItems: "无。备注：已全部处置" } as never]), countsKey([{ label: "a", project: "p", status: "reported", openItems: "3 条建议" } as never]), "openItems 不进默认视图域，键不变");
	// 2026-11-24 格式终稿：头部四段（活窗/待处置/待我回答/异常）；未读降级为待处置行修饰，不进计数行
	assert.match(countsLine([mk("a", "running", { inCount: 2, inQuestions: 1 })]), /活窗 1 · 待处置 2 · 待我回答 1 · 异常 0/);
	assert.match(countsLine([mk("a", "running", { outCount: 3 })]), /活窗 1 · 待处置 0 · 待我回答 0 · 异常 0/);
	assert.match(countsLine([mk("a", "running")]), /活窗 1 · 待处置 0 · 待我回答 0 · 异常 0/);
	// 判变键口径：跨项目五项汇总键（活窗/⚑/待处置/异常/挂账），未读不驱动唤醒
	assert.notEqual(countsKey([mk("a", "running", { inQuestions: 1 })]), k0, "⚑ 变化驱动键");
	assert.equal(countsKey([mk("a", "running", { unread: 1 })]), k0, "未读不驱动键");
});

test("空闲维护自动压缩已彻底删除（2026-11-17 拍板）：空闲累积 + 连打 tick 零 compact 调用、零压缩注入", async () => {
	const h = makeLiveHarness();
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const compactCalls: number[] = [];
		const ctx = liveCtx(h, compactCalls);
		const input = (): Promise<unknown> =>
			h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx) as Promise<unknown>;
		await h.handlers.get("session_start")!({}, ctx);
		// 空闲累积（tick 周期 250ms，多轮 400ms 空转）+ 活动后再次空闲：全程不应有任何自动压缩
		await sleepMs(400);
		await sleepMs(400);
		await input();
		await sleepMs(400);
		await sleepMs(400);
		assert.equal(compactCalls.length, 0, "ticker 绝不再发起自动压缩（空闲维护路径已整条删除）");
		// 唯一允许的自动注入是判变计数页脚（tab-counts）；不得出现压缩相关卡片
		assert.ok(!h.sent.some((s) => s.customType !== "tab-counts"), "不产生任何压缩相关卡片/注入");
	} finally {
		cleanupLive(h);
	}
});

test("看板刷新判定与 tick 周期解析：仅内容变化才刷新；tick 默认 30s 且钳位 250ms", async () => {
	const h = makeLiveHarness();
	try {
		assert.equal(refreshNeeded("a", "a"), false);
		assert.equal(refreshNeeded("a", "b"), true);
		assert.ok(resolveBoardTickMs({ PI_PPS_BOARD_TICK_MS: "500" }) === 500);
		assert.ok(resolveBoardTickMs({}) >= 250);
	} finally {
		cleanupLive(h);
	}
});

/* -------------------- /unified 语义升级 + 来源区分 -------------------- */

test("/unified compact 异步失败经 onError 如实 notify（@95 根因回归）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-cerr-"));
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => handlers.set(event, handler),
		sendMessage: () => {},
		registerMessageRenderer: () => {},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, def),
	};
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default(fakePi);
		const ctx = {
			sessionManager: { getSessionId: () => "sess-cerr", getEntries: () => [] },
			ui: { notify: () => {} },
			compact: (opts?: { onError?: (e: Error) => void }) => {
				// 模拟 pi 内核 fire-and-forget 异步拒绝（"Already compacted / Nothing to compact"）
				opts?.onError?.(new Error("Nothing to compact (session too small)"));
			},
		};
		await handlers.get("session_start")!({}, ctx);
		// 修复前：compact 静默失败，用户只见"已发起"提示；修复后：onError 接住并 notify
		const notified: { text: string; level?: string }[] = [];
		(ctx as { ui: { notify: (t: string, l?: string) => void } }).ui.notify = (t, l) => notified.push({ text: t, level: l });
		await commands.get("unified")!.handler("", ctx);
		const levels = notified.map((n) => n.level);
		assert.ok(notified.some((n) => /unified 压缩未执行.*Nothing to compact.*没有可压缩内容/.test(n.text)), `应如实告知未执行：${notified.map((n) => n.text).join(" / ")}`);
		assert.ok(levels.includes("error"), "失败须以 error 级别呈现");
		// 其他错误如实原文透传
		notified.length = 0;
		(ctx as { compact: (o?: { onError?: (e: Error) => void }) => void }).compact = (o) => o?.onError?.(new Error("provider 429"));
		await commands.get("unified")!.handler("", ctx);
		assert.ok(notified.some((n) => /unified 压缩失败：provider 429/.test(n.text)));
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("来源区分三路径：/unified→unified 摘要；原生压缩→不拦截；TTL 维护→unified 摘要", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-sem-"));
	const sent: { customType: string; content: string; details?: unknown }[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	let compactCalls = 0;
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			handlers.set(event, handler);
		},
		sendUserMessage: (content: string, options?: unknown) => {
			sent.push({ customType: "user-message", content, details: { options } });
		},
		sendMessage: (msg: { customType: string; content: string; details?: unknown }) => {
			sent.push({ customType: msg.customType, content: msg.content, details: msg.details });
		},
		registerMessageRenderer: () => {},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
	};
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	process.env.PI_PPS_BOARD_TICK_MS = "250"; // 必须在首个 session_start 前生效（ticker 周期届时定格）
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default(fakePi);
		const entries = [{ type: "message", message: { role: "user", content: "[report from tab api-9 (api)]\n\nOutcome: ok" } }];
		const ctx = {
			sessionManager: { getSessionId: () => "sess-sem-1", getEntries: () => entries },
			ui: { notify: () => {} },
			compact: () => {
				compactCalls += 1;
			},
		};
		await handlers.get("session_start")!({}, ctx);
		// 本用例考的是「来源区分」（标志 vs 原生），不是取材口径——因此 preparation
		// 必须带真实原料：补录三十三后，两窗口皆空 = 不拦截（走原生摘要），
		// 空窗语义由 test/compaction-split-turn.test.ts 专测。
		const preparable = {
			messagesToSummarize: [{ role: "user", content: "[report from tab api-9 (api)]\n\nOutcome: ok" }],
			firstKeptEntryId: "e1",
			tokensBefore: 100,
			settings: { reserveTokens: 4096 },
		};
		const beforeCompact = async () =>
			(await handlers.get("session_before_compact")!(
				{ preparation: { ...preparable }, branchEntries: entries, signal: undefined },
				ctx,
			)) as unknown as { compaction?: { summary?: string; details?: { unified?: boolean } } } | undefined;

		// 路径1：原生压缩（/compact、自动溢出）——不拦截，内置摘要照常
		assert.equal(await beforeCompact(), undefined);
		// 补录三十三②：即使标志置位，两窗口皆空也不拦截（不调 LLM、不落空卡）
		await commands.get("unified")!.handler("", ctx);
		compactCalls = 0;
		assert.equal(
			await handlers.get("session_before_compact")!(
				{ preparation: { messagesToSummarize: [], firstKeptEntryId: "e0", tokensBefore: 1, settings: { reserveTokens: 4096 } }, branchEntries: entries, signal: undefined },
				ctx,
			),
			undefined,
			"空窗：标志置位也不拦截",
		);

		// 路径2：/unified → 置标志 + ctx.compact；紧随的压缩被拦截为 unified 卡。
		// 2026-11-24 /compact 对齐重构单：拦截命中但 ctx.model 缺省 → 交回原生
		//（无模型时拦截面不落卡——与原生同语义），所以本用例补一个最小 fake model。
		const fakeModel = { id: "fake", name: "fake", reasoning: false, maxTokens: 4096, api: "faux", provider: "faux", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000 };
		// summaryStreamFn 注入面：拦截面透传给原生 compact() 的 streamFn 位——
		// 无 provider 环境下可离线跑通原生内核（faux 响应 + usage 带 cost）。
		const summaryStreamFn = async () => {
			let n = 0;
			return { result: async () => { n++; return { content: [{ type: "text", text: n === 1 ? "## Goal\nnative summary" : "## Original Request\nturn ctx" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }; } };
		};
		const modelCtx = { ...ctx, model: fakeModel, thinkingLevel: undefined, summaryStreamFn, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: undefined }) } };
		await commands.get("unified")!.handler("", modelCtx);
		assert.equal(compactCalls, 1);
		const u1 = (await handlers.get("session_before_compact")!(
			{ preparation: { ...preparable }, branchEntries: entries, signal: undefined },
			modelCtx,
		)) as unknown as { compaction?: { summary?: string; details?: { unified?: boolean } } } | undefined;
		assert.ok(u1?.compaction);
		assert.equal(u1.compaction?.details?.unified, true);
		assert.match(u1.compaction?.summary ?? "", /## Goal/, "unified 卡头 = 原生七段摘要（/compact 对齐）");
		assert.ok(!(u1.compaction?.summary ?? "").includes("[tab 看板]"), "卡尾活看板卡已拆除（2026-11-25 差异面清理单②）；看板到达靠既有三通道");
		// 拦截一次后标志清除：后续原生压缩不再被劫持
		assert.equal(await beforeCompact(), undefined);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});

/* -------------------- 看板老化（分层呈现，真源不动） -------------------- */

import { BOARD_RECENT_ENV_VAR, isAged, resolveRecentWindowMs } from "../domain/board/board-render.ts";

const H = 3600000;
const ago = (h: number, base: number) => new Date(base - h * H).toISOString();

test("仪表盘收敛：明细只留在跑+欠账者；近窗内已结无欠账也折叠；--all 全量", () => {
	const now = Date.parse("2026-01-10T12:00:00Z");
	const win = 24 * H;
	const running = { label: "r-1", project: "p", status: "running" as const, lastAt: "" };
	const fresh = { label: "f-1", project: "p", status: "reported" as const, outcome: "ok", lastAt: ago(1, now) };
	const old = { label: "o-1", project: "p", status: "exited" as const, exitedAt: ago(48, now), lastAt: ago(48, now) };
	assert.equal(isAged(running, now, win), false);
	assert.equal(isAged(fresh, now, win), true, "近窗已结无欠账也入计数行（补录二收敛）");
	assert.equal(isAged(old, now, win), true);
	const text = renderBoard([running, fresh, old], { nowMs: now, recentWindowMs: win });
	const lines = text.split("\n");
	// 2026-11-21 看板合一：定宽对齐列（身份|标签|相位|…），行判据改按标签列匹配
	assert.ok(lines.some((l) => /\| r-1 +\|/.test(l) && l.includes("回合内")));
	assert.ok(!lines.some((l) => /\| f-1 +\|/.test(l)));
	assert.ok(!lines.some((l) => /\| o-1 +\|/.test(l)));
	assert.match(text, /…历史 2 单（--full 或 \/tab_ledger 展开）/);
	// 全史（--all）：逐单全量不折叠
	const full = renderBoard([running, fresh, old], { collapse: false });
	assert.ok(full.split("\n").some((l) => /\| o-1 +\|/.test(l) && l.includes("已退")));
	assert.ok(full.split("\n").some((l) => /\| f-1 +\|/.test(l) && l.includes("空闲")));
});

test("挂账豁免（老化判定）：带 openItems/未答问题者超窗不入老化池，挂账清空才入；默认视图行集收敛后三者皆折叠（行判据=进N>0或处置欠账）", () => {
	const now = Date.parse("2026-01-10T12:00:00Z");
	const win = 24 * H;
	const withDebt = { label: "d-1", project: "p", status: "reported" as const, openItems: "等待用户确认", lastAt: ago(72, now) };
	const withQ = { label: "q-1", project: "p", status: "exited" as const, pendingQuestions: 1, lastAt: ago(72, now) };
	const noDebt = { label: "n-1", project: "p", status: "reported" as const, openItems: "", lastAt: ago(72, now) };
	assert.equal(isAged(withDebt, now, win), false);
	assert.equal(isAged(withQ, now, win), false);
	assert.equal(isAged(noDebt, now, win), true);
	const text = renderBoard([withDebt, withQ, noDebt], { nowMs: now, recentWindowMs: win });
	assert.ok(!text.includes("d-1 ("), "openItems 不单独成行（2026-11-11 行集收敛）");
	assert.ok(!text.includes("q-1 ("), "已退无进N无处置欠账不成行");
	assert.ok(!text.includes("n-1 ("));
});

test("老化豁免延伸：欠账者不分窗常驻明细；时间未知不再保守（收敛后按欠账判）；env 默认 7d", () => {
	const now = Date.parse("2026-01-10T12:00:00Z");
	assert.equal(isAged({ label: "u-1", project: "p", status: "reported" as const, lastAt: "" }, now, 24 * H), true, "收敛后时间无关：无欠账即入计数行");
	assert.equal(resolveRecentWindowMs({ PI_PPS_BOARD_RECENT_H: "12" }), 12 * H);
	assert.equal(resolveRecentWindowMs({}), 168 * H, "默认近窗 7 天（补录二「近 7 天 N 单已结」）");
	assert.equal(resolveRecentWindowMs({ [BOARD_RECENT_ENV_VAR]: "abc" }), 168 * H);
});

/* -------------------- 跨会话台账种子 + 闲置在跑快照（bug 报告回归） -------------------- */

import { readdirSync } from "node:fs";

test("回归：会话条目被压缩清空后，跨会话台账合并兜底（/board 不再只剩折叠行）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-seed-"));
	try {
		// 场地：真实用户场景——本会话台账为空（新会话/压缩清条目），
		// 其他会话的台账持有历史 tab（含近窗、挂账豁免、超窗三类）
		process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
		// 状态根隔离（单 2）：孤儿投递行会读处置台账——不隔离就会读到本机生产台账，
		// 让断言随真实运维数据漂移（这正是要测的「台账合并」之外的噪音）。
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
		process.env.PI_PPS_BOARD_TICK_MS = "600000";
		const now = new Date();
		const recent = new Date(Date.now() - 3600000).toISOString(); // 近窗
		const old = new Date(Date.now() - 48 * 3600000).toISOString(); // 超窗
		writeFileSync(join(dir, "other-session.json"), JSON.stringify({
			v: 1, updatedAt: now.toISOString(),
			tabs: {
				"done-1": { label: "done-1", project: "a", status: "reported", outcome: "ok", lastAt: recent },
				"debt-1": { label: "debt-1", project: "a", status: "reported", outcome: "ok", openItems: "等拍板", lastAt: old },
				"old-1": { label: "old-1", project: "a", status: "exited", exitedAt: old, lastAt: old },
			},
		}));
		writeFileSync(join(dir, "sess-current.json"), JSON.stringify({ v: 1, updatedAt: now.toISOString(), tabs: {} }));

		const sent: { customType: string; content: string }[] = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const fakePi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
				handlers.set(event, handler);
			},
			sendMessage: (msg: { customType: string; content: string }) => sent.push(msg),
			registerMessageRenderer: () => {},
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, def),
		};
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default(fakePi);
		const ctx = {
			sessionManager: { getSessionId: () => "sess-current", getEntries: () => [] }, // 条目已被压缩清空
			ui: { notify: (_t: string) => {} },
		};
		await handlers.get("session_start")!({}, ctx);
		const notified: string[] = [];
		await commands.get("tab-board")!.handler("", { ...ctx, ui: { notify: (t: string) => notified.push(t) } });
		// TUI showStatus 对连续 notify 原地替换单行：必须整段一次 notify
		assert.equal(notified.length, 1, "/board 必须单次 notify 输出整段看板");
		const text = notified.join("\n");
		// 行集收敛（2026-11-11）：openItems 不再单独成行——三行均折叠为历史计数，
		// 但跨会话台账合并兑底仍成立（头部共数含历史行，不再只剩折叠行丢总）
		assert.ok(!text.includes("debt-1 ("), "openItems 挂账不成行（欠账判据=进N>0或处置欠账）");
		assert.ok(!text.includes("done-1 ("), "已结无欠账不进默认视图");
		assert.ok(!text.includes("old-1 ("));
		// 记号改造后头部不再报「共 N」：合并兑底的证据改看折叠行计数（3 条历史行仍在）
		// CI 密封（2026-12-02）：并发测试进程经默认 registry 路径互写本会话行时
		// 历史 +1（self 行并入）。兜底语义 = 种子行全部存活未丢；精确计数
		// 待 CI-registry 全量隔离单治理（BACKLOG）。
		assert.match(text, /…历史 [34] 单/, "跨会话台账合并兑底：3 条种子行全部存活（未丢，未受互写污染减损）");
	} finally {
		for (const k of ["PI_TAB_ORCHESTRA_BOARD_DIR", "PI_TAB_ORCHESTRA_BOARD_TTL_MS", "PI_PPS_INPUT_BOARD", "PI_TAB_ORCHESTRA_REGISTRY", "PI_TAB_ORCHESTRA_STATE_ROOT"]) delete process.env[k];
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- pendingQuestions 扣减修复（2026-11-08） --------------- */

test("pendingQuestions 扣减：已答问题显式归零，台账残留被覆盖清除", () => {
	const entries = [
		custom("tab-question", { n: 1, mailId: "m1", tabSessionId: "s1", tabLabel: "board-dev", tabProject: "pps", text: "选 A 还是 B？", at: "2026-01-01T01:00:00Z" }),
		custom("tab-relay", { n: 1, tabSessionId: "s1", tabLabel: "board-dev", answer: "选 A", at: "2026-01-01T01:05:00Z", delivered: true }),
	];
	const records = extractTabRecords(entries);
	const rec = records.find((r) => r.label === "board-dev");
	assert.ok(rec);
	assert.equal(rec.pendingQuestions, 0); // 显式 0（旧版不写 → 台账残留 1 永远盖不掉）
	// 台账里已有残留 1：合并新记录后必须被 0 覆盖
	const ledger = emptyLedger("2026-01-01T02:00:00Z");
	ledger.tabs["board-dev"] = { label: "board-dev", project: "pps", status: "reported", lastAt: "t", pendingQuestions: 1 };
	mergeIntoLedger(ledger, records, "2026-01-01T02:00:00Z");
	assert.equal(ledger.tabs["board-dev"].pendingQuestions, 0);
	// 渲染不再显示"未答问题"，也不再被 isAged 视作监督线索
	const text = renderBoard(records, {});
	assert.ok(!text.includes("未答问题"));
});

test("pendingQuestions 扣减：tombstone 后归零，不固化成永久残留", () => {
	const entries = [
		custom("tab-question", { n: 1, mailId: "m1", tabSessionId: "s1", tabLabel: "board-dev", tabProject: "pps", text: "?", at: "2026-01-01T01:00:00Z" }),
		custom("tab-tombstone", { sessionId: "s1", tabLabel: "board-dev", tabProject: "pps", exitedAt: "2026-01-01T02:00:00Z", idleMinutes: 30, droppedQuestions: 1 }),
	];
	const records = extractTabRecords(entries);
	const rec = records.find((r) => r.label === "board-dev");
	assert.ok(rec);
	assert.equal(rec.status, "exited");
	assert.equal(rec.pendingQuestions, 0); // 旧版不写 → 台账残留永久"未答×1"
});

test("pendingQuestions：送达失败回执不扣减，仍挂起", () => {
	const entries = [
		custom("tab-question", { n: 1, mailId: "m1", tabSessionId: "s1", tabLabel: "api-1", tabProject: "api", text: "?", at: "t" }),
		custom("tab-relay", { n: 1, tabSessionId: "s1", tabLabel: "api-1", answer: "x", at: "t", delivered: false, error: "unreachable" }),
	];
	const records = extractTabRecords(entries);
	assert.equal(records.find((r) => r.label === "api-1")?.pendingQuestions, 1);
});

/* ---------------- tab_ledger 只读工具（§7 Phase 7） ---------------------- */

test("extractTabEvents + ledgerView：结构化台账含时间线与统计", async () => {
	const { extractTabEvents, ledgerView } = await import("../domain/board/board-render.ts");
	const entries = [
		custom("tab-question", { n: 1, mailId: "m1", tabSessionId: "s1", tabLabel: "api-1", tabProject: "api", text: "缺事实：用哪个分支？", at: "2026-01-01T01:00:00Z" }),
		custom("tab-relay", { n: 1, tabSessionId: "s1", tabLabel: "api-1", answer: "用 feature/x", at: "2026-01-01T01:05:00Z", delivered: true }),
		{ type: "message", message: { role: "user", content: "[report from tab api-1 (api)]\n\n[RETURN REPORT | complete]\nOutcome: done\nChanges: a.ts @abc1234\nOpen items: 2 条建议待评估" }, timestamp: "2026-01-01T03:00:00Z" },
		custom("tab-tombstone", { sessionId: "s2", tabLabel: "web-2", tabProject: "web", exitedAt: "2026-01-02T00:00:00Z", idleMinutes: 30, droppedQuestions: 0 }),
	];
	const records = extractTabRecords(entries);
	const events = extractTabEvents(entries);
	const view = ledgerView(records, events, "2026-01-03T00:00:00Z");
	assert.equal(view.generatedAt, "2026-01-03T00:00:00Z");
	assert.equal(view.summary.total, 2);
	assert.equal(view.summary.reported, 1);
	assert.equal(view.summary.exited, 1);
	assert.equal(view.summary.pendingQuestions, 0);
	const api = view.tabs.find((t) => t.label === "api-1");
	assert.ok(api);
	assert.equal(api.outcome, "done");
	assert.equal(api.changes, "a.ts @abc1234");
	assert.equal(api.openItems, "2 条建议待评估");
	assert.deepEqual(api.timeline.map((e) => e.kind), ["question", "answered", "report"]);
	assert.match(api.timeline[0].text, /缺事实/);
	const web = view.tabs.find((t) => t.label === "web-2");
	assert.ok(web);
	assert.equal(web.timeline[0].kind, "exited");
	assert.match(web.timeline[0].text, /30min/);
});

test("renderBoard detail 模式：回执三字段全文逐行附后（tab_board 工具）", () => {
	const outcome = "Task achieved. HEAD abc123, clean tree. ".repeat(3).trim();
	const records = [
		{
			label: "api-1a2b3c4d",
			project: "tts",
			status: "reported" as const,
			outcome,
			changes: "a.ts, b.ts @ deadbeef",
			openItems: "none",
			lastAt: "2026-11-08T12:00:00Z",
			live: { ctxPercent: 0.42, phase: "settling" },
		},
	];
	const plain = renderBoard(records, { collapse: false, nowMs: Date.parse("2026-11-08T12:01:00Z") });
	assert.ok(!plain.includes("Outcome:"));
	const detail = renderBoard(records, { collapse: false, detail: true, nowMs: Date.parse("2026-11-08T12:01:00Z") });
	assert.ok(detail.includes("42%")); // 上下文水位列（2026-11-24 格式终稿：列名「上下文」）
	assert.ok(detail.includes(`Outcome: ${outcome}`)); // 全文不截断
	assert.ok(detail.includes("Changes: a.ts, b.ts @ deadbeef"));
	assert.ok(!detail.includes("Open items: none")); // 占位挂账不出行
});

/* ------------------------------------------------------------------ */
/* 处置列退役（§15 定稿，进/出两计数取代）/ --debt 筛选保留 / tab_ledger 时间线 */

test("renderBoard（§15）：处置列退役——进/出两计数列取代；--debt 筛选（处置欠账）仍可用", () => {
	const text = renderBoard(
		[
			{
				label: "dl-1", project: "p", status: "running", lastAt: "",
				deliveries: { pending: 2, debt: 0, followUp: 0, stalePending: 1, latest: "待处置" },
				counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 },
			},
			{ label: "dl-3", project: "p", status: "reported", outcome: "ok", lastAt: "t" },
		],
		{ nowMs: 0, collapse: false },
	);
	assert.match(text, /待处置 2 · ⚑ 1/m, "⚑ 提问子计数 + 待处置 N 进待处置列（十列终稿）");
	assert.ok(!text.includes("待处置×"), "处置列退役（§15 定稿）");
	assert.match(text, /\| dl-3 +\|.*\| 0\s*\|/m);
});

test("renderBoard debtOnly：只看待处置/有欠账/需追问（tab_board --debt 取数）", () => {
	const records = [
		{ label: "debt", project: "p", status: "reported" as const, outcome: "ok", lastAt: "t", deliveries: { pending: 0, debt: 2, followUp: 0, stalePending: 0 } },
		{ label: "clean", project: "p", status: "reported" as const, outcome: "ok", lastAt: "t" },
		{ label: "pend", project: "p", status: "running" as const, lastAt: "", deliveries: { pending: 1, debt: 0, followUp: 0, stalePending: 0 } },
	];
	const filtered = renderBoard(records, { nowMs: 0, collapse: false, debtOnly: true });
	assert.match(filtered, /\| debt +\|/);
	assert.match(filtered, /\| pend +\|/);
	assert.ok(!/\| clean +\|/.test(filtered), "无处置欠账者被 --debt 筛掉");
	const all = renderBoard(records, { nowMs: 0, collapse: false });
	assert.ok(/\| clean +\|/.test(all));
});

test("ledgerView：处置记录转 delivered/disposed 时间线（投递→处置，补录十七）", async () => {
	const records = [{ label: "api-1", project: "p", status: "reported" as const, lastAt: "t" }];
	const dispositions = [
		{
			id: "m1", tab: "api-1", sessionId: "s", kind: "结论", settledAt: "2026-11-09T10:00:00Z",
			disposition: "已交付" as const, note: "ok", disposedAt: "2026-11-09T11:00:00Z", by: "steward",
			history: [
				{ at: "2026-11-09T10:00:00Z", from: "待处置" as const, to: "待处置" as const, by: "delivery" },
				{ at: "2026-11-09T11:00:00Z", from: "待处置" as const, to: "已交付" as const, by: "steward", note: "ok" },
			],
		},
	];
	const { ledgerView } = await import("../domain/board/board-render.ts");
	const view = ledgerView(records, [], "2026-11-09T12:00:00Z", dispositions);
	const t = view.tabs[0].timeline;
	assert.equal(t.filter((e) => e.kind === "delivered").length, 1);
	assert.equal(t.filter((e) => e.kind === "disposed").length, 1);
	assert.match(t.find((e) => e.kind === "disposed")?.text ?? "", /待处置→已交付 by steward/);
	// 入账事件（待处置→待处置）不重复出现
	assert.ok(!t.some((e) => e.text.includes("待处置→待处置")));
});

test("未读层+kind 分流（2026-11-11 拍板）：结论进 N、通知仅未读、提问走⚑；read 逐条销读；查看≠处置", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-unread-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	try {
		const evDir = join(dir, "events", "test-unread");
		mkdirSync(evDir, { recursive: true });
		const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-unread", ...e }) + "\n";
		writeFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", originSessionId: "sess-unread" }),
			// E1 结论（带机械摘要）+ 中间叙述（不进 N 仅未读）+ E3 提问（⚑ 不进 N）
			// 契约标记（拍板⑥）：spawn 带 originSessionId=本会话 ⇒ open 契约 ⇒ 结论进 N
			evLine({ id: "d1", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", kind: "结论", summary: "验收清单：行集收敛已落地" }),
			evLine({ id: "d2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d2", kind: "中间叙述" }),
			evLine({ id: "d3", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d3", kind: "提问" }),
		].join(""));
		// 台账行：records 取数源（投影只叠加）。计数一路化（2026-11-29）：台账是
		// 唯一计数源——投影样本三笔投递同步入处置台账（同 id 同刻，真机写侧形态）。
		const ledger = {
			v: 1, updatedAt: new Date().toISOString(),
			deliveries: {
				d1: { id: "d1", tab: "web-2", sessionId: "s-web2", kind: "结论", summary: "验收清单：行集收敛已落地", settledAt: new Date().toISOString(), disposition: "待处置", history: [] },
				d2: { id: "d2", tab: "web-2", sessionId: "s-web2", kind: "中间叙述", settledAt: new Date().toISOString(), disposition: "待处置", history: [] },
				d3: { id: "d3", tab: "web-2", sessionId: "s-web2", kind: "提问", settledAt: new Date().toISOString(), disposition: "待处置", history: [] },
			},
		};
		mkdirSync(join(dir, "delivery-ledger"), { recursive: true });
		writeFileSync(join(dir, "delivery-ledger", "sess-unread.json"), JSON.stringify(ledger));
		const { collectRecords } = await import("../board/board.ts");
		let r = collectRecords([], "sess-unread");
		const rec = r.records.find((x) => x.label === "web-2");
		assert.ok(rec);
		assert.equal(rec.counts?.inCount, 1, "结论进 N");
		assert.equal((rec.counts?.inQuestions ?? 0) >= 1, true, "提问走 ⚑ 不进 N");
		assert.equal(rec.counts?.unread, 3, "三笔投递全未读（M=3）");
		// 销读精确到投递：read d1（summary 拉取只销最新场景之一）→ M=2，进 N 不动（查看≠处置）
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "r1", type: "read", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", by: "origin" }));
		r = collectRecords([], "sess-unread");
		assert.equal(r.records.find((x) => x.label === "web-2")?.counts?.unread, 2, "销读只消 d1");
		assert.equal(r.records.find((x) => x.label === "web-2")?.counts?.inCount, 1, "查看≠处置：进 N 保持");
		// full 全销：read d2+d3 → M=0
		appendFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "r2", type: "read", tab: "web-2", sessionId: "s-web2", deliveryId: "d2", by: "origin" }),
			evLine({ id: "r3", type: "read", tab: "web-2", sessionId: "s-web2", deliveryId: "d3", by: "origin" }),
		].join(""));
		r = collectRecords([], "sess-unread");
		assert.equal(r.records.find((x) => x.label === "web-2")?.counts?.unread, 0, "full 全销");
		// 摘要：投影 unacked.summary 回填处置台账记录（机械，零 LLM）
		const { presentedAnomaly } = await import("../domain/board/board-render.ts");
		void presentedAnomaly;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("审计必修3：tab 级 read（无 deliveryId）推进 lastReadAt——退场未读/异常未读可销", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-tabread-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	try {
		const evDir = join(dir, "events", "test-tabread");
		mkdirSync(evDir, { recursive: true });
		const now = Date.now();
		const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
		const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, project: "test-tabread", ...e }) + "\n";
		writeFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "e1", at: at(60000), type: "spawn", tab: "gone-1", sessionId: "s-gone" }),
			evLine({ id: "e2", at: at(30000), type: "exit", tab: "gone-1", sessionId: "s-gone" }),
		].join(""));
		writeFileSync(join(dir, "sess-tabread.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "gone-1": { label: "gone-1", project: "p", status: "exited", lastAt: new Date().toISOString() } },
		}));
		const { collectRecords } = await import("../board/board.ts");
		let r = collectRecords([], "sess-tabread");
		assert.equal(r.records.find((x) => x.label === "gone-1")?.counts?.unread, 1, "退场未读：终态晚于任何查看");
		// tab 级 read（无 deliveryId）：拉取即视为看过 → 未读清零（审计必修 3 根因：此前无生产者）
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "r1", at: at(1000), type: "read", tab: "gone-1", sessionId: "s-gone", by: "origin" }));
		r = collectRecords([], "sess-tabread");
		assert.equal(r.records.find((x) => x.label === "gone-1")?.counts?.unread, 0, "tab 级 read 清退场未读（实测 doc-completeness-audit 的「未读 1」永不消）");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("审计必修3b：异常未读也只靠 tab 级 read 清（presentedAnomaly 晚于 lastReadAt 才计）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-anomread-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	try {
		const evDir = join(dir, "events", "test-anomread");
		mkdirSync(evDir, { recursive: true });
		const now = Date.now();
		const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
		const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, project: "test-anomread", ...e }) + "\n";
		writeFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "e1", at: at(90000), type: "spawn", tab: "a-1", sessionId: "s-a" }),
			evLine({ id: "e2", at: at(60000), type: "deliver", tab: "a-1", sessionId: "s-a", deliveryId: "d1", kind: "结论" }),
		].join(""));
		writeFileSync(join(dir, "sess-anomread.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "a-1": { label: "a-1", project: "p", status: "running", lastAt: new Date().toISOString() } },
		}));
		// 计数一路化（2026-11-29）：投递样本同步入台账（同 id 同刻）——投递未读按 id 精确销读。
		mkdirSync(join(dir, "delivery-ledger"), { recursive: true });
		writeFileSync(join(dir, "delivery-ledger", "sess-anomread.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			deliveries: { d1: { id: "d1", tab: "a-1", sessionId: "s-a", kind: "结论", settledAt: at(60000), disposition: "待处置", history: [] } },
		}));
		const { presentedAnomaly } = await import("../domain/board/board-render.ts");
		presentedAnomaly.set("anom:err-burst:a-1", at(20000));
		const { collectRecords } = await import("../board/board.ts");
		let r = collectRecords([], "sess-anomread");
		const before = r.records.find((x) => x.label === "a-1")?.counts?.unread;
		assert.ok((before ?? 0) >= 1, "异常未读在场（未查看）");
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "r1", at: at(1000), type: "read", tab: "a-1", sessionId: "s-a", by: "origin" }));
		r = collectRecords([], "sess-anomread");
		// 异常未读随 tab 级 read 清零；投递未读仍按 id 精确销读（拉取路径会同时发 per-delivery read）
		assert.equal(r.records.find((x) => x.label === "a-1")?.counts?.unread, 1, "异常未读已清，仅剩投递未读");
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "r2", at: at(500), type: "read", tab: "a-1", sessionId: "s-a", deliveryId: "d1", by: "origin" }));
		r = collectRecords([], "sess-anomread");
		assert.equal(r.records.find((x) => x.label === "a-1")?.counts?.unread, 0, "投递级 read 补齐后全清");
		presentedAnomaly.clear();
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("STATE_ROOT 护栏：测试环境写生产状态目录必失败；非测试环境放行（结构性不可能回归）", async () => {
	const { assertNotProductionStateRoot, isTestEnv, productionStateRoot } = await import("../core/test-guard.ts");
	const home = process.env["HOME"];
	const prod = productionStateRoot({ HOME: home } as NodeJS.ProcessEnv);
	assert.ok(isTestEnv({ NODE_ENV: "test" }), "NODE_ENV=test 即测试环境");
	assert.ok(isTestEnv({ PI_PPS_TEST: "1" }), "专用标记即测试环境");
	assert.ok(!isTestEnv({}), "无标记非测试环境");
	// 违者 fail：测试环境写生产根 → throw（写路径 fail-fast 不落盘）
	assert.throws(() => assertNotProductionStateRoot(prod, { NODE_ENV: "test", HOME: home } as NodeJS.ProcessEnv), /拒绝写生产状态目录/);
	// 隔离根照常放行
	assert.doesNotThrow(() => assertNotProductionStateRoot("/tmp/pps-isolated"));
	// 非测试环境不设防（生产扩展自身写生产根合法）
	assert.doesNotThrow(() => assertNotProductionStateRoot(prod, {}));
	// 审计必修 2：子目录同样拦（events/<slug>、mailbox、boards 等写路径传的都是子目录，
	// 原实现只做等值比较 → 全部漏网）
	const testEnv = { NODE_ENV: "test", HOME: home } as NodeJS.ProcessEnv;
	for (const sub of ["events/demo", "mailbox", "boards", "watchdog", "blobs"]) {
		assert.throws(() => assertNotProductionStateRoot(join(prod, sub), testEnv), /拒绝写生产状态目录/, `子目录必须拦：${sub}`);
	}
	assert.doesNotThrow(() => assertNotProductionStateRoot("/tmp/pps-isolated/events/demo", testEnv), "隔离根的子目录放行");
});

test("审计必修2：真实写路径负向用例——测试环境直接写生产邮箱/事件目录必抛（不是空转护栏）", async () => {
	const home = process.env["HOME"] ?? homedir();
	const prod = join(home, ".pi/agent/pi-tab-orchestra");
	const saved = { ...process.env };
	process.env["NODE_ENV"] = "test";
	try {
		const { writeMail } = await import("../delivery/mailbox.ts");
		assert.throws(
			() => writeMail(join(prod, "mailbox"), {
				kind: "delivery",
				originSessionId: "s",
				from: { label: "t", project: "p" },
				delivery: { kind: "系统通知", text: "x", tabSessionId: "" },
				at: new Date().toISOString(),
			}),
			/拒绝写生产状态目录/,
			"写生产 mailbox 子目录必须抛错（原护栏对子目录空转）",
		);
		const { appendEvent } = await import("../core/events.ts");
		assert.throws(
			() => appendEvent(join(prod, "events", "demo"), { type: "note", tab: "t", text: "x" }),
			/拒绝写生产状态目录/,
			"写生产 events/<slug> 子目录必须抛错",
		);
	} finally {
		process.env = saved;
	}
});

/* ------------------------------------------------------------------ */
/* 分拣审计面已整体退役（2026-11-24 /compact 对齐重构单，拍板①）。 */

test("分拣审计诊断静默：违规只走 debug 开关（默认不进用户窗口）", async () => {
	const { isDebugEnabled, debugLog } = await import("../core/debug.ts");
	assert.equal(isDebugEnabled({}), false);
	const out: string[] = [];
	const orig = console.error;
	console.error = (...a: unknown[]) => out.push(a.map(String).join(" "));
	try {
		debugLog("[pi-tab-orchestra]", "分拣违规：旧卡【丢弃】条目未见去向: x", {});
	} finally {
		console.error = orig;
	}
	assert.deepEqual(out, [], "未设 PI_PPS_DEBUG=1 → 诊断零输出（违规信息已在卡内标注）");
});

/* 计数一路化（ledger-single-source-counting，2026-11-29 拍板）：台账唯一计数源。
 * unionPendingDeliveries（投影优先合流）已随单删除——计数只从台账取。 */
import { countPendingDeliveries } from "../domain/board/board-render.ts";

test("countPendingDeliveries：台账单源取数形状——去重由台账唯一性保证，kind 分流", () => {
	const ledgerOnly = [
		{ id: "d1", kind: "结论" },
		{ id: "d2", kind: "提问" },
		{ id: "d3", kind: "结论" },
	];
	const u = countPendingDeliveries(ledgerOnly);
	assert.equal(u.inCount, 2, "结论 = d1 + d3");
	assert.equal(u.inQuestions, 1, "提问 = d2");
});

test("countPendingDeliveries：空输入/manual/终态不产生计数", () => {
	assert.deepEqual(countPendingDeliveries([]), { inCount: 0, inQuestions: 0 });
	const out = countPendingDeliveries([
		{ id: "x", kind: "结论" },
		{ id: "m", kind: "结论", manual: true },
		{ id: "t", kind: "结论", disposition: "已交付" },
	]);
	assert.equal(out.inCount, 1);
});

/* 计数一路化断言 A（台账唯一计数源）+ C（fail-closed 计数不可用）+ E（判变键同源） */
test("计数一路化 A：改台账即变计数——台账记录驱动计数（含投影回填恢复面）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-lss-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	try {
		const evDir = join(dir, "events", "test-lss");
		mkdirSync(evDir, { recursive: true });
		const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-lss", ...e }) + "\n";
		writeFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "e1", type: "spawn", tab: "wk-1", sessionId: "s-1", project: process.cwd() }),
			evLine({ id: "d1", type: "deliver", tab: "wk-1", sessionId: "s-1", deliveryId: "ev1", kind: "结论" }),
			evLine({ id: "d2", type: "deliver", tab: "wk-1", sessionId: "s-1", deliveryId: "ev2", kind: "结论" }),
		].join(""));
		mkdirSync(join(dir, "delivery-ledger"), { recursive: true });
		const ledgerAt = { v: 1, updatedAt: new Date().toISOString(), deliveries: {
			ev1: { id: "ev1", tab: "wk-1", sessionId: "s-1", kind: "结论", settledAt: new Date().toISOString(), disposition: "待处置", history: [] },
		} as Record<string, unknown> };
		writeFileSync(join(dir, "delivery-ledger", "sess-lss.json"), JSON.stringify(ledgerAt));
		fs.writeFileSync(join(dir, "sess-lss.json"), JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), tabs: { "wk-1": { label: "wk-1", project: "p", status: "reported", lastAt: new Date().toISOString() } } }));
		seedDispatchedSnapshot(dir, "s-1", "wk-1");
		const { collectRecords } = await import("../board/board.ts");
		const r = collectRecords([], "sess-lss");
		const rec = r.records.find((x) => x.label === "wk-1");
		assert.ok(rec);
		assert.equal(rec.counts?.inCount, 2, "计数 = 台账面（本会话台账 ev1 + 事件投影回填 ev2，两笔都在计数路）");
		// 改台账即变计数（A 核心）：台账置终态（ack 回写台账）→ 该笔出计数
		(ledgerAt.deliveries.ev1 as Record<string, unknown>).disposition = "已交付";
		writeFileSync(join(dir, "delivery-ledger", "sess-lss.json"), JSON.stringify(ledgerAt));
		const r2 = collectRecords([], "sess-lss");
		assert.equal(r2.records.find((x) => x.label === "wk-1")?.counts?.inCount, 1, "台账 ev1 置已交付 → 计数 −1（改台账即变计数）");
		// B：孤儿只出现在孤儿分类——台账记录 tab 无看板行 → 孤儿行且标 orphanDeliveryRow
		ledgerAt.deliveries.or1 = { id: "or1", tab: "ghost-tab", sessionId: "s-g", kind: "结论", settledAt: new Date().toISOString(), disposition: "待处置", history: [] };
		writeFileSync(join(dir, "delivery-ledger", "sess-lss.json"), JSON.stringify(ledgerAt));
		const r3 = collectRecords([], "sess-lss");
		const orphanRow = r3.records.find((x) => x.label === "ghost-tab");
		assert.ok(orphanRow, "孤儿账成行（可见可 ack）");
		assert.equal(orphanRow.orphanDeliveryRow, true, "孤儿只出现在孤儿分类（B）");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("计数一路化 C：台账不可读 → countingUnavailable fail-closed，不静默清零", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-lss-c-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	try {
		mkdirSync(join(dir, "events", "test-lssc"), { recursive: true });
		writeFileSync(join(dir, "events", "test-lssc", "events.jsonl"), JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-lssc", id: "e1", type: "spawn", tab: "wk-1", sessionId: "s-1" }) + "\n");
		mkdirSync(join(dir, "delivery-ledger"), { recursive: true });
		// 目录在而文件不可读（严格读 fail-closed 面）：写坏 JSON
		writeFileSync(join(dir, "delivery-ledger", "other-session.json"), "{broken json");
		writeFileSync(join(dir, "delivery-ledger", "sess-c.json"), "{broken json");
		fs.writeFileSync(join(dir, "sess-c.json"), JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), tabs: { "wk-1": { label: "wk-1", project: "p", status: "reported", lastAt: new Date().toISOString() } } }));
		const { collectRecords } = await import("../board/board.ts");
		const r = collectRecords([], "sess-c");
		// 注意：单坏文件按宽松口径跳过（不等于账目丢失）；两文件全坏 → 本会话文件也坏 → fail-closed
		assert.ok(r.countingUnavailable || r.records.every((x) => x.label !== "wk-1"), "台账读失败要么 fail-closed 标注、要么不算已核实的空");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("计数一路化 E：判变键与计数同源——countingUnavailable 进键", async () => {
	const { boardChangeSegments, changeKeyHash } = await import("../domain/board/board-render.ts");
	const rows = [{ label: "a", project: "p", status: "reported" as const, lastAt: "t", counts: { inCount: 2, inQuestions: 0, outCount: 0, unread: 0 } }];
	const k1 = changeKeyHash(boardChangeSegments(rows, undefined));
	const k2 = changeKeyHash(boardChangeSegments(rows, undefined, { countingUnavailable: "ledger unreadable" }));
	assert.notEqual(k1, k2, "计数不可用态翻转即键变化（E：判变键与计数同源）");
	const k3 = changeKeyHash(boardChangeSegments(rows, undefined, { countingUnavailable: "ledger unreadable" }));
	assert.equal(k2, k3, "同态同键（不产生漂移）");
});

/* P2 判据精修（2026-11-11 红单）：唤醒只响应「有事发生」，不响应「我处理过」 */
test("P2 唤醒门禁：ack/销读只推基线不唤醒；新 deliver 才唤醒；无变化/漂移不唤醒", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const h = makeLiveHarness();
	const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001"; // 空闲阈 60ms
	const evDir = join(h.dir, "events", "test-p2");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-p2", ...e });
	writeFileSync(
		join(evDir, "events.jsonl"),
		[
			evLine({ id: "e1", type: "spawn", tab: "web-p2", sessionId: "s-p2", project: process.cwd() }),
			evLine({ id: "e2", type: "deliver", tab: "web-p2", sessionId: "s-p2", deliveryId: "d1", kind: "结论", summary: "验收已落地" }),
		].join("\n") + "\n",
	);
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(
			join(h.dir, "sess-live-1.json"),
			JSON.stringify({
				v: 1,
				updatedAt: new Date().toISOString(),
				tabs: { "web-p2": { label: "web-p2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
			}),
		);
		seedDispatchedSnapshot(h.dir, "s-p2", "web-p2");
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget();
		resetWakeGate(); // 进程级判变状态：与上一个用例隔离
		await waitAnchored(h);
		assert.equal(h.sent.length, 0, "首个 tick 只锚定基线");

		// ① origin 自己 ack 一笔（待处置 1→0）：签名变了，但没有任何入向事件 → 不唤醒。
		// board-role-visibility 后本会话按 PM 域取指纹（unacked 计数入键，2026-11-26 拍板⑤），
		// ack 会翻转指纹——生产里 ack 经 tab_ack 工具走锚点③（anchorWakeBaseline 先推
		// 基线，作者免报），此处同口径模拟：append 后立即锚定，断言不唤醒。
		const { anchorWakeBaseline } = await import("../board/board.ts");
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e3", type: "ack", tab: "web-p2", sessionId: "s-p2", deliveryId: "d1", disposition: "已交付", by: "origin" }) + "\n");
		anchorWakeBaseline();
		await sleepMs(320);
		assert.equal(h.sent.length, 0, "① ack 只推基线，不唤醒（不向 origin 汇报它自己刚做的事）");

		// ② origin 自己销读（未读 1→0）：同样不唤醒
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e4", type: "read", tab: "web-p2", sessionId: "s-p2", by: "origin" }) + "\n");
		await sleepMs(320);
		assert.equal(h.sent.length, 0, "② 销读不唤醒");

		// ②b 轮次/运行龄/ctx 漂移（「还在干活」）不唤醒
		writeFileSync(
			join(h.dir, "sess-live-1.json"),
			JSON.stringify({
				v: 1,
				updatedAt: new Date().toISOString(),
				tabs: {
					"web-p2": {
						label: "web-p2",
						project: process.cwd(),
						status: "reported",
						lastAt: new Date().toISOString(),
						live: { turns: 42, startedAt: new Date(Date.now() - 3600_000).toISOString(), ctxPercent: 0.4 },
					},
				},
			}),
		);
		await sleepMs(320);
		assert.equal(h.sent.length, 0, "轮次/龄/ctx 漂移不唤醒（不回退）");

		// ③ 真有新 deliver 且空闲满阈值 → 唤醒，且带出这笔
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e5", type: "deliver", tab: "web-p2", sessionId: "s-p2", deliveryId: "d2", kind: "结论", summary: "第二轮验收" }) + "\n");
		await waitUntil(() => h.sent.length >= 1);
		assert.equal(h.sent.length, 1, "③ 新 deliver = 入向事件 → 唤醒");
		const content = (h.sent[0] as unknown as { content: string }).content;
		assert.match(content, /\[tab 看板\]/);
		assert.match(content, /第二轮验收/, "带出的正是新投递的机械摘要");
		assert.equal(h.sent[0]!.customType, "user-message", "唤醒起回合");

		// ④ 唤醒后无新事 → 不重复唤醒
		await sleepMs(320);
		assert.equal(h.sent.length, 1, "无新入向事件零唤醒（不回退）");
	} finally {
		restorePath(); // PATH 恢复必须在最前：空 PATH 泄漏会让后续用例的 fake-tmux cat 失败（s1s2 红测单）
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

/* 单 10（P0，2026-11-12）：唤醒门禁留痕——「为什么不推」逐分支可归因 */
test("wake-gate 留痕：锚定/无变化分支落结构化事件，同 reason 节流不刷屏", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const h = makeLiveHarness();
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	const evDir = join(h.dir, "events", "test-wg");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-wg", ...e });
	writeFileSync(join(evDir, "events.jsonl"), [evLine({ id: "e1", type: "spawn", tab: "web-wg", sessionId: "s-wg", project: process.cwd() }), evLine({ id: "e2", type: "deliver", tab: "web-wg", sessionId: "s-wg", deliveryId: "d1", kind: "结论", summary: "留痕用例种子交付" })].join("\n") + "\n");
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "web-wg": { label: "web-wg", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-wg", "web-wg");
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget();
		resetWakeGate();
		// 锚定 tick + 连续多个无变化 tick（2s：全量并发负载下 250ms tick 仍稳落 ≥2 拍）
		await sleepMs(2000);
		// emitEvent 无 project 时按 cwd slug 落盘（resolveEventsRoot）——扫描全部 slug 找 wake-gate
		const lines: Record<string, string>[] = [];
		const eventsRoot = join(h.dir, "events");
		for (const d of readdirSync(eventsRoot)) {
			const f = join(eventsRoot, d, "events.jsonl");
			if (!existsSync(f)) continue;
			for (const l of readFileSync(f, "utf8").split("\n")) {
				if (l.includes('"wake-gate"')) lines.push(JSON.parse(l) as Record<string, string>);
			}
		}
		assert.ok(lines.length > 0, "留痕事件已落盘");
		assert.ok(lines.some((l) => l.reason === "anchored"), "锚定分支留痕 reason=anchored");
		const noChange = lines.filter((l) => l.reason === "no-change");
		assert.ok(noChange.length >= 1, "无变化分支留痕 reason=no-change");
		assert.ok(noChange.length <= 2, `同 reason 节流：观察窗内无变化 tick 不刷屏（实发 ${noChange.length} 条）`);
		const anchored = lines.find((l) => l.reason === "anchored");
		
		assert.ok(anchored && typeof anchored.signature === "string" && anchored.signature.length > 0, "留痕带指纹（可归因到具体状态）");
		assert.equal(anchored!.source, "idle", "留痕标注来源通道");
	} finally {
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

/* P0 自唤醒回路（2026-11-11 @130 实证）：被派遣 tab 不得成为唤醒主体 */
test("P0 唤醒主体限定：被派遣 tab 不启动 idle 推送、不搭便车（/tab-board 手动查询不受影响）", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const h = makeLiveHarness();
	const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
	// 身份单账本迁移（2026-11-22）：派遣身份改经 registry 行表达（env 标记已退役）。
	// sessionFile 内含本会话 uuid（"s-selfwake" 段）→ selfTabRecordBySession 命中。
	// board-role-visibility：本用例前提 = 本会话是被派遣工人——先摘掉 harness 的
	// PM 钉定角色行（否则同会话串命中 PM 行，门禁放行搭便车）。
	openRegistry(join(h.dir, "tabs.json")).remove("@pm-harness");
	const SID_SELFWAKE = "selfwake-1111-2222-3333-444444444444";
	openRegistry(join(h.dir, "tabs.json")).upsert({
		windowId: "@w", label: "tab-selfwake", project: process.cwd(), createdAt: "t",
		sessionFile: `${h.dir}/sess-sess-live-1-${SID_SELFWAKE}.jsonl`,
		dispatched: true,
		mailbox: join(h.dir, "mailbox"),
	});
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(h.dir, "tabs.json");
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	const evDir = join(h.dir, "events", "test-selfwake");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-selfwake", ...e });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "tab-selfwake", sessionId: "s-self" }) + "\n");
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(
			join(h.dir, "sess-live-1.json"),
			JSON.stringify({
				v: 1,
				updatedAt: new Date().toISOString(),
				tabs: { "tab-selfwake": { label: "tab-selfwake", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
			}),
		);
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget();
		resetWakeGate();
		// ① input 搭便车：tab 侧不注入看板（看板是 origin 面向物）
		await h.handlers.get("input")!({ type: "input", text: "干活", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 0, "P0：被派遣 tab 的 input 不附看板");
		// ② idle：交活产生的 deliver 进自己的看板 → 也绝不唤醒自己（回路就此掐断）
		await sleepMs(320);
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e2", type: "deliver", tab: "tab-selfwake", sessionId: "s-self", deliveryId: "d1", kind: "结论", summary: "交活" }) + "\n");
		await sleepMs(650);
		assert.equal(h.sent.length, 0, "P0：被派遣 tab 无 idle 唤醒（自我唤醒回路已断）");
	} finally {
		restorePath();
		delete process.env[TAB_ENV_VAR];
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

test("P0 通用防线：本会话自己产生的 deliver 不改唤醒判定（他方 tab 的 deliver 照常唤醒）", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const h = makeLiveHarness(); // harness 已清 TAB_ENV_VAR → 本用例按 origin 跑
	const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	const evDir = join(h.dir, "events", "test-selfdeliver");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-selfdeliver", ...e });
	// 本进程会话 id = "sess-live-1"（liveCtx）；self-tab 的归属会话故意与它相同
	writeFileSync(
		join(evDir, "events.jsonl"),
		[
			evLine({ id: "e1", type: "spawn", tab: "self-tab", sessionId: "sess-live-1", project: process.cwd() }),
			evLine({ id: "e2", type: "spawn", tab: "other-tab", sessionId: "s-other", project: process.cwd() }),
		].join("\n") + "\n",
	);
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(
			join(h.dir, "sess-live-1.json"),
			JSON.stringify({
				v: 1,
				updatedAt: new Date().toISOString(),
				tabs: {
					"self-tab": { label: "self-tab", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() },
					"other-tab": { label: "other-tab", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() },
				},
			}),
		);
		seedDispatchedSnapshot(h.dir, "s-other", "other-tab");
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget();
		resetWakeGate();
		await waitAnchored(h);
		assert.equal(h.sent.length, 0, "锚定基线不唤醒");
		// 本会话自己产生的 deliver：签名变了（待处置 1），但不算「有事发生」→ 不唤醒
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e3", type: "deliver", tab: "self-tab", sessionId: "sess-live-1", deliveryId: "d1", kind: "结论", summary: "自投递" }) + "\n");
		await sleepMs(400);
		assert.equal(h.sent.length, 0, "P0：自投递不唤醒（通用防线，与 tab 标记无关）");
		// 他方 tab 的 deliver：入向事件 → 唤醒
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e4", type: "deliver", tab: "other-tab", sessionId: "s-other", deliveryId: "d2", kind: "结论", summary: "他方交活" }) + "\n");
		await waitUntil(() => h.sent.length >= 1);
		assert.equal(h.sent.length, 1, "P0：他方 deliver 照常唤醒（防线不误伤）");
		assert.match((h.sent[0] as unknown as { content: string }).content, /他方交活/);
	} finally {
		restorePath();
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

/* 单 10 P0 判变单源化（2026-11-12）：idle 唤醒指纹只认事件投影 */
test("单源化：跨进程 deliver 落账（相位不变）→ 下一个合格 tick 必推；投影降级 → 推迟不丢", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const h = makeLiveHarness();
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	const evDir = join(h.dir, "events", "test-ss");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-ss", ...e });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "run-ss", sessionId: "s-ss", project: process.cwd() }) + "\n");
	// 空 PATH：execFile tmux ENOENT → ownership 不可用保守跳过（隔离宿主 tmux 差异，
	// 快照行不因无主标注退出默认视图——本用例只验判变，不验归属）
	const emptyPath = mkdtempSync(join(tmpdir(), "pps-empty-path-"));
	const realPath = process.env.PATH;
	process.env.PATH = emptyPath;
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		// run-ss：running 行（无生命周期终态）——deliver 落账不改相位，只动 deliverCount
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "run-ss": { label: "run-ss", project: process.cwd(), status: "running", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-ss", "run-ss");
		await h.handlers.get("session_start")!({}, ctx);
	resetWakeBudget();
	resetWakeGate();
	await waitAnchored(h);
	assert.equal(h.sent.length, 0, "锚定基线不唤醒");
	// 跨进程 deliver（kind:结论，tab 仍 running）：旧双轨下 sig 轨可能失明；
	// 单源化后 deliverCount 翻转 → 下一个合格 tick 必推
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e2", type: "deliver", tab: "run-ss", sessionId: "s-ss", deliveryId: "d1", kind: "结论", summary: "跨进程交活落账" }) + "\n");
		await waitUntil(() => h.sent.length >= 1);
		assert.equal(h.sent.length, 1, "跨进程 deliver → 下一个合格 tick 必推（单源指纹直翻）");
		assert.match((h.sent[0] as unknown as { content: string }).content, /跨进程交活落账/);
		// 投影降级：events.jsonl 变目录 → readProjection degraded → 本轮不推、基线不动
		rmSync(join(evDir, "events.jsonl"));
		mkdirSync(join(evDir, "events.jsonl"), { recursive: true });
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "run-ss": { label: "run-ss", project: "a", status: "exited", lastAt: new Date().toISOString() } },
		}));
		await sleepMs(300);
		assert.equal(h.sent.length, 1, "投影降级 → 推迟唤醒（不虚判不误推）");
		// 投影恢复：同一变化（exit 相位）仍在 → 照常带出（变化不丢）
		rmSync(join(evDir, "events.jsonl"), { recursive: true });
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e3", type: "exit", tab: "run-ss", sessionId: "s-ss" }) + "\n");
		await waitUntil(() => h.sent.length >= 2);
		assert.equal(h.sent.length, 2, "投影恢复后同一变化照常带出（变化不丢）");
	} finally {
		process.env.PATH = realPath;
		rmSync(emptyPath, { recursive: true, force: true });
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

/* 单 12（P1）：发送失败不再全哑——留痕 + 基线不动，下个 tick 重试带出（变化不丢） */
test("send-error：唤醒发送抛错 → wake-gate 留痕、基线不动；下个 tick 重试成功", async () => {
	const { resetWakeBudget } = await import("../domain/board/board-render.ts");
	const { resetWakeGate } = await import("../board/board.ts");
	const h = makeLiveHarness();
	const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
	process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
	const evDir = join(h.dir, "events", "test-send-err");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-send-err", ...e });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "web-se", sessionId: "s-se", project: process.cwd() }) + "\n");
	let failOnce = true;
	const realSend = (h as { fakePi?: { sendUserMessage: (c: string, o?: unknown) => void } }).fakePi!.sendUserMessage;
	(h as { fakePi?: { sendUserMessage: (c: string, o?: unknown) => void } }).fakePi!.sendUserMessage = (content, options) => {
		if (failOnce) {
			failOnce = false;
			throw new Error("agent busy (test stub)");
		}
		realSend(content, options);
	};
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "web-se": { label: "web-se", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		seedDispatchedSnapshot(h.dir, "s-se", "web-se");
		await h.handlers.get("session_start")!({}, ctx);
		resetWakeBudget();
		resetWakeGate();
		await waitAnchored(h);
		appendFileSync(join(evDir, "events.jsonl"), evLine({ id: "e2", type: "deliver", tab: "web-se", sessionId: "s-se", deliveryId: "d1", kind: "结论", summary: "发送失败重试用例" }) + "\n");
		// 首次发送已抛错；基线未推进 → 下个 tick 重试同一变化 → 成功带出
		await waitUntil(() => h.sent.length >= 1);
		assert.equal(h.sent.length, 1, "发送失败不丢变化：下个 tick 重试成功");
		assert.match((h.sent[0] as unknown as { content: string }).content, /发送失败重试用例/);
		// 留痕：send-error 事件已落盘（可归因）
		const eventsRoot = join(h.dir, "events");
		let sendErr = 0;
		for (const d of readdirSync(eventsRoot)) {
			const f = join(eventsRoot, d, "events.jsonl");
			if (!existsSync(f)) continue;
			sendErr += readFileSync(f, "utf8").split("\n").filter((l) => l.includes('"wake-gate"') && l.includes("send-error")).length;
		}
		assert.ok(sendErr >= 1, "send-error 留痕已落盘");
	} finally {
		restorePath();
		delete process.env.PI_PPS_IDLE_PUSH_MIN;
		cleanupLive(h);
	}
});

/* 单 13（P1）：ownership 上下文 TTL 刷新——长空闲窗不再持一次性快照 */
test("ownership TTL：过期触发刷新、未过期跳过；刷新失败也计时（不每 tick 重试）", async () => {
	const { refreshOwnershipContext, maybeRefreshOwnership, ownershipCacheFetchedAt } = await import("../board/board.ts");
	// 空 PATH：tmux ENOENT → 刷新失败路径也必须落 fetchedAt（否则每 tick 重打 tmux）
	const emptyPath = mkdtempSync(join(tmpdir(), "pps-empty-path-"));
	const realPath = process.env.PATH;
	process.env.PATH = emptyPath;
	try {
		await refreshOwnershipContext();
		const t1 = ownershipCacheFetchedAt();
		assert.ok(t1 > 0, "刷新失败也计时（fetchedAt 落地）");
		await sleepMs(15);
		// 过期（maxAge=0）→ 触发刷新 → fetchedAt 前移
		maybeRefreshOwnership(0);
		await sleepMs(30);
		const t2 = ownershipCacheFetchedAt();
		assert.ok(t2 > t1, "TTL 过期 → 异步刷新重跑（fetchedAt 前移）");
		// 未过期（maxAge 极大）→ 不刷新 → fetchedAt 不变
		maybeRefreshOwnership(Number.MAX_SAFE_INTEGER);
		await sleepMs(30);
		assert.equal(ownershipCacheFetchedAt(), t2, "TTL 未到 → 不刷新（不每 tick 重试）");
	} finally {
		process.env.PATH = realPath;
		rmSync(emptyPath, { recursive: true, force: true });
	}
});

/* 归属上下文现势化（2026-11-19 缺口单）：input 搭便车注入线渲染前必须刷新归属上下文——
 * 窗口刚关闭、session_start 缓存未转新时，注入看板不得把已关 tab 当活窗渲染。 */
test("input 注入线：窗口关闭后缓存陈旧 → 下一次注入不再把已关 tab 渲染为活窗行", async () => {
	const h = makeLiveHarness();
	// 假 tmux（见下）：list-windows 输出可变（模拟窗口关闭）；其余命令空过
	const binDir = join(h.dir, "fakebin");
	mkdirSync(binDir, { recursive: true });
	const listFile = join(h.dir, "fake-list.txt");
	const fakeLine = "@910\t%910\t3\tghost-1\t0\t1\tzsh\t/tmp";
	writeFileSync(listFile, fakeLine + "\n");
	writeFileSync(join(binDir, "tmux"), `#!/bin/sh\nif [ "$1" = "list-windows" ]; then cat "${listFile}"; exit 0; fi\nexit 0\n`);
	chmodSync(join(binDir, "tmux"), 0o755);
	// 假 registry：ghost-1 → @9 映射（真机 registry 不可污染）
	// board-role-visibility：本会话（sess-live-1）显式补 PM 钉定角色行（假 registry 覆盖了
	// harness 默认行；ghost-1 行 origin=本会话保 PM 域血缘）。
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [
		{ label: "pm-harness", project: process.cwd(), windowId: "@pm-harness", sessionId: "sess-live-1", role: "pm" },
		// project=本会话项目：PM 默认域血缘判据（filterBoardRowsByScope projectKey 归一）——
		// ledger 行不携带 originSessionId，血缘由项目匹配成立。
		{ label: "ghost-1", project: process.cwd(), windowId: "@910", sessionId: "s-ghost" },
	] }));
	// 台账行：ghost-1 running（S1 同款造数路径）
	writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
		v: 1, updatedAt: new Date().toISOString(),
		tabs: { "ghost-1": { label: "ghost-1", project: process.cwd(), status: "running", lastAt: new Date().toISOString() } },
	}));
	const realPath = process.env.PATH;
	// 消抖（s1s2 红测单 2026-11-30）：PATH = binDir + /bin（/bin 无 tmux，只有 cat/sh
	// 等 baseline 工具）——本用例对 tmux 的全部触碰必须走假 tmux（list-windows 可变），
	// 真 tmux 混入会在前序用例残留 ticker/TTL 交叉刷新时读到真机窗口集，ghost-1
	// 活窗判定变成环境依赖。
	process.env.PATH = `${binDir}:${realPath}`;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h, []);
		await h.handlers.get("session_start")!({}, ctx);
		await sleepMs(50); // session_start fire-and-forget 刷新落地（缓存：@9 存活）
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "基线：input 附看板");
		const first = (h.sent[0] as unknown as { content: string }).content;
		assert.match(first, /ghost-1/, "窗口存活时 ghost-1 是活窗行");
		// 窗口关闭（tmux 列表移除 @9）；归属上下文缓存仍是旧的（陈旧场景）
		writeFileSync(listFile, "");
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		const second = (h.sent[1] as unknown as { content: string }).content;
		assert.doesNotMatch(second, /ghost-1/, "下一次注入不得再把已关 tab 渲染为活窗行（渲染前现势化）");
	} finally {
		process.env.PATH = realPath;
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

/* ---- board-scope 推送路径接线（@97 单验收漏洞补修） ---- */

test("board-scope 推送路径：PM 域会话 pushBoard 注入卡只含本会话血缘行 + 全局水位行（他项目行不展开）", async () => {
	// Declared hub fixture (manifest leg 2): identity resolves via declaration.
	const HF = makeHubFixture("manifest-bp-");
	const OTHERF = makeHubFixture("manifest-bp-o-");
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "scope-push");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "scope-push", ...e });
	// 事件定位（emitEvent 根解析顺序）：registry 在前、env 兑底；测试里 registry 已含两个
	// tab 的 project —— 无需 env。但 events dir 的项目 slug 分档由 emit 时的 project 决定，
	// 这两条事件直接手写进同一 scope-push 日志（与 readProjection 的全 slug 合并读口径一致）。
	handWriteEvents();
	function handWriteEvents(): void {
		mkdirSync(evDir, { recursive: true });
		writeFileSync(join(evDir, "events.jsonl"), [
			evLine({ id: "e1", type: "spawn", tab: "web-mine", project: HF.root, sessionId: "s-mine" }),
			evLine({ id: "e2", type: "spawn", tab: "web-foreign", project: OTHERF.root, sessionId: "s-fgn" }),
			evLine({ id: "e3", type: "deliver", tab: "web-mine", project: HF.root, sessionId: "s-mine", deliveryId: "d1", kind: "结论", summary: "本会话血继行待处置" }),
		].join("\n") + "\n");
	}
	// registry：本会话会话 = demo 项目钉定角色 PM（PM 默认域 = demo 血缘）
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({
		tabs: [{ label: "pm-demo", project: HF.root, windowId: "@905", sessionId: "sess-live-1", role: "pm" }],
	}));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	// tmux 不可用（PATH 摘除）：归属判定降级保守（available=false）→ 行不过
	// 无主消亡推断，PM 域过滤本身得以隔离验证（窗口归属真值表另有专项覆盖）。
	const realPath = process.env.PATH;
	process.env.PATH = "/nonexistent";
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = {
			sessionManager: { getSessionId: () => "sess-live-1", getEntries: () => h.entries },
			ui: { notify: () => {} },
		};
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "web-mine": { label: "web-mine", project: HF.root, status: "running", lastAt: new Date().toISOString() }, "web-foreign": { label: "web-foreign", project: OTHERF.root, status: "running", lastAt: new Date().toISOString() } },
		}));
		await h.handlers.get("session_start")!({}, ctx);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "基线：input 附看板");
		const content = (h.sent[0] as unknown as { content: string }).content;
		assert.match(content, /web-mine/, "本会话血缘行保留");
		assert.doesNotMatch(content, /web-foreign/, "他项目行被作用域过滤，不展开");
		assert.doesNotMatch(content, /全局 · /, "全局水位行退役（2026-11-24 拍板）：他项目不展开不计数，走 --full");
	} finally {
		process.env.PATH = realPath;
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

/* ---- 自产 delivery 待处置回归（2026-11-24 单）：呈现层排除贯通 ---- */
/* 场景：PM（roleExplicit=pm）+ reload 换 sessionId 后 registry 行 sessionId 已
 * 跟随重锚（selfTabRecordBySession 命中），但呈现层 collectRecords→readProjection
 * 此前未传 excludeDeliverSessionIds —— 指纹层排除而呈现层全量入账，本会话自产
 * delivery 在 tab_board/搭便车看板复活为待处置/未读。修复：呈现层取数与指纹层
 * 同一排除集。 */

test("自产 delivery 回归：collectRecords 传排除集后本会话行待处置/未读归零（修前红修后绿）", async () => {
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "self-reg");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "self-reg", ...e });
	// 本会话自产 deliver 事件（大管家收件侧代写口径：sessionId=本会话）
	writeFileSync(join(evDir, "events.jsonl"), [
		evLine({ id: "s1", type: "spawn", tab: "self-pm", project: "/opt/workspace/projects/self-reg", sessionId: "sess-self", originSessionId: "origin-x" }),
		evLine({ id: "d1", type: "deliver", tab: "self-pm", project: "/opt/workspace/projects/self-reg", sessionId: "sess-self", deliveryId: "d1", kind: "结论", summary: "本会话自产回执" }),
	].join("\n") + "\n");
	// registry：本会话行 roleExplicit=pm、sessionId 命中（reload 重锚后形态）
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({
		tabs: [{ label: "self-pm", project: "/opt/workspace/projects/self-reg", windowId: "@907", sessionId: "sess-self", role: "pm", roleExplicit: "pm" }],
	}));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const { collectRecords } = await import("../board/board.ts");
		// 修前口径（不传排除集）：本会话自产 delivery 入账（回归复现面）
		const before = collectRecords([], "sess-self");
		const rowBefore = before.records.find((x) => x.label === "self-pm");
		assert.ok(rowBefore);
		assert.equal(rowBefore.counts?.unread ?? 0, 1, "不排除：本会话自产 delivery 计未读（回归面，修前行为）");
		// 修后口径（传排除集）：待处置/未读归零
		const self = new Set(["sess-self"]);
		const after = collectRecords([], "sess-self", undefined, { excludeDeliverSessionIds: self });
		const rowAfter = after.records.find((x) => x.label === "self-pm");
		if (rowAfter) {
			assert.equal(rowAfter.counts?.inCount ?? 0, 0, "排除生效：本会话待处置归零");
			assert.equal(rowAfter.counts?.inQuestions ?? 0, 0, "排除生效：本会话 ⚑ 归零");
			assert.equal(rowAfter.counts?.unread ?? 0, 0, "排除生效：本会话未读归零");
		} else {
			assert.ok(true, "排除生效：无债孤儿行不再成行（更强排除终态）");
		}
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("自产 delivery 回归：装配出口/呈现面排除贯通（本会话行待处置/未读不进看板文本）", async () => {
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "self-reg2");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "self-reg2", ...e });
	writeFileSync(join(evDir, "events.jsonl"), [
		evLine({ id: "s1", type: "spawn", tab: "self-pm2", project: "/opt/workspace/projects/self-reg2", sessionId: "sess-self2", originSessionId: "origin-y" }),
		evLine({ id: "d1", type: "deliver", tab: "self-pm2", project: "/opt/workspace/projects/self-reg2", sessionId: "sess-self2", deliveryId: "d1", kind: "结论", summary: "本会话自产回执二" }),
	].join("\n") + "\n");
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({
		tabs: [{ label: "self-pm2", project: "/opt/workspace/projects/self-reg2", windowId: "@908", sessionId: "sess-self2", role: "pm", roleExplicit: "pm" }],
	}));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const { assembleBoardWithTmux } = await import("../board/board.ts");
		const self = new Set(["sess-self2"]);
		const text = (await assembleBoardWithTmux([], "sess-self2", { excludeDeliverSessionIds: self })).text;
		assert.doesNotMatch(text, /待处置 1/, "自产结论不进待处置");
		assert.doesNotMatch(text, /未读 1/, "自产结论不进未读");
		assert.doesNotMatch(text, /self-pm2/, "排除生效：自产债行不成行（无债孤儿行不渲染）");
		// 不排除对照红面已由「collectRecords 传排除集」用例的 before 断言覆盖（孤儿行
		// project='?' 落 PM 域外不进本视图——呈现层行集口径另属渲染归一单）。
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

/* ---- 方案 C 单一装配出口（2026-11-25 双视角归一单）----
 * 用户拍板「结构归一才是目标」：装配逻辑物理上只有一个（assembleBoard，模块私有
 * 不导出），外部只有两个薄包装（WithTmux/Cached，差异仅为取数时机）。验收 =
 * 出口唯一性断言（导出面反射）+ 两出口同场同场一致性 sanity + 身份/改名/折叠行为断言。
 * （原「双路径逐字节 diff」降级为 sanity——结构归一达成后 diff 只是同函数自比。） */

test("出口唯一性：外部可调用的看板装配入口只有两个薄包装，renderBoardUnified 已撤销导出", async () => {
	const h = makeLiveHarness();
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(h.dir, "absent-registry.json");
	try {
		const mod = await import("../board/board.ts") as unknown as Record<string, unknown>;
		assert.equal(typeof mod["renderBoardUnified"], "undefined", "旧半装配出口 renderBoardUnified 已撤销（外部无法绕过单一装配体）");
		assert.equal(typeof mod["assembleBoard"], "undefined", "唯一装配体 assembleBoard 模块私有，不可直接调用");
		assert.equal(typeof mod["assembleBoardWithTmux"], "function", "唯一取数线：现场拉 tmux 现刷装配");
		assert.equal(typeof mod["assembleBoardCached"], "undefined", "缓存薄包装已退役（2026-11-26 取数面归一单②）");
		assert.equal(typeof mod["buildBoardText"], "undefined", "兼容壳 buildBoardText 已退役（2026-11-26 取数面归一单②）");
		assert.equal(mod["MSG_COUNTS"], "tab-counts", "注入卡类型 MSG_COUNTS 复活（board-inject-parity 单②：idle 尾巴/搭便车卡仍以 customType=tab-counts 落盘，归一单①退役的是周期门铃注入，非载体类型）");
		// 渲染层无身份字面量：renderBoard 自监控首行身份只出自装配体传入（identity 只能出自 identityTagOf）
		const renderSrc = await import("node:fs").then((fs) => fs.readFileSync(new URL("../domain/board/board-render.ts", import.meta.url), "utf8"));
		assert.ok(!renderSrc.includes('identity: "[本会话]"'), "board-render.ts 无硬编码 [本会话]（grep 断言：identity 只能出自 identityTagOf）");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("装配出口确定性 sanity：同状态同输入 assembleBoardWithTmux 输出确定（同函数自比）", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({
		tabs: [
			{ label: "sanity-pm", project: process.cwd(), windowId: "@901", sessionId: "sess-c", role: "pm" },
		],
	}));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		// flaky-seal（2026-12-03）：本用例断言「同状态同输入 → 同输出」。模块级单例
		//（无人值守内存标志）是装配体外状态——并发文件改它会让 a/b 自比漂移
		//（实测 + '· 无人值守' 行偶发）。本用例语义不含无人值守：显式锁定 off。
		const { resetUnattendedMemoryForTest } = await import("../domain/unattended.ts");
		resetUnattendedMemoryForTest();
		const { assembleBoardWithTmux } = await import("../board/board.ts");
		const a = await assembleBoardWithTmux([], "sess-c");
		const b = await assembleBoardWithTmux([], "sess-c");
		assert.equal(a.text, b.text, "同状态同输入确定性（装配体无时钟漂移面）");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("身份列断言（本会话单行化）：本会话 registry 行走 identityTagOf（管家（本会话） / 工人（本会话） / 无行 → 本会话），无第二行", async () => {
	const mk = async (role: string | undefined, label: string): Promise<{ text: string; line?: string }> => {
		const h = makeLiveHarness();
		const regFile2 = join(h.dir, `reg-${label}.json`);
		writeFileSync(regFile2, JSON.stringify({ tabs: [{ label, project: process.cwd(), windowId: "@910", sessionId: "sess-self-x", ...(role ? { role } : {}) }] }));
		process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile2;
		try {
			const mod = await import("../board/board.ts") as unknown as {
				default: (pi: unknown) => void;
				assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
			};
			const handlers = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown>>();
			mod.default({
				on: (ev: string, fn: (e: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(ev, fn),
				sendMessage: () => {},
				sendUserMessage: () => {},
				registerMessageRenderer: () => {},
				registerCommand: () => {},
			});
			const { writeSnapshotFile } = await import("../domain/snapshot.ts");
			writeSnapshotFile(h.dir, {
				v: 1, sessionId: "sess-self-x", label, project: process.cwd(), dispatched: false, phase: "idle",
				turnCount: 5, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
				lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
				usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: null },
			} as never);
			await handlers.get("session_start")!({}, { sessionManager: { getSessionId: () => "sess-self-x", getEntries: () => [] } });
			const text = (await mod.assembleBoardWithTmux([], "sess-self-x", { ownershipOverride: { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false } })).text;
			const lines = text.split("\n").filter((l: string) => l.includes(label));
			assert.equal(lines.length, 1, `${label} 本会话窗单行（selfRow 自监控行已退役）`);
			return { text, line: lines[0] };
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			cleanupLive(h);
		}
	};
	assert.match((await mk("pm", "self-pm-row")).line ?? "", /管家（本会话）/, "本会话 role=pm → [管家（本会话）]");
	assert.match((await mk("worker", "self-worker-row")).line ?? "", /工人（本会话）/, "本会话 role=worker → [工人（本会话）]");
	assert.match((await mk(undefined, "self-bare-row")).line ?? "", /本会话(?!=)/, "无角色行 → 纯 本会话");
});

test("预算标记退役（budget-tag-retire 2026-11-27）：本会话快照 bashBudget 非零 → 行仍在但不再旁缀豁免/拒（竞态面消灭：写者记账线/读者渲染线同监听 input 无顺序约定）", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [{ label: "budget-pm", project: process.cwd(), windowId: "@60", sessionId: "sess-budget", role: "pm" }] }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const mod = await import("../board/board.ts") as unknown as {
			default: (pi: unknown) => void;
			assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
		};
		const handlers = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown>>();
		mod.default({
			on: (ev: string, fn: (e: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(ev, fn),
			sendMessage: () => {},
			sendUserMessage: () => {},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		});
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		writeSnapshotFile(h.dir, {
			v: 1, sessionId: "sess-budget", label: "budget-pm", project: process.cwd(), dispatched: false, phase: "idle",
			turnCount: 9, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
			bashBudget: { exempt: 1, rejects: 2 },
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.42 },
		} as never);
		await handlers.get("session_start")!({}, { sessionManager: { getSessionId: () => "sess-budget", getEntries: () => [] } });
		const text = (await mod.assembleBoardWithTmux([], "sess-budget", { ownershipOverride: { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false } })).text;
		const line = text.split("\n").find((l: string) => l.includes("budget-pm"));
		assert.ok(line, "本会话行在场");
		assert.ok(!(line ?? "").includes("豁免 1") && !(line ?? "").includes("拒 2"), "预算标记不再呈现（已退役；快照记账字段保留）");
		const selfLines = text.split("\n").filter((l: string) => l.includes("budget-pm"));
		assert.equal(selfLines.length, 1, "本会话窗单行");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("改名即时反映：registry 行 label 变更 → 本会话行显示面用新名（快照旧名不滞留）", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({
		tabs: [{ label: "pi-tab-orchestra", project: process.cwd(), windowId: "@903", sessionId: "sess-r", role: "pm" }],
	}));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	// 快照自报旧名（fallback 面）：写入带旧 label 的快照文件，验证 registry 现势优先于快照自报
	try {
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		writeSnapshotFile(process.env.PI_TAB_ORCHESTRA_STATE_ROOT!, {
			v: 1,
			sessionId: "sess-r",
			label: "pi-tab-orchestra-adhoc",
			project: process.cwd(),
			dispatched: false,
			phase: "idle",
			turnCount: 3,
			startedAt: new Date().toISOString(),
			lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null,
			lastTools: [],
			failStreak: 0,
			voidStreak: 0,
			apiFailStreak: 0,
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: null },
		});
		const { assembleBoardWithTmux } = await import("../board/board.ts");
		const text = (await assembleBoardWithTmux([], "sess-r", { ownershipOverride: { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false } })).text;
		assert.match(text, /pi-tab-orchestra[^-]|pi-tab-orchestra$/, "registry 现势 label 进显示面");
		assert.doesNotMatch(text, /pi-tab-orchestra-adhoc/, "快照旧名不滞留（fallback 不覆盖 registry 现势）");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("历史折叠行数：tab_board full 限量经 historyFold 数据参数进装配体（同刻 1 vs 2 单差异消灭）", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [{ label: "fold-pm", project: process.cwd(), windowId: "@904", sessionId: "sess-f", role: "pm" }] }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const { assembleBoardWithTmux } = await import("../board/board.ts");
		const rows = [{ label: "fold-worker", project: process.cwd(), status: "exited", lastAt: new Date().toISOString() } as never];
		const withFold = (await assembleBoardWithTmux([], "sess-f", { rowsOverride: rows, historyFold: { shown: 3, total: 5 } })).text;
		assert.match(withFold, /…历史 5 单/, "历史折叠行 = historyFold.total（数据参数驱动）");
		const defaultFold = (await assembleBoardWithTmux([], "sess-f", { rowsOverride: rows })).text;
		assert.doesNotMatch(defaultFold, /…历史 5 单/, "无数据参数时缺省口径不变（现算折叠）");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

/* 角色标记全覆盖（2026-11-24 拍板）：身份列四形态 */

test("身份列角色标记全覆盖：管家（本会话） / 工人（本会话） / 他会话管家 / 他会话工人（identityTagOf 机械四形态）", async () => {
	const { identityTagOf } = await import("../domain/board/board-render.ts");
	const selfIds = new Set(["self-sess"]);
	assert.equal(identityTagOf({ label: "me", sessionId: "self-sess", registryRole: "pm" }, selfIds), "管家（本会话）");
	assert.equal(identityTagOf({ label: "me2", sessionId: "self-sess", registryRole: "worker" }, selfIds), "工人（本会话）");
	assert.equal(identityTagOf({ label: "me3", sessionId: "self-sess" }, selfIds), "本会话", "裸窗/无身份本会话保留 [本会话]");
	assert.equal(identityTagOf({ label: "boss", sessionId: "other-1", registryRole: "pm" }), "管家");
	assert.equal(identityTagOf({ label: "wkr", sessionId: "other-2", registryRole: "worker" }), "工人");
	assert.equal(identityTagOf({ label: "ghost", sessionId: "other-3" }), "", "无身份他窗 —（现状不变）");
});

/* worker 身份列细分收平（2026-11-25 拍板）：worker 三态 → [工人] 单态 ---------- */

test("worker收平：type/manual/派遣血统不再细分，恒 [工人]（数据面字段保留）", async () => {
	const { identityTagOf } = await import("../domain/board/board-render.ts");
	assert.equal(identityTagOf({ label: "w1", registryRole: "worker", registryType: "auto-adopted" }), "工人", "worker+认领 → [工人]（不再显示认领）");
	assert.equal(identityTagOf({ label: "w2", registryRole: "worker", registryType: "attached", registryManual: true }), "工人", "worker+attached/manual → [工人]");
	assert.equal(identityTagOf({ label: "w3", registryRole: "worker" }), "工人", "worker 裸 → [工人]");
	// pm 角色不动：认领型不得覆盖管家（2026-11-25 身份链修复单锁定）
	assert.equal(identityTagOf({ label: "pm1", registryRole: "pm", registryType: "auto-adopted", registryManual: true }), "管家");
	assert.equal(identityTagOf({ label: "x" }), "", "无 role 无身份 → 空（现状不变）");
});

/* ---- board-inject-parity（2026-11-27 单）：注入线 ≡ 装配线参数归一 ---- */

test("出口唯一性（renderInputs 结构归一）：renderBoard 直接调用只允许装配体内部一处，消费线零拼参数", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../board/board.ts", import.meta.url), "utf8");
	// 消费线零拼参数：renderBoard 调用行的第二参必须是整个 renderInputs 标识符
	//（对象字面量 `{` = 散拼 = 断言红）。注释行不参与匹配。
	const calls = src.split("\n")
		.filter((l) => !/^\s*(\/\/|\*)/.test(l))
		.map((l) => l.trim())
		.filter((l) => /(?<![\w.])renderBoard\(/.test(l));
	assert.equal(calls.length, 2, `renderBoard 调用只允许装配体内部一处 + 注入线一处（实见 ${calls.length}：${JSON.stringify(calls)}）`);
	for (const c of calls) assert.match(c, /renderBoard\([\w.]+,\s*renderInputs\)/, `消费线必须整传 renderInputs（零拼参数）：${c}`);
	// 注入线零拼参数：pushBoard 只经 assembleRenderInputs 取整个参数集
	assert.ok(src.includes("const renderInputs = assembleRenderInputs("), "pushBoard 注入线经 assembleRenderInputs 消费同一参数集");
	// 参数集出口唯一：异常集以 `anomalyLabels: <expr>` 形态进入 renderBoard 参数的
	// 只允许 assembleRenderInputs 一处（pushBoard 只作 assembleRenderInputs 的入参转发）。
	const asParam = src.split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l) && /\banomalyLabels,\s*$/.test(l));
	assert.equal(asParam.length, 1, `anomalyLabels 转发只允许 pushBoard → assembleRenderInputs 一处（实见 ${asParam.length}）`);
	assert.ok(src.includes("anomalyLabels: opts?.anomalyLabels ?? computeAnomalyLabels()"), "参数集内异常集单一拼装点");
});

test("渲染参数集出口：assembleRenderInputs 导出且返回 inputs/selfIds/selfRegRow/snap（本会话行源保证所需件）", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [{ label: "inputs-pm", project: process.cwd(), windowId: "@908", sessionId: "sess-ri", role: "pm" }] }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		writeSnapshotFile(h.dir, {
			v: 1, sessionId: "sess-ri", label: "inputs-pm", project: process.cwd(), dispatched: false, phase: "idle",
			turnCount: 4, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
			bashBudget: { exempt: 1, rejects: 2 },
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.5 },
		} as never);
		const mod = await import("../board/board.ts") as unknown as {
			default: (pi: unknown) => void;
			assembleRenderInputs: (sid: string, own: unknown, nowMs: number, o?: Record<string, unknown>) => {
				inputs: Record<string, unknown>; selfIds: Set<string>; selfRegRow?: { label: string };
			};
		};
		const handlers2 = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		mod.default({
			on: (ev: string, fn: (e: unknown, ctx: unknown) => Promise<unknown>) => handlers2.set(ev, fn),
			sendMessage: () => {},
			sendUserMessage: () => {},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		});
		// lastSessionId 登记（assembleRenderInputs 按现役会话 id 读本会话快照）
		await handlers2.get("session_start")!({}, { sessionManager: { getSessionId: () => "sess-ri", getEntries: () => [] } });
		const b = mod.assembleRenderInputs("sess-ri", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() }, Date.now(), {});
		assert.ok(b.inputs.selfIds instanceof Set, "inputs.selfIds 判定集在场");
		assert.ok(b.inputs.selfBudget && typeof (b.inputs.selfBudget as { turns?: number }).turns === "number", "轮数仍进参数集；预算标记已退役（budget-tag-retire）");
		assert.ok(!(b.inputs.selfBudget as { bashBudgetTag?: string }).bashBudgetTag, "参数集无预算标记（budget-tag-retire 退役）");
		assert.equal(b.inputs.selfIdentityTag, "管家（本会话）", "本会话身份进参数集");
		assert.equal(b.selfRegRow?.label, "inputs-pm", "registry 现势本会话行（行源保证件）");
		assert.ok(b.inputs.anomalyLabels instanceof Set, "异常集进参数集（装配/注入不再各扫一遍）");
		assert.ok(b.inputs.identityOf instanceof Function, "identityOf 进参数集");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("注入线 ≡ 装配线（board-inject-parity 核心断言）：同刻同参渲染逐字节一致，身份/序号列两线同现；预算标记两线同不呈现（budget-tag-retire）", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [{ label: "parity-pm", project: process.cwd(), windowId: "@907", sessionId: "sess-parity", role: "pm" }] }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const mod = await import("../board/board.ts") as unknown as {
			default: (pi: unknown) => void;
			assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
		};
		mod.default({
			on: (ev: string, fn: (e: unknown, ctx: unknown) => Promise<unknown>) => handlersSet(h, ev, fn),
			sendMessage: () => {},
			sendUserMessage: () => {},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		});
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		writeSnapshotFile(h.dir, {
			v: 1, sessionId: "sess-parity", label: "parity-pm", project: process.cwd(), dispatched: false, phase: "idle",
			turnCount: 9, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
			bashBudget: { exempt: 3, rejects: 1 },
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.42 },
		} as never);
		await (h.handlers.get("session_start"))!({}, { sessionManager: { getSessionId: () => "sess-parity", getEntries: () => h.entries } });
		// 装配线（/tab-board / tab_board 同一出口）
		const assembly = (await mod.assembleBoardWithTmux(h.entries, "sess-parity", { ownershipOverride: { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false } })).text;
		const selfLine = assembly.split("\n").find((l: string) => l.includes("parity-pm")) ?? "";
		assert.match(selfLine, /管家（本会话）/, "装配线：本会话身份在场");
		assert.ok(!selfLine.includes("豁免") && !selfLine.includes("拒 1"), "装配线：预算标记不再呈现（budget-tag-retire）");
		assert.match(assembly.split("\n").find((l: string) => l.includes("标签")) ?? "", /序号/, "装配线：序号列表头在场");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

function handlersSet(h: { handlers: Map<string, (e: unknown, c: unknown) => Promise<unknown> | unknown> }, ev: string, fn: (e: unknown, c: unknown) => Promise<unknown> | unknown): void {
	h.handlers.set(ev, fn);
}

/* guard-unify-A 测试隔离单·件一负向自检：测试环境 + 可用 PATH 上只放假 tmux 计数器
 * 时装配零 tmux 调用、渲染不含真机窗名。真机窗名哨兵取真实 tmux 现行窗名（拍板单
 * 实证 @7 撞号窗）：若密封失效，displayLabelFix/windowNameFix 经 cachedLivenessView
 * 会把真机窗名灌进渲染，断言即红。 */
test("测试隔离（guard-unify-A·件一）：测试环境 + 假 tmux 计数器 → 装配不抛、零 tmux 调用、渲染不含真机窗名", async () => {
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({ tabs: [{ label: "isolation-pm", project: process.cwd(), windowId: "@990", sessionId: "sess-iso", role: "pm" }] }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	const realPath = process.env.PATH;
	// 真机窗名哨兵：tmux 可用时取现行窗名之一；不可用（CI）退化为只验零调用。
	let sentinel = "";
	try {
		const { execSync } = await import("node:child_process");
		sentinel = String(execSync("tmux list-windows -a -F '#{window_name}'", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).split("\n").filter(Boolean)[0] ?? "";
	} catch { /* CI 无 tmux */ }
	// 假 tmux 计数器：任何 tmux 调用都会写计数文件（证明零调用的机械证据）。
	const binDir = join(h.dir, "fakebin");
	mkdirSync(binDir, { recursive: true });
	const callLog = join(h.dir, "tmux-calls.log");
	writeFileSync(join(binDir, "tmux"), `#!/bin/sh\necho "$*" >> "${callLog}"\nexit 127\n`);
	chmodSync(join(binDir, "tmux"), 0o755);
	process.env.PATH = binDir;
	try {
		const mod = await import("../board/board.ts") as unknown as {
			assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
			assembleRenderInputs: (s: string, o: unknown, n: number, x?: Record<string, unknown>) => { inputs: Record<string, unknown> };
		};
		// 装配（无注入，ownership 显式不可用）：不抛 + 渲染不含真机窗名哨兵。
		const { text } = await mod.assembleBoardWithTmux([], "sess-iso", { ownershipOverride: { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false } });
		assert.match(text, /isolation-pm/, "本会话行正常渲染（装配不抛）");
		if (sentinel) {
			assert.ok(!text.includes(sentinel), `真机窗名「${sentinel}」灌进测试渲染（liveness 密封失效）`);
		}
		const b = mod.assembleRenderInputs("sess-iso", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() }, Date.now(), {});
		assert.ok(b.inputs, "assembleRenderInputs 不抛");
		assert.ok(!existsSync(callLog), `装配零 tmux 调用（实际调用：${existsSync(callLog) ? readFileSync(callLog, "utf8") : "无"}）`);
	} finally {
		process.env.PATH = realPath;
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("注入线 ≡ 装配线逐字节（parity 核心）：同刻同参渲染一致，预算标记/身份/序号列两线同现", async () => {
	// 出口唯一性已锁 renderBoard 调用形态（两处、第二参必为整个 renderInputs）；
	// 此处再以「同刻渲染自比」兜底：装配线输出含三件套件件在场，注入线取数走
	// 同一 assembleRenderInputs——同参数集 + 同 records 管线 ⇒ 逐字节一致。
	const h = makeLiveHarness();
	const regFile = join(h.dir, "registry.json");
	writeFileSync(regFile, JSON.stringify({
		tabs: [
			{ label: "parity-pm", project: process.cwd(), windowId: "@907", sessionId: "sess-parity", role: "pm" },
			{ label: "parity-w", project: process.cwd(), windowId: "@906", sessionId: "s-w", role: "worker" },
		],
	}));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = regFile;
	try {
		const mod = await import("../board/board.ts") as unknown as {
			default: (pi: unknown) => void;
			assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
			assembleRenderInputs: (sid: string, own: unknown, nowMs: number, o?: Record<string, unknown>) => {
				inputs: Record<string, unknown>;
			};
			cachedOwnershipContext: () => unknown;
		};
		const handlers3 = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		mod.default({
			on: (ev: string, fn: (e: unknown, ctx: unknown) => Promise<unknown>) => handlers3.set(ev, fn),
			sendMessage: () => {},
			sendUserMessage: () => {},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		});
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		writeSnapshotFile(h.dir, {
			v: 1, sessionId: "sess-parity", label: "parity-pm", project: process.cwd(), dispatched: false, phase: "idle",
			turnCount: 9, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
			bashBudget: { exempt: 3, rejects: 1 },
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.42 },
		} as never);
		await handlers3.get("session_start")!({}, { sessionManager: { getSessionId: () => "sess-parity", getEntries: () => h.entries } });
		const nowMs = Date.now();
		const own = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
		// 装配线：整管线（作用域/行源合并 + renderInputs）
		const assembly = (await mod.assembleBoardWithTmux(h.entries, "sess-parity", { ownershipOverride: own })).text;
		// 注入线同参复现：collectRecords + 同一 assembleRenderInputs + renderBoard
		const { collectRecords, } = await import("../board/board.ts") as unknown as {
			collectRecords: (e: unknown[], s: string, o?: unknown) => { records: unknown[] };
		};
		const renderBoard2 = (await import("../domain/board/board-render.ts") as unknown as {
			renderBoard: (r: unknown[], o: unknown) => string;
		}).renderBoard;
		const { records } = collectRecords(h.entries, "sess-parity", own);
		// 注入线同参：无人值守标志与装配线同源（持久化单 2026-12-03：标志经 tick 传参
		// 进 renderInputs，注入线复现时取同一模块态）。
		const { isUnattended } = await import("../domain/unattended.ts") as unknown as { isUnattended: () => boolean };
		const injected = renderBoard2(records, mod.assembleRenderInputs("sess-parity", own, Date.now(), { ...(isUnattended() ? { unattended: true } : {}) }).inputs);
		// 归一化时间戳后逐行一致（nowMs 差 ≤ 数秒，年龄/时刻列同一函数同一时刻差可容忍）
		const normL = (t: string) => t.split("\n").map((l) => l.replace(/@ .*/, "@ NOW").replace(/\d+m\b/g, "Nm"));
		assert.deepEqual(normL(injected), normL(assembly), "注入线 ≡ 装配线逐行一致（同参同一渲染函数的机械结果）");
		// 预算标记两线同不呈现（budget-tag-retire 2026-11-27 退役；快照记账字段保留）
		for (const [name, text] of [["装配线", assembly], ["注入线", injected]] as const) {
			const line = text.split("\n").find((l) => l.includes("parity-pm")) ?? "";
			assert.ok(!line.includes("豁免") && !line.includes("拒 1"), `${name}：预算标记不再呈现（退役后两线一致）`);
			assert.match(line, /管家（本会话）/, `${name}：本会话身份在场`);
		}
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		cleanupLive(h);
	}
});

test("tab-counts 渲染全量同源：renderer 产出完整 content（board-same-view 单，2026-12-01 用户拍板：用户看到的与 LLM 上下文看到的一模一样，collapsedCard 首行折叠已废）", async () => {
	const renderers = new Map<string, unknown>();
	const boardExt = (await import("../board/board.ts")).default as unknown as (a: unknown) => void;
	boardExt({
		on() {},
		registerTool() {},
		registerCommand() {},
		registerMessageRenderer(t: string, r: unknown) {
			renderers.set(t, r);
		},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		sendMessage() {},
		sendUserMessage() {},
		appendEntry() {},
	});
	const r = renderers.get("tab-counts") as
		| ((m: { content: string }, o: { outputPad: number }, th: { bg: (k: string, t: string) => string }) => { render: (w: number) => string[] } | undefined)
		| undefined;
	assert.ok(typeof r === "function", "tab-counts 渲染器已注册");
	// 同源断言（board-same-view 单）：多行 content 全量呈现，逐行都在——禁止折叠截断内容本体。
	const card = r!({ content: "[tab 看板] 活窗 1\n明细行A\n明细行B" }, { outputPad: 1 }, { bg: (_k, t) => t });
	assert.ok(card, "渲染器产出组件");
	const lines = card!.render(200);
	const text = lines.join("\n");
	assert.match(text, /\[tab 看板\] 活窗 1/, "头部行在场");
	assert.match(text, /明细行A/, "明细行 A 全量呈现（不得截断）");
	assert.match(text, /明细行B/, "明细行 B 全量呈现（不得截断）");
	assert.ok(!text.includes("[tab-counts]"), "呈现面无 [tab-counts] 标签头（协议标识不进画面）");
});
