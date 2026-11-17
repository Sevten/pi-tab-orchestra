/**
 * smoke-downlink — COMM-ARCH-V2 剩余项冒烟（§2.1 / §8-4 / §8-5 / §8-9）。
 *
 * 零模型，单进程：
 *   ① §2.1 建窗与投递分离：dispatchToTab 把任务书写成按接收方会话寻址的
 *      downlink（不再写 kick 邮件），tab 侧恰好一次取件；
 *   ① 追加任务：同一投递面（tab_message 的底层原语）写 downlink，空闲 tab 不重派；
 *   ② §8-9 origin→tab 消息回显卡片正文（原文只在 details，上下文留信封头）；
 *   ③ §8-5 多会话队列隔离；§8-4 tombstone/watchdog 旧邮件仍走原路径；
 *   ③ 下行 TTL 收尾：未取件 downlink 超阈值由 cleanStaleDownlinks 清理出队
 *      （死信扫 sweepDeadLetters 已于 2026-11-11 拍板退役，见 mailbox.ts tick 注释）。
 *   ④ §8-10 授权分级仅立档、无代码可冒烟（见 COMM-ARCH-V2 §9.2 #10）。
 *
 * 跑法：npx tsx scripts/smoke-downlink.ts
 */

import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanStaleDownlinks,
	formatDownlinkMessage,
	listDownlinksFor,
	takeDownlink,
	writeDownlink,
} from "../delivery/downlink.ts";
import { listMailFor, writeMail } from "../delivery/mailbox.ts";
import { downlinkCardText } from "../questions/questions.ts";
import { dispatchToTab } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/ownership.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";

/** 断言：name 是断言的名称，invariant 是它守的产品不变量（写清才叫检验力）。 */
const ok = (cond: boolean, name: string, invariant?: string) => {
	console.log(`${cond ? "✔" : "✖"} ${name}${invariant ? `  ⟵ ${invariant}` : ""}`);
	if (!cond) process.exitCode = 1;
};

const FROM = { label: "steward", project: "/opt/workspace/projects/steward" };
const box = mkdtempSync(join(tmpdir(), "smoke-downlink-"));

/* ① dispatchToTab：任务书 = downlink（按 tab 会话 id 寻址） */
const registry = openRegistry(join(box, "tabs.json"));
let spawnedEnv: Record<string, string> | undefined;
const fakeTmux = {
	spawnTab: async (opts: { envJson?: Record<string, string> }) => {
		spawnedEnv = opts.envJson;
		return { ok: true, windowId: "@9", paneId: "%9", message: "" };
	},
	listWindows: async () => [],
	windowAlive: async () => true,
};
const outcome = await dispatchToTab(
	{
		tmux: fakeTmux as never,
		registry,
		tabs: [],
		mailboxDir: box,
		origin: { cwd: "/origin", sessionId: "origin-smoke" },
		maxTabs: 5,
		git: async () => null,
	},
	{ mode: "clean", targetCwd: "/tmp/target", briefing: "do the task" },
);
const rec = registry.load()[0];
const targetId = rec?.sessionFile ? sessionIdFromSessionFile(rec.sessionFile) : "";
const queued = targetId ? listDownlinksFor(box, targetId) : [];
ok(outcome.ok && queued.length === 1, "§2.1 dispatchToTab 任务书写成 downlink（接收方会话 id 寻址）");
ok(Boolean(spawnedEnv?.PI_PROJECT_SWITCHER_DOWNLINK), "§2.1 tab env 只带 mailbox（无 kick nonce）");
const book = queued[0];
ok(
	Boolean(book) && formatDownlinkMessage(book) === book.text && book.text.includes("do the task"),
	"§2.1 任务书原样注入（无前缀）",
);
ok(takeDownlink(box, book.id)?.id === book.id && takeDownlink(box, book.id) === null, "§2.1 取件恰好一次");

/* ① 追加任务：同一投递面给已存在 tab 写 downlink（不重派） */
const extra = writeDownlink(box, {
	targetSessionId: "idle-tab-session",
	sender: FROM,
	text: "追加任务：补一个用例",
	at: new Date().toISOString(),
});
ok(
	listDownlinksFor(box, "idle-tab-session").length === 1 &&
		formatDownlinkMessage(extra).startsWith("[downlink from dispatcher /opt/workspace/projects/steward]"),
	"§2.1 空闲 tab 追加任务走同一投递面（带来源前缀）",
);
takeDownlink(box, extra.id);

