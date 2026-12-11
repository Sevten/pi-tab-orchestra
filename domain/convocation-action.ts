/**
 * convocation-action — 召集制 M5：动手面工具跨项目行机械拒（2026-11-20 拍板，
 * BACKLOG「召集制边界第二层」）。
 *
 * 口径：PM对他项目窗的动手面操作（tab_close / tab_role / tab_abort /
 * tab_steer / tab_message）物理可行但属角色治理越权 → 机械拒 + 召集引导。
 * 判据 = 门表 `hands-on` 行（domain/gates.ts）：目标行与调用者的关系
 * （relation.ts：SELF → STEWARD_SCOPE → OWN_WORKER → OWN_PROJECT → FOREIGN）
 * ∈ 行 allow 即放行。原三支血缘（派出/项目等价/自身行）已由关系层统一表达
 * （派出支 origin-retire 后由投递台账 OWN_WORKER 承担；项目等值 = OWN_PROJECT，
 * sameRepo 归一；自身行 = SELF）——guard-unify 腿 A 步骤④ / 腿 B 收口。
 *
 * 边界（拍板明确不做）：
 * - 无主快照/挂账行不拦（无窗可动，台账销账是本会话正事）——本门禁只对
 *   registry-listed rows only; unresolvable windowId passes through to the
 *   original addressing error;
 * - tmux 直杀拦不住——定位 = 教学性反馈，非安全边界（M1 头注同款口径，
 *   引导文案与注释保持一致）；
 * - 纯机械判据，不做信封语义猜测。
 *
 * 逃生口：PI_PPS_CONVOCATION_GUARD=off（guardEnabled 同源，拼写修正别名
 * PI_PPS_CONVOCTION_GUARD 一并接受）。
 *
 * 红线：纯函数、零 LLM、零写路径；registry 格式零变更。
 */

import { type RegistryRowPhysicalKey } from "./registry.ts";
import { guardEnabled, sessionHomeRow } from "./convocation.ts";
import { type Caller, relation } from "./relation.ts";
import { gate, rowTarget } from "./gates.ts";
import { productionFacts } from "./relation-facts.ts";

/** registry 行的只读投影（TabRecord 子集，测试可注入）。 */
export interface ActionRegistryRow {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2: consumption
	 *  modules never DECLARE their own windowId field). */
	windowId: RegistryRowPhysicalKey;
	label?: string;
	project?: string;
	sessionId?: string;
	sessionFile?: string;
	originSessionId?: string;
}

/** 动手面工具家族（五件套）。 */
export const HANDS_ON_TOOLS = new Set([
	"tab_close",
	"tab_role",
	"tab_abort",
	"tab_steer",
	"tab_message",
]);

/** 引导文案（拍板口径：①越权事实 ②召集引导 ③逃生口）。 */
export function handsOnBoundaryGuide(
	targetLabel: string,
	targetProject: string | undefined,
): string {
	return (
		`目标窗「${targetLabel}」（项目 ${targetProject ?? "未知"}）非本会话项目、亦非本会话血缘，` +
		"动手面操作（治理越权）拒绝。引导：route 召集该项目管家，或由 steward 处置。" +
		"如确需越界操作，可设 PI_PPS_CONVOCATION_GUARD=off 关闭本护栏" +
		"（教学性反馈，非安全边界；tmux 直杀不在本护栏拦截面）。"
	);
}

/**
 * 调用者会话 id 是否锚定该行（sessionId / sessionFile uuid 段；出身支已退役，
 * history-lineage 同款匹配口径）。
 */
export function callerOwnsRow(
	row: ActionRegistryRow,
	callerSessionId: string | undefined,
): boolean {
	if (!callerSessionId) return false;
	// origin-retire 单（2026-12-02）：出身支退役——锚定 = 自身行（sessionId/
	// sessionFile 段）或归属项目，不再比对 originSessionId。
	return (
		row.sessionId === callerSessionId ||
		(row.sessionFile?.includes(callerSessionId) ?? false)
	);
}

