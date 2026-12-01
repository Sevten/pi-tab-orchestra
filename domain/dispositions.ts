/**
 * dispositions — §6 处置台账（补录十七，COMM-ARCH-V2）。
 *
 * §6 拍板：机械层只记录（投递不改相位），判断层归 origin——origin 消化某封
 * 投递后标记处置。本模块 = 判断层的账本：每封投递投递即入账（默认「待处置」），
 * origin 经 tab_ack 工具改档。零 LLM、零判断、不回 tab：tab_ack 只写台账。
 *
 * 五档处置（用户拍板全四项，含「已放弃」）：
 *   待处置（投递即入账）/ 已交付 / 有欠账 / 需追问 / 已放弃
 *
 * 联动（全部机械）：
 * - kind:提问 超 24h 未答 → 自动标「需追问」（by = system:提问超时，留 history）；
 * - 标「有欠账」→ 自动建 open item（骨架由程序，描述 = note 原文），
 *   改档到 已交付/已放弃 即显式清除；
 * - 「待处置」超 24h → 看板标红提示（仅提示，不自动处置，renderBoard 消费）；
 * - note 由 origin 原文落盘，缺失时程序兜底文案，从不生成语义内容。
 *
 * 本模块只做纯逻辑 + JSON 落盘；工具接线在 index.ts，看板消费在 board.ts /
 * board-core.ts。账本每 origin 会话一份（与 board 台账同目录语义）：
 * STATE_ROOT/delivery-ledger/<sessionId>.json，跨会话合并读取（tab 生命周期
 * 真相机器全局），写入落当前会话文件。
 */

import { assertNotProductionStateRoot } from "../core/test-guard.ts";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { STATE_ROOT } from "./snapshot.ts";
import type { Projection } from "./projection.ts";

/**
 * 状态根延迟解析：env 覆盖在调用时生效（模块加载后才设 env 的测试/冒烟场地
 * 也能隔离——与 snapshot.STATE_ROOT 的加载期常量语义不同，这里逐调用读）。
 */
export function resolveStateRoot(): string {
	return process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] || STATE_ROOT;
}

/* ------------------------------------------------------------------ */
/* 数据形状                                                            */
/* ------------------------------------------------------------------ */

