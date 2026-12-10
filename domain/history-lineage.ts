/**
 * history-lineage — tab_history 深度内容读取的血缘门禁（2026-11-20 拍板；
 * guard-unify 腿 B 切表 = 门表 history-read 行）。
 *
 * 口径：台账级只读（tab_ledger/tab_board/list_sessions）保持放行；深度内容读取
 * （tab_history）限本会话血缘。目标与调用者的关系 ∈ 门表 `history-read` 行的
 * allow（SELF / OWN_PROJECT / STEWARD_SCOPE）即放行：
 * ① registry 行：关系经 relation()（SELF = 行 sessionId 即本会话；OWN_PROJECT =
 *   sameRepo 归一，枢纽根⇄code/⇄worktree）；
 * ② 已退行（registry 已清）按事件日志血缘同判：引用该 tab 的事件 project 归一为
 *   行 project 后走同一关系判定。
 * 非血缘（他项目角色行、无主快照）→ 拒，报错含目标 label、原因与引导
 * （route 召集该项目管家或由 steward 处置）。拒绝文案不出现窗 id（真身份 =
 * label / sessionId；窗 id 退役单）。
 *
 * 逃生口：沿用召集制既有开关 PI_PPS_CONVOCATION_GUARD=off（guardEnabled 同源，
 * 不造第二个开关；拼写修正别名一并接受）。护栏定位 = 教学性反馈，非安全边界。
 *
 * 红线：纯函数、零 LLM、零写路径；registry 格式零变更；本模块之外不做身份比较
 * （旧 sameProject / basename 等值 / stewardExempt 已删，唯一判据源 relation.ts）。
 */

import { guardEnabled } from "./convocation.ts";
import { resolveShortSessionId } from "./short-id.ts";
import { allows, gate, rowTarget } from "./gates.ts";
import { relation, type Caller } from "./relation.ts";
import { dispatchedBySpawnEventWithSeatLineage } from "./relation-facts.ts";
import { projectOf } from "./project-manifest.ts";
import type { RegistryRowPhysicalKey } from "./registry.ts";

/**
 * Relative-literal row project hygiene (registry-project-truth single,
 * 2026-12-08): a row project that is a relative literal (no leading slash,
 * e.g. the fabricated "code" rows from the retired dispatch basename
 * fallback) must NOT produce a deny. It is treated as undeclared
 * (UNDECLARED = pass): a fabricated slug is not a project identity, and a
 * declaration is a lock, not an ID card. Absolute path-shaped values pass
 * through unchanged; declared slug names resolve via projectOf.
 */
function rowProjectToPath(project: string): string | undefined {
	if (project.startsWith("/") || project.startsWith("\\")) return project;
	return projectOf(project);
}

/** registry 行的只读投影（TabRecord 子集，测试可注入）。 */
export interface LineageRegistryRow {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	label?: string;
	project?: string;
	sessionId?: string;
	sessionFile?: string;
	/** registry 单字段角色现势（宽类型：消费点按 === "pm" 判）。 */
	role?: string;
	originSessionId?: string;
	/** tabId subordinate attribute (addressing only; never in judgment; carried via rowTarget). */
	tabId?: string;
}

/** 事件日志条目的只读投影（TabEvent 子集）。 */
export interface LineageEvent {
	type?: string;
	tab?: string;
	sessionId?: string;
	project?: string;
}

/** Target (addressing product or call argument). tmux window ids are retired
 *  as addressing: the consumption layer speaks tabId / label / sessionId only. */
export interface LineageTarget {
	label?: string;
	sessionId?: string;
}

export type LineageResult = { ok: true } | { ok: false; reason: string };

/**
 * State root for the spawn-event lineage edge: env override first (tests
 * inject PI_TAB_ORCHESTRA_STATE_ROOT), then the production default.
 */
function lineageStateRoot(env: Record<string, string | undefined>): string | undefined {
	return env["PI_TAB_ORCHESTRA_STATE_ROOT"]?.trim() || undefined;
}

