/**
 * delivery tests — 补录十三①：tab 侧 settle 自动投递 + kind 标记/忘标兜底。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseKindMarker,
	deliverOnSettle,
	lastFormalReply,
	buildReconciliationDigest,
	buildLazyInjection,
	clipLines,
	LAZY_INJECTION,
} from "../delivery.ts";
import { listMailFor } from "../mailbox.ts";
import type { Mail } from "../mailbox.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "delivery-"));

function writeSessionFile(msgs: string[]): string {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	let last: string | null = null;
	let seq = 0;
	// 回合从 user 消息起算：前置一条 user，其后每条 assistant 同轮
	lines.push({ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务" }] } });
	last = "e0";
	for (const text of msgs) {
		const id = `e${++seq}`;
		lines.push({ type: "message", id, parentId: last, timestamp: `t${seq}`, message: { role: "assistant", content: [{ type: "text", text }] } });
		last = id;
	}
	const file = join(mkdtempSync(join(tmpdir(), "delivery-")), "s.jsonl");
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

function deps(over: Partial<Parameters<typeof deliverOnSettle>[0]> = {}): Parameters<typeof deliverOnSettle>[0] {
	return {
		originSessionId: "origin-1",
		tabSessionId: "tab-1",
		tabCwd: tmp(),
		label: "api-abc",
		mailboxDir: tmp(),
		sessionFile: writeSessionFile(["[RETURN REPORT] done\nkind: 结论"]),
		...over,
	};
}

/* ---------------- kind 标记解析 ---------------- */

test("kind 标记行三种取值皆识别（含 [kind:] 形式与全角冒号）", () => {
	assert.deepEqual(parseKindMarker("结论先说\nkind: 提问"), { kind: "提问", unclassified: false });
	assert.deepEqual(parseKindMarker("[kind:中间叙述]"), { kind: "中间叙述", unclassified: false });
	assert.deepEqual(parseKindMarker("kind：结论"), { kind: "结论", unclassified: false });
});

test("取最后一处标记行；中间叙述出现在正文中不算标记", () => {
	const r = parseKindMarker("中间叙述一下进度\nkind: 结论\nkind: 提问");
	assert.deepEqual(r, { kind: "提问", unclassified: false });
});

test("忘标兜底：按结论处理并标未分类", () => {
	assert.deepEqual(parseKindMarker("没有任何标记的普通回复"), { kind: "结论", unclassified: true });
});

/* ---------------- lastFormalReply（原 harvest 口径回归） ---------------- */

test("lastFormalReply：取最后一条有正文的 assistant 回复", () => {
	const file = writeSessionFile(["first", "", "final reply"]);
	assert.deepEqual(lastFormalReply(file), { text: "final reply", turn: 1, errored: false });
});

test("lastFormalReply：文件不存在 → null", () => {
	assert.equal(lastFormalReply(join(tmpdir(), "no-such.jsonl")), null);
});

/* ---------------- settle 投递 ---------------- */

test("deliverOnSettle：投递信封 kind/text/tabSessionId/turn 全带，邮件可被 listMailFor 读回", async () => {
	const d = deps({ sessionFile: writeSessionFile(["进度说明\nkind: 提问"]) });
	const r = await deliverOnSettle(d);
	assert.equal(r.ok, true);
	assert.equal(r.delivered, true);
	assert.equal(r.kind, "提问");
	assert.equal(r.unclassified, false);
	const mails = listMailFor(d.mailboxDir!, "origin-1");
	assert.equal(mails.length, 1);
	const mail = mails[0];
	assert.equal(mail.kind, "delivery");
	assert.deepEqual(
		{ kind: mail.delivery?.kind, unclassified: mail.delivery?.unclassified, tabSessionId: mail.delivery?.tabSessionId, turn: mail.delivery?.turn, text: mail.delivery?.text },
		{ kind: "提问", unclassified: false, tabSessionId: "tab-1", turn: 1, text: "进度说明\nkind: 提问" },
	);
	assert.equal(mail.from.label, "api-abc");
	rmSync(d.mailboxDir!, { recursive: true, force: true });
});

