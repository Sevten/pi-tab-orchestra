/**
 * 看板模型层（board-restructure 单 S1，2026-11-30；设计正本 docs/BOARD-RESTRUCTURE-DESIGN.md §一）。
 *
 * 分层：BoardState（状态层，唯一可变状态所有者）→ BoardModel（本文件，纯计算产物）
 * → BoardText（renderBoardText，纯函数呈现层）。Clock/Env/TmuxAdapter 是 State 的
 * 注入依赖——本层对它们零直接引用（I3 先建型，S3 接线）。
 *
 * S1 双跑纪律：旧 renderBoard(records, opts) 路径不动；本层 renderBoardText 与旧
 * 路径委托同一渲染核心（board-render.ts renderBoardCore），逐字符 diff 恒空由
 * fuzz 套件锁死（test/board-model-fuzz.test.ts）。旧 opts 面冻结（review 红线）。
 */
import {
	type BoardChangeSegments,
	type AnomalyWindowContext,
	type IdentityTag,
	type SelfBudgetTag,
	type TabCounts,
	type TabRecord,
	boardChangeSegments,
	renderBoard,
	totalsCounts,
	boardZones,
} from "./board-render.ts";
import { changeKeyHash } from "./board-render.ts";
import type { WindowOwnershipModel } from "../window-ownership.ts";
import { isForeignPmRoleRowByLabels } from "../scope.ts";
import type { OwnershipSummary } from "../reconcile-core.ts";

/* ------------------------------------------------------------------ */
/* 注入依赖（先建型，S3 接线）                                          */
/* ------------------------------------------------------------------ */

/** 时间源。领域层禁 Date.now()（I3）；测试打桩点从「模块级后门」变成构造参数。 */
export interface Clock {
	nowMs(): number;
	/** = new Date(nowMs()).toISOString()，避免两处取时竞态。 */
	isoNow(): string;
}

/** 环境读取。领域层禁 process.env（I3）；env 语义键在此集中解析。 */
export interface EnvAdapter {
	get(key: string): string | undefined;
	recentWindowMs(): number;
	idlePushMin(): number;
	unattended(): boolean;
}

/** tmux 面。领域层禁 execTmux 直调（I3）；State 缓存的是 adapter 的上一拍产物。 */
export interface TmuxAdapter {
	listWindowsAll(): Promise<{ code: number; stdout: string }>;
	insideTmux(): boolean;
	/** process.env.TMUX_PANE 唯一合法读取点。 */
	selfPane(): string | undefined;
}

/* ------------------------------------------------------------------ */
/* BoardView：视图形态参数（只描述「怎么看」，不含领域数据）              */
/* ------------------------------------------------------------------ */

export interface BoardView {
	/** collapse=false（--full/--detail）：全史展开。 */
	collapse?: boolean;
	detail?: boolean;
	detailKind?: string;
	debtOnly?: boolean;
	/** 历史折叠行数（tab_board full 限量的限量带账）。 */
	historyFold?: { shown: number; total: number };
	/** 本会话行退出 label 查询输出（tab-board-debtids 单②）。 */
	labelFiltered?: boolean;
	stewardView?: boolean;
	/** 项目过滤（project 筛选）。 */
	projectFilter?: string;
	/** tab_board full 限量（resolveFullLimit 的 limit 面）。 */
	fullLimit?: number;
	/** I5 双出口：tab_ledger 结构化出口与文本出口共用同一 model。 */
	structured?: boolean;
}

/* ------------------------------------------------------------------ */
/* BoardModel：一次遍历产齐的纯计算产物（判变与渲染同源，I2）             */
/* ------------------------------------------------------------------ */

/** buildBoardModel 输入：领域数据面（旧 opts 面的领域字段 + records）。 */
export interface BoardModelInput {
	records: TabRecord[];
	now?: string;
	nowMs?: number;
	recentWindowMs?: number;
	ownership?: OwnershipSummary;
	projectionDegraded?: string;
	countingUnavailable?: string;
	identityOf?: (label: string) => IdentityTag;
	unattended?: boolean;
	/** Sessions whose deliveries are self-produced: their rows stay rendered but do
	 *  not contribute to the change key (P0 self-wake guard, inject-judge leg 2). */
	excludeChangeSessionIds?: ReadonlySet<string>;
	/** Labels of the caller's own rows (session-id backfill may be missing on legacy
	 *  snapshot rows): excluded from the change key, still rendered. */
	excludeChangeLabels?: ReadonlySet<string>;
	/** 护栏临时放开标记（/guard-off 单）：窗未过期时置位，呈现层头部显「护栏放开」。 */
	guardOff?: boolean;
	anomalyLabels?: Set<string>;
	anomalyWindows?: AnomalyWindowContext;
	selfIds?: ReadonlySet<string>;
	selfIdentityTag?: IdentityTag;
	selfBudget?: SelfBudgetTag;
	tabIdBySessionId?: Map<string, string>;
	ownershipModel?: WindowOwnershipModel;
	taskbookLookup?: (id: string) => { id: string; at?: string; summary: string } | undefined;
	homeProject?: string;
	foreignPmRegistryPath?: string;
	/** 他会话管家瘦身映射 sessionId→project（唯一形态；在场 = 启用瘦身判据）。
	 *  guard-unify 腿 B：label→project 映射删除（label 不是身份）。 */
	foreignPmSessionMap?: Map<string, string>;
	/** U3 §3.6: obligation change segments (from the one read point) appended to
	 *  the change key; time (age) never enters, only new/removed/overdue flips. */
	obligationSegs?: string[];
	/** U3 §3.6: pending obligations rendered one line each (same query as the segs). */
	obligations?: import("../obligations.ts").Obligation[];
	/** U3 §3.4: unwritten obligation events held in memory (rendered as a counter N). */
	pendingEventWrites?: number;
}

