/**
 * role-identity-backfill — 裸行身份回填（2026-11-20 拍板四项之一）。
 *
 * 背景：2026-11-20 registry 清账事故（reconcile([]) 误清，40f7891 已修）留下批
 * 裸行：`type: "auto-adopted"` 无 sessionId 无 role（含 PM——route 供给建管家
 * 但身份被抹）。后果：role 门禁按 sessionId 匹配失败 → 看板定时注入 + input
 * 搭便车 + origin 预算提醒三张监督面同失（role-gate:legacy-no-role）。
 *
 * 回填口径（纯机械自证，非猜测）：
 *   - 仅限「目标窗 == 本进程所在窗（$TMUX_PANE 解析）」的场景——本进程对自身
 *     env/会话事实（PI 会话 id + sessionFile 路径）有第一手知识；
 *   - 缺 sessionId 的行：直接回填；已有 sessionId 但 ≠ 本进程的行：走再锚定
 *     判据（见下方 re-anchor 注释块），机械自证同一窗才更新；
 *   - sessionFile 也不回写已有值（同不变量）；sessionId 与 sessionFile 一并补齐；
 *   - 幂等：行已带身份 = 无动作；行不存在 = 无动作（如实报告）；
 *   - 每次实际回写落 system(subtype=role-identity-backfill) 事件留痕。
 *
 * 纯函数 + 一个写入口（backfillOwnIdentity），registry/事件由调用方注入，可单测。
 */

import { emitEvent } from "../core/events.ts";
import { sanitizeLabel } from "../core/ui-util.ts";
import { physicalKeyOf, rowByPhysicalKey, type TabRecord } from "./registry.ts";
import {resolveRole} from "./role.ts";

/**
 * 同窗会话轮换再锚定（2026-11-20 缺陷②拍板）：本窗行 sessionId 过期（大管家窗
 * reload 后新会话接管）时，机械自证同一窗后更新行身份。判据三重：
 *   ① 目标窗 == 本 pane（既有）；
 *   ② 行 sessionFile 与本进程 sessionFile 的编码项目目录段一致
 *      （session 目录名形如 `--<encoded-cwd>--/…jsonl`，中段同段即同项目家）；
 *   ③ 旧 sessionFile 已终结（文件不存在，或 mtime 早于本进程 sessionFile 创建）。
 * 三者齐备才动；任一不满足 → 拒触（不猜、无目录段可比对不猜、clear 不碰）。
 *
 * 「绝不触碰」收窄口径：**不同窗绝不触碰，同窗换会话 = 合法再锚定**
 * （2026-11-20 用户实证拍板：大管家 reload 后旧 sessionId 锁行导致
 * deriveCallerProject 落空、route/history 校验拒）。ownership 不变量
 * 「一个会话文件同时只能被一个 pi 进程打开」不受影响——旧会话已终结才写。
 */

export interface OwnIdentityFacts {
	/** 本进程 PI 会话 id（ctx.sessionManager.getSessionId() / PI_SESSION_ID 口径）。 */
	sessionId: string | undefined;
	/** 本进程会话文件绝对路径（ctx.sessionManager.getSessionFile()）。 */
	sessionFile: string | undefined;
	/** This process's own tmux window ($TMUX_PANE resolved); physical key. */
	tmuxWindowId: string | undefined;
	/**
	 * 本进程上一会话 id（/new 同进程轮换，2026-11-23 三修②）：s.mySessionId
	 * 旧值在身 ∧ 行 sessionId === 旧值 → 同窗同进程轮换铁证，直接重锚（不经
	 * fs 探针——/new 后老文件 mtime 是几秒前，15min 静默判据结构性不满足；
	 * mtime<birthtime 又被 /new 后写动作打穿）。只在【进程内】可信：旧 id 是
	 * 本进程自己记住的，不是猜的。
	 */
	prevSessionId?: string;
}

