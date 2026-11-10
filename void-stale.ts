/**
 * void-stale — 陈旧待处置投递的死信作废（BOARD-EVENTS-UNIFY §3.3/§8 死信规则）。
 *
 * 判据（全部机械，缺一不可）：
 *   ① 处置 ∈ {待处置, 需追问}（有欠账/已交付/已放弃一律不碰——有欠账是 origin
 *     主动挂的活账，误伤即事故）；
 *   ② 超时：settledAt 距今 > STALE_MS（默认 24h，env 可覆，与处置台账同源）；
 *   ③ 接收方已终态：board 台账最新相位 ∈ {reported, exited, closed,
 *     dead-inferred} 且不在 registry 活窗列表——接收方还在跑的（哪怕超时）
 *     一律不动（验收用例②）。
 *
 * void 是逻辑作废：记录加 voided 标记（默认视图/计数隐藏），history 追加审计
 * 条目，事件日志双写 void 事件；**物理删除一行一条都不做**，--all 与事件日志
 * 仍可查（验收用例④）。幂等：已 voided 的记录天然跳过（验收用例③）。
 *
 * 入口：/tab-board --void-stale [--confirm]（与 --prune-legacy/--gc-snapshots
 * 同款：默认 dry-run 只列清单+理由，--confirm 才写盘）。
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	resolveStaleMs,
	resolveStateRoot,
	type DeliveryLedger,
	type DeliveryRecord,
} from "./dispositions.ts";
import { emitEvent } from "./events.ts";

export const VOID_BY = "system:dead-letter-void";

/** board 台账目录（与 board.ts ledgerDir 同口径：env 覆盖 + STATE_ROOT/board）。 */
export function boardLedgerDir(root = resolveStateRoot()): string {
	const override = process.env["PI_PROJECT_SWITCHER_BOARD_DIR"];
	return override ? override : join(root, "board");
}

/** 交付台账目录（与 dispositions.deliveryLedgerDir 同源，参数化根便于测试）。 */
export { deliveryLedgerDir } from "./dispositions.ts";

/* ------------------------------------------------------------------ */
/* 纯逻辑：死信扫描（不落盘，dry-run 与 confirm 共用）                   */
/* ------------------------------------------------------------------ */

export interface VoidCandidate {
	id: string;
	tab: string;
	kind: string;
	settledAt: string;
	disposition: string;
	/** 命中理由（人读，dry-run 逐条打印）。 */
	reason: string;
}

export interface VoidSkip {
	id: string;
	tab: string;
	reason: string;
}

export interface ScanContext {
	now: number;
	staleMs: number;
	/** 活窗 label 集合（registry 持有的窗口）：命中即跳过（接收方仍活）。 */
	liveLabels: ReadonlySet<string>;
	/** board 台账合并视图：label → 最新相位（无记录 = 不可判定，保守跳过）。 */
	boardStatus: ReadonlyMap<string, string>;
}

const TERMINAL_STATUSES = new Set(["reported", "exited", "closed", "dead-inferred"]);

function receiverTerminal(label: string, ctx: ScanContext): { terminal: boolean; why: string } {
	if (ctx.liveLabels.has(label)) return { terminal: false, why: "接收方仍持有活窗" };
	const st = ctx.boardStatus.get(label);
	if (!st) return { terminal: false, why: "board 台账无记录，终态不可判定" };
	if (!TERMINAL_STATUSES.has(st)) return { terminal: false, why: `接收方相位 ${st} 非终态` };
	return { terminal: true, why: `接收方已终态（${st}）` };
}

/**
 * 对一份账本跑死信扫描。返回命中/跳过清单；不改账本。
 */
export function scanLedgerForDeadLetters(
	ledger: DeliveryLedger,
	ctx: ScanContext,
): { candidates: VoidCandidate[]; skipped: VoidSkip[] } {
	const candidates: VoidCandidate[] = [];
	const skipped: VoidSkip[] = [];
	for (const rec of Object.values(ledger.deliveries)) {
		const base = { id: rec.id, tab: rec.tab };
		if (rec.voided) {
			skipped.push({ ...base, reason: `已 voided（${rec.voided.at}）` });
			continue;
		}
		if (rec.disposition !== "待处置" && rec.disposition !== "需追问") {
			skipped.push({ ...base, reason: `处置=${rec.disposition}，非死信范围` });
			continue;
		}
		const t = Date.parse(rec.settledAt);
		if (!Number.isFinite(t) || ctx.now - t <= ctx.staleMs) {
			skipped.push({ ...base, reason: "未超时（24h 内）" });
			continue;
		}
		const term = receiverTerminal(rec.tab, ctx);
		if (!term.terminal) {
			skipped.push({ ...base, reason: term.why });
			continue;
		}
		candidates.push({
			id: rec.id,
			tab: rec.tab,
			kind: rec.kind,
			settledAt: rec.settledAt,
			disposition: rec.disposition,
			reason: `死信：超 24h 未消费且${term.why}（处置=${rec.disposition}）`,
		});
	}
	return { candidates, skipped };
}

