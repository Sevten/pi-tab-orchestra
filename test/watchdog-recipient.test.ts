/**
 * 补录四十 单测——watchdog 告警字段完整性 / PM 收件人解析 / 陈旧进程检测。
 *
 * 四组验收（用户拍板口径）：
 *  ① out-stuck 告警字段完整性：label/project/deliveryId/sender 均非空且可解析；
 *  ② 解析不到时的退化文案（不是 `?`）；
 *  ③ PM 收件人解析命中/未命中两态；
 *  ④ 既有五信号语义不破（信号面清单、既有判据阈值不变）。
 */

import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
	evaluateOutStuckSignals,
	resolveAlertRecipient,
	recipientLine,
	RECIPIENT_UNRESOLVED,
	resolveThresholds,
} = await import("../domain/watchdog-core.ts");
const { WATCHDOG_SIGNAL_KINDS } = await import("../core/version.ts");
import type { OutStuckView, WatchSignal } from "../domain/watchdog-core.ts";

const TH = { ...resolveThresholds({}), outStuckMin: 30 };
const NOW = Date.parse("2026-11-18T00:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60000).toISOString();

/* ------------------------------------------------------------------ */
/* ① out-stuck 告警字段完整性                                          */
/* ------------------------------------------------------------------ */

test("out-stuck 字段完整性：label/project/deliveryId/sender 四字段全非空且可解析", () => {
	const sigs = evaluateOutStuckSignals(
		[
			{
				id: "dl-tab1-1700000000000-abcd1234",
				toSessionId: "tab1",
				toLabel: "worker-a",
				toProject: "/opt/workspace/projects/tts",
				queuedAt: ago(45),
				originSessionId: "origin-1",
				senderLabel: "pm-role",
			},
		],
		TH,
		NOW,
	);
	assert.equal(sigs.length, 1);
	const s = sigs[0] as WatchSignal & { sender?: string };
	assert.equal(s.kind, "out-stuck");
	// 四个字段：deliveryId 进正文（可解析），label/project/sender 是结构化字段
	assert.match(s.detail, /dl-tab1-1700000000000-abcd1234/, "deliveryId 在正文可解析");
	assert.equal(s.tabLabel, "worker-a");
	assert.equal(s.tabProject, "/opt/workspace/projects/tts");
	assert.equal(s.sender, "pm-role");
	for (const v of [s.tabLabel, s.tabProject, s.sender, s.detail]) {
		assert.ok(typeof v === "string" && v.trim().length > 0, `字段非空：${v}`);
		assert.notEqual(v, "?", "字段不留裸 `?`");
	}
	assert.equal(s.tabSessionId, "tab1", "tabSessionId 是收方会话（可达性坐标）");
	assert.ok(Number.isFinite(Date.parse(s.at)), "at 可解析为时间");
});

test("out-stuck 字段完整性：registry 缺行时四字段齐全，命名口径 `未知·<deliveryId 前 8 位>`", () => {
	const sigs = evaluateOutStuckSignals(
		[{ id: "dl-x-1-f00d9e2a", toSessionId: "0123456789abcdef", queuedAt: ago(99), originSessionId: "o" }],
		TH,
		NOW,
	);
	const s = sigs[0] as WatchSignal & { sender?: string; deliveryId?: string };
	// 口径原文：`未知·<deliveryId 前 8 位>`（watchdog-core.ts evaluateOutStuckSignals 注释）。
	// 期望值从 id 派生而非硬编码：手抄 8 位极易写错（本用例曾把 "dl-x-1-f" 抄成残缺的
	// "dl-x-1-"（7 位），正是这条断言失败的原因），派生可杜绝同类笔误。
	const id8 = "dl-x-1-f00d9e2a".slice(0, 8);
	const expect = `未知·${id8}`;
	assert.equal(id8.length, 8, "前 8 位就是 8 个字符（口径自检）");
	assert.equal(s.deliveryId, "dl-x-1-f00d9e2a", "deliveryId 结构化字段");
	assert.equal(s.tabLabel, expect, "label 解析不到 → 未知·<id 前 8 位>（不是 `?`）");
	assert.equal(s.tabProject, expect, "project 同口径");
	assert.equal(s.sender, expect, "sender 同口径");
	for (const v of [s.tabLabel, s.tabProject, s.sender]) {
		assert.ok(v && v !== "?", "任何字段都不得是 `?`");
		assert.ok(s.deliveryId?.startsWith(v.replace("未知·", "")), "占位里的 id 片段可与 deliveryId 对上（可反查）");
	}
	assert.equal(s.tabSessionId, "0123456789abcdef", "收方会话 id 保留（可达性坐标）");
	assert.match(s.detail, /收方会话 0123456789abcdef/, "正文也带上收方会话");
});

test("out-stuck 字段完整性：邮件正文含机械可解析的归心行（kvLine）", async () => {
	const { kvLine } = await import("../domain/watchdog-core.ts");
	const sigs = evaluateOutStuckSignals(
		[
			{
				id: "dl-abc-1-deadbeef",
				toSessionId: "t-1",
				toLabel: "worker-a",
				toProject: "/p",
				queuedAt: ago(45),
				originSessionId: "o",
				senderLabel: "pm-role",
			},
		],
		TH,
		NOW,
	);
	const line = kvLine(sigs[0] as never);
	assert.match(line, /tab=worker-a/);
	assert.match(line, /project=\/p/);
	assert.match(line, /delivery=dl-abc-1-deadbeef/);
	assert.match(line, /sender=pm-role/);
	assert.match(line, /session=t-1/);
	assert.ok(!line.includes("?"), "机械行不含 `?`");
});

test("out-stuck：未达阈值不告警（既有判据不破）", () => {
	const sigs = evaluateOutStuckSignals(
		[{ id: "dl-y-1-aa", toSessionId: "y", queuedAt: ago(5), originSessionId: "o", senderLabel: "s" }],
		TH,
		NOW,
	);
	assert.equal(sigs.length, 0);
});

/* ------------------------------------------------------------------ */
/* ② 退化文案                                                          */
/* ------------------------------------------------------------------ */

test("退化文案：未解析即「收件人未解析」，不是 `?`，且不伪造地址", () => {
	const r = resolveAlertRecipient({ tabSessionId: "t-1", signalOriginSessionId: "o-1" });
	assert.equal(r.resolved, false);
	assert.equal(r.label, RECIPIENT_UNRESOLVED);
	assert.equal(r.label, "收件人未解析");
	assert.ok(!r.label.includes("?"), "占位文案不含问号");
	// 保守回退：给出可投递的原地址（现行为），不是编造的新地址
	assert.equal(r.originSessionId, "o-1");
	assert.equal(r.mailbox, "o-1");
	const line = recipientLine(r);
	assert.match(line, /收件人未解析/);
	assert.match(line, /保守回退/, "回退意图写明");
	assert.ok(!line.includes("?"), "正文不留问号：" + line);
});

test("退化文案：无任何 origin 时也不出 `?`（缺地址 = 未解析）", () => {
	const r = resolveAlertRecipient({ signalOriginSessionId: "" });
	assert.equal(r.resolved, false);
	assert.equal(r.label, RECIPIENT_UNRESOLVED);
	const line = recipientLine(r);
	assert.ok(!line.includes("?"), line);
});

test("退化文案：recipient 缺省时 recipientLine 也如实标注", () => {
	const line = recipientLine(undefined);
	assert.match(line, /收件人未解析/);
	assert.ok(!line.includes("?"), line);
});

/* ------------------------------------------------------------------ */
/* ③ PM 收件人解析两态                                                 */
/* ------------------------------------------------------------------ */

test("PM 收件人解析命中：tab 会话 → registry origin → 该会话 mailbox 地址 + 展示名", () => {
	const r = resolveAlertRecipient({
		tabSessionId: "tab-sid",
		// 信号侧自带的 origin 与 registry 不一致 → 以 registry（ownership 真源）为准
		signalOriginSessionId: "stale-origin",
		tabs: { "tab-sid": { originSessionId: "pm-sid", label: "worker-a" } },
		mailboxes: { "pm-sid": "mailbox-dir" },
		roleLabels: { "pm-sid": "pm-role" },
	});
	assert.equal(r.resolved, true);
	assert.equal(r.originSessionId, "pm-sid");
	assert.equal(r.mailbox, "mailbox-dir", "投递用 mailbox 地址（不是会话 id）");
	assert.equal(r.label, "pm-role", "收件人取 PM展示名");
	assert.match(recipientLine(r), /PM解析命中/);
});

test("PM 收件人解析命中：registry 无行 → 退信号侧 origin；无展示名退会话短 id", () => {
	const r = resolveAlertRecipient({
		tabSessionId: "tab-sid",
		signalOriginSessionId: "0123456789abcdef-xyz",
		mailboxes: { "0123456789abcdef-xyz": "mailbox-dir" },
	});
	assert.equal(r.resolved, true);
	assert.equal(r.mailbox, "mailbox-dir");
	assert.match(r.label, /^会话 01234567/, "无展示名时如实给会话短 id");
});

test("PM 收件人解析未命中：registry 有 origin 但邮箱地址表里没有 → 未解析（不猜地址）", () => {
	const r = resolveAlertRecipient({
		tabSessionId: "tab-sid",
		signalOriginSessionId: "o-1",
		tabs: { "tab-sid": { originSessionId: "pm-sid", label: "worker-a" } },
		mailboxes: {}, // 地址表空：无法确定可投递地址
	});
	assert.equal(r.resolved, false);
	assert.equal(r.label, RECIPIENT_UNRESOLVED);
	assert.equal(r.originSessionId, "o-1", "回退保守原地址");
});

/* ------------------------------------------------------------------ */
/* ④ 既有五信号语义不破                                                */
/* ------------------------------------------------------------------ */

test("信号面清单：五信号 + 矩阵 A6/A7 + abn-turn-end（状态提醒类不得复活）", () => {
	assert.deepEqual(
		[...WATCHDOG_SIGNAL_KINDS].sort(),
		["abn-turn-end", "err-burst", "out-stuck", "output-repetition", "provider-error", "tool-loop", "tool-void-burst", "turn-hung"].sort(),
	);
});

test("五信号判据阈值不破：resolveThresholds 既有默认值仍在", () => {
	const th = resolveThresholds({});
	assert.equal(th.turnHungMin, 20);
	assert.equal(th.errBurst, 3);
	assert.equal(th.outStuckMin, 30);
	assert.equal(th.toolVoidBurstMax, 3);
	assert.equal(th.silenceGraceMin, 10);
	assert.equal(th.silenceMaxMin, 120);
	assert.equal(th.toolLoopRepeatMin, 5);
	assert.equal(th.outputRepetitionMin, 10);
});

/* ------------------------------------------------------------------ */
/* 陈旧进程检测（补录四十 第 3 点：进程内路径，无外部探针）              */
/* ------------------------------------------------------------------ */

const { inspectDownlinkVersion } = await import("../watchdog/watchdog.ts");
const { reportDownlinkVersionDrift, resetVersionAlertOnce } = await import("../core/version-alert.ts");

test("陈旧进程检测：发方/磁盘均一致 → 不告警", () => {
	const v = inspectDownlinkVersion("abc1234", "abc1234", "abc1234");
	assert.equal(v.stale, false);
	assert.equal(v.loaded, "abc1234");
});

test("陈旧进程检测：发方声明版本 ≠ 本进程加载 → 如实告警（含两侧版本号）", () => {
	const v = inspectDownlinkVersion("abc1234", "def5678", "def5678");
	assert.equal(v.stale, true);
	assert.match(v.detail, /abc1234/);
	assert.match(v.detail, /def5678/);
	assert.match(v.detail, /扩展版本不一致/);
});

test("陈旧进程检测：本进程加载 ≠ 磁盘（进程跑旧代码）→ 如实告警", () => {
	const v = inspectDownlinkVersion(undefined, "abc1234", "fff9999");
	assert.equal(v.stale, true);
	assert.match(v.detail, /过期代码/);
	assert.match(v.detail, /重载 pi/);
});

test("陈旧进程检测：+dirty 后缀不参与判定；unknown 一律不可比（不误报）", () => {
	assert.equal(inspectDownlinkVersion("abc1234+dirty", "abc1234", "abc1234").stale, false);
	assert.equal(inspectDownlinkVersion(undefined, "unknown", "abc1234").stale, false);
	assert.equal(inspectDownlinkVersion(undefined, "abc1234", "unknown").stale, false);
	assert.equal(inspectDownlinkVersion("", "abc1234", "abc1234").stale, false, "老信封无版本字段不误报");
});

const flush = () => new Promise<void>((r) => setImmediate(() => setImmediate(r)));

test("陈旧进程检测：每进程只告警一次（不刷屏），重置后可再报", async () => {
	resetVersionAlertOnce();
	const sent: string[] = [];
	const deps = {
		loaded: "old1234",
		onDisk: () => "new5678",
		notify: (m: string) => sent.push(m),
	};
	const dl = { sender: { label: "x", project: "p", version: "new5678" } };
	reportDownlinkVersionDrift(dl, deps);
	reportDownlinkVersionDrift(dl, deps);
	await flush();
	assert.equal(sent.length, 1, "同进程只通知一次");
	resetVersionAlertOnce();
	reportDownlinkVersionDrift(dl, deps);
	await flush();
	assert.equal(sent.length, 2);
});

test("陈旧进程检测：一致时零通知（只留日志）", async () => {
	resetVersionAlertOnce();
	const sent: string[] = [];
	const logs: string[] = [];
	reportDownlinkVersionDrift(
		{ sender: { label: "x", project: "p", version: "abc1234" } },
		{ loaded: "abc1234", onDisk: () => "abc1234", notify: (m) => sent.push(m), log: (m) => logs.push(m) },
	);
	await flush();
	assert.equal(sent.length, 0);
	assert.ok(logs.length >= 1, "事实行仍进日志");
});

test("补录四十五：版本检测不得阻塞/抛出（磁盘版本计算抛错也不影响）", async () => {
	resetVersionAlertOnce();
	const logs: string[] = [];
	let threw = false;
	try {
		reportDownlinkVersionDrift(
			{ sender: { label: "x", project: "p", version: "bbb2222" } },
			{
				loaded: "aaa1111",
				onDisk: () => {
					throw new Error("git hung");
				},
				notify: () => {
					throw new Error("notify failed");
				},
				log: (m) => logs.push(m),
			},
		);
	} catch {
		threw = true;
	}
	assert.equal(threw, false, "调用本身绝不抛出（同步段）");
	await flush();
	// 异步段内抛错也只留日志，不冒泡成未捕获异常
	assert.ok(logs.some((l) => l.includes("version check failed")), `应留失败日志：${logs.join("|")}`);
});

test("补录四十五：同步返回 void（调用方不依赖结果，注入优先）", () => {
	resetVersionAlertOnce();
	const ret = reportDownlinkVersionDrift({ sender: { label: "x", project: "p", version: "zzz" } });
	assert.equal(ret, undefined, "返回值 void——调用方无从等待，也就无从阻塞");
});

/* ------------------------------------------------------------------ */
/* 磁盘侧收件人解析（真实文件隔离）                                     */
/* ------------------------------------------------------------------ */

test("resolveRecipientOnDisk：registry + 邮箱地址表就位即命中 PM", async () => {
	const { resolveRecipientOnDisk } = await import("../watchdog/watchdog.ts");
	const root = mkdtempSync(join(tmpdir(), "pps-recip-"));
	const mailbox = join(root, "mailbox");
	mkdirSync(mailbox, { recursive: true });
	mkdirSync(join(root, "sessions"), { recursive: true });
	const tabFile = join(root, "sessions", "2026-11-18T00-00-00Z_tab-sid.jsonl");
	const pmFile = join(root, "sessions", "2026-11-18T00-00-00Z_pm-sid.jsonl");
	writeFileSync(tabFile, "");
	writeFileSync(pmFile, "");
	writeFileSync(
		join(root, "tabs.json"),
		JSON.stringify({
			tabs: [
				{ windowId: "@1", label: "worker-a", project: "/p", sessionFile: tabFile, dispatched: true },
				// PM 行：归属项目现行管家（origin-retire 单：收件人=归属项目现任 PM）
				{ windowId: "@2", label: "pm-harness", project: "/p", sessionFile: pmFile, role: "pm" },
			],
		}),
	);
	// 邮箱地址表：信封 originSessionId = **地址本身**（= 会话 id；writeMail 的寻址键，
	// 不是目录名；短总线 id 时代文件名不再嵌会话 id，地址表按信封字段扫描）
	writeFileSync(join(mailbox, "m0000000000-abcd1234.json"), JSON.stringify({ originSessionId: "pm-sid" }));
	const r = resolveRecipientOnDisk("tab-sid", "pm-sid", root, mailbox);
	assert.equal(r.resolved, true);
	assert.equal(r.originSessionId, "pm-sid");
	// 地址 = 会话 id。早期实现错填 basename(mailboxDir)，导致向导心后的投递飞向
	// 一个叫「mailbox」的假会话（集成单测 ① 实测抓到，此处锁定正确语义）。
	assert.equal(r.mailbox, "pm-sid", "投递地址是会话 id，不是邮箱目录名");
	assert.equal(r.label, "pm-harness", "PM展示名 = 归属项目现任 PM 行的 label");
});

test("resolveRecipientOnDisk：注册表/邮箱都空 → 未解析但保守回退（不炸）", async () => {
	const { resolveRecipientOnDisk } = await import("../watchdog/watchdog.ts");
	const root = mkdtempSync(join(tmpdir(), "pps-recip-empty-"));
	const r = resolveRecipientOnDisk("tab-sid", "o-1", root, join(root, "nonexistent-mailbox"));
	assert.equal(r.resolved, false);
	assert.equal(r.label, RECIPIENT_UNRESOLVED);
	assert.equal(r.originSessionId, "o-1");
});