export interface BackfillDeps {
	registryLoad(): TabRecord[];
	/** registry.patch (locked targeted patch); identity backfill writes go here. */
	patch(tmuxWindowId: string, fields: Partial<TabRecord>): TabRecord | undefined;
	emit(record: TabRecord, sessionId: string): void;
	/**
	 * 再锚定判据③：旧 sessionFile 是否已终结（不存在于磁盘；或 mtime 早于
	 * 本进程 sessionFile 创建时间；或 mtime 距今超过空闲阈值——默认 15 分钟，
	 * env PI_PPS_REANCHOR_IDLE_MIN 可调。mtime 会被交付/读端 touch，不证明
	 * 活跃，「长时间不再增长」才是可机械判定的终结信号）。由调用方注入 fs
	 * 实现，纯函数可单测；未提供 = 无机械证据 → 拒触。
	 */
	oldSessionTerminated?(oldSessionFile: string, ownSessionFile: string): boolean;
}

export interface BackfillOutcome {
	/** 是否发生了实际回写。 */
	backfilled: boolean;
	/** 机械判据明细（诊断/单测断言用）。 */
	reason:
		| "no-window-id"
		| "no-session-id"
		| "no-row"
		| "already-identified"
		| "row-vanished"
		| "backfilled"
		// 再锚定专属（缺陷②）：
		| "reanchored"
		| "reanchor-same-id"
		| "reanchor-no-sessionfile"
		| "reanchor-dir-segment-mismatch"
		| "reanchor-dir-segment-unavailable"
		| "reanchor-old-still-active"
		| "reanchor-no-probe";
}

/**
 * 提取 pi 会话文件的编码项目目录段：sessionFile 形如
 * `<state>/sessions/--<encoded-cwd>--/<ts>_<uuid>.jsonl`，取父目录名去掉首尾
 * `--` 即编码段。任一侧取不到 → undefined（不可比对，不猜）。
 */
export function sessionDirSegment(sessionFile: string | undefined): string | undefined {
	if (!sessionFile) return undefined;
	const dir = sessionFile.replace(/[\\/]+$/, "").split(/[\\/]/).slice(0, -1).pop();
	if (!dir || !dir.startsWith("--") || !dir.endsWith("--")) return undefined;
	return dir.slice(2, -2);
}

/**
 * 本会话自证回填：本窗行存在且缺 sessionId 时，用自身会话事实回写
 * sessionId/sessionFile；行 sessionId 与本进程不同（同窗会话轮换）且三重机械
 * 自证齐备时，合法再锚定（更新 sessionId/sessionFile，事件留痕 action=re-anchor）。
 */
