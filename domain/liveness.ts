/**
 * liveness — 存活真相源（ownership-facts-reprojection 单，2026-11-29 用户拍板）。
 *
 * 事故背景（实证）：ledger-rename 任务书按 registry 记录寻的被投进无进程会话
 * （01a2063b）；01a226eb 被两个 pi 进程同时持有（lsof 双 ctl sock）；@0 窗
 * registry 记 01a2063b 但实际进程持 01a226eb → 4 条 downlink 静默堆积 19:26
 * 才被消费；01a2063b 无活进程但看板保留幽灵行。根因：registry 是登记面，
 * 登记会过期失真；「登记项与进程事实对账，进程不存在即行无效」。
 *
 * 用户拍板三条：
 * ① 「registry/看板从 tmux 窗口与 pi 进程事实反投影，不依赖历史登记」——
 *    本模块 = 唯一的「存活真相源」装配器：tmux 窗口枚举 ∩ 进程存活（pane_pid
 *    存在 ∨ ctl socket 在册）。registry 记录在每次读取时与事实对账：进程不在
 *    → released（对账后行无效），不再依赖 releasedAt 历史标记。
 * ② 「加互斥（一个 session 文件只允许一个 pi 进程）+ 检测冲突明确报错而非
 *    静默并行」——sessionLock（文件锁，O_EXCL lockfile + 死进程接管，与
 *    core/events.ts 同一套语义不发明新锁）；第二个进程 claim 同一 session
 *    → 明确报错拒绝（fail-closed）。合法接管路径 = 旧锁持有进程已死
 *    （reanchor-probe 同款机械判据：锁 mtime 距今超空闲阈 或 持有 pid kill(0) 失败）。
 * ③ downlink 寻的事实化——「按 label 找当前存活的 session/进程」：registry
 *    失真时投给事实上的存活者或明确报错，绝不投给无进程会话。
 *
 * 红线：纯函数（零 IO 的判定核）+ 一个接线层装配点（IO 集中在此，测试注入）；
 * registry 状态目录格式零变更（老 tab 进程在跑）；进程存活探针用 kill(pid, 0)
 * 与锁文件 pid 段，不做 /proc 扫描（不猜）。
 */
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { WindowInfo } from "../core/tab-env.ts";
import { tabRef } from "./role.ts";

/** registry 行的存活反投影所需最小投影（TabRecord 兼容）。 */
export interface LivenessRegistryRow {
	windowId: string;
	label: string;
	/** T 号（winid-residue 单 2026-12-04：错误/回执文案身份段取号；缺号只写 label）。 */
	tabId?: string;
	sessionFile?: string;
	sessionId?: string;
	releasedAt?: string;
}

/** 一条「事实存活」的窗：tmux 窗口 + 本模块判定的进程存活证据。 */
export interface LiveFact {
	windowId: string;
	/** tmux window_name（窗名呈现唯一真值，2026-11-29 标签同源化拍板）。 */
	name: string;
	paneId: string;
	/** tmux pane_pid（进程存活探针的句柄；0/缺 = 无法判定）。 */
	panePid?: number;
	/** 证据：pane-pid（进程存在）∨ ctl-socket（控制面 socket 在册）∨ tmux-window
	 *  （窗非 dead 即证——tmux 窗随进程退出销毁；探针不可得时的保守底座）。 */
	evidence: "pane-pid" | "ctl-socket" | "pane-pid+ctl-socket" | "tmux-window";
}

/** 存活反投影结果（装配器产物）。 */
export interface LivenessView {
	/** tmux 是否可用；false → 保守（不做无主判定，registry 不清账）。 */
	available: boolean;
	/** 事实存活窗集合（窗名↔窗口映射的真相源）。 */
	liveFacts: LiveFact[];
	/** windowId → tmux 现行窗名（标签同源化取数源）。 */
	windowNameByWindowId: Map<string, string>;
	/** windowId → LiveFact（寻的/反查用）。 */
	factByWindowId: Map<string, LiveFact>;
	/** registry 行对账结论（按行给出；行不在 liveFacts = 行无效）。 */
	rows: Array<LivenessRegistryRow & { live: boolean; reason?: string }>;
	/** 被对账反投影为无效的 registry 行（released by facts）。 */
	invalidatedLabels: string[];
}