export interface BoardModel {
	/** 全量行（buildBoardModel 输入原样——视图过滤属 view 层职责）。 */
	rows: TabRecord[];
	/** 三区划分（boardZones 纯函数，一次算好）。 */
	zones: { live: TabRecord[]; debt: TabRecord[]; history: TabRecord[] };
	/** 头部 totals（他会话管家行瘦身同源取数面）。 */
	totals: TabCounts;
	/** 判变段（boardChangeSegments 产物——旧 boardChangeKey 出口 = changeKeyHash(changeSegs)）。 */
	changeSegs: BoardChangeSegments;
	/** 旧 opts 面领域字段（renderBoardText 消费；S1 双跑期直通）。 */
	input: BoardModelInput;
}

/**
 * buildBoardModel（纯函数）：行集/三区/头部计数/判变段一次算齐（I2：判变与渲染
 * 同源——renderBoardText 消费本产物，changeSegs 与呈现面同一行集派生）。
 */
export function buildBoardModel(input: BoardModelInput): BoardModel {
	const zones = boardZones(input.records, input.ownership);
	const view = [...zones.live, ...zones.debt];
	const isForeign = (r: TabRecord): boolean =>
		input.homeProject !== undefined &&
		// 引用形态判据与 board-render.ts renderBoard 内 slimBySession 逐字同源
		isForeignPmRoleRowByLabels(r, input.foreignPmSessionMap, input.homeProject);
	const headerFace = view.filter((r) => !isForeign(r));
	// P0 self-wake guard: self-produced deliveries never count as world changes.
	// Rows stay rendered (zones above); only the change key ignores them.
	// Session-based exclusion lives INSIDE boardChangeSegments (counters respect
	// it too); label-based exclusion (legacy snapshot rows without sessionId)
	// still filters here.
	const selfSids = input.excludeChangeSessionIds;
	const selfLabels = input.excludeChangeLabels;
	const keyRecords = selfLabels && selfLabels.size > 0
		? input.records.filter((r) => !(r.label && selfLabels.has(r.label)))
		: input.records;
	const changeSegs = boardChangeSegments(keyRecords, input.ownership, {
		...(input.homeProject !== undefined ? { homeProject: input.homeProject } : {}),
		...(input.foreignPmRegistryPath ? { registryPath: input.foreignPmRegistryPath } : {}),
		...(input.countingUnavailable ? { countingUnavailable: input.countingUnavailable } : {}),
		// Anomaly face same-source: anomaly rows keep moving the change key even
		// when the row itself is seat-excluded (self-caused exclusion unit).
		...(input.anomalyLabels ? { anomalyLabels: input.anomalyLabels } : {}),
		...(input.anomalyWindows ? { anomalyWindows: input.anomalyWindows } : {}),
		// Seat exclusion applied INSIDE the segment builder so counter segments
		// (live:N / pending:N) respect it too — exclusion is change-key-wide.
		...(selfSids && selfSids.size ? { excludeSessionIds: selfSids } : {}),
	});
	// U3 §3.6: the obligation face rides the same change key — appended segments
	// computed from the one read point upstream; age/duration never included.
	if (input.obligationSegs?.length) changeSegs.counters.push(...input.obligationSegs);
	return {
		rows: input.records,
		zones,
		totals: totalsCounts(headerFace),
		changeSegs,
		input,
	};
}

/** isForeignPmRoleRowByLabels 直引（model 层不复制判据）。 */

/* ------------------------------------------------------------------ */
/* 呈现层：renderBoardText（唯一渲染函数，入参只有 (model, view)）        */
/* ------------------------------------------------------------------ */

/**
 * 唯一渲染函数：呈现层零取数、零时钟、零 env、零 tmux（I3/I5 呈现面纪律）。
 * 与旧路径 renderBoard(records, opts) 委托同一渲染核心——同输入逐字符等价
 *（fuzz 锁死；BoardRenderOpts 面冻结，旧字段逐一从 model.input 直通）。
 */