export function backfillOwnIdentity(deps: BackfillDeps, facts: OwnIdentityFacts): BackfillOutcome {
	if (!facts.tmuxWindowId) return { backfilled: false, reason: "no-window-id" };
	if (!facts.sessionId) return { backfilled: false, reason: "no-session-id" };
	const rows = deps.registryLoad();
	// Row lookup by this process's physical window key via the Layer-1
	// controlled join exit (gate 2 scan 3).
	const record = rowByPhysicalKey(rows, facts.tmuxWindowId) as TabRecord | undefined;
	if (!record) return { backfilled: false, reason: "no-row" };
	const rowSid = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
	if (rowSid && rowSid !== facts.sessionId) {
		// 已有 sessionId 但与本进程不同 → 再锚定判据（缺陷②）。同 id 幂等。
		// 2026-11-23 三修②：进程内同窗轮换（prevSessionId 在身且命中行旧值）
		// 直通——fs 探针三条件在 /new 场景结构性不可达（旧 mtime 几秒前既晚于
		// 新文件 birthtime、又远小于 15min 静默），铁证 = 旧 id 是本进程自己记住的。
		const sameRotation = Boolean(facts.prevSessionId && rowSid === facts.prevSessionId);
		if (!facts.sessionFile) return { backfilled: false, reason: "reanchor-no-sessionfile" };
		if (!sameRotation) {
			const ownSeg = sessionDirSegment(facts.sessionFile);
			const rowSeg = sessionDirSegment(record.sessionFile);
			if (!ownSeg || !rowSeg) return { backfilled: false, reason: "reanchor-dir-segment-unavailable" };
			if (ownSeg !== rowSeg) return { backfilled: false, reason: "reanchor-dir-segment-mismatch" };
			if (!deps.oldSessionTerminated) return { backfilled: false, reason: "reanchor-no-probe" };
			if (!record.sessionFile || !deps.oldSessionTerminated(record.sessionFile, facts.sessionFile)) {
				return { backfilled: false, reason: "reanchor-old-still-active" };
			}
		}
		// tab-id 单（规格规则 4）：换会话 → 旧 T 号作废（旧号从 registry 行上消失，
		// 寻的自然报「已终止」，绝不回退同号窗口）；新会话登记时发新号（patch 写
		// 路径带锁，无号行惰性补发）。tabId 显式清位 → patch 惰性发号给新号。
		const next = deps.patch(facts.tmuxWindowId, {
			sessionId: facts.sessionId,
			sessionFile: facts.sessionFile,
			...(record.tabId ? { tabId: undefined } : {}),
		});
		if (!next) return { backfilled: false, reason: "row-vanished" };
		emitReanchorEvent(next, facts.sessionId);
		return { backfilled: true, reason: "reanchored" };
	}
	if (rowSid) {
		// 同 id：幂等无动作。
		return { backfilled: false, reason: "already-identified" };
	}
	const next = deps.patch(facts.tmuxWindowId, {
		sessionId: facts.sessionId,
		...(facts.sessionFile ? { sessionFile: facts.sessionFile } : {}),
	});
	if (!next) return { backfilled: false, reason: "row-vanished" };
	deps.emit(next, facts.sessionId);
	return { backfilled: true, reason: "backfilled" };
}

/** 事件留痕（system/subtype=role-identity-backfill）。emit 失败由调用方兜底不阻断。 */
export function emitBackfillEvent(
	record: TabRecord,
	sessionId: string,
	by: string,
	stateRoot?: string,
): void {
	emitEvent(
		{
			type: "system",
			subtype: "role-identity-backfill",
			tab: record.label,
			...(record.project ? { project: record.project } : {}),
			sessionId,
			// event-record physical key via the Layer-1 controlled exit (gate 2 scan 3)
			windowId: physicalKeyOf(record),
			by,
		},
		...(stateRoot ? [{ stateRoot }] : []),
	);
}

/**
 * 再锚定事件留痕：system(subtype=role-identity-backfill, action=re-anchor)。
 * 记录旧 sessionId → 新 sessionId 换防轨迹，供回溯审计（缺陷②拍板：留痕必达）。
 */
export function emitReanchorEvent(
	record: TabRecord,
	sessionId: string,
	stateRoot?: string,
): void {
	emitEvent(
		{
		type: "system",
		subtype: "role-identity-backfill",
		action: "re-anchor",
		tab: record.label,
		...(record.project ? { project: record.project } : {}),
		...(record.sessionId ? { oldSessionId: record.sessionId } : {}),
		sessionId,
		// event-record physical key via the Layer-1 controlled exit (gate 2 scan 3)
		windowId: physicalKeyOf(record),
		by: "re-anchor",
		},
		...(stateRoot ? [{ stateRoot }] : []),
	);
}

/* ------------------------------------------------------------------ */
/* ② 钉定角色写点身份回填（同口径，目标窗 == 本进程 pane 场景）              */
/* ------------------------------------------------------------------ */

export interface RoleWriteBackfillOutcome {
	/** 是否已回填（回填成功后调用方可继续原 role 写点）。 */
	backfilled: boolean;
	/** 用户可读说明（未回填时给出如实原因）。 */
	message: string;
}

/**
 * 钉定角色写点（roleSetPatch 调用方）前置回填：目标行缺 sessionId 且目标窗 ==
 * 本进程 pane → 按同①的自证口径回填；他窗缺身份 → 如实报「行缺身份，无法
 * 锚定」不猜；已有 sessionId → 无动作放行。
 */
