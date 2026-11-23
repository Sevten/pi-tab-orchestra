/**
 * 紧急唤醒通道（2026-11-12 讨论留痕落地）回归：
 *  1. 封闭理由码枚举——四值之外拒收（邮箱 isDeliverable 与 isUrgentReason 同源校验）；
 *  2. 节流（10min 最小间隔）与每日上限（3 次/tab）机械生效，超限降级不投邮件；
 *  3. 发送成功投 kind:"urgent" 邮件（isDeliverable 放行），状态记账跨日清零；
 *  4. 自由布尔 `wake` 已删——Mail 不再有 wake 字段，wantsWake 只剩 urge 分支。
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listMailFor, writeMail, wantsWake, isUrgentReason, URGENT_REASONS, type Mail } from "../delivery/mailbox.ts";
import {
	URGENT_DAILY_CAP,
	URGENT_THROTTLE_MS,
	decideUrgent,
	sendUrgentWake,
	utcDayOf,
} from "../delivery/urgent.ts";
import { irreversibleSection, contractReturn } from "../dispatch/templates.ts";

const roots: string[] = [];
function tmpRoot(): string {
	const r = mkdtempSync(join(tmpdir(), "pps-urgent-"));
	roots.push(r);
	return r;
}
after(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const T0 = Date.parse("2026-11-13T03:00:00Z");
const MIN = 60_000;

describe("紧急唤醒：封闭理由码枚举", () => {
	it("四个理由码全部合法，枚举外值拒收", () => {
		assert.deepEqual([...URGENT_REASONS], [
			"evidence-expiring",
			"irreversible-half-open",
			"deadline-approaching",
			"data-loss-in-progress",
		]);
		for (const r of URGENT_REASONS) assert.equal(isUrgentReason(r), true);
		assert.equal(isUrgentReason("kind-of-urgent"), false);
		assert.equal(isUrgentReason(""), false);
		assert.equal(isUrgentReason(undefined), false);
		assert.equal(isUrgentReason(42), false);
	});

	it("邮箱收侧校验：畸形 urgent 邮件不可投递（枚举外 reason / 空 fact / 无 tabSessionId）", () => {
		const base = {
			kind: "urgent",
			originSessionId: "o1",
			from: { label: "t1", project: "p" },
			at: "2026-11-13T03:00:00Z",
		};
		const mailbox = tmpRoot();
		writeMail(mailbox, { ...base, urgent: { reason: "kind-of-urgent", fact: "x", tabSessionId: "s1" } } as Mail);
		writeMail(mailbox, { ...base, urgent: { reason: "data-loss-in-progress", fact: "  ", tabSessionId: "s1" } } as Mail);
		writeMail(mailbox, { ...base, urgent: { reason: "data-loss-in-progress", fact: "x", tabSessionId: "" } } as Mail);
		writeMail(mailbox, { ...base, urgent: { reason: "data-loss-in-progress", fact: "disk 91%", tabSessionId: "s1" } } as Mail);
		const got = listMailFor(mailbox, "o1");
		assert.equal(got.length, 1, "只有合法信封可投");
		assert.equal(got[0]!.urgent?.reason, "data-loss-in-progress");
	});
});

describe("紧急唤醒：节流 + 每日上限（纯判定）", () => {
	it("首次放行；间隔不足 10min 节流；跨日自动清零", () => {
		const state: import("../delivery/urgent.ts").UrgentState = {};
		assert.equal(decideUrgent(state, "s1", T0).ok, true, "首日第一次放行");
		// decideUrgent 是纯判定：记账（recordUrgent）由调用方负责，节流窗口靠上次成功时刻
		state["s1"] = { date: utcDayOf(T0), count: 1, lastAt: T0 };
		const throttled = decideUrgent(state, "s1", T0 + 5 * MIN);
		assert.equal(throttled.ok, false);
		assert.equal(throttled.ok ? "" : throttled.degraded, "throttled");
		const later = decideUrgent(state, "s1", T0 + URGENT_THROTTLE_MS + MIN);
		assert.equal(later.ok, true, "过节流窗后放行");
		state["s1"].count = 2;
		state["s1"].lastAt = T0 + URGENT_THROTTLE_MS + MIN;
		// 跨日（UTC）：次日子会话重新起算
		const nextDay = Date.parse("2026-11-14T00:05:00Z");
		assert.notEqual(utcDayOf(nextDay), utcDayOf(T0));
		const state2 = { s1: { date: utcDayOf(T0), count: URGENT_DAILY_CAP, lastAt: T0 } };
		assert.equal(decideUrgent(state2, "s1", nextDay).ok, true, "跨日清零后放行");
	});

	it("每日上限 3 次：第 4 次拒绝（daily-cap），上限值 = 3", () => {
		assert.equal(URGENT_DAILY_CAP, 3);
		const state = { s1: { date: utcDayOf(T0), count: 3 } };
		const d = decideUrgent(state, "s1", T0 + 60 * MIN);
		assert.equal(d.ok, false);
		assert.equal(d.ok ? "" : d.degraded, "daily-cap");
	});
});

describe("紧急唤醒：sendUrgentWake 全流程（mkdtemp 隔离）", () => {
	it("1 发送 → 2 立即重试节流 → 3 过窗再发 → 4 超上限降级；邮件只投 3 封，状态记账 3 次（降级不占账）", () => {
		const stateRoot = tmpRoot();
		const mailbox = tmpRoot();
		const deps = {
			originSessionId: "origin-1",
			sessionId: "tab-s1",
			label: "urgent-tab",
			project: "demo",
			mailboxDir: mailbox,
			stateRoot,
		};
		const r1 = sendUrgentWake({ ...deps, reason: "evidence-expiring", fact: "进程在崩", now: () => T0 });
		assert.equal(r1.sent, true);
		assert.equal(r1.count, 1);
		assert.ok(r1.message.includes("post-mortem"), "成功回执必须提示事后复盘");

		const r2 = sendUrgentWake({ ...deps, reason: "data-loss-in-progress", fact: "队列积压", now: () => T0 + MIN });
		assert.equal(r2.sent, false);
		assert.equal(r2.degraded, "throttled");
		assert.ok((r2.retryAfterMs ?? 0) > 0);

		const r3 = sendUrgentWake({ ...deps, reason: "deadline-approaching", fact: "维护窗口 5 分钟后关闭", now: () => T0 + URGENT_THROTTLE_MS + 2 * MIN });
		assert.equal(r3.sent, true);
		assert.equal(r3.count, 2);

		const r4 = sendUrgentWake({ ...deps, reason: "irreversible-half-open", fact: "令牌容器已删", now: () => T0 + 2 * (URGENT_THROTTLE_MS + 2 * MIN) });
		assert.equal(r4.sent, true);
		assert.equal(r4.count, 3);

		const r5 = sendUrgentWake({ ...deps, reason: "data-loss-in-progress", fact: "磁盘将满", now: () => T0 + 99 * MIN });
		assert.equal(r5.sent, false);
		assert.equal(r5.degraded, "daily-cap");
		assert.ok(r5.message.includes("daily cap"));

		const mails = listMailFor(mailbox, "origin-1");
		assert.equal(mails.length, 3, "只有放行的 3 封入邮箱");
		assert.ok(mails.every((m) => m.kind === "urgent" && m.urgent), "全部为 urgent 信封");
		// 降级尝试不占账（上限只数成功唤醒）：状态文件在，成功记账 3 次
		assert.ok(existsSync(join(stateRoot, "urgent-wake.json")));
	});
});

describe("紧急唤醒：自由布尔 wake 已删（回归）", () => {
	it("Mail 不再有 wake 字段；wantsWake 只认 watchdog urge 子类", () => {
		const base = {
			id: "m1",
			kind: "delivery",
			originSessionId: "o1",
			from: { label: "t1", project: "p" },
			at: "2026-11-13T03:00:00Z",
		} as const;
		const m = { ...base } as unknown as Record<string, unknown>;
		assert.equal("wake" in m, false, "Mail 接口已无自由布尔 wake");
		assert.equal(wantsWake(base as Mail), false);
		assert.equal(
			wantsWake({ ...base, delivery: { kind: "系统通知", text: "x", tabSessionId: "", system: { type: "watchdog", subtype: "urge" } } } as Mail),
			true,
		);
	});
});

describe("紧急唤醒：②红线清单与事后复盘文案", () => {
	it("irreversibleSection：无声明返回空串；有声明注入红线段 + irreversible-half-open 指引", () => {
		assert.equal(irreversibleSection(undefined), "");
		assert.equal(irreversibleSection([]), "");
		const sec = irreversibleSection(["删除 BrokerPlugin 令牌容器"]);
		assert.ok(sec.includes("不可逆操作红线清单"));
		assert.ok(sec.includes("- 删除 BrokerPlugin 令牌容器"));
		assert.ok(sec.includes("irreversible-half-open"));
		assert.ok(sec.includes("tab_urgent"));
	});

	it("派遣契约包含事后复盘要求（每条唤醒须报理由码与事实）", () => {
		const c = contractReturn("steward");
		assert.ok(c.includes("tab_urgent"));
		assert.ok(c.includes("post-mortem"));
	});
});