/* ------------------------------------------------------------------ */
/* 落盘：void 标记 + 事件双写（幂等）                                    */
/* ------------------------------------------------------------------ */

export interface VoidStaleResult {
	candidates: VoidCandidate[];
	skipped: VoidSkip[];
	/** confirm 后实际写盘的条数（幂等重跑 = 0）。 */
	written: number;
}

/**
 * 全量入口：扫 delivery-ledger 目录全部会话文件，逐文件跑死信扫描；
 * confirm 时对命中者写 voided 标记 + 事件日志 void 双写。
 */
export function voidStaleDeliveries(opts: {
	confirm: boolean;
	now?: number;
	staleMs?: number;
	root?: string;
	log?: (m: string) => void;
}): VoidStaleResult {
	const root = opts.root ?? resolveStateRoot();
	const now = opts.now ?? Date.now();
	const staleMs = opts.staleMs ?? resolveStaleMs();
	const { liveLabels, boardStatus } = loadTerminalContext(root);
	const dir = join(root, "delivery-ledger");
	const candidates: VoidCandidate[] = [];
	const skipped: VoidSkip[] = [];
	let written = 0;
	let files: string[] = [];
	try {
		files = readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		return { candidates, skipped, written };
	}
	for (const name of files) {
		const path = join(dir, name);
		let ledger: DeliveryLedger | null = null;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as DeliveryLedger;
			if (parsed?.v === 1 && parsed.deliveries) ledger = parsed;
		} catch {
			continue; /* 单文件坏：跳过 */
		}
		if (!ledger) continue;
		const scan = scanLedgerForDeadLetters(ledger, { now, staleMs, liveLabels, boardStatus });
		candidates.push(...scan.candidates);
		skipped.push(...scan.skipped);
		if (!opts.confirm || scan.candidates.length === 0) continue;
		const at = new Date(now).toISOString();
		let dirty = false;
		for (const c of scan.candidates) {
			const rec: DeliveryRecord = ledger.deliveries[c.id];
			if (!rec || rec.voided) continue; // 幂等
			rec.voided = { at, reason: "dead-letter", by: VOID_BY };
			rec.history.push({ at, from: rec.disposition as "待处置", to: rec.disposition as "待处置", by: VOID_BY, note: c.reason });
			ledger.updatedAt = at;
			dirty = true;
			written++;
			opts.log?.(`void-stale: voided ${c.id} (tab=${rec.tab})`);
			// 事件日志双写（§3.2 void）：逻辑作废，记录仍在
			emitEvent({ type: "void", tab: rec.tab, recordId: rec.id, reason: "dead-letter", by: VOID_BY });
		}
		if (dirty) {
			try {
				writeFileSync(path, JSON.stringify(ledger, null, "\t"));
			} catch {
				/* 写盘失败不致命：下一轮幂等重扫 */
			}
		}
	}
	return { candidates, skipped, written };
}

/** 终态上下文：registry 活窗 label 集 + board 台账合并（label → 最新相位）。 */
function loadTerminalContext(root: string): { liveLabels: Set<string>; boardStatus: Map<string, string> } {
	const liveLabels = new Set<string>();
	try {
		// 延迟 import 规避 ownership→tabs 的启动期耦合：此处静态 import 亦可，
		// 但保持与 board.ts 一致的显式读取路径。
		const regPath = join(root, "tabs.json");
		const raw = JSON.parse(readFileSync(regPath, "utf8")) as { tabs?: { label?: string }[] } | { label?: string }[];
		const tabs = Array.isArray(raw) ? raw : (raw.tabs ?? []);
		for (const t of tabs) if (t?.label) liveLabels.add(t.label);
	} catch {
		/* registry 不可读：活窗集合为空（board 相位仍兜底） */
	}
	const boardStatus = new Map<string, string>();
	const lastAtByLabel = new Map<string, string>();
	try {
		const dir = boardLedgerDir(root);
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
					tabs?: Record<string, { status?: string; lastAt?: string }>;
				};
				for (const [label, rec] of Object.entries(parsed.tabs ?? {})) {
					if (!rec?.status) continue;
					// 同 label 多会话文件：lastAt 新者胜
					if (isNewer(rec.lastAt, lastAtByLabel.get(label))) {
						boardStatus.set(label, rec.status);
						lastAtByLabel.set(label, rec.lastAt ?? "");
					}
				}
			} catch {
				/* 单文件坏：跳过 */
			}
		}
	} catch {
		/* board 目录不可读：相位不可判定 → 全部保守跳过 */
	}
	return { liveLabels, boardStatus };
}

function isNewer(a?: string, b?: string): boolean {
	if (!b) return true;
	return Date.parse(a ?? "") >= Date.parse(b);
}