export const DISPOSITIONS = ["待处置", "已交付", "有欠账", "需追问", "已放弃"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

/** 处置变更历史的一条（幂等重放与审计依据）。 */
export interface DispositionChange {
	at: string;
	from: Disposition;
	to: Disposition;
	/** 谁改的：origin（tab_ack）或 system:提问超时（自动联动）。 */
	by: string;
	/** 本次变更随附的 note 原文（无则缺省）。 */
	note?: string;
}

/** §6 账目主记录：一封投递一条（id 唯一 = 账目主键）。 */
export interface DeliveryRecord {
	/** 唯一 id（= 邮件 id，mailbox writeMail 已保证全局唯一）。 */
	id: string;
	/** tab 展示标签（与 board 台账同 key）。 */
	tab: string;
	/** 投递 tab 的会话 id。 */
	sessionId: string;
	/** 正文所在轮次（信封自带，缺省诚实留空）。 */
	turn?: number;
	/** 信封 kind：结论 | 提问 | 中间叙述 | 系统通知。 */
	kind: string;
	/** 机械摘要（正文首非空行≤40字，emit 时生成零 LLM；2026-11-11 未读层）。 */
	summary?: string;
	/** settle 时 git HEAD（evidence 机械收集，缺省留空）。 */
	commit?: string;
	/** 结算投递时间（ISO）。 */
	settledAt: string;
	disposition: Disposition;
	/** origin 处置说明原文（缺失时程序兜底文案）。 */
	note?: string;
	disposedAt?: string;
	by?: string;
	/** 变更历史（含入账事件之外的全部改档）。 */
	history: DispositionChange[];
	/** 标「有欠账」时自动建的 open item（描述 = note 原文）；显式清除即撤。 */
	openItem?: string;
	/** 死信逻辑作废（BOARD-EVENTS-UNIFY §8）：默认视图/计数隐藏，记录仍在，
	 *  永不物理删除；--all / 事件日志可查。 */
	voided?: { at: string; reason: string; by: string };
	/** 件三（board-ledger-unify）：人工对话驱动的投递（真人键盘回合收尾）——计数面
	 *  排除、不入账面（syncDeliveryToLedger 直接不入账）；事件面回填用（collectRecords）。 */
	manual?: boolean;
}

/** 持久化账本（每 origin 会话一份 JSON）。 */
export interface DeliveryLedger {
	v: number;
	updatedAt: string;
	deliveries: Record<string, DeliveryRecord>;
}

export const DELIVERY_LEDGER_VERSION = 1;

/** note 缺失时的程序兜底文案（不生成语义内容）。 */
export const FALLBACK_NOTE = "（origin 未附说明）";

/** 24h 阈值：提问自动需追问 / 待处置标红提示共用（env 可覆，测试用）。 */
export const STALE_MS = 24 * 3600 * 1000;
export const STALE_ENV_VAR = "PI_PPS_DELIVERY_STALE_MS";

export function resolveStaleMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[STALE_ENV_VAR];
	if (raw !== undefined) {
		const n = Number(raw);
		if (Number.isFinite(n) && n >= 0) return n;
	}
	return STALE_MS;
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：入账 / 处置 / 联动                                          */
/* ------------------------------------------------------------------ */

export function emptyDeliveryLedger(now: string): DeliveryLedger {
	return { v: DELIVERY_LEDGER_VERSION, updatedAt: now, deliveries: {} };
}

/** 投递即入账：disposition 默认「待处置」，history 以入账事件开头。 */
export function recordDelivery(
	ledger: DeliveryLedger,
	rec: Omit<DeliveryRecord, "disposition" | "history">,
	now: string,
): DeliveryRecord {
	const full: DeliveryRecord = {
		...rec,
		disposition: "待处置",
		history: [{ at: now, from: "待处置", to: "待处置", by: "delivery" }],
	};
	ledger.deliveries[full.id] = full;
	ledger.updatedAt = now;
	return full;
}

export interface AckParams {
	/** 账目主键；缺省 = 该 tab 最新「待处置」投递（再退最新一条）。 */
	deliveryId?: string;
	/** deliveryId 缺省时按 tab 找目标（tab 展示标签）。 */
	tab?: string;
	/** 五档之一（工具 schema 已约束）。 */
	outcome: Disposition;
	/** origin 原文落盘；缺失用程序兜底文案。 */
	note?: string;
	by: string;
	now: string;
}

export type AckOutcome =
	| { ok: true; record: DeliveryRecord; changed: boolean }
	| { ok: false; error: string };

/**
 * tab_ack 的纯逻辑核：只写台账、零 LLM、零判断、不回 tab。
 * - 目标：deliveryId 优先；否则该 tab 最新「待处置」；再退该 tab 最新一条。
 * - 幂等：同档位且同 note → 不追加 history（changed=false），重复 ack 无副作用。
 * - 联动：有欠账 → 自动建 open item（描述 = note 原文）；已交付/已放弃 → 显式清除。
 */
export function ackDelivery(ledger: DeliveryLedger, params: AckParams): AckOutcome {
	const at = params.now;
	let rec: DeliveryRecord | undefined;
	if (params.deliveryId) {
		rec = ledger.deliveries[params.deliveryId];
		if (!rec) return { ok: false, error: `no delivery with id ${params.deliveryId}` };
	} else {
		if (!params.tab) return { ok: false, error: "either deliveryId or tab is required" };
		const ofTab = Object.values(ledger.deliveries)
			.filter((d) => d.tab === params.tab)
			.sort((a, b) => (a.settledAt < b.settledAt ? 1 : a.settledAt > b.settledAt ? -1 : 0)); // 稳定序：同刻按入账序
		rec = ofTab.find((d) => d.disposition === "待处置") ?? ofTab[0];
		if (!rec) return { ok: false, error: `no delivery recorded for tab ${params.tab}` };
	}
	const note = params.note?.trim() ? params.note : FALLBACK_NOTE;
	if (rec.disposition === params.outcome && rec.note === note) {
		return { ok: true, record: rec, changed: false }; // 幂等：同档同 note 不记历史
	}
	const change: DispositionChange = {
		at,
		from: rec.disposition,
		to: params.outcome,
		by: params.by,
		...(params.note?.trim() ? { note: params.note } : {}),
	};
	rec.history.push(change);
	rec.disposition = params.outcome;
	rec.note = note;
	rec.disposedAt = at;
	rec.by = params.by;
	// 联动：有欠账 → 自动建 open item（描述 = note 原文）；已交付/已放弃 → 显式清除
	if (params.outcome === "有欠账") rec.openItem = note;
	else delete rec.openItem;
	ledger.updatedAt = at;
	return { ok: true, record: rec, changed: true };
}

/**
 * 自动联动：kind「提问」的待处置投递超 24h（env 可覆）→ 自动标「需追问」。
 * 只动这一档；「待处置」超时的标红提示由渲染端判 isStalePending（不自动处置）。
 * 返回被自动改档的记录数。
 */
export function applyAutoFollowUp(ledger: DeliveryLedger, now = Date.now(), staleMs = resolveStaleMs()): number {
	let changed = 0;
	const at = new Date(now).toISOString();
	for (const rec of Object.values(ledger.deliveries)) {
		if (rec.voided) continue; // 死信作废记录不再联动（BOARD-EVENTS-UNIFY §8）
		if (rec.kind !== "提问" || rec.disposition !== "待处置") continue;
		const t = Date.parse(rec.settledAt);
		if (!Number.isFinite(t) || now - t <= staleMs) continue;
		rec.history.push({ at, from: rec.disposition, to: "需追问", by: "system:提问超时" });
		rec.disposition = "需追问";
		rec.note = FALLBACK_NOTE;
		rec.disposedAt = at;
		rec.by = "system:提问超时";
		ledger.updatedAt = at;
		changed++;
	}
	return changed;
}

/**
 * 事件投影叠加（P3a 读路径收敛）：事件 fold 结果是权威态，叠加进合并读的旧
 * 格式账本（兼容回放，只读不写）——
 * - 每 deliveryId：事件有 ack（lastDisposition）→ 覆盖 disposition/note/openItem；
 *   事件有 deliver 无 ack → 待处置；事件没有的 id（P1 前旧投递）→ 保留旧记录；
 * - void 事件 → 置 voided（默认视图隐藏，记录仍在）；
 * - tab 级 note 投影覆盖旧台账 note。
 * 纯内存变换，永不落盘（P3a 红线：不再写旧格式）。
 */
export function applyEventOverlay(ledger: DeliveryLedger, proj: Projection, now = new Date().toISOString()): void {
	for (const t of proj.tabs.values()) {
		// 计数一路化（ledger-single-source-counting 单，2026-11-29）：叠加语义 = 台账
		// 内容恢复面——deliver 事件与台账写同 id 同刻（件二），事件投影的 unacked 回填
		// 即「把 tab 侧已入账但本会话读不到的台账记录补回」（旧进程只写台账/并发丢事件
		// 两面都由此覆盖）；缺口面由哨兵互核报警（缺口必报警）。叠加同时传播处置态/
		// 死信（ack/void/reconcile 终态权威回填，台账终态权威序见下）。
		const ids = new Set([...t.unacked.keys(), ...t.lastDisposition.keys(), ...t.voidedIds]);
		for (const id of ids) {
			const voided = t.voidedIds.has(id);
			const disp = t.lastDisposition.get(id);
			const un = t.unacked.get(id);
			let rec = ledger.deliveries[id];
			if (!rec) {
				if (voided && !un && !disp) continue; // 仅 void 痕迹：无需建行
				rec = {
					id,
					tab: t.tab,
					sessionId: t.sessionId ?? "",
					kind: un?.kind ?? "?",
					settledAt: un?.settledAt ?? now,
					disposition: "待处置",
					history: [],
				};
				ledger.deliveries[id] = rec;
			}
			if (voided && !rec.voided) {
				rec.voided = { at: now, reason: "dead-letter", by: "event:fold" };
			}
			// 豁免 C 残留清除（wake-gate-source-unify 单④，2026-11-29）：台账侧已是终态
			//（非「待处置」）的投递，投影 unacked 不得再把它拉回「待处置」——此前 un
			// 优先于 disp，同一 deliveryId 在 applyEventOverlay（un 优先）与台账 list 间
			// 来回（d1/d2 ↔ d0 摆动），头部计数反复跳变（21↔19）即此源之一。
			// 判定序：台账终态权威（ack 已写台账）> 投影 unacked；台账仍「待处置」时
			// 沿旧序（disp 事件优先，un 回填）不变。
			if (disp) {
				rec.disposition = disp as Disposition;
				if (disp === "有欠账" || disp === "已交付" || disp === "已放弃") delete rec.openItem;
			} else if (rec.disposition !== "待处置") {
				// 台账终态：投影 unacked 不覆盖（残留清除）；只补 kind 缺失。
				if (un && !rec.kind) rec.kind = un.kind;
			} else if (un) {
				rec.disposition = "待处置";
				rec.kind = un.kind;
				if (un.manual) rec.manual = true; // 件三：manual 标记随投影回填（计数单点判定消费）
			}
		}
	}
	ledger.updatedAt = now;
}

/** 「待处置」超 24h（env 可覆）：看板标红提示判据（仅提示，不自动处置）。 */
export function isStalePending(rec: DeliveryRecord, now = Date.now(), staleMs = resolveStaleMs()): boolean {
	if (rec.voided) return false; // 死信作废记录不进任何计数（默认视图隐藏）
	if (rec.disposition !== "待处置") return false;
	const t = Date.parse(rec.settledAt);
	return Number.isFinite(t) && now - t > staleMs;
}

/** 一个 tab 的处置统计（看板「处置」列与 --debt 筛选取数）。 */
export interface TabDispositions {
	/** 待处置数。 */
	pending: number;
	/** 有欠账（且 openItem 在）数。 */
	debt: number;
	/** 需追问数。 */
	followUp: number;
	/** 待处置超 24h（标红提示）数。 */
	stalePending: number;
	/** 最新一条记录的档位（缺省留空）。 */
	latest?: Disposition;
}

export function tabDispositions(deliveries: DeliveryRecord[], now = Date.now(), staleMs = resolveStaleMs()): TabDispositions {
	const out: TabDispositions = { pending: 0, debt: 0, followUp: 0, stalePending: 0 };
	for (const d of deliveries) {
		if (d.voided) continue; // 死信作废记录不进任何计数（默认视图隐藏）
		if (d.disposition === "待处置") {
			out.pending++;
			if (isStalePending(d, now, staleMs)) out.stalePending++;
		} else if (d.disposition === "有欠账" && d.openItem) out.debt++;
		else if (d.disposition === "需追问") out.followUp++;
	}
	const sorted = [...deliveries].sort((a, b) => (a.settledAt < b.settledAt ? 1 : a.settledAt > b.settledAt ? -1 : 0)); // 稳定序：同刻按入账序
	const latest = sorted[0];
	if (latest) out.latest = latest.disposition;
	return out;
}

/* ------------------------------------------------------------------ */
/* 落盘（每 origin 会话一份；读合并全局、写当前会话）                    */
/* ------------------------------------------------------------------ */

export function deliveryLedgerDir(root = resolveStateRoot()): string {
	return join(root, "delivery-ledger");
}

export function deliveryLedgerPath(sessionId: string, root = resolveStateRoot()): string {
	return join(deliveryLedgerDir(root), `${sessionId.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
}

function parseLedger(raw: string): DeliveryLedger | null {
	try {
		const parsed = JSON.parse(raw) as DeliveryLedger;
		if (parsed?.v !== DELIVERY_LEDGER_VERSION || !parsed.deliveries || typeof parsed.deliveries !== "object") return null;
		return parsed;
	} catch {
		return null; // 坏文件跳过
	}
}

/** 单会话读取（坏文件 → 空账本）。 */
export function loadDeliveryLedger(sessionId: string, root = resolveStateRoot()): DeliveryLedger {
	try {
		return parseLedger(readFileSync(deliveryLedgerPath(sessionId, root), "utf8")) ?? emptyDeliveryLedger(new Date().toISOString());
	} catch {
		return emptyDeliveryLedger(new Date().toISOString());
	}
}

/** 跨会话合并读取（同 id 以 updatedAt 新者胜；tab 生命周期真相机器全局）。 */
export function loadMergedDeliveryLedger(sessionId: string, root = resolveStateRoot()): DeliveryLedger {
	const merged = emptyDeliveryLedger(new Date().toISOString());
	const mergeOne = (ledger: DeliveryLedger, prefer: boolean): void => {
		for (const [id, rec] of Object.entries(ledger.deliveries)) {
			const existing = merged.deliveries[id];
			if (!existing || prefer || rec.settledAt >= existing.settledAt) merged.deliveries[id] = rec;
		}
	};
	mergeOne(loadDeliveryLedger(sessionId, root), true);
	try {
		for (const name of readdirSync(deliveryLedgerDir(root))) {
			if (!name.endsWith(".json")) continue;
			const sid = name.replace(/\.json$/, "");
			if (sid === sessionId.replace(/[^A-Za-z0-9._-]+/g, "_")) continue;
			try {
				const parsed = parseLedger(readFileSync(join(deliveryLedgerDir(root), name), "utf8"));
				if (parsed) mergeOne(parsed, false);
			} catch {
				/* 单文件坏：跳过 */
			}
		}
	} catch {
		/* 目录不可读：只剩当前文件 */
	}
	return merged;
}

/**
 * 严格版合并读取（ledger-single-source-counting 单，2026-11-29 用户拍板）：
 * 计数一路化的 fail-closed 读入口——「目录不存在 = 从未入账 = 合法空账本」，
 * 但「目录在而读不到（权限/IO）」必须抛给调用方 fail-closed，不得静默当空账
 * （否则计数面静默清零 = 吞账）。单个坏文件仍跳过（与宽松版同口径：坏文件
 * 不等于账目丢失，哨兵互核面会另行暴露）。
 */
export function loadMergedDeliveryLedgerStrict(sessionId: string, root = resolveStateRoot()): DeliveryLedger {
	const dir = deliveryLedgerDir(root);
	if (!existsSync(dir)) return emptyDeliveryLedger(new Date().toISOString()); // 从未入账 = 合法空
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (e) {
		throw new Error(`delivery ledger unreadable: ${e instanceof Error ? e.message : String(e)}`);
	}
	const merged = emptyDeliveryLedger(new Date().toISOString());
	const mergeOne = (ledger: DeliveryLedger, prefer: boolean): void => {
		for (const [id, rec] of Object.entries(ledger.deliveries)) {
			const existing = merged.deliveries[id];
			if (!existing || prefer || rec.settledAt >= existing.settledAt) merged.deliveries[id] = rec;
		}
	};
	// 本会话文件：严格读（fail-closed）——坏 JSON/IO 错误必须抛（不得静默当空账，
	// 否则计数面静默清零 = 吞账）。与宽松版 loadDeliveryLedger 的差异点。
	// 文件不存在 = 该会话从未入账 = 合法空（ENOENT 不抛——严格面只管「在而读不到」）。
	try {
		const ownRaw = readFileSync(deliveryLedgerPath(sessionId, root), "utf8");
		const own = parseLedger(ownRaw);
		if (!own) throw new Error("delivery ledger (own session) unreadable: parse failed");
		mergeOne(own, true);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") throw e instanceof Error ? e : new Error(String(e));
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const sid = name.replace(/\.json$/, "");
		if (sid === sessionId.replace(/[^A-Za-z0-9._-]+/g, "_")) continue;
		try {
			const parsed = parseLedger(readFileSync(join(dir, name), "utf8"));
			if (parsed) mergeOne(parsed, false);
		} catch {
			/* 单文件坏：跳过（哨兵互核面另行暴露） */
		}
	}
	return merged;
}

export function saveDeliveryLedger(sessionId: string, ledger: DeliveryLedger, root = resolveStateRoot()): void {
	assertNotProductionStateRoot(deliveryLedgerDir(root)); // 审计必修 2：写路径必须过护栏
	try {
		mkdirSync(deliveryLedgerDir(root), { recursive: true });
		writeFileSync(deliveryLedgerPath(sessionId, root), JSON.stringify(ledger, null, "\t"));
	} catch {
		/* 账本写不进去不致命：会话内提取照常工作 */
	}
}

/* ------------------------------------------------------------------ */
/* 跨进程写锁（计数一路化单②：tab 侧投递同步入账的并发保护）             */
/* ------------------------------------------------------------------ */

/** 读-改-写临界区：O_EXCL lockfile + 陈旧锁接管（与 registry.withRegistryLock
 *  同一套语义，不发明新锁）。消费点 = delivery.ts syncDeliveryToLedger——tab 进程
 *  settle 收尾写台账，同 origin 多 tab 并发收尾时读改写互踩；进程内天然串行，
 *  重入放行。锁失败不阻塞主流程（写不进 = 投递照常，哨兵会报「台账缺」缺口）。 */
const LEDGER_LOCK_STALE_MS = 10_000;
const ledgerLockDepth = new Map<string, number>();

export function withDeliveryLedgerLock<T>(sessionId: string, fn: () => T, root = resolveStateRoot()): T {
	const dir = deliveryLedgerDir(root);
	const lock = `${deliveryLedgerPath(sessionId, root)}.lock`;
	const depth = ledgerLockDepth.get(lock) ?? 0;
	if (depth > 0) {
		ledgerLockDepth.set(lock, depth + 1);
		try {
			return fn();
		} finally {
			ledgerLockDepth.set(lock, depth);
		}
	}
	let fd: number | undefined;
	try {
		mkdirSync(dir, { recursive: true });
		const deadline = Date.now() + 2000;
		while (fd === undefined && Date.now() < deadline) {
			try {
				fd = openSync(lock, "wx");
			} catch {
				// 陈旧锁接管（与 registry 同语义）：超龄即强拆重试
				try {
					const st = statSync(lock);
					if (Date.now() - st.mtimeMs > LEDGER_LOCK_STALE_MS) unlinkSync(lock);
				} catch { /* 已消失：下轮直接建 */ }
			}
		}
		if (fd !== undefined) {
			writeSync(fd, String(process.pid));
		}
	} catch {
		/* 锁不可得：退化为无锁执行（写路径幂等由同 id 跳过兜底） */
	}
	try {
		return fn();
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
				unlinkSync(lock);
			} catch { /* 锁清理失败：陈旧接管面会兜 */ }
		}
	}
}

/* ------------------------------------------------------------------ */
/* 看板账面单一读点（board-ledger-single-read 单，2026-11-30）           */
/* ------------------------------------------------------------------ */

import { readProjection } from "./projection.ts";

/**
 * 看板账面快照（唯一读点）：严格读合并台账 + 事件投影叠加 + 提问超时自动联动，
 * 一次调用产出全部账面消费面共用的同一份账本。
 *
 * 四处消费（本单拍板：四处同一读点，各自不再有取数路径）：
 *   ① 头部 totals（board.ts collectRecords pending 计数）
 *   ② 行级 pendingCol（同一 records.counts 下发，渲染层零独立取数）
 *   ③ 判变键 boardChangeSegments（pending 段与计数同源）
 *   ④ 自操作锚定 anchorWakeBaseline（锚定读同一账本投影）
 *
 * 投影读参数（excludeDeliverSessionIds/selfOrigin/selfProject）由调用方传入，
 * 与 fold/overlay 口径同源——**本函数是投影在账面上的唯一合流点**：anchor 与
 * 取数链传同一组参数即读到同一份账面（fail-closed 投影降级不阻断：台账口径兜底，
 * reason 由调用方经 countingUnavailable 呈现）。
 */
export interface BoardLedgerSnapshot {
	ledger: DeliveryLedger;
	projection: Projection | undefined;
	/** 投影降级原因（undefined = 投影可用）。 */
	projectionDegraded?: string;
}

export function readBoardLedgerSnapshot(
	sessionId: string,
	opts: {
		excludeDeliverSessionIds?: ReadonlySet<string>;
		selfOrigin?: string;
		selfProject?: string;
	} = {},
): BoardLedgerSnapshot {
	const ledger = loadMergedDeliveryLedgerStrict(sessionId || "unknown");
	const p = readProjection(undefined, {
		...(opts.excludeDeliverSessionIds?.size ? { excludeDeliverSessionIds: opts.excludeDeliverSessionIds } : {}),
		...(opts.selfOrigin ? { selfOrigin: opts.selfOrigin } : {}),
		...(opts.selfProject ? { selfProject: opts.selfProject } : {}),
	});
	if (p.degraded) {
		return { ledger, projection: undefined, projectionDegraded: p.reason };
	}
	applyEventOverlay(ledger, p);
	applyAutoFollowUp(ledger, Date.now());
	return { ledger, projection: p };
}