export function backfillForRoleWrite(
	deps: BackfillDeps,
	facts: OwnIdentityFacts,
	targetWindowId: string,
	by: string,
): RoleWriteBackfillOutcome {
	if (!facts.tmuxWindowId || facts.tmuxWindowId !== targetWindowId) {
		// 他窗：本进程对目标窗的会话事实无第一手知识，不猜。
		const rows = deps.registryLoad();
		const rec = rowByPhysicalKey(rows, targetWindowId) as TabRecord | undefined;
		const bare = rec && !(typeof rec.sessionId === "string" && rec.sessionId.trim() !== "");
		if (bare) {
			return {
				backfilled: false,
				message: `行 ${targetWindowId} 缺会话身份（裸行），且非本进程所在窗——无法锚定，不猜测。可切到该窗后在窗内执行 /role，或等其 session_start 自证回填。`,
			};
		}
		return { backfilled: false, message: "" };
	}
	const res = backfillOwnIdentity(deps, facts);
	if (res.reason === "backfilled") {
		return { backfilled: true, message: `已按本进程会话事实回填 ${targetWindowId} 的 sessionId/sessionFile（role-identity-backfill 留痕）。` };
	}
	return { backfilled: false, message: "" };
}

/* ------------------------------------------------------------------ */
/* ① 认领建行（identity-backfill ①，2026-11-24）：无行窗自建行           */
/* ------------------------------------------------------------------ */

/**
 * 本会话自建行（backfillOwnIdentity 的 no-row 兑底）：session_start 时本窗在
 * registry 零落行（用户手动开的 pi 从来没有建行入口，auto-adopted 行全部来自
 * spawn/adopt 路径）→ 用自身第一手事实（TMUX_PANE、会话 id/file、cwd、tmux 现
 * 窗名）落行。manual 形态也落 worker：无身份 ≠ PM（c53ca4a 拍板），手动窗默认
 * 零约束工人，用户要 PM 再 /role pm 显式升格。与既有 auto-adopt 语义不冲突：
 * type=auto-adopted 表「补录四十七默认全纳管」的来源；manual=true 表用户手开
 * （board 消费逻辑两者同权进活窗区，仅来源列区分）。
 * 纯函数：构造返回，registry.upsert 与事件由调用方执行（可单测）。
 */
/**
 * 现名剥前缀（窗名递归拼接防线，2026-11-25 PM 实机诊断随单）：用 tmux 现名当 label
 * 的落行点（selfClaimRow / attach / auto-adopt 回落）若现名已是（或漂移成）四段
 * 规范名 `T37·proj·role·label`（或旧窗 id 前缀形态），整名落 label 会让下一轮
 * recalcWindowName 把「旧名的 label 段」再拼一次 —— 前缀逐轮自我嵌套（24 字符
 * 截断封顶）。落行前机械剥掉寻址段「proj·」
 * 「role·」三段前缀（存在才剥，剥后为空回退原名），label 段只留真实任务名。
 */
export function stripWindowNamePrefixes(raw: string): string {
	let out = raw.trim();
	// 寻址段前缀（tab-id 单 2026-11-30 起 T37·；旧窗 id 前缀形态一并剥——存量收编）
	out = out.replace(/^@[\d]+·/, "").replace(/^T\d+·/, "");
	// proj·role· 双段前缀（proj 段 [A-Za-z0-9._-]+，role 段 pm|w，各跟一个 ·）
	out = out.replace(/^[A-Za-z0-9._-]+·(?:pm|w)·/, "");
	return out.trim() || raw.trim();
}

