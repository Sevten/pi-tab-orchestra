/**
 * seat — 席位语义唯一正本（席位模型坍缩·阶段二地层重建，2026-11-25）：判定读侧
 * （resolveSeat）+ 写点（seatSetPatch / pinnedSeatOf / pinSeat）+ 一项目一管家
 * 判定（pmSeatsToDemote / workerSpawnBlockers / callerIsProjectPm）+ 原 seat-op 变更路径（/seat 命令与 tab_seat 工具共用）（/seat 命令与 tab_seat 工具共用）。
 *
 * 用户拍板（2026-11-19，tab_seat 工具单）：agent 侧获得与人侧 /seat 同套语义的
 * 席操作工具；实现上把 /seat handler 的「变更」段抽成本模块共享函数，命令与
 * 工具各包一层 UI（notifyQuiet / textResult），不造第二份实现。
 *
 * 席位模型坍缩·阶段一（2026-11-25）：seat 单字段，clear 退役为 worker 别名
 * （对外文案按 worker 呈现，内部不保留 clear 分支）；一项目一管家硬约束——
 * 升席遇同项目已有他活 PM → 硬拒绝并提示 --force；--force 接管 = 旧 PM 席
 * 同动作降 worker（事件留痕，回执点名）。
 * 护栏（registry 写面在 domain/registry.ts，席位字段补丁经 seatSetPatch）：
 *  1. action 只收 pm | worker（clear 归一为 worker）；
 *  2. 非纳管窗拒改；/detach 排除窗拒改（不在纳管面 = 无席位可改）；
 *  3. 本席不可自改（tmux.currentWindowId 比对——改自家席位是自我拔插）；
 *  4. 目标钉 pm 时同项目已有他活 PM → 提示不硬拒（显式席 last-write-wins）；
 *  5. registry.patch 失败如实报错；
 *  6. 每次改动 emitEvent system(seat-set) 留痕，by 由调用方署名
 *     （人侧 "user:/seat"，agent 侧 "agent:tab_seat"）。
 */
import { emitEvent } from "../core/events.ts";
import { type TabRecord, openRegistry } from "./registry.ts";
import { backfillForSeatWrite, emitBackfillEvent, type OwnIdentityFacts } from "./seat-identity-backfill.ts";
import { seatPmIdempotentCheck } from "./liveness.ts";


export type PinnedSeat = "pm" | "worker";

/**
 * 读点：会话钉死的席位（席位模型坍缩·阶段一：单字段 seat，缺省 worker）。按
 * sessionId 匹配 registry 记录（sessionFile 文件名内含 uuid 段，或 attached
 * 记录的 sessionId）。无行/无字段 → undefined（保守回退调用方既有判据）。
 */
export function pinnedSeatOf(
	records: TabRecord[],
	sessionId: string | undefined,
): PinnedSeat | undefined {
	if (!sessionId) return undefined;
	const rec = records.find(
		(t) => t.sessionId === sessionId || (t.sessionFile?.includes(sessionId) ?? false),
	);
	if (!rec) return undefined;
	return rec.seat;
}

/**
 * 写点：钉死席位 set-if-absent（幂等）。同一会话文件在首次供给时定席，后续
 * 再供给（任务书 / route adopt）不得翻转——已钉 pm 的会话再接任务书仍是 pm，
 * 已钉 worker 的会话再被 adopt 仍是 worker。无钉 → 写入本次供给形态。
 */
export function pinSeat(
	records: TabRecord[],
	sessionFile: string,
	incoming: PinnedSeat,
): PinnedSeat {
	const rec = records.find((t) => t.sessionFile === sessionFile);
	return rec?.seat ?? incoming;
}

/* ------------------------------------------------------------------ */
/* 席位判定（席位模型坍缩·阶段一，2026-11-25）                          */
/* ------------------------------------------------------------------ */

/**
 * 席位判定（统一尺，读侧/判定点共用）：单字段 seat——pm 即管家，其余（worker
 * 或缺省）一律 worker。三层来源（explicit/pinned/heuristic）与启发式推断已
 * 坍缩退役：显式 /seat（或 seat:"pm" 建席供给）是唯一升席写点，读侧只认
 * registry 现势字段。
 */
export function resolveSeat(
	record: Pick<TabRecord, "seat">,
): "pm" | "worker" {
	return record.seat === "pm" ? "pm" : "worker";
}

/**
 * 显式改席写点（/seat 与 tab_seat 共用）：last-write-wins 覆盖，历史由
 * system(subtype=seat-set) 事件留痕（调用方落账）。clear 已退役为 worker
 * 别名（调用方归一后传入），本函数只收 pm | worker。
 * 纯函数：返回补丁字段，调用方负责写 registry 与事件。
 */
export function seatSetPatch(
	incoming: "pm" | "worker",
): Partial<TabRecord> {
	return { seat: incoming };
}