/** 装配依赖（IO 由调用方注入，纯逻辑可测）。 */
export interface LivenessDeps {
	/** tmux list-windows 全量（含 dead；本模块过滤 dead）。 */
	windows: WindowInfo[];
	/** 读 pane_pid（tmux display-message -p -t pane '#{pane_pid}'）；失败 → undefined。 */
	panePidOf?(paneId: string): number | undefined;
	/** 某 sessionId 的 ctl socket 是否在册（sessiond/ctl 目录扫描由调用方注入）。 */
	ctlSocketAlive?(sessionId: string | undefined, sessionFile: string | undefined): boolean;
	/** registry 现行行集。 */
	registryRows: LivenessRegistryRow[];
}

/** 单窗进程存活判定（证据序：pid 死探针 > ctl socket > tmux 在窗即证）：
 *  tmux 窗非 dead = pane 进程在跑（tmux 窗随进程退出销毁，remain-on-exit 才留壳）——
 *  这是机械事实的底座；pid/sock 探针是加固交叉验证（探测不可得时保守按存活，
 *  不据“探不到”反投影清账——探针不可得 ≠ 进程不存在）。 */
export function windowProcessAlive(
	win: { paneId?: string; panePid?: number; dead?: boolean },
	opts: { ctlSocketAlive?(sessionId: string | undefined, sessionFile: string | undefined): boolean; sessionId?: string; sessionFile?: string },
): { alive: boolean; evidence: LiveFact["evidence"] | undefined } {
	if (win.dead) return { alive: false, evidence: undefined };
	const sockOk = Boolean(opts.ctlSocketAlive?.(opts.sessionId, opts.sessionFile));
	let pidOk: boolean | undefined; // undefined = 探针不可得（不猜）
	if (typeof win.panePid === "number" && win.panePid > 0) {
		try {
			process.kill(win.panePid, 0);
			pidOk = true;
		} catch {
			pidOk = false;
		}
	}
	if (pidOk === true && sockOk) return { alive: true, evidence: "pane-pid+ctl-socket" };
	if (pidOk === true) return { alive: true, evidence: "pane-pid" };
	if (sockOk) return { alive: true, evidence: "ctl-socket" };
	// pid 已死且无 socket：remain-on-exit 残壳 → 无效（唯一反投影清账路径）
	if (pidOk === false) return { alive: false, evidence: undefined };
	// 探针不可得（假 tmux/非探环境）：窗非 dead 即证（保守，行为同旧版）
	return { alive: true, evidence: "tmux-window" };
}

/**
 * 存活反投影装配器（唯一装配点）：tmux 窗口枚举 ∩ 进程存活 → 事实存活集；
 * registry 行逐行对账（行窗口不在事实存活集 = 无效）。纯逻辑零直接 IO——
 * pane_pid / ctl socket 探测由 deps 注入。
 */
