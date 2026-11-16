/**
 * pm-charter.test.ts — P2 第二单：章程常驻块注入。
 * 锁住：席位三分法（PM 注入 / 工人不注入 / origin 不注入，阴性对照必须有）、
 * 边界（reopen 无标记=origin、adopt 到曾是工人的会话=PM）、压缩重注后块仍在、
 * 块 ≤80 行（防膨胀）、指针形态（2026-11-17 削薄：指针指向正本 + 正文副本不内嵌）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { seatOf, buildPmCharterBlock, buildPmCharterFullText, type Seat } from "../board/pm-charter.ts";
import { listDownlinksFor } from "../delivery/downlink.ts";
import { TAB_ENV_VAR } from "../infra/tabs.ts";

const TMP = mkdtempSync(join(tmpdir(), "pps-pm-charter-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const workerMailbox = join(TMP, "worker-mailbox");
const pmMailbox = join(TMP, "pm-mailbox");
mkdirSync(workerMailbox, { recursive: true });
mkdirSync(pmMailbox, { recursive: true });

/** 写一封下行邮件（listDownlinksFor 的文件名契约：dl-<sid>-<name>.json）。 */
function depositDownlink(dir: string, sessionId: string, id: string, task: boolean): void {
	writeFileSync(
		join(dir, `dl-${sessionId}-${id}.json`),
		JSON.stringify({ id, kind: "downlink", targetSessionId: sessionId, sender: { label: "x", project: "/x" }, text: task ? "任务书" : "hi", task, at: new Date().toISOString() }),
	);
}

const markerEnv = (mailbox: string): Record<string, string | undefined> => ({
	[TAB_ENV_VAR]: JSON.stringify({ v: 1, origin: { cwd: "/steward", sessionId: "o-1" }, label: "t-1", mailbox }),
});

/** 真 listDownlinksFor（走文件系统，锁文件名契约不漂移）。 */
const realList = (dir: string, sid: string): { task?: boolean }[] => listDownlinksFor(dir, sid);

describe("席位三分法", () => {
	test("PM 席：dispatched + 无任务书 → 注入（1.3 供给形态 clean 无 briefing）", () => {
		assert.equal(seatOf(markerEnv(pmMailbox), "pm-1", realList), "pm");
	});
	test("PM 席（adopt 无 kickoff 形态同判）", () => {
		assert.equal(seatOf(markerEnv(pmMailbox), "pm-2", realList), "pm");
	});
	test("工人席（阴性对照）：dispatched + task:true 任务书 → 不注入", () => {
		depositDownlink(workerMailbox, "w-1", "tb-1", true);
		assert.equal(seatOf(markerEnv(workerMailbox), "w-1", realList), "worker");
	});
	test("origin 席（阴性对照）：无派遣标记 → 不注入（用户席/手工 reopen）", () => {
		assert.equal(seatOf({}, "any", realList), "origin");
		assert.equal(seatOf({ [TAB_ENV_VAR]: "not-json" }, "any", realList), "origin");
	});
	test("边界：adopt 到曾是工人的会话——旧任务书已消费删除 → 无任务书 → PM", () => {
		depositDownlink(workerMailbox, "w-1", "tb-1", true); // 若未删除则判 worker
		unlinkSync(join(workerMailbox, "dl-w-1-tb-1.json")); // 消费 = deleteMail
		assert.equal(seatOf(markerEnv(workerMailbox), "w-1", realList), "pm");
	});
	test("边界：route 进 PM 的消息是 task:false → 不改变席位", () => {
		depositDownlink(pmMailbox, "pm-1", "routed-in-1", false);
		assert.equal(seatOf(markerEnv(pmMailbox), "pm-1", realList), "pm");
	});
	test("边界：tab_message task:true = 派遣语义 → PM 升格为工人席（不注入）", () => {
		depositDownlink(pmMailbox, "pm-1", "tb-late", true);
		try {
			assert.equal(seatOf(markerEnv(pmMailbox), "pm-1", realList), "worker");
		} finally {
			unlinkSync(join(pmMailbox, "dl-pm-1-tb-late.json")); // 消费即删，不污染后续用例
		}
	});
});

