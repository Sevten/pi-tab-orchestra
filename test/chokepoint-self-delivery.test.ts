/**
 * 发射层 chokepoint（2026-11-22 漏网审计单）。
 *
 * 背景：2c76dbe 把 selfDeliverSuppressed 散布在 deliverOnSettle/handlers settleDelivery
 * 两个分支，PM「看板唤醒起回合」路径的 origin 兜底解析命中 registry 身份行
 * （PM 供给行 originSessionId == 本会话自身 id）→ origin==self 判定恒 false →
 * events.jsonl 漏出 15:29/15:30/15:41/15:51 四条自产 deliver。本单收口：
 *
 * ① chokepoint：writeMailChecked = 全部投递写点（deliverOnSettle / watchdog /
 *   error-watcher / urgent）唯一入箱口（askOrigin 已随 bus-mailbox-retire 删），自产/无血统投递不入箱。
 * ② origin 血统真值：resolveTrueOrigin——面包屑唯一权威，身份行不再兜底
 *   （PM 行 origin==self 是行值身份不是血统身份）。
 * ③ smoke-retire 守卫：生产源码禁出现 writeMail( 原语（写点必须走 chokepoint）。
 *
 * 防回归核心：任何路径的自产投递都零邮件（零 deliver 事件/台账随邮件归零）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
	mailWriteSuppressed,
	writeMailChecked,
	writeWatchdogMail,
	writeMail,
	configureMailWrite,
	resetMailWrite,
	listMailFor,
	type Mail,
} from "../delivery/mailbox.ts";
import { resolveDeliveryTarget, selfDeliverSuppressed, deliverOnSettle } from "../delivery/delivery.ts";

const tmpMailbox = () => mkdtempSync(join(tmpdir(), "pps-chokepoint-mail-"));

const mailOf = (originSessionId: string | null, kind: Mail["kind"] = "delivery") =>
	({
		kind,
		originSessionId,
		from: { label: "t", project: "p" },
		...(kind === "delivery"
			? { delivery: { kind: "结论", text: "x", tabSessionId: "tab-1" } }
			: {}),
		at: new Date().toISOString(),
	}) as Omit<Mail, "id">;

const mailCount = (dir: string, sessionId: string) => listMailFor(dir, sessionId).length;

/* ---------------- ① chokepoint 纯函数判定 ---------------- */

test("mailWriteSuppressed：同会话回环拦截；他会话放行；无血统指针保守拦截", () => {
	assert.equal(mailWriteSuppressed({ originSessionId: "SELF", selfSessionId: "SELF" }), true, "origin==self 拦截");
	assert.equal(mailWriteSuppressed({ originSessionId: "OTHER", selfSessionId: "SELF" }), false, "他会话放行");
	assert.equal(mailWriteSuppressed({ originSessionId: null, selfSessionId: "SELF" }), true, "无血统指针保守拦截");
	assert.equal(mailWriteSuppressed({ originSessionId: "OTHER", selfSessionId: undefined }), false, "无 host 注入仅拦无指针");
});

test("resolveDeliveryTarget：归属项目 → 现行 PM；无 PM → null（fail-closed）；非 PM 行不命中", () => {
	const registry = {
		tabs: [
			{ project: "/proj/a", sessionId: "PM-A", role: "pm" as const },
			{ project: "/proj/a/", sessionId: "W-A1", role: "worker" as const },
			{ project: "/proj/a", sessionId: "PM-OLD", role: "pm" as const, releasedAt: "t" },
			{ project: "/proj/b", sessionId: "PM-B", role: "pm" as const },
		],
	};
	assert.equal(resolveDeliveryTarget({ project: "/proj/a" }, registry), "PM-A", "命中现行 PM");
	assert.equal(resolveDeliveryTarget({ project: "/proj/a/" }, registry), "PM-A", "项目键尾斜杠归一");
	assert.equal(resolveDeliveryTarget({ project: "/proj/none" }, registry), null, "无 PM 在位 → null");
	assert.equal(resolveDeliveryTarget({ project: "/proj/a" }, null), null, "registry 失明 → null");
	assert.equal(resolveDeliveryTarget(null, registry), null, "无归属 → null");
	assert.equal(resolveDeliveryTarget({ project: "/proj/a" }, { tabs: [{ project: "/proj/a", sessionId: "PM-OLD", role: "pm", releasedAt: "t" }] }), null, "已释放 PM 行不命中");
});