export function buildLivenessView(deps: LivenessDeps): LivenessView {
	const rowsByWindow = new Map(deps.registryRows.map((r) => [r.windowId, r]));
	const liveFacts: LiveFact[] = [];
	const windowNameByWindowId = new Map<string, string>();
	const factByWindowId = new Map<string, LiveFact>();
	for (const w of deps.windows) {
		const row = rowsByWindow.get(w.windowId);
		const pid = deps.panePidOf?.(w.paneId);
		const probe = windowProcessAlive(
			{ panePid: pid, dead: w.dead },
			{
				...(deps.ctlSocketAlive ? { ctlSocketAlive: deps.ctlSocketAlive } : {}),
				sessionId: row?.sessionId,
				sessionFile: row?.sessionFile,
			},
		);
		const fact: LiveFact = {
			windowId: w.windowId,
			name: w.name,
			paneId: w.paneId,
			...(pid ? { panePid: pid } : {}),
			...(probe.evidence ? { evidence: probe.evidence } : { evidence: "pane-pid" }),
		};
		if (probe.alive) {
			liveFacts.push(fact);
			windowNameByWindowId.set(w.windowId, w.name);
			factByWindowId.set(w.windowId, fact);
		}
	}
	const liveIds = new Set(liveFacts.map((f) => f.windowId));
	const rows = deps.registryRows.map((r) => {
		if (r.releasedAt) return { ...r, live: false, reason: "released (登记释放标记)" };
		if (!deps.windows.length) return { ...r, live: true, reason: "tmux 清单为空：保守存活（不据空清单反投影清账）" };
		const inFacts = liveIds.has(r.windowId);
		// 窗不在清单：不在事实存活集 → 无效。窗在清单但 dead（remain-on-exit 残壳）
		// 且探针证实 pid 已死 → windowProcessAlive 已判非存活，同样不在事实存活集。
		return inFacts
			? { ...r, live: true }
			: { ...r, live: false, reason: "窗口不在事实存活集（进程不存在：tmux 窗口 ∩ 进程存活反投影）" };
	});
	const invalidatedLabels = rows.filter((r) => !r.live).map((r) => r.label);
	const available = deps.windows.length > 0 || deps.registryRows.length === 0;
	return { available, liveFacts, windowNameByWindowId, factByWindowId, rows, invalidatedLabels };
}

/** Double-claim refusal copy: the refusal identity is the holder pid; the
 *  window stays display-only on the board (P3). Takeover is claim logic: the
 *  lock is stealable as soon as the holder's pid is dead (start-ticks-verified). */
export function sessionConflictMessage(sessionId: string, holder?: { pid?: number }): string {
	return (
		`Error: session ${sessionId} is already held by another live pi process` +
		(holder?.pid ? ` (pid ${holder.pid})` : "") +
		`. Single-writer rule: refusing to double-claim a session file (two writers on one append-only jsonl corrupts the tree). ` +
		`Takeover is claim logic: the lock is stealable as soon as the holder's pid is dead (start-ticks-verified).`
	);
}

/* ------------------------------------------------------------------ */
/* 追加② 目标身份 fail-closed 核验（2026-11-29 拍板；窗 id 退役单改口径） */
/* ------------------------------------------------------------------ */

/**
 * 窗内现行 pi 会话探针（机械真值，零合作）：pane_pid → pi 进程 → 其 ctl socket
 * 文件名 = 现行 sessionId。探不到（pi 进程不在 / socket 不在）→ undefined
 * （不猜——核验退化为「未纳管」而非「不一致」）。
 */
export function liveSessionIdOfWindow(
	windowId: string,
	io: {
		panePid(windowId: string): number | undefined;
		ctlSocketSessionOf(pid: number): string | undefined;
	},
): string | undefined {
	const pid = io.panePid(windowId);
	if (!pid) return undefined;
	return io.ctlSocketSessionOf(pid);
}

/** 短 session id（呈现层）：uuid 首 8 位。 */
export function shortSessionId(sessionId: string | undefined): string {
	return sessionId ? sessionId.slice(0, 8) : "";
}

/** 目标身份核验结论（纯判定核）。 */
export type WindowIdIdentityCheck =
	| { ok: true; liveSessionId: string; shortId: string }
	| { ok: false; error: string };

/**
 * 目标寻的身份核验（追加②(a)，fail-closed）：登记记录的 sessionId vs 窗内现行
 * session（pane_pid → ctl socket 机械探针）。不一致 → 拒绝并报错（文案含现行
 * session 短 id 与状态）；探不到现行 session → 「未纳管」拒绝。**回执必须附带
 * 解析出的真身份**（label/项目/角色/session 短 id）——每次动作都被迫核对。
 * 面向 LLM/用户的寻址已全面走 T 号/label（窗 id 退役单 2026-12-01）；本核验守的
 * 是「行绑定的窗里现跑的进程是不是登记的那个会话」这一机械事实，与寻址形态无关。
 */
