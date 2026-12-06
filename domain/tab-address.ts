/**
 * tab-address — 工具寻址统一层（窗 id 退役单 2026-12-01，结构性消灭）。
 *
 * 拍板（用户 2026-12-01 20:33「彻底退役」）：面向 LLM/用户的 tmux 窗 id 寻址语义整体退役。
 * 工具参数不再接受 tmux 窗 id；寻址 = **T 号 / label（精确或唯一前缀）/ 项目路径**。
 * tmux window id 只保留在不外露的内部字段（registry 行 / 事件层）与 tmux 协议层。
 *
 * fail-closed 语义迁移（原窗 id 绑定不符拒绝 → 新寻址同款）：
 * - 窗 id/pane id 形态传入 → 明确拒绝，回执带解析到的真身份（该窗 T 号 + label），指路新寻址；
 * - T 号查不到/已作废 → 「已终止」（tab-id 规则 5 原文，绝不回退同号窗口）；
 * - label 歧义 → 列候选拒绝，不猜。
 *
 * 红线：纯函数、零 IO（行集由调用方注入）。
 */
import { isTabIdRef, resolveTabIdRow, tabTerminatedError } from "./tab-id.ts";
import { rowByPhysicalKey, type RegistryRowPhysicalKey } from "./registry.ts";

/** 工具行投影（registry reconcile 产物兼容子集）。 */
export interface AddressableRow {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	label?: string;
	project?: string;
	sessionFile?: string;
	sessionId?: string;
	tabId?: string;
	releasedAt?: string;
	terminated?: boolean;
}

/** 寻址失败文案：窗 id 显式拒绝 + 真身份回执（fail-closed 迁移的核心回执）。 */
/** 寻址失败文案：窗 id 显式拒绝 + 真身份回执（fail-closed 迁移的核心回执）。
 *  guard-unify 腿 B 补漏：不再把窗 id 拼进句尾——首段回显调用者传入的退役形态
 *  `ref`（A 类诊断回显），真身份段给 T 号 + label，窗 id 不作真身份出现。 */
export function windowIdRetiredError(ref: string, row: AddressableRow | undefined): string {
	const identity = row?.tabId
		? `its current identity is ${row.tabId} (label: ${row.label ?? "?"})`
		: row?.label
			? `the tab currently there is "${row.label}" (its T-number: check tab_board)`
			: "no managed tab currently lives there";
	return (
		`Error: window id '${ref}' is retired — tab addressing is by tab id (T-number), label, or project path. ` +
		`${identity}. Re-check tab_board and re-address by tab id or label; the passed window id is not bound to any identity.`
	);
}

/** 寻址结果：ok = 命中行；error = 拒绝文案（fail-closed）。 */
export type TabAddressResolution =
	| { ok: true; row: AddressableRow; /** 呈现用寻址段（T 号优先，缺号回退 label） */ display: string }
	| { ok: false; error: string };

const stripSlashes = (p: string): string => p.replace(/[\\/]+$/, "").replace(/\\/g, "/");

/**
 * 统一寻址（纯）。匹配序：
 * ① 窗 id/pane id → fail-closed 拒绝（真身份回执）；
 * ② T 号 → registry 行命中且未作废/未释放；查不到 → 「已终止」；
 * ③ label 精确 → 唯一命中；多命中 → 列候选拒绝；
 * ④ label 唯一前缀 → 命中；多/零命中 → 拒绝（不猜）；
 * ⑤ 项目路径（全径或尾段）→ 唯一命中；多命中列候选。
 * 裸数字（tmux index）不寻址——retired 语义与窗 id 同款拒绝。
 */
export function resolveTabAddress(ref: string, rows: AddressableRow[]): TabAddressResolution {
	const t = ref.trim();
	if (!t) return { ok: false, error: "Error: empty target — address by tab id (T-number), label, or project path." };
	// ① 窗 id/pane id/裸数字：退役形态，fail-closed 拒绝（带真身份）。
	if (/^[@%]\d+$/.test(t) || /^\d+$/.test(t)) {
		const wid = /^[@%]/.test(t) ? (t.startsWith("%") ? undefined : t) : undefined;
		const row = wid ? (rowByPhysicalKey(rows, wid) as AddressableRow | undefined) : undefined;
		return { ok: false, error: windowIdRetiredError(wid ?? `@${t}`, row) };
	}
	// ② T 号
	if (isTabIdRef(t)) {
		const res = resolveTabIdRow(rows as never[], t);
		if (!res) return { ok: false, error: tabTerminatedError(t) };
		const row = res.row as AddressableRow;
		return { ok: true, row, display: row.tabId ?? row.label ?? t };
	}
	// ③④ label 精确 / 前缀
	const exact = rows.filter((r) => r.label === t && !r.releasedAt && r.terminated !== true);
	if (exact.length === 1) return { ok: true, row: exact[0]!, display: exact[0]!.tabId ?? exact[0]!.label! };
	const prefixed = rows.filter((r) => (r.label ?? "").startsWith(t) && t.length > 0 && !r.releasedAt && r.terminated !== true);
	const labelPool = exact.length > 1 ? exact : prefixed;
	if (labelPool.length > 1) {
		return {
			ok: false,
			error: `Error: ambiguous label "${t}" (${labelPool.length} tabs: ${labelPool.map((r) => r.tabId ? `${r.tabId}(${r.label})` : r.label).join(", ")}) — use the tab id or a longer prefix.`,
		};
	}
	if (labelPool.length === 1) return { ok: true, row: labelPool[0]!, display: labelPool[0]!.tabId ?? labelPool[0]!.label! };
	// ⑤ 项目路径（全径或尾段等价）
	const tt = stripSlashes(t);
	const byProject = rows.filter(
		(r) => !r.releasedAt && r.terminated !== true && r.project && (stripSlashes(r.project) === tt || r.project.replace(/[\\/]+$/, "").split(/[\\/]/).pop() === tt),
	);
	if (byProject.length === 1) return { ok: true, row: byProject[0]!, display: byProject[0]!.tabId ?? byProject[0]!.label! };
	if (byProject.length > 1) {
		return {
			ok: false,
			error: `Error: ${byProject.length} live tabs hold project ${tt} (${byProject.map((r) => (r.tabId ? `${r.tabId}(${r.label})` : r.label)).join(", ")}) — pass the tab id or label of the intended role.`,
		};
	}
	return {
		ok: false,
		error: `Error: no managed tab matches "${t}" (by tab id, label, or project path — check tab_board for current identities).`,
	};
}