/** 引导文案（拍板口径原文）。 */
export const LINEAGE_GUIDE =
	"route 召集该项目管家，或由 steward 处置（台账级只读 tab_board/tab_ledger 不受限）。" +
	"如确需越界读取，可设 PI_PPS_CONVOCATION_GUARD=off 关闭本护栏（教学性反馈，非安全边界）。";

/**
 * 调用者身份推导（registry 行命中 = sessionHomeRow 同款匹配：sessionId 或
 * sessionFile uuid 段）：行 project + 行 role。无命中（如 steward 行自身不在册）
 * → undefined，调用者身份不可知。
 */
export function deriveCaller(
	rows: LineageRegistryRow[],
	callerSessionId: string | undefined,
): Caller | undefined {
	if (!callerSessionId) return undefined;
	// F1: the caller may pass a unique prefix (≥8 chars); resolve against the
	// registry row ids before the row lookup.
	const rowsWithIds = rows.map((r) => r.sessionId).filter((s): s is string => Boolean(s));
	const resolved = resolveShortSessionId(callerSessionId, rowsWithIds);
	const callerId = resolved.ok ? resolved.fullId : callerSessionId;
	const hit = rows.find(
		(r) => r.sessionId === callerId || (r.sessionFile?.includes(callerSessionId) ?? false),
	);
	if (!hit?.project) return undefined;
	const caller: Caller = { sessionId: callerId, project: hit.project };
	caller.role = hit.role === "pm" ? "pm" : "worker"; // registry 单字段现势（缺省 worker）
	return caller;
}

/** 兼容投影：调用者归属项目（deriveCaller 的 project 字段）。 */
export function deriveCallerProject(
	rows: LineageRegistryRow[],
	callerSessionId: string | undefined,
): string | undefined {
	return deriveCaller(rows, callerSessionId)?.project;
}

/** registry row hit (windowId / sessionId / sessionFile / label exact; sessionId
 *  supports the F1 unique prefix: exact first, then a >=8-char unique prefix;
 *  ambiguous = no hit, never a guess). */
function findRow(
	rows: LineageRegistryRow[],
	target: LineageTarget,
): LineageRegistryRow | undefined {
	if (target.sessionId) {
		const hit = rows.find(
			(r) => r.sessionId === target.sessionId || r.sessionFile?.endsWith(`_${target.sessionId}.jsonl`),
		);
		if (hit) return hit;
		// F1: unique-prefix fallback against registry row ids (≥8 chars, exactly one hit).
		const pool = rows.map((r) => r.sessionId).filter((s): s is string => Boolean(s));
		const resolved = resolveShortSessionId(target.sessionId, pool);
		if (resolved.ok) {
			const pHit = rows.find((r) => r.sessionId === resolved.fullId);
			if (pHit) return pHit;
		}
	}
	if (target.label) {
		const hit = rows.find((r) => r.label === target.label);
		if (hit) return hit;
	}
	return undefined;
}

/**
 * 事件行 project 归一（接线层，非身份比较）：事件 project 先经声明解析——
 * declarative-guard leg A: declaration parsing only; undeclared -> undefined
 * (UNDECLARED pass; no projects-root path assembly fallback). Path-shaped
 * values pass through unchanged.
 */
function eventProjectToPath(project: string): string | undefined {
	if (project.includes("/")) return project;
	return projectOf(project);
}

/**
 * 事件日志血缘：引用该 tab（sessionId 或精确 label）的事件中，任一携带 project
 * 且其行关系 ∈ 门表 allow → 放行。已退行（registry 已清）的主判据。
 */
function eventLineage(
	events: LineageEvent[],
	target: LineageTarget,
	caller: Caller | undefined,
): boolean {
	if (!caller || (!target.sessionId && !target.label)) return false;
	const g = gate("history-read");
	if (!g) throw new Error("gate table missing history-read"); // 结构闸门保证可达
	return events.some((e) => {
		const refMatch = target.sessionId
			? e.sessionId === target.sessionId
			: Boolean(e.tab && target.label && e.tab === target.label);
		if (!refMatch || !e.project) return false;
		const project = eventProjectToPath(e.project);
		if (project === undefined) return false; // undeclared -> UNDECLARED pass (skip, not block)
		return allows(g, relation(caller, rowTarget({ sessionId: target.sessionId, project })));
	});
}

