/**
 * events-smoke.ts — P1 事件日志真机对照冒烟（BOARD-EVENTS-UNIFY §12 P1 验收）。
 * 用真实写点函数（writeDownlink/takeDownlink 双写挂钩）驱动一轮，对照事件日志
 * 与旧存储（downlink 文件 / 删除动作）。用法：node scripts/events-smoke.ts [stateRoot]
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeDownlink, takeDownlink, cleanStaleDownlinks } from "../delivery/downlink.ts";
import { resolveEventsRoot, readEvents } from "../core/events.ts";

const stateRoot = process.argv[2] ?? mkdtempSync(join(tmpdir(), "pps-events-smoke-"));
// 事件日志根随 stateRoot env 解析（与 resolveEventsRoot 同口径）
process.env["PI_PROJECT_SWITCHER_STATE_ROOT"] = stateRoot;
const boxDir = join(stateRoot, "smoke-mailbox");
const targetSessionId = "smoke-target-session";

// 真实动作 1：下行投递（走 writeDownlink 双写点）
const dl = writeDownlink(boxDir, {
	targetSessionId,
	sender: { label: "smoke-origin", project: "/tmp/smoke", sessionId: "smoke-origin-session" },
	text: "P1 真机对照冒烟任务书",
	task: true,
	at: new Date().toISOString(),
});
console.log(`[旧存储] downlink 文件已写: ${dl.id}`);

// 真实动作 2：tab 侧取件（走 takeDownlink 双写点 = consume）
const taken = takeDownlink(boxDir, dl.id);
console.log(`[旧存储] downlink 已取件（文件已删）: ${taken ? taken.id : "MISS"}`);

// 对照：事件日志应恰有 downlink + consume 两条，字段可对上
const evs = readEvents(resolveEventsRoot()).filter((e) => e.type === "downlink" || e.type === "consume");
console.log("[事件日志] 最近两条相关事件：");
for (const e of evs.slice(-2)) {
	console.log(`  ${e.type} id=${e.id} at=${e.at} downlinkId=${e["downlinkId"] ?? "-"} messageId=${e["messageId"] ?? "-"} len=${e.len ?? "-"}`);
}
const d = evs.find((e) => e.type === "downlink");
const c = evs.find((e) => e.type === "consume");
const ok = d && c && d["downlinkId"] === dl.id && c["messageId"] === dl.id;
console.log(ok ? "对照一致 ✅（downlink/consume 与旧存储同 id 同序）" : "对照不一致 ❌");
process.exit(ok ? 0 : 1);