test("忘标 → 兜底结论 + unclassified true", async () => {
	const d = deps({ sessionFile: writeSessionFile(["直接给结论"]) });
	const r = await deliverOnSettle(d);
	assert.equal(r.kind, "结论");
	assert.equal(r.unclassified, true);
	rmSync(d.mailboxDir!, { recursive: true, force: true });
});

test("非派遣会话（无 origin 身份）不投；空会话不投", async () => {
	const r1 = await deliverOnSettle(deps({ originSessionId: null }));
	assert.equal(r1.ok, false);
	const r2 = await deliverOnSettle(deps({ sessionFile: writeSessionFile([]) }));
	assert.equal(r2.ok, false);
});

test("skipSameAs：与上一封正文相同则跳过（连续 settle 不重复投）", async () => {
	const file = writeSessionFile(["same text"]);
	const d = deps({ sessionFile: file, skipSameAs: "same text" });
	const r = await deliverOnSettle(d);
	assert.equal(r.ok, false);
	assert.equal(listMailFor(d.mailboxDir!, "origin-1").length, 0);
});

test("每次投递附带 git 证据（非 git 项目 → null 如实在案）", async () => {
	const d = deps({ git: async () => null });
	await deliverOnSettle(d);
	const mail = listMailFor(d.mailboxDir!, "origin-1")[0] as Mail;
	assert.equal(mail.evidence, null);
	rmSync(d.mailboxDir!, { recursive: true, force: true });
});

/* ---------------- 对账摘要（定稿⑤：机械拼） ---------------- */

test("buildReconciliationDigest：轮数统计 + 最后回复，机械拼不调模型", () => {
	const file = writeSessionFile(["回复A", "回复B"]);
	const digest = buildReconciliationDigest({
		label: "api-1",
		project: "api",
		sessionFile: file,
		baselineTurn: 0,
	});
	assert.ok(digest?.includes("新增 1 轮"));
	assert.ok(digest?.includes("回复B"));
	assert.ok(digest?.includes("tab_history"));
});

/* ---------------- 邮箱侧：投递不过期 ---------------- */

test("投递邮件不参与 TTL 老化（未消化的原文禁止丢弃）", async () => {
	const d = deps();
	await deliverOnSettle(d);
	const name = readdirSync(d.mailboxDir!)[0];
	// 把 mtime 拨老到超过任何 TTL
	const future = new Date(Date.now() - 30 * 24 * 3600 * 1000);
	utimesSync(join(d.mailboxDir!, name), future, future);
	const { cleanExpired } = await import("../mailbox.ts");
	const removed = cleanExpired(d.mailboxDir!, 7 * 24 * 3600 * 1000);
	assert.equal(removed, 0, "delivery mail must never expire");
	assert.equal(readFileSync(join(d.mailboxDir!, name), "utf8").includes("delivery"), true);
	rmSync(d.mailboxDir!, { recursive: true, force: true });
});

/* ---------------- COMM-ARCH-V2 §8-1：接收人列表（一信两投） ---------------- */

test("delivery 邮件带接收人列表 to=[用户面, origin(lazy)]（§8-1 建议形态）", async () => {
	const d = deps();
	await deliverOnSettle(d);
	const mail = listMailFor(d.mailboxDir!, "origin-1")[0] as Mail;
	assert.deepEqual(mail.to, ["用户面", "origin(lazy)"]);
	rmSync(d.mailboxDir!, { recursive: true, force: true });
});

/* ---------------- COMM-ARCH-V2 §8-2：懒注入预算 ---------------- */

const item = (over: Partial<Parameters<typeof buildLazyInjection>[0][number]> = {}) => ({
	n: 1,
	unclassified: false,
	tabLabel: "api-abc",
	tabProject: "api",
	tabSessionId: "tab-1",
	kind: "结论",
	text: "一行结论",
	turn: 1,
	...over,
});

test("clipLines：超限裁剪并附「全文 N 行，本次呈现 M 行」显式截断标记（补录十七）", () => {
	const text = Array.from({ length: 40 }, (_, i) => `line${i}`).join("\n");
	const out = clipLines(text, LAZY_INJECTION.perMailLines);
	assert.equal(out.split("\n").length, LAZY_INJECTION.perMailLines + 1);
	assert.match(out, /全文 40 行，本次呈现 30 行/);
	assert.equal(clipLines("a\nb", 30), "a\nb");
});

