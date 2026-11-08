import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HARVEST_GRACE_EXIT_MS,
	HARVEST_GRACE_ERROR_MS,
	HARVEST_GRACE_ENV_VAR,
	resolveHarvestGraceMs,
	lastFormalReply,
	buildHarvestEnvelope,
	harvestHead,
	oneLineOutcome,
	harvestTab,
	HARVEST_PREFIX,
} from "../harvest.ts";
import { parseHarvestMessage, extractTabRecords } from "../board-core.ts";
import { contractReturn } from "../templates.ts";
import { buildDispatchMessage, type DispatchPlan } from "../dispatch.ts";

// ---- grace 窗 ----

test("grace 窗默认值：自退 90s / 出错 5min", () => {
	assert.equal(resolveHarvestGraceMs("exited", {}), HARVEST_GRACE_EXIT_MS);
	assert.equal(resolveHarvestGraceMs("errored", {}), HARVEST_GRACE_ERROR_MS);
});

test("grace 窗 env 整体覆盖；非法值回退默认", () => {
	assert.equal(resolveHarvestGraceMs("errored", { [HARVEST_GRACE_ENV_VAR]: "5" }), 5);
	assert.equal(resolveHarvestGraceMs("exited", { [HARVEST_GRACE_ENV_VAR]: "5" }), 5);
	assert.equal(resolveHarvestGraceMs("exited", { [HARVEST_GRACE_ENV_VAR]: "abc" }), HARVEST_GRACE_EXIT_MS);
	assert.equal(resolveHarvestGraceMs("exited", { [HARVEST_GRACE_ENV_VAR]: "-1" }), HARVEST_GRACE_EXIT_MS);
});

// ---- 读侧：最后一条正式 assistant 回复 ----

