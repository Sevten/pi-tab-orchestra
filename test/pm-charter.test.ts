/**
 * pm-charter.test.ts — P2 第二单：章程常驻块注入。
 * 锁住：角色三分法（PM 注入 / 工人不注入 / origin 不注入，阴性对照必须有）、
 * 边界（reopen 无标记=origin、adopt 到曾是工人的会话=PM）、压缩重注后块仍在、
 * 块 ≤120 行（防膨胀）、全文注入形态（2026-11-22 拍板：运行时读正本全文注入，
 * 含关键节标题；读不到正本时退化为内置指针块）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync, copyFileSync, existsSync as _exists } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { roleOf, buildPmCharterBlock, buildPmCharterFallbackBlock, buildPmCharterFullText, charterDocPath } from "../board/pm-charter.ts";
import { openRegistry, type TabRecord } from "../domain/registry.ts";

/** 临时 registry 写行替身（身份单账本：角色判定读 registry）。 */
function registryUpsert(record: TabRecord): void {
	const file = join(TMP, "tabs-inject.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = file;
	openRegistry(file).upsert(record);
}
import { listDownlinksFor } from "../delivery/downlink.ts";
import { selfTabRecordBySession, type SelfTabIdentity } from "../core/self-tab.ts";

const TMP = mkdtempSync(join(tmpdir(), "pps-pm-charter-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

// CI 密封（2026-12-02）：CHARTER_DOC_PATH 原硬编码本机绝对路径，CI runner 无此文件
// → 全文形态 4 例全红。fixture 化：把正本真文复制进临时目录，经 PI_PPS_CHARTER_DOC
// env 缝（board/pm-charter.ts 逐调用读）注入；正本不可读路径仍由「不设 env」用例覆盖。
// 本机正本缺失时回退仓内 fixture 最小全文（保证断言目标恒存在，与真机无关）。
const CHARTER_FIXTURE = join(TMP, "CHARTER-PM.md");
const CHARTER_SOURCE = "/opt/workspace/projects/pi-tab-orchestra/docs/CHARTER-PM.md";
if (_exists(CHARTER_SOURCE)) copyFileSync(CHARTER_SOURCE, CHARTER_FIXTURE);
else writeFileSync(CHARTER_FIXTURE, [
	"# CHARTER-PM — 项目管家章程",
	"",
	"## 一、角色定位",
	"",
	"你是**项目管家**：本项目 pi 会话的协调者角色。具体干活的只有 tab。你的产出物是：判断、任务书、催办、验收、向上汇报。",
	"",
	"## 四、派人纪律",
	"",
	"实施型任务一律转派不亲做。",
	"",
	"## 七、禁区",
	"",
	"见章程正本。",
	"",
	"## 八、接 route 的读信规则",
	"",
	"信封三段署名逐字读。",
	"",
].join("\n"));
process.env.PI_PPS_CHARTER_DOC = CHARTER_FIXTURE;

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

/** 身份行替身（env 标记退役后 roleOf 的入参形态；mailbox 指向测试邮箱）。 */
const markerEnv = (mailbox: string, sessionId = "o-1"): SelfTabIdentity => {
	const record: TabRecord = {
		windowId: "@t",
		label: "t-1",
		project: "/steward",
		sessionFile: undefined,
		createdAt: "t",
		originSessionId: sessionId,
		mailbox,
	};
	return { record, label: record.label, mailbox, originSessionId: sessionId, originCwd: "/steward" };
};

/** 真 listDownlinksFor（走文件系统，锁文件名契约不漂移）。 */
const realList = (dir: string, sid: string): { task?: boolean }[] => listDownlinksFor(dir, sid);

describe("角色三分法", () => {
	test("PM：dispatched + 无任务书 → 注入（1.3 供给形态 clean 无 briefing）", () => {
		assert.equal(roleOf(markerEnv(pmMailbox), "pm-1", realList), "pm");
	});
	test("PM（adopt 无 kickoff 形态同判）", () => {
		assert.equal(roleOf(markerEnv(pmMailbox), "pm-2", realList), "pm");
	});
	test("工人（阴性对照）：dispatched + task:true 任务书 → 不注入", () => {
		depositDownlink(workerMailbox, "w-1", "tb-1", true);
		assert.equal(roleOf(markerEnv(workerMailbox), "w-1", realList), "worker");
	});
	test("origin（阴性对照）：无派遣身份 → 不注入（用户窗/手工 reopen）", () => {
		assert.equal(roleOf(null, "any", realList), "origin");
	});
	test("边界：adopt 到曾是工人的会话——旧任务书已消费删除 → 无任务书 → PM", () => {
		depositDownlink(workerMailbox, "w-1", "tb-1", true); // 若未删除则判 worker
		unlinkSync(join(workerMailbox, "dl-w-1-tb-1.json")); // 消费 = deleteMail
		assert.equal(roleOf(markerEnv(workerMailbox), "w-1", realList), "pm");
	});
	test("边界：route 进 PM 的消息是 task:false → 不改变角色", () => {
		depositDownlink(pmMailbox, "pm-1", "routed-in-1", false);
		assert.equal(roleOf(markerEnv(pmMailbox), "pm-1", realList), "pm");
	});
	test("边界：tab_message task:true = 派遣语义 → PM 升格为工人（不注入）", () => {
		depositDownlink(pmMailbox, "pm-1", "tb-late", true);
		try {
			assert.equal(roleOf(markerEnv(pmMailbox), "pm-1", realList), "worker");
		} finally {
			unlinkSync(join(pmMailbox, "dl-pm-1-tb-late.json")); // 消费即删，不污染后续用例
		}
	});
});

describe("章程块（全文注入形态，2026-11-22）", () => {
	// 模块级常量（CHARTER_DOC_PATH）在 import 时冻结——取数函数逐调用读 env，
	// 故 block 必须在 env 缝就位后现场取（本 describe 晚于顶部 env 装配，恒成立）。
	const block = buildPmCharterBlock();
	test("行数锁 ≤120（全文形态预算，防膨胀）且非空", () => {
		assert.ok(block.length > 0, "块为空");
		assert.ok(block.split("\n").length <= 120, `块 ${block.split("\n").length} 行超预算`);
	});
	test("全文形态：含章程关键节标题，不再含指针文案", () => {
		for (const phrase of ["## 一、角色定位", "## 四、派人纪律", "## 七、禁区", "## 八、接 route 的读信规则", "协调者角色", "具体干活的只有 tab"]) {
			assert.ok(block.includes(phrase), `块缺章程全文内容：${phrase}`);
		}
		assert.ok(!block.includes("动手前先读"), "全文形态不得再含指针文案");
	});
	test("降级路径：正本不可读 → 内置指针块（旧形态保留）", () => {
		// CI 密封：降级块内嵌的是 env 缝后的 fixture 路径（CHARTER_DOC_PATH 常量
		// 在 import 时已解析 env——本文件顶部已设 PI_PPS_CHARTER_DOC），语义不变。
		const fallback = buildPmCharterFallbackBlock();
		assert.ok(fallback.includes("动手前先读：") && fallback.includes(charterDocPath()), "降级块应为指针形态（路径 = env 缝现值）；");
		assert.ok(fallback.split("\n").length <= 80, "降级块 ≤80 行");
	});
	test("正本可读时 /pm-charter 与常驻块同源（同一全文）", () => {
		assert.equal(buildPmCharterFullText(), block);
	});
});

describe("注入行为（session_start / session_compact 同一判定）", () => {
	/**
	 * 最小 ExtensionContext 替身：getSessionId + getEntries（幂等守卫读在场条目）。
	 * entries 形态为 custom_message 条目（CustomMessageEntry：type/customType/content）。
	 */
	const fakeCtx = (sessionId: string | undefined, entries: unknown[] = []) =>
		({ sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } }) as never;

	/** 捕获 sendMessage 的 pi 替身。workerMailbox 时注入带 mailbox 的工人身份行。 */
	function fakePi(sessionId: string | undefined, mailbox?: string, entries: unknown[] = []): { sent: string[]; pi: never } {
		const sent: string[] = [];
		// 身份单账本：角色判定读 registry（selfTabRecordBySession）；测试经
		// PI_TAB_ORCHESTRA_REGISTRY 注入临时 registry 文件。
		if (mailbox && sessionId) {
			registryUpsert({
				windowId: "@t", label: sessionId, project: TMP, createdAt: "t",
				sessionFile: join(TMP, `${sessionId}.jsonl`),
				originSessionId: "o-1", mailbox,
			});
		}
		const pi = {
			on: (_: string, handler: (e: unknown, ctx: unknown) => void) => handler(null, fakeCtx(sessionId, entries)),
			sendMessage: (msg: { content?: string }) => {
				sent.push(msg.content ?? "");
			},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		} as never;
		return { sent, pi };
	}

	test("压缩重注后块仍在：session_compact 触发同一注入路径（PM）", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		process.env.PI_TAB_ORCHESTRA_REGISTRY = join(TMP, "tabs-inject.json");
		const { openRegistry } = await import("../domain/registry.ts");
		openRegistry(join(TMP, "tabs-inject.json")).upsert({
			windowId: "@t", label: "pm-1", project: TMP, createdAt: "t",
			sessionFile: join(TMP, "pm-1.jsonl"),
			originSessionId: "o-1", mailbox: pmMailbox,
		});
		const { sent, pi } = fakePi("pm-1");
		registerPmCharter(pi, {} as never);
		assert.equal(sent.length, 2, "session_start + session_compact 各注入一次（替身同步触发两 handler）");
		assert.ok(sent[0].includes("# CHARTER-PM"));
		const again = buildPmCharterBlock();
		assert.equal(sent[0], again, "重注内容与首注确定性一致");
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	});

	/** 在场章程条目替身（custom_message 形态，与 pi.sendMessage 落账同构）。 */
	const presentEntry = (content: string) => ({ type: "custom_message", customType: "pm-charter", content, display: true });

	test("幂等守卫 ①：新会话无在场条目 → 注入", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		const { sent, pi } = fakePi("pm-1", pmMailbox);
		registerPmCharter(pi, {} as never);
		assert.equal(sent.length, 2, "无在场条目，session_start + compact 均注入");
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	});

	test("幂等守卫 ②：会话已含同源条目 → session_start 跳过，压缩照注", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		const block = buildPmCharterBlock();
		const { sent, pi } = fakePi("pm-1", pmMailbox, [presentEntry(block)]);
		registerPmCharter(pi, {} as never);
		assert.equal(sent.length, 1, "session_start 跳过，仅 session_compact 无条件补注");
		assert.equal(sent[0], block, "压缩补注内容同源");
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	});

	test("幂等守卫 ③：在场条目但内容不同（正本已改）→ 照注", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		const { sent, pi } = fakePi("pm-1", pmMailbox, [presentEntry("旧版本章程全文")]);
		registerPmCharter(pi, {} as never);
		assert.equal(sent.length, 2, "内容不同照注：session_start + compact 均注入");
		assert.equal(sent[0], buildPmCharterBlock());
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	});
	test("工人/origin零注入（阴性对照）", async () => {
		const { registerPmCharter } = await import("../board/pm-charter.ts");
		depositDownlink(workerMailbox, "w-1", "tb-1", true); // 前面 adopt 边界测试删过，重放
		// 工人：身份行 mailbox 指向含任务书的邮箱
		try {
			const { sent, pi } = fakePi("w-1", workerMailbox);
			registerPmCharter(pi, {} as never);
			assert.equal(sent.length, 0, "工人不得注入");
		} finally {
			unlinkSync(join(workerMailbox, "dl-w-1-tb-1.json"));
		}
		// origin：无派遣身份（registry 无行）
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		const { sent: sent2, pi: pi2 } = fakePi("o-1");
		registerPmCharter(pi2, {} as never);
		assert.equal(sent2.length, 0, "origin不得注入");
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	});
});

void depositDownlink;
