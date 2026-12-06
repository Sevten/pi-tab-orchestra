/**
 * dead-tab-lookup — 死 tab 结构化寻址（2026-11-22 拍板单）。
 *
 * 背景：PM向已关闭 tab 发 tab_message / tab_steer 时收到裸报错
 * 「not a managed tab (unknown, closed, or excluded…)」——
 * 拍板形态：机械层不自动复活进程、不写邮箱寄存，但报错升级为**结构化建议**：
 * 目标会话身份（label/sessionId）、关闭时间与原因（registry 行 + close/exit
 * 事件）、续用 vs 新窗的判断框架与三选一指引，PM 一次拿全自行决策。
 *
 * 身份来源（单账本纪律，禁 env 推断）：
 * ① registry 全量行（openRegistry().load()——reconcile 只裁活窗，已关窗的行
 *    仍留 tabs.json，windowId/label/sessionFile 完整）；
 * ② 事件日志（全 slug 合并）该 sessionId / label 最新的 close / exit 事件
 *    （reason/at/closedBy/forced / by:idle-exit）。
 * 两处都定位不到 = 真未知窗口：保持裸报错，不虚构。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";

import { join } from "node:path";
import { readEvents, resolveEventsRoot, UNKNOWN_PROJECT_SLUG, DEGRADED_DIR_NAME, type TabEvent } from "../core/events.ts";
import { sessionIdFromSessionFile, STATE_ROOT } from "./snapshot.ts";
import { DOWNLINK_ENV_VAR, eventPhysicalKeyOf, MAILBOX_DIR, parseDownlinkEnv } from "../core/tab-env.ts";
import { rowByPhysicalKey, type TabRecord } from "./registry.ts";

/** 死 tab 身份定位结果（两源可空，至少 label 或 sessionId 其一在才算命中）。 */
export interface DeadTabIdentity {
	/** physical tmux key (internal; never shown as identity) */
	tmuxWindowId: string;
	label?: string;
	/** registry 行 T 号（呈现用；窗 id 不进文案）。 */
	tabId?: string;
	sessionId?: string;
	project?: string;
	/** registry 行释放时间（存活但已交付的行也有；关闭判定以事件为准）。 */
	releasedAt?: string;
	/** 最新 close/exit 事件字段；exit 由 idle 自退写（by=idle-exit）。 */
	closedAt?: string;
	closedBy?: string;
	closeReason?: string;
	/** true = kill-window 强制关闭；undefined = 非 close 事件来源（exit/无）。 */
	forced?: boolean;
}

/** 工具建议文案（与 CHARTER-PM「死会话续用 vs 新窗」条对齐）。 */
export const DEAD_TAB_ADVICE =
	"Decision frame: same task continuing and the old context is an asset → reuse the old session; " +
	"task book is self-contained or the old context is toxic (dead end / rejected approaches / heavy compaction) → open a new window. " +
	"Iron rule: check the old session tail before reusing — half-open work (uncommitted, half-written) must be accepted/cleaned first. " +
	"Options: (a) tab_reopen sessionId=<id> path=<project> — stage the old session idle, no message injected (browse/defer); " +
	"(b) tab_spawn mode=adopt sessionId=<id> path=<project> kickoff=<...> — resume the old session with a task book; " +
	"(c) tab_spawn mode=clean path=<project> briefing=<self-contained brief> — fresh window, fresh session.";

/** 结构化报错文案（结构化字段逐条在场 + 三选一建议）。 */
export function formatDeadTabMessage(hit: DeadTabIdentity): string {
	// 拒绝文案真身份 = label（+ T 号）/ sessionId；窗 id不进文案（窗 id退役单 / guard-unify 腿 B 补漏）。
	const who = hit.label ?? hit.sessionId ?? "unknown tab";
	const ref = hit.tabId && /^T\d+$/.test(hit.tabId) ? `${who} (${hit.tabId})` : who;
	const lines = [
		`Error: tab "${ref}" is not a managed tab — the tab is CLOSED (not running). Structured lookup follows; nothing was delivered.`,
		`- target session: label=${hit.label ?? "(unknown)"} sessionId=${hit.sessionId ?? "(unknown)"}`,
		hit.project ? `- project: ${hit.project}` : null,
		hit.closedAt
			? `- closed at: ${hit.closedAt}${hit.closedBy ? ` by ${hit.closedBy}` : ""}${hit.forced ? " (forced kill-window)" : ""}`
			: null,
		hit.closeReason ? `- close reason: ${hit.closeReason}` : null,
		hit.sessionId
			? `- history: tab_history sessionId=${hit.sessionId} (read-only, works for closed tabs)`
			: null,
		`- advice: ${DEAD_TAB_ADVICE}`,
	];
	return lines.filter((l) => l !== null).join("\n");
}

