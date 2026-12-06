/**
 * steward-lens — P1 1.5：台账块 + 大管家镜头（DESIGN-STEWARDS §6/§10）。
 *
 * 全部是投影、零新事件类型（route/downlink/spawn 已够，红线：单一数据源）：
 * - 台账块 = 事件日志 route 事件的确定性 fold 渲染（纯函数，同输入同输出）；
 *   近期 N 条全显 + 更早归档为计数行。
 * - 大管家镜头 = 计数行（⚑/未读/待处置/异常）+ 项目 rollup（相位三态 + ●/■）
 *   + 台账块，≤20 行封顶。
 * - 幽灵检测（§13.1 裁决落地）：registry 有此单、投影无此单 → ⚠ 异常。
 *
 * 计数口径（10.2 同构表，机械取数）：
 * - ⚑待答   = unacked 投递 kind=提问（管家在等用户答复）
 * - 待处置  = debts（派遣执行回执待收账）
 * - 未读    = unacked 非提问且未 read（管家回复了但用户已切走）
 * - 异常    = 幽灵行 + 投影相位 dead-inferred/exited 且有欠账的会话
 */
import { readEvents, type TabEvent } from "../core/events.ts";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RegistryRowPhysicalKey } from "./registry.ts";

/** 大管家镜头行数封顶（设计 §10.1 ≤20 行；参数化后置，先取常量）。 */
export const STEWARD_LENS_MAX_LINES = 20;
/** 台账块近期全显条数（§6：近期 N 条全显 + 更早归档为计数）。 */
export const LEDGER_RECENT_N = 20;

export interface StewardEdge {
	at: string;
	/** 路由发起方（经=源，1.2 单边口径）。 */
	from: string;
	/** 目标 tab label。 */
	to: string;
	/** 目标项目路径。 */
	project: string;
	downlinkId?: string;
}

/** 项目路径 → 末段展示名（本地实现避免 domain 上引 dispatch 层）。 */
export function projName(p: string): string {
	const last = p.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? p;
	return last;
}

/**
 * 跨 slug fold 出路由边（§13.2：route 事件显式 project 字段，各 slug 合并）。
 * 排序：at 升序、downlinkId 升序（同毫秒稳定），同输入同输出。
 */
export function foldRouteEdges(events: TabEvent[]): StewardEdge[] {
	const out: StewardEdge[] = [];
	for (const e of events) {
		if (e.type !== "route") continue;
		const to = e["routeTo"] as { label?: string; cwd?: string } | undefined;
		out.push({
			at: e.at,
			from: String((e["routeFrom"] as { label?: string } | undefined)?.label ?? e.tab ?? "?"),
			to: String(to?.label ?? e.tab ?? "?"),
			project: String(to?.cwd ?? ""),
			...(typeof e["downlinkId"] === "string" ? { downlinkId: e["downlinkId"] as string } : {}),
		});
	}
	out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.downlinkId ?? "") < (b.downlinkId ?? "") ? -1 : 1));
	return out;
}

/** 读全部项目 slug 的事件并 fold 路由边（stateRoot 缺省=fixedStateRoot 口径）。 */
export function collectRouteEdges(stateRoot: string): StewardEdge[] {
	const root = join(stateRoot, "events");
	const all: TabEvent[] = [];
	if (!existsSync(root)) return [];
	for (const d of readdirSync(root, { withFileTypes: true })) {
		if (!d.isDirectory() || d.name.startsWith(".")) continue;
		const file = join(root, d.name, "events.jsonl");
		try {
			if (statSync(file).isFile()) all.push(...readEvents(join(root, d.name)));
		} catch {
			/* 单 slug 读失败：跳过（投影 degraded 口径，台账块宁缺勿假） */
		}
	}
	return foldRouteEdges(all);
}

/**
 * 台账块渲染（§6）：近期 N 条全显 + 更早归档为按项目计数行。
 * 纯函数：同输入同输出（无随时钟漂移字段）。
 */