export function buildSelfClaimRow(facts: {
	/** physical tmux key (internal) */
	tmuxWindowId: string;
	windowName?: string;
	sessionId: string;
	sessionFile?: string;
	cwd: string;
	now?: string;
}): TabRecord {
	const now = facts.now ?? new Date().toISOString();
	return {
		// physical key write into the registry row (rows are the adapter's data),
		// via the Layer-1 controlled exit (gate 2 scan 3)
		windowId: facts.tmuxWindowId,
		label: sanitizeLabel(facts.windowName ? stripWindowNamePrefixes(facts.windowName) : "pi"),
		project: facts.cwd,
		sessionId: facts.sessionId,
		...(facts.sessionFile ? { sessionFile: facts.sessionFile } : {}),
		// self-claim: the window's own pi process is the creator, but that is
		// self-reported (not first-hand from a creation path) — the creator
		// fact stays honest: unknown (protected from origin-side close).
		createdBy: { kind: "unknown" as const, sessionId: facts.sessionId },
		manual: true,
		type: "auto-adopted",
		role: "worker" as const,
		createdAt: now,
	};
}

/**
 * 认领建行写入口：本窗无行 → upsert 落行 + system(subtype=self-claim) 事件留痕。
 * 幂等：行已存在（竞态/重复 session_start）→ 不覆盖，返回既有行为案。
 * 返回机器可判定的 outcome（handlers 层 debugLog 显式化，禁静默）。
 */
export function selfClaimRow(
	registry: { load(): TabRecord[]; upsert(record: TabRecord): TabRecord[] },
	facts: Parameters<typeof buildSelfClaimRow>[0],
	opts?: { stateRoot?: string },
): { claimed: boolean; record: TabRecord; reason: "claimed" | "already-present" } {
	const existing = rowByPhysicalKey(registry.load(), facts.tmuxWindowId) as TabRecord | undefined;
	if (existing) return { claimed: false, record: existing, reason: "already-present" };
	const record = buildSelfClaimRow(facts);
	registry.upsert(record);
	emitEvent(
		{
			type: "system",
			subtype: "self-claim",
			tab: record.label,
			...(record.project ? { project: record.project } : {}),
			sessionId: facts.sessionId,
			// physical key into the event record via the Layer-1 controlled exit (gate 2 scan 3)
			windowId: facts.tmuxWindowId,
			by: "session_start",
		},
		...(opts?.stateRoot ? [{ stateRoot: opts.stateRoot }] : []),
	);
	return { claimed: true, record, reason: "claimed" };
}

/* ------------------------------------------------------------------ */
/* 窗名四段规范名（2026-11-24 窗名格式终稿拍板）                          */
/* ------------------------------------------------------------------ */

/** label 段机械截断阈值（寻址段永不截）。 */
export const WINDOW_NAME_LABEL_MAX = 24;

/** proj 缩写最大长度。 */
export const PROJ_ABBREV_MAX = 3;

/** 项目路径尾段（与 projectName 同口径）。 */
export function projectTail(project: string): string {
	return (project.replace(/\/+$/, "").split("/").filter(Boolean).pop() || project) || "tab";
}

/**
 * 项目名缩写（纯函数）：尾段 ≤3 字符 → 整段直用（llm→llm、b→b）；否则按 - 分词
 * 取首字母拼接再截 ≤3（pi-tab-orchestra→pto、adaptixc2→a）。
 */
export function projAbbrevBase(project: string): string {
	const tail = projectTail(project);
	if (tail.length <= PROJ_ABBREV_MAX) return tail;
	const letters = tail.split("-").filter(Boolean).map((t) => t[0]!).join("");
	return letters.slice(0, PROJ_ABBREV_MAX) || "p";
}

/**
 * 缩写冲突消解（纯函数，机械可测）：同码冲突 → 取更长前缀区分——用路径尾段
 * 去分隔符后的扁平串逐字扩长，直到互不相同或一方耗尽（耗尽后尾缀序号免撞）。
 * 返回 project → abbrev 映射（输入顺序无关：按 project 字典序处理，幂等稳定）。
 */
