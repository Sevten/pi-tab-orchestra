/**
 * tab-id — T 序号 tab 标识层（TAB-IDENTITY-AND-CURRENCY 规格正本 §一，2026-11-29
 * 用户逐点拍板；2026-11-30 A 单实施）。
 *
 * tmux window id（如 @82）标识「窗口这个物理位置」，不标识会话身份。模型记住 @82
 * 后该窗可能已关闭、复用、或会话已换成另一个——记忆正确但指向错误目标且无法自我
 * 发现。T 号修正这一点：
 *
 * 规则（规格 §一逐条落地）：
 * 1. 形态 `T37`（前缀防与裸数字/计数混淆；T = tab）。
 * 2. 发号时机：spawn / adopt / 自动认领 / 老记录惰性首次触碰时分配；全局单调
 *    永不重用，关闭不回收。
 * 3. 持久化 `<state-root>/tab-counter.json`（{next}，O_EXCL 写锁）。损坏 →
 *    fail-closed 报错，不猜号、不从现有记录推断（规则 3 原文）。
 * 4. 绑定对象是 sessionId 不是窗口：换窗保号（寻的时现查该会话当前窗口）；
 *    换会话旧号作废（行失效即「已终止」）。
 * 5. 寻的：T 号 → registry 查行 → 现查 sessionId 所在活窗；查不到明确报
 *    「T37 已终止」，绝不回退到「同号窗口」。
 * 6. [退役] 窗 id 兼容别名已删除（窗 id 退役单 2026-12-01）——窗 id 形态 fail-closed
 *    拒绝（domain/tab-address.ts 真身份回执）。
 * 7. 呈现：看板序号列与窗名使用 T 号（`T37·proj·w·label`）；窗 id 不示人。
 *
 * 老记录惰性发号（规格 §四边界）：counter 缺失时按现有记录最大号 +1 起步且
 * 事件留痕（断言 A3「留痕」）；此后损坏即 fail-closed。
 *
 * 锁纪律：写路径一律走 withRegistryLock（同套 O_EXCL + 陈旧接管，不发明新锁）。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "./dispositions.ts";
import { appendEvent } from "../core/events.ts";
import { withRegistryLock, type TabRecord } from "./registry.ts";
import { sessionIdFromSessionFile } from "./snapshot.ts";

/** counter 文件名（stateRoot 下）。 */
export const TAB_COUNTER_FILE = "tab-counter.json";
/** registry 行上 T 号字段名（行字段新增，向后兼容：老行无字段 = 惰性待发）。 */
export const TAB_ID_FIELD = "tabId" as const;
/** 行作废标记字段：会话被替换/行消亡后旧 T 号终止。 */
export const TERMINATED_FIELD = "tabTerminated" as const;

interface CounterFile {
	/** 下一个要发的号（含）。 */
	next: number;
	/** 起步来源（诊断留痕）：fresh / derived-max。 */
	derivedFromMax?: number;
}

function counterPath(root?: string): string {
	return join(root ?? resolveStateRoot(), TAB_COUNTER_FILE);
}

/** 读 counter。缺失 → null（惰性起步）；损坏 → 抛（fail-closed，不猜号）。 */
export function readTabCounter(root?: string): CounterFile | null {
	const p = counterPath(root);
	let raw: string;
	try {
		raw = readFileSync(p, "utf8");
	} catch (err) {
		if ((err as { code?: string }).code === "ENOENT") return null;
		throw err;
	}
	try {
		const parsed = JSON.parse(raw) as { next?: unknown };
		if (typeof parsed.next !== "number" || !Number.isInteger(parsed.next) || parsed.next < 1) {
			throw new Error(`tab-counter.json corrupted: 'next' is not a positive integer (${p})`);
		}
		return { next: parsed.next };
	} catch (err) {
		// JSON 解析失败（含上面的显式 throw）：统一 fail-closed，不猜号不从记录推断
		throw new Error(`tab-counter.json corrupted — refusing to guess (fail-closed): ${err instanceof Error ? err.message : String(err)} (${p})`);
	}
}

function writeTabCounter(file: CounterFile, root?: string): void {
	const p = counterPath(root);
	const dir = join(p, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${p}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(file, null, "\t"));
	renameSync(tmp, p);
}

/** 记录里现行会话 id（sessionFile 派生优先，与 resolveManagedSocket 同口径）。 */
export function rowSessionId(row: TabRecord): string | undefined {
	return row.sessionFile ? sessionIdFromSessionFile(row.sessionFile) : row.sessionId;
}

/* ------------------------------------------------------------------ */
/* 发号                                                                */
/* ------------------------------------------------------------------ */

/**
 * 发号器（锁内调用）：返回下一个 T 号并推进 counter。
 * - counter 在册：next 即号（全局单调）。
 * - counter 缺失：按现有记录最大号 +1 起步，写 counter 并记 derivedFromMax
 *   （断言 A3 留痕）；起步号由调用方落事件（tab-id-bootstrap）。
 */
export function allocateTabIdLocked(tabs: TabRecord[], root?: string): { tabId: string; n: number; bootstrapped?: number } {
	const existing = readTabCounter(root);
	if (existing) {
		const n = existing.next;
		writeTabCounter({ next: n + 1 }, root);
		return { tabId: `T${n}`, n };
	}
	// 惰性起步：最大已发号 +1（老记录可能已带 tabId）；否则 1。
	let max = 0;
	for (const t of tabs) {
		const m = typeof t[TAB_ID_FIELD] === "string" ? /^T(\d+)$/.exec(t[TAB_ID_FIELD] as string) : undefined;
		if (m) max = Math.max(max, Number(m[1]));
	}
	const n = max + 1;
	writeTabCounter({ next: n + 1, derivedFromMax: max }, root);
	return { tabId: `T${n}`, n, bootstrapped: n };
}