let seq = 0;
function sessionFile(msgs: Array<[string, string] | [string, string, Record<string, unknown>]>): string {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	let last: string | null = null;
	for (const [role, text, extra] of msgs) {
		const id = `e${++seq}`;
		lines.push({
			type: "message",
			id,
			parentId: last,
			timestamp: `t${seq}`,
			message: { role, content: [{ type: "text", text }], ...extra },
		});
		last = id;
	}
	const file = join(mkdtempSync(join(tmpdir(), "harvest-")), "s.jsonl");
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

test("lastFormalReply：取最后一条有正文的 assistant 回复", () => {
	const file = sessionFile([
		["user", "任务"],
		["assistant", "中间回复"],
		["assistant", "最终交付陈述"],
	]);
	assert.deepEqual(lastFormalReply(file), { text: "最终交付陈述", turn: 1, errored: false });
});

test("lastFormalReply：末回合错误兜底（无正文取错误原文）", () => {
	const file = sessionFile([
		["user", "任务"],
		["assistant", "", { stopReason: "error", errorMessage: "429 quota" }],
	]);
	const r = lastFormalReply(file);
	assert.equal(r?.errored, true);
	assert.match(r?.text ?? "", /429/);
});

test("lastFormalReply：空会话/坏文件 → null（诚实放弃）", () => {
	assert.equal(lastFormalReply(join(tmpdir(), "harvest-no-such-file.jsonl")), null);
	const empty = join(mkdtempSync(join(tmpdir(), "harvest-")), "e.jsonl");
	writeFileSync(empty, "");
	assert.equal(lastFormalReply(empty), null);
});

// ---- 信封 ----

test("信封：头行 + meta（相位/commit/时间戳/来源标记）+ 回复全文", () => {
	const env = buildHarvestEnvelope({
		label: "api-1",
		project: "api",
		phase: "exited",
		commit: "abc1234",
		at: "2026-11-08T21:00:00Z",
		reply: "干完了。\n改动如下…",
	});
	assert.ok(env.startsWith(harvestHead("api-1", "api")));
	assert.match(env, /相位 exited/);
	assert.match(env, /commit abc1234/);
	assert.match(env, /收割于 2026-11-08T21:00:00Z/);
	assert.match(env, /来源: 机械收割/);
	assert.match(env, /干完了。\n改动如下…$/);
});

test("信封可被 parseHarvestMessage 解析；extractTabRecords 落 reported+harvest", () => {
	const env = buildHarvestEnvelope({
		label: "api-1",
		project: "api",
		phase: "exited",
		at: "2026-11-08T21:00:00Z",
		reply: "交付陈述第一行\n第二行",
	});
	const parsed = parseHarvestMessage(env, "t9");
	assert.equal(parsed?.label, "api-1");
	assert.equal(parsed?.project, "api");
	assert.equal(parsed?.source, "harvest");
	assert.equal(parsed?.outcome, "交付陈述第一行");
	// extractTabRecords：tombstone 卡片（exited）在先，收割信封在后 → 覆盖为 reported
	const tombCard = {
		type: "custom_message",
		customType: "tab-tombstone",
		details: { tabLabel: "api-1", exitedAt: "t5" },
	};
	const userMsg = {
		type: "message",
		id: "e1",
		timestamp: "t9",
		message: { role: "user", content: [{ type: "text", text: env }] },
	};
	const records = extractTabRecords([tombCard, userMsg]);
	const rec = records.find((r) => r.label === "api-1");
	assert.equal(rec?.status, "reported");
	assert.equal(rec?.source, "harvest");
	assert.equal(rec?.outcome, "交付陈述第一行");
});

test("oneLineOutcome：首非空行压单行；超长截断", () => {
	assert.equal(oneLineOutcome("\n\n  第一行 \n 第二行"), "第一行");
	assert.equal(oneLineOutcome("x".repeat(300)).length, 201); // 200 + …
});

test("普通 tab 自报回执 source=tab；非回执消息不入账", () => {
	const report = "[report from tab t (p)]\n\nOutcome: ok\n";
	const records = extractTabRecords([
		{ type: "message", id: "e1", timestamp: "t1", message: { role: "user", content: [{ type: "text", text: report }] } },
	]);
	assert.equal(records[0]?.source, "tab");
	assert.equal(parseHarvestMessage(report), null);
	assert.equal(parseHarvestMessage("随便说说话"), null);
});

// ---- 编排 ----

function deps(over: Partial<Parameters<typeof harvestTab>[0]> = {}): Parameters<typeof harvestTab>[0] {
	return {
		ledgerStatus: () => "exited",
		tabOf: () => ({ sessionFile: sessionFile([["user", "任务"], ["assistant", "最终回复"]]), project: "/proj/api" }),
		git: async () => ({ code: 0, stdout: "abc1234567890" }),
		deliver: () => {},
		markHarvested: () => {},
		...over,
	};
}

test("harvestTab：正常收割——注入信封 + 台账落 reported/harvest/commit", async () => {
	const delivered: string[] = [];
	const marked: unknown[] = [];
	const r = await harvestTab(deps({
		deliver: (t) => delivered.push(t),
		markHarvested: (p) => marked.push(p),
	}), "api-1", "exited");
	assert.equal(r.ok, true);
	assert.equal(r.delivered, true);
	assert.equal(delivered.length, 1);
	assert.match(delivered[0], /^\[harvest from tab api-1 \(\/proj\/api\)\]/);
	const patch = marked[0] as { source: string; outcome: string; commit?: string };
	assert.equal(patch.source, "harvest");
	assert.equal(patch.outcome, "最终回复");
	assert.equal(patch.commit, "abc1234567890");
});

test("harvestTab：快车道已交付（reported/closed）→ 跳过", async () => {
	const delivered: string[] = [];
	const r = await harvestTab(deps({
		ledgerStatus: () => "reported",
		deliver: (t) => delivered.push(t),
	}), "api-1", "exited");
	assert.equal(r.delivered, undefined);
	assert.equal(delivered.length, 0);
	assert.match(r.message, /fast lane/);
});

test("harvestTab：无会话文件 / 无 assistant 回复 → 诚实通知不注入", async () => {
	const notes: string[] = [];
	const r1 = await harvestTab(deps({ tabOf: () => ({ project: "/p" }), notify: (t) => notes.push(t) }), "api-1", "exited");
	assert.equal(r1.ok, false);
	const r2 = await harvestTab(deps({ tabOf: () => ({ sessionFile: join(tmpdir(), "none.jsonl"), project: "/p" }), notify: (t) => notes.push(t) }), "api-1", "exited");
	assert.equal(r2.ok, false);
	assert.equal(notes.length, 2);
});

test("harvestTab：非 git 项目 commit 不可知，信封如实标注", async () => {
	const delivered: string[] = [];
	await harvestTab(deps({
		git: async () => null,
		deliver: (t) => delivered.push(t),
	}), "api-1", "exited");
	assert.match(delivered[0], /commit 不可知/);
});

// ---- 契约瘦身（补录九①） ----

test("契约已瘦身：tab 只留最简任务书 + 快车道指针", () => {
	const c = contractReturn("origin-proj");
	assert.match(c, /origin-proj/);
	assert.match(c, /return_project/);
	assert.match(c, /ask_user/);
	assert.match(c, /collected mechanically/);
	// 长文删除：不再教 tab 汇报协议
	assert.doesNotMatch(c, /The report must include/);
	assert.doesNotMatch(c, /state the blocker/);
	assert.doesNotMatch(c, /deliverAs/);
});

test("派遣注入消息契约段已瘦身（kickoff 正文不变）", () => {
	const plan: DispatchPlan = { mode: "clean", targetCwd: "/t", briefing: "fix the bug" };
	const msg = buildDispatchMessage(plan, "origin");
	assert.match(msg, /^fix the bug/);
	assert.doesNotMatch(msg, /The report must include/);
});