export function renderBoardText(model: BoardModel, view: BoardView = {}): string {
	const i = model.input;
	return renderBoard(model.rows, {
		...(i.now !== undefined ? { now: i.now } : {}),
		...(i.nowMs !== undefined ? { nowMs: i.nowMs } : {}),
		...(i.recentWindowMs !== undefined ? { recentWindowMs: i.recentWindowMs } : {}),
		...(view.collapse !== undefined ? { collapse: view.collapse } : {}),
		...(view.detail ? { detail: true } : {}),
		...(view.debtOnly ? { debtOnly: true } : {}),
		...(i.ownership ? { ownership: i.ownership } : {}),
		...(i.projectionDegraded ? { projectionDegraded: i.projectionDegraded } : {}),
		...(i.countingUnavailable ? { countingUnavailable: i.countingUnavailable } : {}),
		...(view.projectFilter ? { project: view.projectFilter } : {}),
		...(view.detailKind ? { detailKind: view.detailKind } : {}),
		...(i.identityOf ? { identityOf: i.identityOf } : {}),
		...(view.stewardView ? { stewardView: true } : {}),
		...(i.unattended ? { unattended: true } : {}),
		...(i.guardOff ? { guardOff: true } : {}),
		...(view.labelFiltered ? { labelFiltered: true } : {}),
		...(i.anomalyLabels ? { anomalyLabels: i.anomalyLabels } : {}),
		...(i.anomalyWindows ? { anomalyWindows: i.anomalyWindows } : {}),
		...(i.obligations?.length ? { obligations: i.obligations } : {}),
		...(i.pendingEventWrites ? { pendingEventWrites: i.pendingEventWrites } : {}),
		...(i.selfIds ? { selfIds: i.selfIds } : {}),
		...(i.selfIdentityTag ? { selfIdentityTag: i.selfIdentityTag } : {}),
		...(i.selfBudget ? { selfBudget: i.selfBudget } : {}),
		...(i.tabIdBySessionId ? { tabIdBySessionId: i.tabIdBySessionId } : {}),
		...(i.ownershipModel ? { ownershipModel: i.ownershipModel } : {}),
		...(i.taskbookLookup ? { taskbookLookup: i.taskbookLookup } : {}),
		...(i.homeProject !== undefined ? { homeProject: i.homeProject } : {}),
		...(i.foreignPmRegistryPath ? { foreignPmRegistryPath: i.foreignPmRegistryPath } : {}),
		...(i.foreignPmSessionMap ? { foreignPmSessionMap: i.foreignPmSessionMap } : {}),
		...(view.historyFold ? { historyFold: view.historyFold } : {}),
	});
}

/** 模型判变 hash（I2）：model.changeSegs 的 changeKeyHash——与旧 boardChangeKey 同一出口。 */
export function modelChangeKey(model: BoardModel): string {
	return changeKeyHash(model.changeSegs);
}

/* ------------------------------------------------------------------ */
/* I5 双出口：boardModelToLedgerView（tab_ledger 结构化出口）             */
/* ------------------------------------------------------------------ */

/**
 * 同一 model 的结构化出口（tab_ledger）：消费 model.rows 的同一行集做 ledgerView
 * 裁剪——字段级与 renderBoardText(model, view) 行集逐字段可对账（fuzz 锁死）。
 * 行集过滤（debtOnly/projectFilter）与文本出口同判据；事件时间线/处置记录由
 * 调用方注入（tab_ledger 工具线已有取数面）。
 */
export function boardModelToLedgerView(
	model: BoardModel,
	view: BoardView,
	inject?: {
		events: import("./board-render.ts").TabTimelineEvent[];
		dispositions?: import("../dispositions.ts").DeliveryRecord[];
		now?: string;
		full?: boolean;
		limit?: number;
		since?: string;
		status?: string;
		debt?: boolean;
		fieldCap?: number;
	},
): ReturnType<typeof ledgerViewRaw> {
	let pool = model.rows;
	if (view.debtOnly) pool = pool.filter(hasDispositionDebt);
	if (view.projectFilter) pool = pool.filter((r) => r.project === view.projectFilter);
	return ledgerViewRaw(pool, inject?.events ?? [], inject?.now, inject?.dispositions, {
		...(inject?.full !== undefined ? { full: inject.full } : {}),
		...(inject?.limit !== undefined ? { limit: inject.limit } : {}),
		...(inject?.since ? { since: inject.since } : {}),
		...(inject?.status ? { status: inject.status } : {}),
		...(inject?.debt !== undefined ? { debt: inject.debt } : {}),
		...(inject?.fieldCap !== undefined ? { fieldCap: inject.fieldCap } : {}),
	});
}

import { ledgerView as ledgerViewRaw, hasDispositionDebt } from "./board-render.ts";