/**
 * 【已退役 2026-11-26】副席标注（SEAT-SINGLE-PM 拍板①）：唯一消费点是身份列
 * （identityTagResolver），worker 席身份列细分收平单（2026-11-25 拍板）把副席/
 * 认领/派遣三态统一 [工人] 后，本函数变成死代码，随单退役（grep 断言零引用）。
 * 保留类型与纯函数体供历史对照；不得新增调用。
 */
export function deputyLabels(tabs: TabRecord[]): Set<string> {
	const byProject = new Map<string, TabRecord[]>();
	for (const t of tabs) {
		if (t.releasedAt) continue;
		const key = t.project.replace(/\/+$/, "") || "/";
		const list = byProject.get(key) ?? [];
		list.push(t);
		byProject.set(key, list);
	}
	const out = new Set<string>();
	for (const list of byProject.values()) {
		const pmIds = new Set(list.filter((t) => t.seat === "pm").map((t) => t.windowId));
		if (pmIds.size === 0) continue;
		for (const t of list) if (!pmIds.has(t.windowId)) out.add(t.label);
	}
	return out;
}

/**
 * 显式建席降席目标（席位模型坍缩·阶段一，纯函数）：同项目（路径归一）且未
 * released、排除指定窗（新建席本身）的活正席（seat=pm）。老席只有一个是
 * 常态；多席返回全降（调用方逐一 patch）。
 */
export function pmSeatsToDemote(
	tabs: TabRecord[],
	project: string,
	excludeWindowId: string | undefined,
): TabRecord[] {
	const key = project.replace(/\/+$/, "") || "/";
	return tabs
		.filter((t) => !t.releasedAt && t.windowId !== excludeWindowId)
		.filter((t) => (t.project.replace(/\/+$/, "") || "/") === key)
		.filter((t) => t.seat === "pm");
}


export type SeatAction = "pm" | "worker";
export const SEAT_ACTIONS: readonly SeatAction[] = ["pm", "worker"];
/** clear 退役别名（阶段一③）：对外仍接受，内部归一为 worker。 */
const SEAT_ACTION_ALIASES: Record<string, SeatAction> = { pm: "pm", worker: "worker", clear: "worker" };

export function isSeatAction(a: string): a is SeatAction {
	return a in SEAT_ACTION_ALIASES;
}

/** action 归一（含 clear→worker 别名）。调用前先经 isSeatAction。 */
export function normalizeSeatAction(a: string): SeatAction {
	return SEAT_ACTION_ALIASES[a] ?? (a as SeatAction);
}

/** /seat 传统：窗口 id 可省略 @ 前缀。 */
export function normalizeSeatWindowId(raw: string): string {
	return raw.startsWith("@") ? raw : `@${raw}`;
}

export type SeatOpLevel = "info" | "warning" | "error";

export interface SeatChangeOutcome {
	ok: boolean;
	level: SeatOpLevel;
	message: string;
}

/** seat-op 的场地依赖（tmux/registry/排除清单），由调用方注入，纯逻辑可测。 */
export interface SeatOpDeps {
	/** 纳管面权威 TabRecord 列表（调用方先对 tmux 活窗做 registry.reconcile）。 */
	listTabs(): TabRecord[];
	/** registry.patch（写席位单字段）。 */
	patch(windowId: string, patch: Partial<TabRecord>): TabRecord | undefined;
	/** 本进程所在 tmux 窗口 id（自改护栏比对用）。 */
	currentWindowId(): Promise<string | undefined>;
	/** 该窗是否在 /detach 排除清单内。 */
	excluded(windowId: string): boolean;
	/** ② 钉座写点身份回填（2026-11-20 拍板）：本进程会话事实（可选——注入方
	 *  无自证能力时省略，行为同旧版）。 */
	ownIdentity?: OwnIdentityFacts;
}

/**
 * 呈现层翻译（2026-11-24 序号化三件套②；追加拍板 @N 口径）：窗 id → 「@N·窗名」
 * 人机形态（N = windowId 本体，所见即所寻址）。取不到窗名时原样返回 @N（如实留缺
 * 不虚构）。内部 id 保留在 details/事件层；呈现层一律经此函数。
 */
export function windowDisplayForm(
	windowId: string,
	rows: { windowId: string; label?: string; tabId?: string }[],
	_indexByWindowId?: Map<string, number>,
): string {
	const row = rows.find((r) => r.windowId === windowId);
	if (!row?.label) return windowId;
	// tab-id 口径（规则 7）：寻址段优先 T 号；行无号（惰性待发）回退 @N（不猜）。
	return typeof row.tabId === "string" && /^T\d+$/.test(row.tabId)
		? `${row.tabId}·${row.label}`
		: `${windowId}·${row.label}`;
}

