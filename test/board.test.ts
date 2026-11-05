import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	extractTabRecords,
	mergeIntoLedger,
	mergeSnapshots,
	parseReportMessage,
	pruneLedger,
	renderBoard,
	emptyLedger,
} from "../board-core.ts";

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
	assert.equal(r.openItems, "none");
	assert.equal(r.lastAt, "2026-01-01T00:00:00Z");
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
	const records = mergeSnapshots(
		[{ label: "a-1", project: "a", status: "reported", lastAt: "t" }],
		[
			{ label: "a-1", project: "a", phase: "idle" },
			{ label: "b-2", project: "b", phase: "streaming" },
		],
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

test("renderBoard: 统计行 + 每 tab 一行 + 挂账", () => {
	const text = renderBoard([
		{ label: "api-1", project: "api", status: "running", lastAt: "" },
		{ label: "web-2", project: "web", status: "reported", outcome: "complete", changes: "a.ts", openItems: "等待用户确认 A or B", lastAt: "t" },
		{ label: "doc-3", project: "docs", status: "exited", exitedAt: "2026-01-02T00:00:00Z", lastAt: "t", pendingQuestions: 2 },
	]);
	const lines = text.split("\n");
	assert.match(lines[0], /共 3 个 tab：在跑 1 · 已回执 1 · 已自退 1/);
	assert.match(lines[1], /api-1 \(api\) — 在跑/);
	assert.match(lines[2], /web-2 \(web\) — 已回执 · complete/);
	assert.match(lines[2], /挂账: 等待用户确认 A or B/);
	assert.match(lines[3], /doc-3 \(docs\) — 已自退/);
	assert.match(lines[3], /未答问题×2/);
});

test("renderBoard: 空看板", () => {
	const text = renderBoard([]);
	assert.match(text, /共 0 个 tab/);
	assert.match(text, /没有 tab 记录/);
});

test("board.ts: session_compact 注入 + /board 命令 + 台账落盘（接线冒烟）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-"));
	try {
		// 隔离场地：台账目录与 TTL 走环境变量；快照目录为空目录则无 running 占位
		process.env.PI_PROJECT_SWITCHER_BOARD_DIR = dir;
		process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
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
		const mod = await import("../board.ts");
		(mod as { default: (pi: unknown) => void }).default(fakePi);
		assert.ok(renderers.has("tab-board"));
		assert.ok(commands.has("board"));

		const entries = [reportMsg("api-9", "api", "Outcome: ok\nOpen items: none")];
		const ctx = {
			sessionManager: { getSessionId: () => "sess-origin-1", getEntries: () => entries },
			ui: { notify: (_t: string) => {} },
		};
		await handlers.get("session_start")!({}, ctx);
		// 压缩注入：触发 session_compact
		await handlers.get("session_compact")!({}, ctx);
		assert.equal(sent.length, 1);
		const msg = sent[0] as { customType: string; content: string; details?: unknown };
		assert.equal(msg.customType, "tab-board");
		assert.match(msg.content, /api-9 \(api\) — 已回执 · ok/);
		// 台账已落盘（隔在 tmpdir 里）
		const ledger = JSON.parse(readFileSync(join(dir, "sess-origin-1.json"), "utf8")) as { tabs: Record<string, { label: string }> };
		assert.ok(ledger.tabs["api-9"]);
		// 手动查看：/board 渲染同一管线
		const notified: string[] = [];
		await commands.get("board")!.handler("", { ...ctx, ui: { notify: (t: string) => notified.push(t) } });
		assert.ok(notified.some((l) => l.includes("api-9")));
		assert.equal(sent.length, 1); // 命令路径不 sendMessage
	} finally {
		delete process.env.PI_PROJECT_SWITCHER_BOARD_DIR;
		delete process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});
