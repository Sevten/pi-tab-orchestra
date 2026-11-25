/**
 * smoke-delivery — 补录十三①冒烟：settle 自动投递的机制回 路。
 *
 * 零模型、零 tmux：构造一个合成 tab 会话文件 + 临时邮箱，分别投三封
 * （标提问 / 忘标 / 标中间叙述），打印投递邮件全文。真机全回路 = 派遣一个
 * 小单，tab 收尾后看 origin 收到 [tab 邮件] 卡片（补录十三②起）。
 *
 * 跑法：npx tsx scripts/smoke-delivery.ts
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverOnSettle } from "../delivery/delivery.ts";
import { collectDeliverEvents, projectDeliverEvent } from "../domain/deliver-projection.ts";
import { fixedStateRoot } from "../core/events.ts";

// 总线统一单终态：投递落事件流——隔离 stateRoot（env 冻结于首载，须先设再 import）
process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = mkdtempSync(join(tmpdir(), "smoke-delivery-root-"));
process.env["PI_PPS_EVENTS_PROJECT"] = "smoke-delivery";
const mailbox = mkdtempSync(join(tmpdir(), "smoke-delivery-mail-"));

function sessionFile(replies: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "smoke-delivery-sess-"));
	const lines = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: dir }];
	lines.push({
		type: "message",
		id: "e0",
		parentId: null,
		timestamp: "t0",
		message: { role: "user", content: [{ type: "text", text: "任务" }] },
	});
	let last = "e0";
	replies.forEach((text, i) => {
		const id = `e${i + 1}`;
		lines.push({
			type: "message",
			id,
			parentId: last,
			timestamp: `t${i}`,
			message: { role: "assistant", content: [{ type: "text", text }] },
		});
		last = id;
	});
	const file = join(dir, "s.jsonl");
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return file;
}

async function fire(name: string, reply: string, skipSameAs?: string) {
	const outcome = await deliverOnSettle({
		originSessionId: "origin-smoke",
		tabSessionId: "tab-smoke",
		tabCwd: import.meta.dirname,
		label: "smoke-13",
		mailboxDir: mailbox,
		sessionFile: sessionFile([reply]),
		git: async () => null,
		skipSameAs,
	});
	console.log(`\n== ${name} ==`);
	console.log(JSON.stringify(outcome));
}

await fire("① 标了 kind: 提问", "部署需要你确认目标环境：staging 还是 prod？\n\nkind: 提问");
await fire("② 忘标（兜底结论 + 未分类）", "任务完成，改动已提交到 master。");
await fire("③ 中间叙述", "进度：前三条落地，开始第④条。\n\nkind: 中间叙述");

// 总线统一单（2026-11-26 终态）：投递 = deliver 事件流（信封退役，mailbox 零文件）
const evs = collectDeliverEvents(process.env["PI_TAB_ORCHESTRA_STATE_ROOT"]!);
console.log(`\n== deliver 事件投影（${evs.length} 条）==`);
for (const e of evs) {
	const p = projectDeliverEvent(process.env["PI_TAB_ORCHESTRA_STATE_ROOT"]!, e);
	console.log(
		`[${p?.deliveryId}] ${p?.tabLabel} · kind:${p?.kind}${p?.unclassified ? " · 未分类" : ""} · turn ${p?.turn}\n${p?.text}\n`,
	);
}
if (evs.length !== 3) {
	console.error(`expect 3 deliver events, got ${evs.length}`);
	process.exit(1);
}
console.log("smoke-delivery: OK");