/**
 * 席操作回执呈现层翻译（三件套②；追加拍板 @N 口径）：把 message 里的裸 @N/%N
 * 形态换成人机「@N·窗名」形态（内部寻址 id 不变，只改呈现）。indexByWindowId
 * 缺失（tmux 不可用/调用方未供）→ 原文返回（如实留缺不猜）。@N 命中即换
 * （N 本体就是 windowId，不再需要 idx 映射；%N pane id 无窗名源，保持原样）。
 */
export function translateWindowIdsInMessage(
	message: string,
	rows: { windowId: string; label?: string; tabId?: string }[],
	_indexByWindowId?: Map<string, number>,
): string {
	let out = message;
	for (const r of rows) {
		if (!r.label) continue;
		// tab-id 口径（规则 7）：翻译目标 = T 号（行无号回退 @N，不猜）。
		const addressing = typeof r.tabId === "string" && /^T\d+$/.test(r.tabId) ? r.tabId : r.windowId;
		const display = `${addressing}·${r.label}`;
		const esc = r.windowId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`(?<![\\w@%])${esc}(?![\\d·])`, "g"), display);
	}
	return out;
}

/**
 * 变更一个 tab 的显式席。windowId 已由调用方（或本函数内部 normalize）规整；
 * by 是留痕署名。返回统一形状的处置结果，UI 层按 level 呈现。
 */