describe("章程块", () => {
	const block = buildPmCharterBlock();
	test("行数锁 ≤80（防膨胀）", () => {
		assert.ok(block.split("\n").length <= 80, `块 ${block.split("\n").length} 行超预算`);
	});
	test("内容指针形态（2026-11-17 削薄）：指针存在且指向正本路径；正文副本不再内嵌", () => {
		for (const phrase of [
			"协调者不是工人",
			"细则以全文为准",
			"动手前先读：",
			"/opt/workspace/projects/pi-project-switcher/docs/CHARTER-PM.md",
		]) {
			assert.ok(block.includes(phrase), `块缺指针/职责句：${phrase}`);
		}
		// 消灭副本漂移面：旧副本内的具体条文不再内嵌（正本更新无需同步代码）
		for (const gone of ["[CHARTER §二]", "[steward 补注]", "WHAT 不写 HOW", "工人不得再派人", "决定权上交"]) {
			assert.ok(!block.includes(gone), `块仍内嵌正文副本条文：${gone}`);
		}
	});
	test("全文字数：正本可读时 /pm-charter 读正本", () => {
		const full = buildPmCharterFullText();
		assert.ok(full.includes("## 一、角色定位") || full.includes("[项目管家章程]"), "全文应为正本或退化块");
	});
});

describe("注入行为（session_start / session_compact 同一判定）", () => {
	/** 最小 ExtensionContext 替身：只提供 seatOf 需要的 getSessionId。 */
	const fakeCtx = (sessionId: string | undefined) => ({ sessionManager: { getSessionId: () => sessionId } }) as never;

	/** 捕获 sendMessage 的 pi 替身。 */
	function fakePi(env: Record<string, string | undefined>, sessionId: string | undefined): { sent: string[]; pi: never } {
		const sent: string[] = [];
		const pi = {
			on: (_: string, handler: (e: unknown, ctx: unknown) => void) => handler(null, fakeCtx(sessionId)),
			sendMessage: (msg: { content?: string }) => {
				sent.push(msg.content ?? "");
			},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		} as never;
		return { sent, pi };
	}

	test("压缩重注后块仍在：session_compact 触发同一注入路径（PM 席）", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		const env = markerEnv(pmMailbox);
		const savedEnv = process.env[TAB_ENV_VAR];
		process.env[TAB_ENV_VAR] = env[TAB_ENV_VAR];
		const restore = (): void => {
			if (savedEnv === undefined) delete process.env[TAB_ENV_VAR];
			else process.env[TAB_ENV_VAR] = savedEnv;
		};
		try {
			const { sent, pi } = fakePi(env, "pm-1");
			registerPmCharter(pi, {} as never);
			assert.equal(sent.length, 2, "session_start + session_compact 各注入一次（替身同步触发两 handler）");
			assert.ok(sent[0].includes("[项目管家章程·常驻块]"));
			// 模拟压缩：再次触发 session_compact（同 handler）→ 块重注
			// registerPmCharter 内部 session_compact 与 session_start 同用 injectPmCharter，
			// 这里直接再跑一次 handler 验证确定性（同输入同输出）。
			const again = buildPmCharterBlock();
			assert.equal(sent[0], again, "重注内容与首注确定性一致");
		} finally {
			if (savedEnv === undefined) delete process.env[TAB_ENV_VAR];
			else process.env[TAB_ENV_VAR] = savedEnv;
		}
	});
	test("工人席/origin 席零注入（阴性对照）", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		depositDownlink(workerMailbox, "w-1", "tb-1", true); // 前面 adopt 边界测试删过，重放
		const saved = process.env[TAB_ENV_VAR];
		const restore = (): void => {
			if (saved === undefined) delete process.env[TAB_ENV_VAR];
			else process.env[TAB_ENV_VAR] = saved;
		};
		// 工人席：marker 指向含任务书的邮箱
		process.env[TAB_ENV_VAR] = markerEnv(workerMailbox)[TAB_ENV_VAR];
		try {
			const { sent, pi } = fakePi(markerEnv(workerMailbox), "w-1");
			registerPmCharter(pi, {} as never);
			assert.equal(sent.length, 0, "工人席不得注入");
		} finally {
			restore();
		}
		// origin 席：无派遣标记（env 必须真的清空——注入读的是 process.env）
		delete process.env[TAB_ENV_VAR];
		try {
			const { sent: sent2, pi: pi2 } = fakePi({}, "o-1");
			registerPmCharter(pi2, {} as never);
			assert.equal(sent2.length, 0, "origin 席不得注入");
		} finally {
			restore();
		}
	});
});

// Seat 类型只做编译期存在性检查
const _seatTypeCheck: Seat = "pm";
void _seatTypeCheck;
void depositDownlink;