/**
 * 血缘判定（tab_history 门禁 = 门表 history-read 行）。逃生口
 * PI_PPS_CONVOCATION_GUARD=off 全放行。判定顺序：registry 行 → 事件日志血缘。
 * Unknown caller identity (no registry row) -> relation answers
 * UNDECLARED/FOREIGN -> deny (fail-closed).
 */
export function checkHistoryLineage(
	target: LineageTarget,
	opts: {
		callerSessionId?: string;
		registryRows: LineageRegistryRow[];
		events?: LineageEvent[];
		env?: Record<string, string | undefined>;
	},
): LineageResult {
	const env = opts.env ?? {};
	if (!guardEnabled(env)) return { ok: true };
	// 拼写正名别名一并接受（任务口径 PI_PPS_CONVOCATION_GUARD；仓内历史键 CONVOCTION 同义）
	const off = (key: string) => (env[key] ?? "").trim().toLowerCase() === "off";
	if (off("PI_PPS_CONVOCATION_GUARD") || off("PI_PPS_CONVOCTION_GUARD")) return { ok: true };
	const g = gate("history-read");
	if (!g) throw new Error("gate table missing history-read"); // 结构闸门保证可达
	const caller = deriveCaller(opts.registryRows, opts.callerSessionId);
	// 拒绝文案真身份 = label / sessionId（窗 id退役单：@N 不进文案）。
	const row = findRow(opts.registryRows, target);
	const display = target.label ?? row?.label ?? target.sessionId ?? "target";

	// Row judgment (relation ∈ allow: SELF / OWN_WORKER / OWN_PROJECT /
	// STEWARD_SCOPE). A relative-literal row project (fabricated-identity
	// residue, e.g. "code") must not deny: normalized to UNDECLARED pass
	// (rowProjectToPath); absolute paths pass through; declared slugs resolve
	// via projectOf.
	if (row) {
		const relProject = row.project ? rowProjectToPath(row.project) : undefined;
		const rowTargetShape = rowTarget({
			...(row.tabId ? { tabId: row.tabId } : {}),
			...(row.sessionId ? { sessionId: row.sessionId } : {}),
			...(relProject !== undefined ? { project: relProject } : {}),
		});
		if (caller && allows(g, relation(caller, rowTargetShape, {}, env))) return { ok: true };
		// Spawn-event lineage edge (registry-project-truth steering,
		// 2026-12-08): a spawn event with originSessionId === caller pointing
		// at this row's sessionId => the dispatcher reads its own worker.
		// Registry rows carry no origin field (origin-retire 2026-12-02), so
		// the spawn event is the live dispatch lineage truth.
		if (
			caller?.sessionId &&
			row.sessionId &&
			dispatchedBySpawnEventWithSeatLineage(
				caller.sessionId,
				{ kind: "row", sessionId: row.sessionId },
				lineageStateRoot(env),
			)
		) {
			return { ok: true };
		}
		return {
			ok: false,
			reason:
				`tab "${display}" 非本域（行项目 ${row.project || "未知"} 不属本会话项目），深度内容读取拒绝。` +
				`引导：${LINEAGE_GUIDE}`,
		};
	}

	// 已退行：事件日志血缘同判
	if (opts.events && opts.events.length > 0 && eventLineage(opts.events, target, caller)) {
		return { ok: true };
	}

	return {
		ok: false,
		reason:
			`tab "${display}" 非本会话血缘（无本会话派出的 registry 行，事件日志亦无本会话项目归属证据；` +
			"无主快照/他项目行），深度内容读取拒绝。" +
			`引导：${LINEAGE_GUIDE}`,
	};
}
