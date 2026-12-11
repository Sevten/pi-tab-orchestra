/**
 * role-identity-backfill — legacy identity surfaces (U4 residual).
 *
 * History: this module once did bare-row adoption and window-key re-anchoring.
 * U4 (DESIGN-SESSION-IDENTITY) moved session identification entirely to
 * domain/session-identity.ts (five rules, sessionId-keyed). What remains here:
 *   - the events emitter for legacy role-identity-backfill audit records;
 *   - stripWindowNamePrefixes / window-name helpers (display layer);
 *   - selfClaimRow / buildSelfClaimRow (used by adopt paths outside the
 *     session_start identity face);
 *   - recalcWindowName / renameOwnWindowToLabel (display adoption).
 *
 * The different-sessionId re-anchor branch, sessionDirSegment's use on the
 * identity path, the fs probe (reanchor-probe.ts) and backfillForRoleWrite's
 * window-key backfill are RETIRED (deleted by name, zero compat): identity is
 * a first-hand fact (sessionId / prevSessionId / seat token), never guessed
 * from windows or directories.
 */

import { emitEvent } from "../core/events.ts";
import { sanitizeLabel } from "../core/ui-util.ts";
import { physicalKeyOf, rowByPhysicalKey, rowBySessionId, type TabRecord } from "./registry.ts";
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
	// Identity face is sessionId-keyed (U4): already-present = this SESSION
	// already has a row; window-key presence never blocks or selects here.
	const existing = rowBySessionId(registry.load(), facts.sessionId);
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
