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
import { listMailFor } from "../delivery/mailbox.ts";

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

const mails = listMailFor(mailbox, "origin-smoke");
console.log(`\n== 邮箱里的投递（${mails.length} 封）==`);
for (const m of mails) {
	console.log(
		`[${m.kind}] from ${m.from.label} (${m.from.project}) · kind:${m.delivery?.kind}${m.delivery?.unclassified ? " · 未分类" : ""} · turn ${m.delivery?.turn}\n${m.delivery?.text}\n`,
	);
}
if (mails.length !== 3) {
	console.error(`expect 3 deliveries, got ${mails.length}`);
	process.exit(1);
}
console.log("smoke-delivery: OK");