export function buildProjAbbrevs(projects: readonly string[]): Map<string, string> {
	const sorted = [...new Set(projects)].sort();
	const out = new Map<string, string>();
	const groups = new Map<string, string[]>();
	for (const p of sorted) {
		const base = projAbbrevBase(p);
		groups.set(base, [...(groups.get(base) ?? []), p]);
	}
	for (const [base, members] of groups) {
		if (members.length === 1) {
			out.set(members[0]!, base);
			continue;
		}
		// 冲突：逐字扩长（扁平串 = 尾段去 '-'），直到互不相同或一方耗尽
		const flat = new Map(members.map((m) => [m, projectTail(m).replace(/-/g, "")] as const));
		const cur = new Map(members.map((m) => [m, base] as const));
		for (let round = 0; round < 16; round++) {
			const counts = new Map<string, number>();
			for (const m of members) counts.set(cur.get(m)!, (counts.get(cur.get(m)!) ?? 0) + 1);
			const collided = members.filter((m) => counts.get(cur.get(m)!)! > 1);
			if (collided.length === 0) break;
			let progressed = false;
			for (const m of collided) {
				const f = flat.get(m)!;
				const c = cur.get(m)!;
				if (c.length < f.length) {
					cur.set(m, f.slice(0, c.length + 1));
					progressed = true;
				}
			}
			if (!progressed) {
				// 全部耗尽仍撞（理论极例）：尾缀序号免撞
				members.forEach((m, i) => cur.set(m, `${cur.get(m)}${i + 1}`));
				break;
			}
		}
		for (const m of members) out.set(m, cur.get(m)!);
	}
	return out;
}

/**
 * 窗名四段规范名（终稿拍板；窗 id 退役单 2026-12-01 收敛）：`T37·<proj>·<role>·<label>`——
 * - 寻址段：T 号（tab-id 单；行无号 → 无前缀形态，纯函数单测/无 tmux 清单不猜）；
 * - proj：项目缩写（projAbbrevBase；调用方可传 buildProjAbbrevs 产出的冲突消解映射）；
 * - role：pm / w（worker 缩写；resolveRole 统一尺——单字段，缺省 w）；
 * - label：PM 行 = 项目全名（尾段）；工人行 = 行 label（任务名）；>24 字符截断加 …。
 * 拼装零 LLM，全部来自行字段；幂等。
 */
export function formatWindowName(
	rec: Pick<TabRecord, "role" | "project" | "label"> & Partial<Pick<TabRecord, "tabId">>,
	wid?: string,
	abbrevs?: Map<string, string>,
): string {
	// 角色单字段化：单字段 role（resolveRole 统一尺），缺省 w。
	const role = resolveRole(rec as TabRecord) === "pm" ? "pm" : "w";
	const tail = projectTail(rec.project || "");
	const proj = abbrevs?.get(rec.project || "") ?? projAbbrevBase(rec.project || "");
	const rawLabel = role === "pm" ? tail : (typeof rec.label === "string" ? rec.label.trim() : "");
	if (!rawLabel) return ""; // 无 label 无从判定（调用方报 no-label）
	const clean = sanitizeLabel(rawLabel);
	// 截断在 sanitize 之后（… 不在 sanitize 白名单，先截会被剥掉）：寻址段永不截
	const label = clean.length > WINDOW_NAME_LABEL_MAX ? `${clean.slice(0, WINDOW_NAME_LABEL_MAX)}…` : clean;
	// tab-id 单（TAB-IDENTITY 规则 7，2026-11-30；窗 id 退役单 2026-12-01 收敛）：窗名
	// 寻址段 = T 号（`T37·proj·w·label`）；行尚无 T 号（惰性待发）→ 无前缀形态
	//（不猜号、窗 id 不示人；补号拍由窗名补刷同源重算到 T 形态）。wid 仅兼容形参。
	void wid;
	const prefix = typeof rec.tabId === "string" && /^T\d+$/.test(rec.tabId) ? `${rec.tabId}·` : "";
	return `${prefix}${proj}·${role}·${label}`;
}

/* ------------------------------------------------------------------ */
/* 存量窗口名收编（拍板单④，2026-11-21）                                  */
/* ------------------------------------------------------------------ */

