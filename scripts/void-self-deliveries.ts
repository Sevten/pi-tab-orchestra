/**
 * scripts/void-self-deliveries.ts — 自产回执存量清账（一次性，2026-11-22 自产
 * deliver 噪音单第 3 项）。
 *
 * 判据（与投递层免记同源）：deliver 事件 sessionId === 本会话 sessionId（经
 * core/self-tab.ts selfTabRecordBySession 命中的 registry 行 / 本会话会话 id 自身）。
 * 处置：对未 ack/未 void 的自产 deliver 落 void 事件（BOARD-EVENTS-UNIFY §8 死信
 * 通道，幂等——已处置 id 天然跳过），账面归零、事件记录保留可追溯。
 *
 * 用法：tsx scripts/void-self-deliveries.ts [--dry] [--session <sessionId>]
 * 缺省 sessionId 取 env PI_SELF_SESSION_ID（调用时由派遣方注入；dry 模式可不注入，
 * 用 --session 显式指定）。
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { emitEvent, fixedStateRoot } from "../core/events.ts";

function main() {
	const args = process.argv.slice(2);
	const dry = args.includes("--dry");
	const sessionIdx = args.indexOf("--session");
	const selfSessionId = sessionIdx >= 0 ? args[sessionIdx + 1] : process.env["PI_SELF_SESSION_ID"];
	if (!selfSessionId) {
		console.error("需要本会话 sessionId：--session <id> 或 env PI_SELF_SESSION_ID");
		process.exit(2);
	}
	const root = fixedStateRoot();
	const eventsDir = join(root, "events");
	if (!existsSync(eventsDir)) {
		console.log("events 目录不存在，无事可做");
		return;
	}
	const slugs = readdirSync(eventsDir).filter((n) => {
		try { return statSync(join(eventsDir, n)).isDirectory(); } catch { return false; }
	});
	const pending: { deliveryId: string; tab: string; sessionId: string; at: string }[] = [];
	let totalSelfDelivers = 0;
	for (const slug of slugs) {
		const file = join(eventsDir, slug, "events.jsonl");
		if (!existsSync(file)) continue;
		const events = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
		const selfDeliverIds = new Set(
			events.filter((e) => e.type === "deliver" && e.sessionId === selfSessionId).map((e) => e.deliveryId as string),
		);
		totalSelfDelivers += selfDeliverIds.size;
		const handled = new Set<string>();
		for (const e of events) {
			// ack 事件带 deliveryId；void 事件带 recordId（§8 死信通道字段名差异）
			const id = (e.deliveryId ?? e.recordId) as string | undefined;
			if (id && (e.type === "ack" || e.type === "void") && selfDeliverIds.has(id)) handled.add(id);
		}
		for (const e of events) {
			if (e.type !== "deliver" || e.sessionId !== selfSessionId) continue;
			if (handled.has(e.deliveryId as string)) continue;
			pending.push({
				deliveryId: e.deliveryId as string,
				tab: (e.tab as string) ?? slug,
				sessionId: selfSessionId,
				at: e.at as string,
			});
		}
	}
	console.log(`自产 deliver 总数（全部项目日志）：${totalSelfDelivers}；其中已处置 ${totalSelfDelivers - pending.length}，待 void ${pending.length}`);
	if (dry) {
		for (const p of pending) console.log(`  [dry] void ${p.deliveryId} (tab=${p.tab}, at=${p.at})`);
		console.log(`dry run：不改盘。`);
		return;
	}
	const at = new Date().toISOString();
	let written = 0;
	for (const p of pending) {
		emitEvent(
			{
				type: "void",
				tab: p.tab,
				...(p.sessionId ? { sessionId: p.sessionId } : {}),
				recordId: p.deliveryId,
				reason: "self-delivery-noise",
				by: "void-self-deliveries",
				at,
			},
			{ stateRoot: root },
		);
		written++;
	}
	console.log(`已落 void 事件 ${written} 条（reason=self-delivery-noise，账面归零；事件记录保留可追溯）`);
}

main();
