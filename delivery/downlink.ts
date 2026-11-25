/**
 * Downlink queue（COMM-ARCH-V2 §2.1，2026-11-09 职责收窄单）.
 *
 * origin → tab 的下行消息走同一条持久队列，与上行（settle delivery）对称：
 *
 *   - 建窗（生命周期）与投递（消息面）拆成两个原语：`tab_spawn` 内部调用
 *     `writeDownlink` 投任务书；`tab_message` 把同一原语暴露给已存在的 tab。
 *   - 文件名为 `dl-<targetSessionId>-<ts>-<hex>.json`，按**接收方会话 id**
 *     寻址（不按 origin 寻址）；tab 侧 session_start 自取 + 轮询补取，消费即删。
 *   - 任务书（`task: true`）注入时保持原样（§4：无标记 = 任务书/系统注入）；
 *     追加任务带 `[downlink from dispatcher <project>]` 前缀，自描述来源。
 *
 * 与 kick 通道的关系：kick 的取件凭证（`kick-<nonce>.json`）由本模块取代；
 * kickoff.ts 只保留 watcher（未取件时的回退提示/粘贴）与旧邮件老化兼容。
 */

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { emitEvent } from "../core/events.ts"; // BOARD-EVENTS-UNIFY P1：事件日志双写
import { type DownlinkEnvelope, filePath } from "../core/tab-env.ts";

export { DOWNLINK_ENV_VAR, type DownlinkEnv, buildDownlinkEnv, parseDownlinkEnv, writeDownlink, type DownlinkEnvelope } from "../core/tab-env.ts";
/** 残留下行邮件老化阈值（默认 24h：watcher 90s 后仍未取件即异常，24h 必有界）。 */
export const DOWNLINK_TTL_ENV_VAR = "PI_PPS_DOWNLINK_TTL_MS";
export const DEFAULT_DOWNLINK_TTL_MS = 24 * 3600 * 1000;




/** 列出某个会话的未决下行消息（按接收方 id 前缀顺序扫）。 */
export function listDownlinksFor(dir: string, sessionId: string): DownlinkEnvelope[] {
	if (!existsSync(dir)) return [];
	// 短总线 id 时代（2026-11-26）：文件名不再嵌会话 id，寻址只认信封
	// targetSessionId 字段；前缀过滤退化为「dl- 前缀粗筛」。
	const out: DownlinkEnvelope[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!name.startsWith("dl-") || !name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as DownlinkEnvelope;
			if (
				parsed?.kind === "downlink" &&
				parsed.targetSessionId === sessionId &&
				typeof parsed.text === "string" &&
				parsed.text.trim()
			) {
				out.push(parsed);
			}
		} catch {
			unlinkSync(join(dir, name)); // unreadable: drop rather than block
		}
	}
	return out;
}

/** Tab 侧取件：读 + 删，恰好一次（与 kick claim 同语义）。 */
export function takeDownlink(dir: string, id: string): DownlinkEnvelope | null {
	const path = filePath(dir, id);
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as DownlinkEnvelope;
		unlinkSync(path);
		if (parsed?.kind !== "downlink") return null;
		// 事件日志双写（P1）：consume（tab 侧取到即消费，consume.by 先到先得）
		emitEvent({
			type: "consume",
			sessionId: parsed.targetSessionId,
			tab: parsed.sender.label,
			messageId: parsed.id,
			by: "tab",
		});
		return parsed;
	} catch {
		return null;
	}
}

/** 取件是否仍待认领（watcher 用）。 */
export function downlinkPending(dir: string, id: string): boolean {
	return existsSync(filePath(dir, id));
}

/** 放弃一封未认领的下行消息（watcher 回退/窗口死亡）。幂等。 */
export function discardDownlink(dir: string, id: string): void {
	try {
		unlinkSync(filePath(dir, id));
	} catch {
		// already gone — idempotent
	}
}

/**
 * §4 作者标记：追加任务带 `[downlink from dispatcher <project>]` 前缀；
 * 任务书保持无标记（与系统注入同形，契约/任务内容原样呈现）。
 */
export function formatDownlinkMessage(dl: DownlinkEnvelope): string {
	if (dl.task) return dl.text;
	return `[downlink from dispatcher ${dl.sender.project}] ${dl.text}`;
}

export function resolveDownlinkTtlMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[DOWNLINK_TTL_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_DOWNLINK_TTL_MS;
}

/** 清理过期未取件下行邮件（watcher 放弃后的残留），返回删除数。 */
export function cleanStaleDownlinks(
	dir: string,
	ttlMs: number,
	now = Date.now(),
): number {
	if (!existsSync(dir)) return 0;
	let removed = 0;
	for (const name of readdirSync(dir)) {
		if (!name.startsWith("dl-") || !name.endsWith(".json")) continue;
		try {
			if (now - statSync(join(dir, name)).mtimeMs <= ttlMs) continue;
			unlinkSync(join(dir, name));
			removed++;
		} catch {
			// vanished meanwhile
		}
	}
	return removed;
}