test("buildLazyInjection：单封 ≤30 行，全批超 200 行后折叠为摘要行（§7 机械折叠）", () => {
	const big = Array.from({ length: 120 }, (_, i) => `正文${i}`).join("\n");
	const items = Array.from({ length: 8 }, (_, i) => item({ n: i + 1, text: big, turn: i + 1 }));
	const out = buildLazyInjection(items);
	assert.match(out, /^\[tab 邮件懒注入 · 8 封未消化\]/);
	const lines = out.split("\n").length;
	// 200 行预算 + 折叠账目/头部少量行，不再随封数线性膨胀
	assert.ok(lines <= LAZY_INJECTION.totalLines + 20, `got ${lines} lines`);
	assert.match(out, /另有 \d+ 封仅存摘要/);
	assert.match(out, /kind:结论 · 第 8 轮/);
});

test("buildLazyInjection：直接对话期用 digest；会话文件不可得 → 诚实降级取最后一封", () => {
	const items = [item({ text: "全文A" }), item({ n: 2, text: "全文B", turn: 2 })];
	const digest = buildLazyInjection(items, {
		directTalk: () => true,
		digest: () => "[对账摘要 X · 机械拼] 新增 2 轮",
	});
	assert.match(digest, /对账摘要 X/);
	assert.ok(!digest.includes("全文A"), "摘要路径不再整段重投原文");

	const fallback = buildLazyInjection(items, { directTalk: () => true, digest: () => null });
	assert.match(fallback, /会话文件不可得/);
	assert.match(fallback, /全文B/);
});

/* ---------------- COMM-ARCH-V2 §8-3：死信转挂账 ---------------- */

test("sweepDeadLetters：超过 24h 未决的投递/问题转挂账清单后出队；普通报告不动", async () => {
	const { sweepDeadLetters, writeMail, listMailFor } = await import("../mailbox.ts");
	const dir = tmp();
	// 三封：投递、旧式问题、普通报告
	writeMail(dir, { kind: "delivery", originSessionId: "dead-origin", from: { label: "api-1", project: "api" }, delivery: { kind: "结论", text: "结论正文", unclassified: false, tabSessionId: "t1" }, at: "2026-01-01T00:00:00Z" });
	writeMail(dir, { kind: "question", originSessionId: "dead-origin", from: { label: "api-1", project: "api" }, question: { text: "还活着吗？", tabSessionId: "t1" }, at: "2026-01-01T00:00:00Z" });
	writeMail(dir, { kind: "report", originSessionId: "dead-origin", from: { label: "api-1", project: "api" }, report: "旧报告", at: "2026-01-01T00:00:00Z" });
	// 全部拨老 3 天
	const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
	for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);

	const swept = sweepDeadLetters(dir);
	assert.equal(swept, 2, "投递+问题转挂账，报告交给 cleanExpired");
	const left = listMailFor(dir, "dead-origin");
	assert.equal(left.length, 1);
	assert.equal(left[0].kind, "report");
	const ledger = readFileSync(join(dir, "dead-letters.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(ledger.length, 2);
	assert.equal(ledger[0].originSessionId, "dead-origin");
	assert.ok(ledger.some((r: { firstLine: string }) => r.firstLine === "结论正文"));
	rmSync(dir, { recursive: true, force: true });
});

test("sweepDeadLetters：未到阈值的投递不动（24h 内照常等消费）", async () => {
	const { sweepDeadLetters, writeMail, listMailFor } = await import("../mailbox.ts");
	const dir = tmp();
	writeMail(dir, { kind: "delivery", originSessionId: "o", from: { label: "a", project: "a" }, delivery: { kind: "结论", text: "x", unclassified: false, tabSessionId: "t" }, at: new Date().toISOString() });
	assert.equal(sweepDeadLetters(dir), 0);
	assert.equal(listMailFor(dir, "o").length, 1);
	rmSync(dir, { recursive: true, force: true });
});