export function renderLedgerBlock(
	edges: StewardEdge[],
	opts?: { recentN?: number; /** 活窗标签集：只全列涉及活窗的边，其余折叠为一行计数（2026-11-19）。 */
	activeLabels?: ReadonlySet<string> },
): string {
	const n = opts?.recentN ?? LEDGER_RECENT_N;
	const active = opts?.activeLabels;
	// 活窗过滤（展示层口径）：涉及活窗（to 或 from 在活窗集）的边全列，陈旧边折叠计数；不传则维持旧行为。
	const live = active ? edges.filter((e) => active.has(e.to) || active.has(e.from)) : edges;
	const staleCount = active ? edges.length - live.length : 0;
	if (live.length === 0) {
		return staleCount > 0
			? `── 近期路由边 0 条 ──\n（另有历史路由边 ${staleCount} 条）`
			: "── 近期路由边 0 条 ──";
	}
	const recent = live.slice(-n);
	const older = live.slice(0, -n);
	const lines = [`── 近期路由边 ${recent.length}${older.length > 0 ? `/${edges.length}` : ""} 条 ──`];
	for (const e of recent) {
		const t = `${e.at.slice(5, 10)} ${e.at.slice(11, 16)}`;
		lines.push(`${t} ${e.from} → ${e.to}`);
	}
	if (older.length > 0) {
		const byProject = new Map<string, number>();
		for (const e of older) {
			const k = projName(e.project) || "?";
			byProject.set(k, (byProject.get(k) ?? 0) + 1);
		}
		const counts = [...byProject.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([k, c]) => `${k}×${c}`).join(" / ");
		lines.push(`（更早归档 ${older.length} 条：${counts}）`);
	}
	if (staleCount > 0) lines.push(`（另有历史路由边 ${staleCount} 条）`);
	return lines.join("\n");
}

/** 管家相位三态 + ●/■ 视觉区分（§10.2 / §13.4）。 */
export type StewardPhase = "活跃" | "空闲" | "失活";
export interface StewardRollupRow {
	project: string;
	phase: StewardPhase;
	/** ● = 对话角色（收到过路由边）；■ = 纯执行（只有派遣）。 */
	mark: "●" | "■";
	tabs: number;
	flag: number;
	unread: number;
	pending: number;
	ghost: boolean;
}

/** 供 rollup 的最小投影视图（从 ProjectionResult.projection.tabs 抽取的形状）。 */
export interface ProjTabLite {
	tab?: string;
	sessionId?: string;
	phase: "running" | "exited" | "closed" | "dead-inferred";
	unacked: Map<string, { kind?: string }>;
	readDeliveryIds: Set<string>;
}

export interface RollupInput {
	/** Live registry rows (liveness filtered by the caller; row window ids are
	 *  physical keys this module never stores). */
	records: { label: string; project: string; sessionId?: string; windowId?: RegistryRowPhysicalKey }[];
	/** Alive row identities (gate 2 scan 3): physical keys are never compared
	 *  here — the caller passes the alive labels (or tabIds) extracted behind
	 *  the adapter/ownership layer. */
	aliveWindowIds: ReadonlySet<string>;
	/** 投影 tabs（key=sessionId ?? label，2026-11-16 标签碰撞修复后行键为 sessionId）。 */
	tabs: Map<string, ProjTabLite>;
	debts: { tab?: string }[];
	edges: StewardEdge[];
}

/** 投影行键 2026-11-16 起为 sessionId ?? label：优先 sessionId 精确匹配，退回按行内 label 找。 */
function rollupRowFor(tabs: Map<string, ProjTabLite>, r: { label: string; sessionId?: string }): ProjTabLite | undefined {
	if (r.sessionId) {
		const t = tabs.get(r.sessionId);
		if (t) return t;
	}
	for (const t of tabs.values()) if (t.tab === r.label) return t;
	return undefined;
}

/** 幽灵检测（§13.1）：registry 活记录有 sessionId、投影无此单 → 幽灵。 */
export function ghostLabels(
	records: { label: string; sessionId?: string }[],
	tabs: Map<string, ProjTabLite>,
): string[] {
	return records
		.filter((r) => r.sessionId && !rollupRowFor(tabs, r))
		.map((r) => r.label);
}

/**
 * 项目 rollup（大管家镜头行）：每项目一行，相位三态 + ●/■ + 计数。
 * 排序：活跃优先、再按项目名（确定性）。
 */