/** 领取（或幂等返回）一行 T 号：行已有 T 号 → 原样返回（惰性发号幂等）。 */
export function ensureRowTabIdLocked(
	row: TabRecord,
	tabs: TabRecord[],
	upsert: (r: TabRecord) => void,
	root?: string,
): string {
	if (typeof row[TAB_ID_FIELD] === "string" && /^T\d+$/.test(row[TAB_ID_FIELD] as string)) {
		return row[TAB_ID_FIELD] as string;
	}
	const { tabId, bootstrapped } = allocateTabIdLocked(tabs, root);
	upsert({ ...row, [TAB_ID_FIELD]: tabId });
	emitTabIdEvent(row, tabId, bootstrapped, root);
	return tabId;
}

/**
 * 发号入口（供 spawn/adopt/自动认领首次纳管与老记录惰性触碰）：O_EXCL 锁内
 * 读-改-写 counter + 落行。path = registry 文件路径（锁与 registry 同键）。
 */
export function assignTabId(
	registryPath: string,
	row: TabRecord,
	upsert: (r: TabRecord) => void,
	load: () => TabRecord[],
	root?: string,
): string {
	return withRegistryLock(registryPath, () => ensureRowTabIdLocked(row, load(), upsert, root));
}

/* ------------------------------------------------------------------ */
/* 解析与寻的                                                          */
/* ------------------------------------------------------------------ */

export type TabId = string; // "T37"
const TAB_ID_RE = /^T\d+$/;

export function isTabIdRef(ref: string): boolean {
	return TAB_ID_RE.test(ref.trim());
}

/** [退役保留] 窗 id 形态判定——窗 id 退役单后无生产消费方，测试引用用。 */
export function isWindowIdRef(ref: string): boolean {
	return /^@\d+$/.test(ref.trim());
}

/** 规格规则 5 原文文案：查不到 → 明确报「已终止」。 */
export function tabTerminatedError(tabId: string): string {
	return `Error: ${tabId} 已终止（terminated）— this tab identity is closed or its session was replaced. ` +
		"Do NOT fall back to the window with the same tmux id; look up the current identity on tab_board and address the new T-number.";
}

export interface TabIdRow {
	tabId?: string;
	sessionFile?: string;
	sessionId?: string;
	label?: string;
	project?: string;
	/** @internal — physical key (adapter-only joins) */
	windowId?: string;
	releasedAt?: string;
	terminated?: boolean;
}

export interface TabIdResolution {
	/** 命中行（T 号在场且未作废）。 */
	row: TabIdRow;
	/** Row's current physical key (= tmux windowId; consumed inside the adapter). */
	tmuxWindowId: string;
	/** 行 label（回执呈现用）。 */
	label: string;
}

/**
 * T 号解析（纯）：registry 行集内找 tabId 命中且未作废的行。
 * - 命中 → 返回行 + 行内 windowId（「现查 sessionId 所在活窗」由调用方拿
 *   windowId 对照 tmux 活窗枚举完成——活窗枚举即现查真值）。
 * - 无行 / 行作废 → null（调用方报「已终止」，绝不回退同号窗口）。
 */
export function resolveTabIdRow(rows: TabIdRow[], tabId: string): TabIdResolution | null {
	const hit = rows.find(
		(r) => r.tabId === tabId && r.terminated !== true && !r.releasedAt,
	);
	if (!hit) return null;
	const wid: string = hit.windowId ?? "";
	if (!wid) return null;
	return { row: hit, tmuxWindowId: wid, label: hit.label ?? "" };
}

/**
 * 传入 ref 归一（工具层入口）：归一只做 trim。
 */
export function normalizeTargetRef(ref: string): string {
	return ref.trim();
}

/**
 * [退役] 窗 id 别名回执尾注（原规则 6）——别名路径随窗 id 退役单删除；保留导出
 * 仅因测试引用，无生产消费方。
 */
export function aliasHintFor(tmuxWindowId: string, rows: TabIdRow[]): string {
	const hit = rows.find((r) => r.windowId === tmuxWindowId && typeof r.tabId === "string");
	return hit?.tabId ? `\nNote: '${tmuxWindowId}' is a compatibility alias — prefer its tab id ${hit.tabId} (stable across window changes).` : "";
}

/** 发号事件留痕（tab-id 单；发号本体已持久，留痕失败不阻断）。 */
export function emitTabIdEvent(
	row: { label?: string; sessionId?: string; sessionFile?: string },
	tabId: string,
	bootstrapped: number | undefined,
	root?: string,
): void {
	try {
		appendEvent(root ?? resolveStateRoot(), {
			type: "tab-id",
			tab: row.label,
			...(row.sessionId || row.sessionFile
				? { sessionId: row.sessionId ?? rowSessionId(row as TabRecord) }
				: {}),
			tabId,
			action: bootstrapped !== undefined ? "bootstrap" : "assign",
			...(bootstrapped !== undefined
				? { detail: `tab-counter missing: started at T${bootstrapped} (max existing +1), next = T${bootstrapped + 1}` }
				: {}),
		} as never);
	} catch (err) {
		/* 留痕失败不阻断发号 */
		/* 留痕失败不阻断发号（生产静默） */
	}
}