export function checkWindowIdIdentity(
	windowId: string,
	row: { label: string; project?: string; role?: "pm" | "worker"; sessionId?: string; sessionFile?: string } | undefined,
	liveSessionId: string | undefined,
): WindowIdIdentityCheck {
	const short = (s: string | undefined): string => (s ? s.slice(0, 8) : "?");
	if (!row) {
		return {
			ok: false,
			error:
				`Error: target has no registry row — 未纳管（no managed identity）. ` +
				`Addressing by window id is retired and not stable across /resume / /new; use tab id or label (re-check tab_board).`,
		};
	}
	if (!liveSessionId) {
		return {
			ok: false,
			error:
				`Error: tab ${tabRef(row)} has no live pi session detectable (process gone or not a pi-tab-orchestra tab) — 已更换/未纳管. ` +
				`Refusing to act on a stale binding; use tab_board for current identities.`,
		};
	}
	const rowSid = row.sessionId ?? (row.sessionFile ? sessionIdShortFromSessionFile(row.sessionFile) : undefined);
	if (rowSid && rowSid !== liveSessionId) {
		return {
			ok: false,
			error:
				`Error: target identity drift — registry row holds session ${short(rowSid)} but the live process on this window runs session ${short(liveSessionId)}（已更换：/resume / /new 会换掉会话，旧窗 id 记忆不可信）. ` +
				`Live identity: label=${row.label} project=${row.project ?? "?"} role=${row.role ?? "worker"} session=${short(liveSessionId)}. ` +
				`Refusing to act; address by tab id or label and re-check tab_board.`,
		};
	}
	if (!rowSid) {
		// 行无身份（裸行）：不猜行身份，但现行探针在手——按现行放行（回执带真身份）。
		return { ok: true, liveSessionId, shortId: short(liveSessionId) };
	}
	return { ok: true, liveSessionId, shortId: short(liveSessionId) };
}

/** sessionFile 文件名剥时间戳段（sessionIdFromSessionFile 的本地复刻，避免环依赖）。 */
function sessionIdShortFromSessionFile(sessionFile: string): string | undefined {
	const base = sessionFile.replace(/\.jsonl$/, "").split("/").pop() ?? "";
	const m = base.match(/^\d{4}-\d{2}-\d{2}T[\d-]+Z_(.+)$/);
	return m ? m[1] : base || undefined;
}

/** 回执真身份行（追加②(a) 后半）：动作回执必须附带，让调用方核对。 */
export function identityReceiptLine(
	windowId: string,
	row: { label: string; project?: string; role?: "pm" | "worker" } | undefined,
	liveSessionId: string | undefined,
): string {
	const short = liveSessionId ? liveSessionId.slice(0, 8) : "?";
	// winid-residue 单（2026-12-04）：身份行 = T 号口径（行无号只写 label，窗 id 不示人）。
	if (!row) return `身份 未纳管·${short}`;
	return `身份 ${tabRef(row)}（${row.project ? row.project.split("/").pop() : "?"}·${row.role === "pm" ? "pm" : "w"}·${short}）`;
}

/* ------------------------------------------------------------------ */
/* ③ downlink 寻的事实化（纯判定核）                                   */
/* ------------------------------------------------------------------ */

/**
 * 按 label 找当前存活的 session/进程（寻的核，纯函数）：候选 = registry 行
 * （label 前缀命中）∪ 事实存活集（窗名/label 命中）；命中多行 → 报错列候选；
 * 零命中 → 明确报错；命中行窗口不在事实存活集 → 明确报错（绝不投给无进程会话）。
 * 返回 { ok: true, target } 或 { ok: false, error }——调用方不猜不兜底。
 */
export type LiveTargetResolution =
	| { ok: true; target: LivenessRegistryRow & { live: true; windowId: string } }
	| { ok: false; error: string };