/**
 * 邮箱下行信封身份源：读 mailbox 下全部 dl-*.json，找 targetSessionId 前缀含
 * windowId 数字串（如 "@N" → "-N-"）且 sender 真实在场的信封；信封 sender
 * label/project 是 spawn 时 origin 写入的真实值（历史事实）。定位不到 → null。
 * 注意：id 段只是机械前缀匹配（下行 id 内嵌的目标窗数字段），不是语义推断；
 * 多封命中取 at 最新。
 */
function readDownlinkByIdentity(mailboxDir: string, tmuxWindowId: string): DeadTabIdentity | null {
	const num = tmuxWindowId.replace(/^@/, "");
	if (!/^\d+$/.test(num)) return null;
	let best: { at: string; hit: DeadTabIdentity } | null = null;
	try {
		for (const name of readdirSync(mailboxDir)) {
			if (!name.startsWith("dl-") || !name.endsWith(".json")) continue;
			if (!name.includes(`-${num}-`)) continue;
			try {
				const env = JSON.parse(readFileSync(join(mailboxDir, name), "utf8")) as {
					id?: string; targetSessionId?: string; sender?: { label?: string; project?: string; sessionId?: string };
				};
				if (!env?.targetSessionId || !env.sender?.label) continue;
				const hit: DeadTabIdentity = {
					tmuxWindowId,
					label: env.sender.label,
					sessionId: env.targetSessionId,
					...(env.sender.project ? { project: env.sender.project } : {}),
				};
				const at = env.id?.split("-").slice(-2, -1)[0] ?? "";
				if (!best || Number(at) > Number(best.at)) best = { at, hit };
			} catch {
				/* 单封损坏：跳过 */
			}
		}
	} catch {
		return null;
	}
	return best?.hit ?? null;
}

/**
 * 纯定位：registry 全量行 + 事件流 + windowId → 死 tab 身份（找不到返回 null）。
 * registry 行按 windowId 精确匹配；事件按 sessionId（行内派生）或精确 label
 * 匹配，取最新一条 close/exit。真未知窗口（两源皆无身份）→ null。
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 事件按 sessionId（行内派生或事件流 windowId 命中）或精确 label 匹配
export function findDeadTabIdentity(
	/** physical tmux key (internal; resolved upstream) */
	tmuxWindowId: string,
	registryRows: TabRecord[],
	events: TabEvent[],
): DeadTabIdentity | null {
	// Row lookup by the physical key via the Layer-1 controlled join exit (gate 2 scan 3).
	const row = rowByPhysicalKey(registryRows, tmuxWindowId) as TabRecord | undefined;
	const label = row?.label;
	const sessionId = row?.sessionId ?? (row?.sessionFile ? sessionIdFromSessionFile(row.sessionFile) : undefined);
	if (!label && !sessionId) {
		// 第三条身份源：事件流按 windowId 直接命中（历史事件曾带 windowId 的记录）。
		// Event-layer physical key via the controlled exit (gate 2 scan 3):
		// events are protocol records, the key read goes through the Layer-1 door.
		const byWindow = events.find((e) => eventPhysicalKeyOf(e) === tmuxWindowId);
		if (byWindow) {
			const widTerminalType = byWindow.type === "close" || byWindow.type === "exit" ? byWindow.type : null;
			const hit: DeadTabIdentity = {
				tmuxWindowId,
				...(byWindow.tab ? { label: byWindow.tab } : {}),
				...(byWindow.sessionId ? { sessionId: byWindow.sessionId } : {}),
				...(typeof byWindow.project === "string" ? { project: byWindow.project } : {}),
			};
			// 历史事件曾把 sessionId 写进 tab 字段（uuid 形态 label）：机械回收，非猜测。
			if (!hit.sessionId && UUID_RE.test(hit.label ?? "")) hit.sessionId = hit.label;
			if (widTerminalType) {
				hit.closedAt = byWindow.at;
				if (typeof byWindow.by === "string") hit.closedBy = byWindow.by;
				if (typeof byWindow.reason === "string" && byWindow.reason) hit.closeReason = byWindow.reason;
				if (widTerminalType === "close") hit.forced = Boolean(byWindow.forced);
			}
			if (hit.label || hit.sessionId) return hit;
		}
		// 第四条身份源：邮箱下行信封按 windowId 记录的收件地址（sender/target 真实
		// 历史，不虚构）。找不到即真未知窗口 → null（裸报错兜底）。
		const envMailbox = parseDownlinkEnv(process.env[DOWNLINK_ENV_VAR])?.mailbox;
		const mailboxDir = envMailbox ?? MAILBOX_DIR;
		const dl = readDownlinkByIdentity(mailboxDir, tmuxWindowId);
		return dl;
	}
	// 该会话/label 最新的终态事件（close 优先于 exit：close 是 origin 处置真值；
	// 同类型取 at 最新）。事件排序按 at（事件流本就追加序，稳妥再排一次）。
	const terminal = events
		.filter((e) => e.type === "close" || e.type === "exit")
		.filter((e) => (sessionId ? e.sessionId === sessionId : false) || (label ? e.tab === label : false))
		.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
		.pop();
	return {
		tmuxWindowId,
		...(label ? { label } : {}),
		...(sessionId ? { sessionId } : {}),
		...(row?.tabId ? { tabId: row.tabId } : {}),
		...(row?.project ? { project: row.project } : {}),
		...(row?.releasedAt ? { releasedAt: row.releasedAt } : {}),
		...(terminal
			? {
					closedAt: terminal.at,
					...(typeof terminal.by === "string" ? { closedBy: terminal.by } : {}),
					...(typeof terminal.reason === "string" && terminal.reason ? { closeReason: terminal.reason } : {}),
					...(terminal.type === "close" ? { forced: Boolean(terminal.forced) } : {}),
				}
			: {}),
	};
}