export interface RenameDeps {
	/** 本窗现名（tmux rename-window 前提事实；取不到 = 无从对比，不猜）。 */
	currentName(): string | undefined | Promise<string | undefined>;
	/** tmux rename-window executor (returns success). expected = the current
	 *  name read before deciding; re-verified by the adapter compare gate. */
	rename(name: string, expected?: string): Promise<boolean> | boolean;
}

export interface RenameOutcome {
	/** 是否执行了 rename（实际改名或幂等跳过都不算改）。 */
	named: boolean;
	/** 机械判据明细（诊断/单测断言用）。 */
	reason: "no-window-id" | "no-row" | "no-label" | "already-conformant" | "renamed" | "rename-failed";
	/** 最终生效名（成功时）。 */
	name?: string;
}

/**
 * 目标窗名重算（存量收编修复 2026-11-22）：存量行的 label 供给于分层规范
 * 落地（c35a504）之前，原样用作窗名目标 = 收编只对「已经合名」的窗生效，
 * 自相矛盾。重算口径（只算窗名，**不改 registry label**——label 兼作看板
 * 显示与寻址键的一部分，改之牵连面大，窗名是纯显示层）：
 *   - PM行（单字段 role=pm）→ `<proj>-pm`
 *     （proj 取行 project 路径尾段，projectName 同款）；
 *   - 其余（工人/自动认领/判不了角色）→ 既有 label 原样（spawn 时已合规）。
 *
 * 窗名四段规范名（2026-11-24 窗名格式终稿拍板；窗 id 退役单 2026-12-01 收敛）：
 * 行有 T 号时目标名形态 `T7·pto·w·fix-login`——所见即所寻址。
 * 缺省（纯函数单测/无 tmux 清单/行无号）保持无前缀形态——不猜不硬编。
 * 残行兑底（identity-backfill ②）：role 判不了角色按工人段（w）呈现，
 * status/originCwd 等身份字段缺失不再阻塞窗名产出（窗名是纯显示层）。
 */
export function recalcWindowName(
	rec: Pick<TabRecord, "role" | "project" | "label">,
	wid?: string,
): string {
	return formatWindowName(rec, wid);
}

/**
 * 存量收编：session_start/adopt 时按 registry 身份机械 rename-window 到分层
 * 规范名（拍板单④，参照 66f7669 自回填先例的克制口径）：
 *   - renames only this window (facts.tmuxWindowId = this pane's window);
 *   - 目标名 = recalcWindowName 重算（存量老格式 label 的 PM 行收编为
 *     `<proj>-pm`；工人行保持 label 原样；registry label 不回写）；
 *   - 窗名寻址段（2026-11-24 拍板；tab-id 单起 T 号）：目标名形如
 *     `T37·pi-tab-orchestra-pm`（所见即所寻址；行无号 → 无前缀形态）。
 *   - 幂等：窗名已等于规范名 → 无动作；行不存在/无 label → 如实不动；
 *   - 绝不碰他窗；rename 失败不抛（名字是显示层，监督不受影响）。
 */
export async function renameOwnWindowToLabel(
	deps: RenameDeps,
	registryLoad: () => TabRecord[],
	facts: { tmuxWindowId: string | undefined; index?: number },
): Promise<RenameOutcome> {
	if (!facts.tmuxWindowId) return { named: false, reason: "no-window-id" };
	const rec = rowByPhysicalKey(registryLoad(), facts.tmuxWindowId) as TabRecord | undefined;
	if (!rec) return { named: false, reason: "no-row" };
	const target = recalcWindowName(rec, facts.tmuxWindowId);
	if (!target) return { named: false, reason: "no-label" };
	if ((await deps.currentName() ?? "").trim() === target) return { named: false, reason: "already-conformant", name: target };
	// Read-compare-write (design §7): pass the name this decision was based on
	// so the adapter re-verifies it right before the write.
	const expected = ((await deps.currentName()) ?? "").trim() || undefined;
	const ok = await deps.rename(target, expected);
	return ok ? { named: true, reason: "renamed", name: target } : { named: false, reason: "rename-failed" };
}