export function resolveLiveTargetByLabel(
	label: string,
	rows: LivenessRegistryRow[],
	view: LivenessView,
): { ok: true; target: LivenessRegistryRow & { live: true; windowId: string } } | { ok: false; error: string } {
	const raw = label.trim();
	if (!raw) return { ok: false, error: "Error: empty label — nothing to resolve." };
	const hit = (t: LivenessRegistryRow): boolean => t.label === raw || t.label.startsWith(raw) || raw.startsWith(t.label);
	const candidates = view.rows.filter((r) => hit(r));
	if (candidates.length === 0) {
		return {
			ok: false,
			error:
				`Error: no registry row matches label "${raw}". Run tab_board for current identities; ` +
				`refusing to guess a delivery target.`,
		};
	}
	const live = candidates.filter((c) => c.live);
	if (live.length === 0) {
		return {
			ok: false,
			error:
				`Error: label "${raw}" matches ${candidates.length} registry row(s) but none is backed by a live process ` +
				`(tmux window ∩ process alive re-projection). Refusing to deliver into a process-less session ` +
				`(silent-accumulation class D eliminated): ${candidates.map((c) => `${tabRef(c)}, ${c.reason ?? "dead"}`).join("; ")}.`,
		};
	}
	if (live.length > 1) {
		return {
			ok: false,
			error:
				`Error: label "${raw}" matches ${live.length} live rows — ambiguous: ` +
				live.map((c) => tabRef(c)).join(", ") +
				`. Use the exact label or windowId.`,
		};
	}
	const target = live[0]!;
	return { ok: true, target: { ...target, live: true } };
}

/* ------------------------------------------------------------------ */
/* ④ /role pm 幂等判定核（纯函数，role.ts 接线消费）                    */
/* ------------------------------------------------------------------ */

/**
 * 幂等前置判定（2026-11-29 拍板④）：本会话已是 PM 且目标就是 pm → 幂等成功。
 * 返回 null = 非幂等场景（走正常写点）；返回字符串 = 幂等成功回执文案。
 * takeover 路径只在目标是**他人** PM时走 demote-他人——本会话自己命中的
 * demote 集必须整体豁免（old PM = 自己 = 禁令自撞）。
 */
export function rolePmIdempotentCheck(
	action: "pm" | "worker",
	currentRole: "pm" | "worker" | undefined,
): string | null {
	if (action !== "pm") return null;
	if (currentRole === "pm") {
		return "已是 PM（role pm idempotent no-op）— one project holds one PM role; nothing changed.";
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* ① 看板活窗区反投影（数据层）                                        */
/* ------------------------------------------------------------------ */

/**
 * 活窗行集合 == 存活窗口集合（断言核，纯函数）：给定装配后的行集与事实存活窗
 * 集合，返回两侧差集——活窗区行断言的消费点（渲染层在数据层调用，不是渲染过滤：
 * 行集本身由 collectRecords 经 liveness 反投影产出，本函数只做不变量断言留痕）。
 * windowLabels 空缺（tmux 不可用）→ 不断言（保守）。
 */
export function assertLiveZoneConsistency(
	liveZoneRows: Array<{ label: string; windowId?: string }>,
	liveFacts: LiveFact[],
): { mismatch: boolean; extraRows: string[]; missingWindows: string[] } {
	const factNames = new Set(liveFacts.map((f) => f.windowId));
	const extraRows: string[] = [];
	const missingWindows: string[] = [];
	const rowWindows = new Set<string>();
	for (const r of liveZoneRows) {
		if (r.windowId) rowWindows.add(r.windowId);
	}
	for (const r of liveZoneRows) {
		if (!r.windowId || !factNames.has(r.windowId)) extraRows.push(r.label);
	}
	for (const f of liveFacts) {
		if (!rowWindows.has(f.windowId)) missingWindows.push(f.windowId);
	}
	return { mismatch: extraRows.length > 0 || missingWindows.length > 0, extraRows, missingWindows };
}