export function buildStewardRollup(input: RollupInput): { rows: StewardRollupRow[]; ghosts: string[] } {
	const ghosts = ghostLabels(input.records, input.tabs);
	const byProject = new Map<string, StewardRollupRow>();
	const routeTargets = new Set(input.edges.map((e) => e.project));

	for (const r of input.records) {
		const key = r.project;
		let row = byProject.get(key);
		if (!row) {
			row = { project: key, phase: "失活", mark: routeTargets.has(key) ? "●" : "■", tabs: 0, flag: 0, unread: 0, pending: 0, ghost: false };
			byProject.set(key, row);
		}
		row.tabs++;
		// Liveness by row identity (label) against the caller-supplied alive set
		// (gate 2 scan 3: no physical-key reads here).
		const alive = input.aliveWindowIds.has(r.label);
		if (alive) row.phase = "活跃";
		else if (row.phase === "失活") row.phase = "空闲";
		if (ghosts.includes(r.label)) row.ghost = true;
		const t = rollupRowFor(input.tabs, r);
		if (t) {
			for (const [id, u] of t.unacked) {
				const kind = String((u as { kind?: string }).kind ?? "结论");
				if (kind === "提问") row.flag++;
				else {
					row.pending++;
					if (!t.readDeliveryIds.has(id)) row.unread++;
				}
			}
			const debt = input.debts.filter((d) => d.tab === r.label).length;
			row.pending += debt;
		}
	}
	const rows = [...byProject.values()].sort((a, b) => {
		if (a.phase !== b.phase) {
			const order: Record<StewardPhase, number> = { 活跃: 0, 空闲: 1, 失活: 2 };
			return order[a.phase] - order[b.phase];
		}
		return a.project < b.project ? -1 : 1;
	});
	return { rows, ghosts };
}

/**
 * 大管家镜头渲染（§10.1 样例）：计数行 + 项目行 + 台账块，≤20 行封顶。
 * 封顶顺序：先裁台账块近期条数（归档行吸收），再折叠多余项目行为一行计数。
 */
export function renderStewardLens(
	rollup: { rows: StewardRollupRow[]; ghosts: string[] },
	ledgerBlock: string,
	opts?: { maxLines?: number },
): string {
	const max = opts?.maxLines ?? STEWARD_LENS_MAX_LINES;
	const rows = rollup.rows;
	const totals = rows.reduce(
		(acc, r) => ({
			active: acc.active + (r.phase === "活跃" ? 1 : 0),
			idle: acc.idle + (r.phase === "空闲" ? 1 : 0),
			flag: acc.flag + r.flag,
			unread: acc.unread + r.unread,
			pending: acc.pending + r.pending,
			abnormal: acc.abnormal + (r.ghost ? 1 : 0),
		}),
		{ active: 0, idle: 0, flag: 0, unread: 0, pending: 0, abnormal: 0 },
	);
	const header =
		`[管家看板] 活跃管家 ${totals.active} · 空闲 ${totals.idle} · ` +
		`⚑${totals.flag} · 未读 ${totals.unread} · 待处置 ${totals.pending} · 异常 ${totals.abnormal}`;

	const ledgerLines = ledgerBlock.split("\n");
	const fixed = 1 + ledgerLines.length; // header + 台账块
	let rowBudget = Math.max(0, max - fixed);
	// 台账块自身超预算：先裁近期条数（保头两行与归档行）
	if (fixed > max) {
		const excess = fixed - max;
		const trimmed = ledgerLines.slice(0, 2).concat(ledgerLines.slice(2 + excess));
		ledgerLines.length = 0;
		ledgerLines.push(...trimmed);
		rowBudget = 0;
	}
	const rowLines: string[] = [];
	let collapsed = 0;
	// 折叠说明行也占一行预算：可见行 = 预算 - 1（有溢出时）
	const overflow = rows.length > rowBudget;
	const visibleRows = overflow ? Math.max(0, rowBudget - 1) : rowBudget;
	for (const r of rows) {
		if (rowLines.length >= visibleRows) {
			collapsed++;
			continue;
		}
		const mark = r.ghost ? "⚠" : r.mark;
		const phase = r.phase === "活跃" ? "●活跃" : r.phase === "空闲" ? "○空闲" : "○失活";
		const counts =
			[r.flag > 0 ? `⚑${r.flag}` : null, r.unread > 0 ? `未读${r.unread}` : null, r.pending > 0 ? `待处置${r.pending}` : null]
				.filter(Boolean)
				.join(" · ");
		rowLines.push(`${mark} ${projName(r.project)}  ${phase} · tab ${r.tabs}${counts ? ` · ${counts}` : ""}${r.ghost ? " · ⚠投影缺失" : ""}`);
	}
	if (collapsed > 0) rowLines.push(`…另有 ${collapsed} 项目（tab_board 拉全量）`);

	const lines = [header, ...rowLines, ...ledgerLines];
	return lines.slice(0, max).join("\n");
}