test("writeMailChecked：自产/无血统零邮件；他会话照常落箱（端到端）", () => {
	const dir = tmpMailbox();
	try {
		configureMailWrite({ selfSessionId: "SELF" });
		assert.equal(writeMailChecked(mailOf("SELF"), { dir }), null, "自产：返回 null 不落箱");
		assert.equal(writeMailChecked(mailOf(null), { dir }), null, "无血统：返回 null 不落箱");
		assert.equal(existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).length : 0, 0, "零邮件落盘");
		const m = writeMailChecked(mailOf("OTHER"), { dir });
		assert.ok(m, "他会话照常落箱");
		assert.equal(mailCount(dir, "OTHER"), 1);
	} finally {
		resetMailWrite();
	}
});

/* ---------------- ② 全写点参数化：任何路径的自产投递都零邮件 ---------------- */

test("deliverOnSettle（正常回合回执路径）：自产（含 PM 行值身份兜底场景）零邮件", async () => {
	const dir = tmpMailbox();
	try {
		configureMailWrite({ selfSessionId: "PM-SELF" });
		// 模拟漏网根因现场：origin 解析层若仍把 PM 行值身份兜成 origin==self，
		// chokepoint 兜底拦截（第二道防线）。
		const r = await deliverOnSettle({
			originSessionId: "PM-SELF",
			tabSessionId: "PM-SELF",
			tabCwd: "/tmp",
			mailboxDir: dir,
			sessionFile: "/nonexistent-session-file.jsonl",
		});
		assert.equal(r.delivered, undefined, "自产投递零交付");
		assert.equal(mailCount(dir, "PM-SELF"), 0, "零邮件（零 deliver 事件/台账随邮件归零）");
	} finally {
		resetMailWrite();
	}
});

test("deliverOnSettle：无血统指针（null origin）零邮件——诚实降级不猜", async () => {
	const dir = tmpMailbox();
	const r = await deliverOnSettle({
		originSessionId: null,
		tabSessionId: "SOME-TAB",
		tabCwd: "/tmp",
		mailboxDir: dir,
		sessionFile: "/nonexistent.jsonl",
	});
	assert.equal(r.delivered, undefined);
	assert.ok(!existsSync(dir) || readdirSync(dir).filter((f) => f.endsWith(".json")).length === 0);
});

test("watchdog 催办例外：watchdog 管线对 PM（origin==本会话）催办合法自达，不受 chokepoint 拦截", () => {
	// writeWatchdogMail 直接走 writeMail 原语（无豁免）——PM是工人 tab 的 origin，
	// S6 催办必须能到达本进程邮箱。这里只验证原语路径未被 chokepoint 包裹。
	const dir = tmpMailbox();
	try {
		configureMailWrite({ selfSessionId: "PM-SELF" });
		const m = writeWatchdogMail(mailOf("PM-SELF"), { dir });
		assert.ok(m, "watchdog 对自身 origin 的催办不拦（S6 合法自达）");
		assert.equal(mailCount(dir, "PM-SELF"), 1);
	} finally {
		resetMailWrite();
	}
});

test("selfDeliverSuppressed 前置判定保持（防御纵深）：origin==self 抑制；他会话/无 id 不抑制", () => {
	assert.equal(selfDeliverSuppressed({ selfSessionId: "SELF", origin: "SELF" }), true);
	assert.equal(selfDeliverSuppressed({ selfSessionId: "SELF", origin: "OTHER" }), false);
	assert.equal(selfDeliverSuppressed({ selfSessionId: undefined, origin: "SELF" }), false);
});

/* ---------------- ③ 守卫：生产写点全部走 chokepoint ---------------- */

test("守卫：生产源码中上行投递写点（delivery/urgent）全部 writeMailChecked，无 writeMail( 原语", () => {
	const productionFiles = [
		"delivery/delivery.ts",
		"delivery/urgent.ts",
		"watchdog/error-watcher.ts",
	] as const;
	for (const f of productionFiles) {
		const src = readFileSync(join(import.meta.dirname, "..", f), "utf8");
		assert.ok(src.includes("writeMailChecked"), `${f} 走 chokepoint`);
		assert.doesNotMatch(src, /(?<!Checked)(?<!function )writeMail\(/, `${f} 无 writeMail 原语直调`);
	}
});