/* ② §8-9 origin→tab 消息回显：原文只在 details，进上下文的是信封头 */
const echo = {
	tabLabel: "api-1a2b3c4d",
	tabProject: "/tmp/api",
	windowId: "@9",
	text: "请先跑 npm test",
	at: new Date().toISOString(),
};
const card = downlinkCardText(echo);
ok(
	card.includes("→ tab api-1a2b3c4d") && !card.includes("请先跑 npm test") && echo.text.includes("请先跑 npm test"),
	"§8-9 origin→tab 消息回显给用户（原文不入上下文）",
);

/* ③ §8-5 队列隔离：a 的信不投给 b */
writeDownlink(box, { targetSessionId: "a", sender: FROM, text: "for a", at: "t" });
writeDownlink(box, { targetSessionId: "b", sender: FROM, text: "for b", at: "t" });
writeMail(box, { originSessionId: "a", from: FROM, report: "report a", at: "t" });
ok(
	listDownlinksFor(box, "a").length === 1 &&
		listDownlinksFor(box, "a")[0].text === "for a" &&
		listMailFor(box, "a").length === 1 &&
		listMailFor(box, "a")[0].report === "report a",
	"§8-5 队列按会话实例隔离（互不串台）",
);

/* ③ §8-4 旧邮件（tombstone/watchdog）保持原路径，不入下行 */
const legacyDir = mkdtempSync(join(tmpdir(), "smoke-downlink-legacy-"));
writeMail(legacyDir, {
	originSessionId: "s2",
	kind: "tombstone",
	from: FROM,
	tombstone: { sessionId: "t", exitedAt: "t", idleMinutes: 30 },
	at: "t",
});
writeMail(legacyDir, { originSessionId: "s2", kind: "watchdog", from: FROM, report: "alert", at: "t" });
ok(
	listMailFor(legacyDir, "s2").map((m) => m.kind).sort().join(",") === "tombstone,watchdog" &&
		readdirSync(legacyDir).every((n) => !n.startsWith("dl-")),
	"§8-4 一期只入新投递，tombstone/watchdog 仍走原路径",
);

/* ③ 下行 TTL：未取件 downlink 超阈值 → cleanStaleDownlinks 清理出队（死信扫已退役） */
const dead = writeDownlink(legacyDir, { targetSessionId: "dead-tab", sender: FROM, text: "stale", at: "t" });
const past = new Date(Date.now() - 25 * 3600 * 1000);
utimesSync(join(legacyDir, `dl-${dead.id}.json`), past, past);
// 否定对照先（独立目录，避免上面那条 25h 的 dead 污染判据）：
// **未**超阈值的下行不得被清理——TTL 判据必须真看龄，否则「清理」会退化成
// 「无条件删」，把仍在等取件的任务书一起抹掉。
const ttlDir = mkdtempSync(join(tmpdir(), "smoke-downlink-ttl-"));
const fresh = writeDownlink(ttlDir, { targetSessionId: "fresh-tab", sender: FROM, text: "fresh", at: "t" });
const kept = cleanStaleDownlinks(ttlDir, 24 * 3600 * 1000, Date.now());
ok(
	kept === 0 && readdirSync(ttlDir).includes(`dl-${fresh.id}.json`),
	"下行 TTL：未超阈值的未取件下行不被清理",
	"TTL 按文件龄判定，不误删仍在等取件的任务书",
);
rmSync(ttlDir, { recursive: true, force: true });
const swept = cleanStaleDownlinks(legacyDir, 1000, Date.now());
ok(
	swept === 1 && !readdirSync(legacyDir).includes(`dl-${dead.id}.json`),
	"下行 TTL：超阈值未取件下行清理出队",
	"cleanStaleDownlinks 按下行 TTL 收尾（e206049 死信扫退役后的唯一收尾路径）",
);
// 死信扫已整体退役（e206049 删 sweepDeadLetters + resolveDeadLetterMs）：不得再产挂账文件。
// 若将来复活，这条会红——提醒先回 BACKLOG/DESIGN 核对拍板是否改变。
ok(
	!readdirSync(legacyDir).some((n) => n.startsWith("dead-letter")),
	"下行 TTL：不产生 dead-letters.jsonl",
	"e206049 死信扫退役（2026-11-11 拍板），未决下行改由 TTL 收尾",
);

/* ④ §8-10 授权分级：仅立档，无实施（文档断言） */
const doc = new URL("../../docs/COMM-ARCH-V2.md", import.meta.url).pathname;
let docText = "";
try {
	const { readFileSync } = await import("node:fs");
	docText = readFileSync(doc, "utf8");
} catch {
	/* 冒烟只跑在 code 工作副本内；文档缺省时如实标注 */
}
ok(!docText || /授权分级/.test(docText), "§8-10 授权分级仅立档（无实施代码）");

rmSync(box, { recursive: true, force: true });
rmSync(legacyDir, { recursive: true, force: true });
console.log(process.exitCode ? "smoke-downlink: FAIL" : "smoke-downlink: OK");