export async function setTabSeat(
	deps: SeatOpDeps,
	windowIdRaw: string,
	actionRaw: SeatAction | "clear",
	by: string,
	opts?: { force?: boolean },
): Promise<SeatChangeOutcome> {
	// 阶段一③：clear 退役为 worker 别名（对外文案按 worker 呈现）。
	const action = normalizeSeatAction(actionRaw as string);
	const windowId = normalizeSeatWindowId(windowIdRaw);
	let tabs = deps.listTabs();
	let record = tabs.find((t) => t.windowId === windowId);
	if (!record) {
		return {
			ok: false,
			level: "error",
			message: `Error: window ${windowId} is not a managed tab — see /seat (no argument) or tab_board for the list.`,
		};
	}
	if (deps.excluded(windowId)) {
		return {
			ok: false,
			level: "error",
			message: `Error: window ${windowId} is excluded from management (/detach) — re-adopt with /attach ${windowId} before setting its seat.`,
		};
	}
	if (!isSeatAction(actionRaw as string)) {
		return {
			ok: false,
			level: "error",
			message: `Error: seat action takes pm | worker (got "${actionRaw}").`,
		};
	}
	// ② 钉座写点身份回填（2026-11-20 拍板）：目标行缺 sessionId 且目标窗 ==
	// 本进程 pane → 按同①自证口径回填；他窗缺身份 → 如实报「无法锚定」不猜；
	// 已有 sessionId → 无动作放行。回填后再走正常护栏（本席判比也才有依据）。
	let selfBackfillNote = "";
	if (deps.ownIdentity) {
		const bf = backfillForSeatWrite(
			{
				registryLoad: () => deps.listTabs(),
				patch: (id, fields) => deps.patch(id, fields),
				emit: (record2, sessionId) => emitBackfillEvent(record2, sessionId, by),
			},
			deps.ownIdentity,
			windowId,
			by,
		);
		// 回填被拒（他窗缺身份）= 无法锚定，如实报错不猜；回填成功则记一句说明
		// 附在最终 message 里（不是错误）。
		if (!bf.backfilled && bf.message) {
			return { ok: false, level: "error", message: `Error: ${bf.message}` };
		}
		if (bf.backfilled) selfBackfillNote = bf.message;
		// 回填成功后重读目标行：后续 seat-set 事件的 sessionId 留痕与“同项目 pm
		// 共存”判定都以补齐身份后的记录为准。
		const refreshed = deps.listTabs().find((t) => t.windowId === windowId);
		if (refreshed) {
			record = refreshed;
			tabs = deps.listTabs();
		}
	}
	// ④ 幂等前置（ownership-facts-reprojection 单，2026-11-29 拍板）：本席已是 PM
	// 且目标就是 pm → 幂等成功，不落 demote 分支（takeover→demote 旧 PM=自己 命中
	// 自改禁令的报错形态已消灭）。放在身份回填之后：回填才拿得到本席现势 seat。
	const idem = seatPmIdempotentCheck(action, resolveSeat(record));
	if (idem) {
		return { ok: true, level: "info", message: `${idem}${selfBackfillNote ? `\n${selfBackfillNote}` : ""}` };
	}
	// 本席自改护栏（③，2026-11-20 用户拍板解禁升格方向）：改自家席位原是自我拔插
	// 全禁；现允许升格方向（worker→pm），降格（pm→worker）仍禁止自改（防自废
	// 监督）。动作照常落 seat-set 事件。
	const selfId = await deps.currentWindowId();
	if (selfId && selfId === windowId) {
		const beforeSeat = resolveSeat(record);
		const upgrade = action === "pm" && beforeSeat === "worker";
		if (!upgrade) {
			return {
				ok: false,
				level: "error",
				message:
					"Error: cannot demote this session's own seat (self-demote is self-defeating supervision; promote direction is allowed since 2026-11-20).",
			};
		}
	}
	// 一项目一管家硬约束（阶段一②）：升席 pm 遇同项目已有他活 PM → 硬拒绝；
	// --force 接管 = 旧 PM 席同动作降 worker（事件留痕，回执点名）。
	const demotedNotes: string[] = [];
	if (action === "pm") {
		const others = pmSeatsToDemote(tabs, record.project, windowId);
		if (others.length > 0) {
			if (!opts?.force) {
				return {
					ok: false,
					level: "error",
					message:
						`Error: project ${record.project} already has a live PM-seat tab: ` +
						others.map((t) => `${t.label} (${t.windowId})`).join(", ") +
						`. One project holds one PM seat — re-run with --force to take over (the old PM seat is demoted to worker in the same action).`,
				};
			}
			for (const old of others) {
				const patched = deps.patch(old.windowId, seatSetPatch("worker"));
				if (!patched) {
					return {
						ok: false,
						level: "error",
						message: `Error: could not demote existing PM seat "${old.label}" (${old.windowId}) — it vanished between listing and patching; retry.`,
					};
				}
				emitEvent({
					type: "system",
					subtype: "seat-set",
					tab: old.label,
					...(old.project ? { project: old.project } : {}),
					...(old.sessionId ? { sessionId: old.sessionId } : {}),
					windowId: old.windowId,
					action: "worker",
					from: { seat: "pm" },
					to: { seat: "worker" },
					by: `${by} --force takeover`,
				});
				demotedNotes.push(`force takeover: old PM seat "${old.label}" (${old.windowId}) demoted to worker.`);
			}
		}
	}
	const notes: string[] = demotedNotes;
	const patch = seatSetPatch(action);
	const next = deps.patch(windowId, patch);
	if (!next) {
		return {
			ok: false,
			level: "error",
			message: `Error: window ${windowId} vanished between listing and patching — try again.`,
		};
	}
	const before = resolveSeat(record);
	const after = resolveSeat(next);
	emitEvent({
		type: "system",
		subtype: "seat-set",
		tab: record.label,
		...(record.project ? { project: record.project } : {}),
		...(record.sessionId ? { sessionId: record.sessionId } : {}),
		windowId,
		action,
		from: { seat: before },
		to: { seat: after },
		by,
	});
	return {
		ok: true,
		level: notes.length > 0 ? "warning" : "info",
		message:
			`seat set to ${action} for ${record.label} (${windowId}): ${before} → ${after}. History: system(seat-set) events, last-write-wins.` +
			(notes.length > 0 ? `\n${notes.join("\n")}` : "") +
			(selfBackfillNote ? `\n${selfBackfillNote}` : ""),
	};
}
/**
 * 工人派遣硬拦截目标（补录五十四，2026-11-18 用户拍板，纯函数）：目标项目
 * （路径归一）存在任何活席（未 released，含启发式正席——口径比 pmSeatsToDemote
 * 更宽：有标记/无标记一概算活席）→ tab_spawn 带任务书的工人派遣改道项目管家
 * （route / tab_message），保证一项目一管家。豁免（调用方判定，本函数不管）：
 * seat:"pm" 建席本身；项目无任何活席（返回空数组即放行）。
 */
export function workerSpawnBlockers(tabs: TabRecord[], project: string): TabRecord[] {
	const key = project.replace(/\/+$/, "") || "/";
	return tabs.filter(
		(t) => !t.releasedAt && (t.project.replace(/\/+$/, "") || "/") === key,
	);
}

/**
 * 调用者本人即该项目活管家席（补录五十四豁免，2026-11-19 用户拍板，纯函数）：
 * 调用会话（按 sessionId / sessionFile 内含 uuid 段匹配，同 pinnedSeatOf 口径）
 * 对应目标项目的未 released 活席，且 seat 判为 pm → 管家本人派工人放行
 * （章程第一条职责；否则 PM 席一旦落地即无法派人，自指死锁）。
 */
export function callerIsProjectPm(
	tabs: TabRecord[],
	project: string,
	callerSessionId: string | undefined,
): boolean {
	if (!callerSessionId) return false;
	const key = project.replace(/\/+$/, "") || "/";
	return tabs.some(
		(t) =>
			!t.releasedAt &&
			(t.project.replace(/\/+$/, "") || "/") === key &&
			(t.sessionId === callerSessionId ||
				(t.sessionFile?.includes(callerSessionId) ?? false)) &&
			t.seat === "pm",
	);
}
