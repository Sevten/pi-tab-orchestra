/**
 * history-lineage — tab_history 深度内容读取的血缘门禁（2026-11-20 拍板）。
 *
 * 口径：台账级只读（tab_ledger/tab_board/list_sessions）保持放行；深度内容读取
 * （tab_history）限本会话血缘。目标 tab 必须：
 * ① registry 行 originSessionId === 本进程 sessionId（本会话派出），或
 * ② 行归属本会话项目（行 project === 调用者角色项目——本会话自家工人/自家项目行），
 * ③ 已退行（registry 已清）按事件日志血缘同判：事件中引用该 tab（sessionId/label）
 *    的 project 字段命中本会话项目即放行。
 * 非血缘（他项目角色行、无主快照）→ 拒，报错含目标 label、原因与引导
 * （route 召集该项目管家或由 steward 处置）。
 *
 * 逃生口：沿用召集制既有开关 PI_PPS_CONVOCATION_GUARD=off（guardEnabled 同源，
 * 不造第二个开关；拼写修正别名一并接受）。护栏定位 = 教学性反馈，非安全边界。
 *
 * 红线：纯函数、零 LLM、零写路径；registry 格式零变更。
 */

import { sameProject, guardEnabled, STEWARD_HOME_PROJECT } from "./convocation.ts";

const lastSeg = (p: string): string => p.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? p;

/** 项目等价：全路径等价 或 末段 slug 等价（事件日志 project 存 slug）。 */
function projectMatches(a: string, b: string): boolean {
	return sameProject(a, b) || lastSeg(a) === lastSeg(b);
}

/**
 * steward豁免（2026-11-20 用户拍板；与 convocation-action.stewardExempt
 * 同款机械判据，注释互引）：调用者角色归属项目 = /opt/workspace/steward
 * （大管家管家）→ 直接放行（监督他项目会话历史是大管家正权监督面）。
 * 只给 steward 项目归属的行，不给普通窗。豁免不动（拍板保留：监督+治权）；
 * M1 处 steward 豁免已收窄为仅 read 配额（domain/steward-read-quota.ts）。
 */
function stewardExempt(callerProject: string | undefined): boolean {
	if (!callerProject) return false;
	return sameProject(callerProject, STEWARD_HOME_PROJECT);
}

/** registry 行的只读投影（TabRecord 子集，测试可注入）。 */
export interface LineageRegistryRow {
	windowId: string;
	label?: string;
	project?: string;
	sessionId?: string;
	sessionFile?: string;
	originSessionId?: string;
}

/** 事件日志条目的只读投影（TabEvent 子集）。 */
export interface LineageEvent {
	type?: string;
	tab?: string;
	sessionId?: string;
	project?: string;
}

/** 目标（寻址产物或调用参数）。 */
export interface LineageTarget {
	windowId?: string;
	label?: string;
	sessionId?: string;
}

export type LineageResult = { ok: true } | { ok: false; reason: string };

/** 引导文案（拍板口径原文）。 */
export const LINEAGE_GUIDE =
	"route 召集该项目管家，或由 steward 处置（台账级只读 tab_board/tab_ledger 不受限）。" +
	"如确需越界读取，可设 PI_PPS_CONVOCATION_GUARD=off 关闭本护栏（教学性反馈，非安全边界）。";

/**
 * 调用者角色项目推导（convocation.sessionHomeProject 同款匹配）：调用会话命中
 * registry 行（sessionId 或 sessionFile uuid 段）即其 project。无命中（如 steward
 * 行自身不在册）→ undefined，血缘只认 originSessionId 匹配。
 */
export function deriveCallerProject(
	rows: LineageRegistryRow[],
	callerSessionId: string | undefined,
): string | undefined {
	if (!callerSessionId) return undefined;
	const hit = rows.find(
		(r) => r.sessionId === callerSessionId || (r.sessionFile?.includes(callerSessionId) ?? false),
	);
	return hit?.project ? hit.project.replace(/[\\/]+$/, "") : undefined;
}

/** registry 行命中（windowId / sessionId / sessionFile / label 精确）。 */
function findRow(
	rows: LineageRegistryRow[],
	target: LineageTarget,
): LineageRegistryRow | undefined {
	if (target.windowId) {
		const hit = rows.find((r) => r.windowId === target.windowId);
		if (hit) return hit;
	}
	if (target.sessionId) {
		const hit = rows.find(
			(r) => r.sessionId === target.sessionId || r.sessionFile?.endsWith(`_${target.sessionId}.jsonl`),
		);
		if (hit) return hit;
	}
	if (target.label) {
		const hit = rows.find((r) => r.label === target.label);
		if (hit) return hit;
	}
	return undefined;
}

/**
 * 事件日志血缘：引用该 tab（sessionId 或精确 label）的事件中，任一携带
 * project 字段命中本会话项目 → 放行。已退行（registry 已清）的主判据。
 */
function eventLineage(
	events: LineageEvent[],
	target: LineageTarget,
	callerProject: string | undefined,
): boolean {
	if (!callerProject || (!target.sessionId && !target.label)) return false;
	return events.some((e) => {
		const refMatch = target.sessionId
			? e.sessionId === target.sessionId
			: Boolean(e.tab && target.label && e.tab === target.label);
		if (!refMatch || !e.project) return false;
		return projectMatches(e.project, callerProject);
	});
}

/**
 * 血缘判定（tab_history 门禁）。逃生口 PI_PPS_CONVOCATION_GUARD=off 全放行。
 * 判定顺序：registry 行（①originSessionId ②项目归属）→ 事件日志血缘（③）。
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
	// steward豁免：大管家监督他项目会话历史属正权监督面，放行。
	if (stewardExempt(deriveCallerProject(opts.registryRows, opts.callerSessionId))) return { ok: true };
	const display =
		target.label ?? target.sessionId ?? (target.windowId ? `window ${target.windowId}` : "target");
	const callerProject = deriveCallerProject(opts.registryRows, opts.callerSessionId);

	// registry 行判定
	const row = findRow(opts.registryRows, target);
	if (row) {
		if (opts.callerSessionId && row.originSessionId === opts.callerSessionId) return { ok: true };
		if (row.project && callerProject && sameProject(row.project, callerProject)) return { ok: true };
		// 行在册但非本会话血缘：他项目角色行（含无主/手工行无 originSessionId 且项目异主）
		return {
			ok: false,
			reason:
				`tab "${display}" 非本会话血缘（registry 行 originSessionId 不匹配本会话，` +
				`行项目 ${row.project || "未知"} 不属本会话项目），深度内容读取拒绝。` +
				`引导：${LINEAGE_GUIDE}`,
		};
	}

	// 已退行：事件日志血缘同判
	if (opts.events && opts.events.length > 0 && eventLineage(opts.events, target, callerProject)) {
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
