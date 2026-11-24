/**
 * seat-op — 席位声明/修复的核心变更路径（/seat 命令与 tab_seat 工具共用）。
 *
 * 用户拍板（2026-11-19，tab_seat 工具单）：agent 侧获得与人侧 /seat 同套语义的
 * 席操作工具；实现上把 /seat handler 的「变更」段抽成本模块共享函数，命令与
 * 工具各包一层 UI（notifyQuiet / textResult），不造第二份实现。
 *
 * 席位模型坍缩·阶段一（2026-11-25）：seat 单字段，clear 退役为 worker 别名
 * （对外文案按 worker 呈现，内部不保留 clear 分支）；一项目一管家硬约束——
 * 升席遇同项目已有他活 PM → 硬拒绝并提示 --force；--force 接管 = 旧 PM 席
 * 同动作降 worker（事件留痕，回执点名）。
 * 护栏（见 domain/ownership.ts）：
 *  1. action 只收 pm | worker（clear 归一为 worker）；
 *  2. 非纳管窗拒改；/detach 排除窗拒改（不在纳管面 = 无席位可改）；
 *  3. 本席不可自改（tmux.currentWindowId 比对——改自家席位是自我拔插）；
 *  4. 目标钉 pm 时同项目已有他活 PM → 提示不硬拒（显式席 last-write-wins）；
 *  5. registry.patch 失败如实报错；
 *  6. 每次改动 emitEvent system(seat-set) 留痕，by 由调用方署名
 *     （人侧 "user:/seat"，agent 侧 "agent:tab_seat"）。
 */
import { emitEvent } from "../core/events.ts";
import { seatSetPatch, resolveSeat, pmSeatsToDemote, type TabRecord } from "./ownership.ts";
import { backfillForSeatWrite, emitBackfillEvent, type OwnIdentityFacts } from "./seat-identity-backfill.ts";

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
	rows: { windowId: string; label?: string }[],
	_indexByWindowId?: Map<string, number>,
): string {
	const name = rows.find((r) => r.windowId === windowId)?.label;
	return name ? `${windowId}·${name}` : windowId;
}

/**
 * 席操作回执呈现层翻译（三件套②；追加拍板 @N 口径）：把 message 里的裸 @N/%N
 * 形态换成人机「@N·窗名」形态（内部寻址 id 不变，只改呈现）。indexByWindowId
 * 缺失（tmux 不可用/调用方未供）→ 原文返回（如实留缺不猜）。@N 命中即换
 * （N 本体就是 windowId，不再需要 idx 映射；%N pane id 无窗名源，保持原样）。
 */
export function translateWindowIdsInMessage(
	message: string,
	rows: { windowId: string; label?: string }[],
	_indexByWindowId?: Map<string, number>,
): string {
	let out = message;
	for (const r of rows) {
		if (!r.label) continue;
		const display = `${r.windowId}·${r.label}`;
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