/**
 * 事件读点（全 slug 合并，与 board lineageCheck / steward-lens 同口径）：
 * stateRoot/events/<slug>/events.jsonl 全量读，单 slug 损坏跳过。stateRoot
 * 由调用方传（resolveStateRoot()），不在此读 env——测试注入干净。
 */
export function readAllTabEvents(stateRoot: string, boardDir?: string): TabEvent[] {
	const out: TabEvent[] = [];
	// 源 ①：事件日志（全 slug 合并；events/ 目录不存在或损坏 slug → 静默跳过）
	const eventsDir = join(resolveEventsRoot(undefined, stateRoot), "..");
	if (existsSync(eventsDir)) {
		for (const d of readdirSync(eventsDir, { withFileTypes: true })) {
			if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME || d.name === UNKNOWN_PROJECT_SLUG) continue;
			try {
				if (statSync(join(eventsDir, d.name, "events.jsonl")).isFile()) out.push(...readEvents(join(eventsDir, d.name)));
			} catch {
				/* 单 slug 读失败：跳过（宁缺勿假） */
			}
		}
	}
	// 源 ②：board 台账 JSON（各 origin 会话一份；closedAt/closedReason/exitedAt
	// 在场时合成终态事件）——registry kill-window 行清账后的第三条身份源。
	const dir = boardDir ?? join(stateRoot, "board");
	if (existsSync(dir)) {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
					tabs?: Record<string, { label?: string; sessionId?: string; status?: string; closedAt?: string; closedBy?: string; closedReason?: string; exitedAt?: string; deadAt?: string; deadReason?: string }>;
				};
				for (const rec of Object.values(parsed?.tabs ?? {})) {
					if (!rec || typeof rec !== "object") continue;
					const terminalType = rec.closedAt ? "close" : rec.exitedAt ? "exit" : rec.deadAt ? "exit" : null;
					if (!terminalType) continue;
					out.push({
						v: 1, id: `board-${name}-${rec.label ?? "?"}`, at: rec.closedAt ?? rec.exitedAt ?? rec.deadAt ?? "",
						type: terminalType as "close" | "exit", tab: rec.label, ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
						...(typeof rec.closedBy === "string" ? { by: rec.closedBy } : {}),
						...(typeof (rec.closedReason ?? rec.deadReason) === "string" ? { reason: rec.closedReason ?? rec.deadReason } : {}),
					});
				}
			} catch {
				/* 台账读失败：跳过（宁缺勿假） */
			}
		}
	}
	return out;
}