/**
 * M5 动手面门禁（纯函数）= 门表 hands-on 行查询。返回 undefined = 放行；字符串 = 拒绝文案。
 *
 * 判定顺序：
 * ① 非动手面工具 → 放行（read 类台账工具不在家族内）；
 * ② 逃生口关 → 放行；
 * ③ windowId 寻址不到 registry 行 → 放行（无主快照/挂账行不拦，原寻址报错兜底）；
 * ④ 行命中本会话锚定（sessionId / sessionFile 段）→ 放行（SELF）；
 * ⑤ 关系 ∈ 行 allow（SELF / OWN_WORKER / OWN_PROJECT / STEWARD_SCOPE）→ 放行；
 * ⑥ 其余（FOREIGN）→ 拒 + 三段引导文案。
 * 调用者身份由 deriveActionCaller 推导（registry 行优先，回退 cwd；STEWARD_SCOPE
 * 绑 PM 行不绑项目——无行的 steward 家会话不获监督面，fail-closed）。
 */
export function checkHandsOnTarget(
	toolName: string,
	/** U4: identity-addressed target row (resolved by the caller via the
	 *  unified addressing layer / sessionId). The physical key never enters
	 *  this gate - row identity (sessionId) is the judgment input. */
	targetRow: ActionRegistryRow | undefined,
	opts: {
		/** 调用者身份（deriveActionCaller 产物）。 */
		caller: Caller;
		registryRows: ActionRegistryRow[];
		env?: Record<string, string | undefined>;
	},
): string | undefined {
	if (!HANDS_ON_TOOLS.has(toolName)) return undefined;
	if (!guardEnabled(opts.env)) return undefined;
	// 拼写正名别名一并接受（任务口径 PI_PPS_CONVOCATION_GUARD；仓内历史键 CONVOCTION 同义）
	const env = opts.env ?? {};
	const off = (key: string) => (env[key] ?? "").trim().toLowerCase() === "off";
	if (off("PI_PPS_CONVOCATION_GUARD") || off("PI_PPS_CONVOCTION_GUARD")) return undefined;

	// U4: the row comes resolved by identity (sessionId / T-number / label); a
	// missing row = unowned row (not blocked; the addressing error surfaces
	// upstream). No window-key join here.
	const row = targetRow;
	if (!row || !opts.caller.sessionId) return undefined; // 无主行不拦；调用者身份不可知不拦（M1 同款）
	// SELF 判据（origin-retire 后口径）：sessionId 相等 ∨ sessionFile uuid 段命中
	//（relation() 的 SELF 只比 sessionId，文件段匹配在此补齐）。
	if (callerOwnsRow(row, opts.caller.sessionId)) return undefined;
	const g = gate("hands-on");
	if (!g) throw new Error("gate table missing hands-on"); // 结构闸门保证可达
	// declarative-guard leg A §2.2: workers are never gated by hands-on.
	if (g.when && !g.when(opts.caller)) return undefined;
	const rel = relation(opts.caller, rowTarget(row), productionFacts(), env); // OWN_WORKER 以投递台账为源（fail-closed）
	if (g.allow.includes(rel)) return undefined;
	return `Error: ${handsOnBoundaryGuide(row.label ?? "unknown tab", row.project)}`;
}

/* ------------------------------------------------------------------ */
/* 工具接线 helper（工具 execute 侧共用的调用者身份推导）               */
/* ------------------------------------------------------------------ */

/**
 * 调用者身份推导（接线侧，M5 / 读域共用；guard-unify §3.1 单一 deriveCaller）：
 * registry 命中本会话行（sessionHomeRow 同款匹配）→ { sessionId, project, role }
 * （role = registry 单字段现势，缺省 worker）；无行 → 回退本进程 cwd（自家项目
 * ——PM/origin 会话的 cwd 即其项目），role 不可知（不猜）。
 */
export function deriveActionCaller(
	rows: ActionRegistryRow[],
	callerSessionId: string | undefined,
	cwd: string,
): Caller {
	const viaRegistry = sessionHomeRow(rows as never, callerSessionId);
	const strip = (p: string): string => p.replace(/[\\/]+$/, "") || "/";
	if (viaRegistry?.project) {
		return {
			...(callerSessionId ? { sessionId: callerSessionId } : {}),
			project: strip(viaRegistry.project),
			role: viaRegistry.role === "pm" ? "pm" : "worker",
		};
	}
	return { ...(callerSessionId ? { sessionId: callerSessionId } : {}), project: strip(cwd) };
}
