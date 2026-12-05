/**
 * convocation-action — 召集制 M5：动手面工具跨项目行机械拒（2026-11-20 拍板，
 * BACKLOG「召集制边界第二层」）。
 *
 * 口径：PM对他项目窗的动手面操作（tab_close / tab_role / tab_abort /
 * tab_steer / tab_message）物理可行但属角色治理越权 → 机械拒 + 召集引导。
 * 目标窗命中**他项目行**（行 project ≠ 本会话项目 且 非本会话血缘）才拒——
 * 血缘判据与 history-lineage（9b11b0a）同款三支：
 * ① 行 originSessionId === 调用者会话 id（本会话派出）；
 * ② 行归属本会话项目（project 等价）；
 * ③ 调用者会话 id 本身出现在该行 sessionId / sessionFile uuid 段（本会话角色行）。
 *
 * 边界（拍板明确不做）：
 * - 无主快照/挂账行不拦（无窗可动，台账销账是本会话正事）——本门禁只对
 *   registry 在册行判定，windowId 寻址不到行时直接放行交由原寻址报错；
 * - tmux 直杀拦不住——定位 = 教学性反馈，非安全边界（M1 头注同款口径，
 *   引导文案与注释保持一致）；
 * - 纯机械判据，不做信封语义猜测。
 *
 * 逃生口：PI_PPS_CONVOCATION_GUARD=off（guardEnabled 同源，拼写修正别名
 * PI_PPS_CONVOCTION_GUARD 一并接受）。
 *
 * 红线：纯函数、零 LLM、零写路径；registry 格式零变更。
 */

import { sameProject, guardEnabled, sessionHomeProject, selfProject, stewardHomeProject } from "./convocation.ts";
import { relation } from "./relation.ts";
import { gate } from "./gates.ts";
import { productionFacts } from "./relation-facts.ts";

/** registry 行的只读投影（TabRecord 子集，测试可注入）。 */
export interface ActionRegistryRow {
	windowId: string;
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
 * steward豁免（2026-11-20 用户拍板「steward豁免」）：本会话归属项目 =
 * /opt/workspace/steward（大管家管家）→ 直接放行。判据机械（roleProject
 * 字符串比对，与既有 callerProject/roleProject 同尺：全路径归一等价 或
 * 末段 slug 等价），不做语义猜测；豁免只给 steward 项目归属的行，不给普通窗。
 * 与 history-lineage 豁免口径一致，注释互引；M1（convocation.ts）的 steward
 * 豁免已于 2026-11-20 收窄为仅 read 配额放行（steward-read-quota.ts），本处
 * M5 豁免不动（拍板保留：监督+治权）。
 */
export function stewardExempt(roleProject: string | undefined): boolean {
	if (!roleProject) return false;
	return sameProject(roleProject, stewardHomeProject());
}

/**
 * M5 动手面门禁（纯函数）。返回 undefined = 放行；字符串 = 拒绝文案。
 *
 * 判定顺序：
 * ① 非动手面工具 → 放行（read 类台账工具不在家族内）；
 * ② 逃生口关 → 放行；
 * ③ windowId 寻址不到 registry 行 → 放行（无主快照/挂账行不拦，原寻址报错兜底）；
 * ④ 行命中本会话锚定（sessionId / sessionFile 段）→ 放行；
 * ⑤ 行 project 等价本会话项目 → 放行（本会话自家工人）；
 * ⑥ 其余（他项目行）→ 拒 + 三段引导文案。
 *
 * callerSessionId 为 undefined（调用者身份不可知，如测试/裸环境）时不拦——
 * 与 M1「无角色 → 不拦」同款口径（身份不可证不罚，护栏由任务书/其他层管）。
 */
export function checkHandsOnTarget(
	toolName: string,
	windowId: string,
	opts: {
		callerSessionId?: string;
		/** 调用者角色归属项目（末段 slug 等价亦认可，同 history-lineage 口径）。 */
		callerProject?: string;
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
	// steward豁免（本文件头 stewardExempt 注释）：大管家正权监督面放行。
	// guard-unify 腿 A 步骤④（切表）：本域判定改查门表 hands-on——关系经 relation()
	//（SELF → STEWARD_SCOPE → OWN_WORKER → OWN_PROJECT → FOREIGN，sameRepo 嵌套归一）。
	// 修复实证：枢纽根 PM 对 code/ 工人的 tab_message / tab_steer / tab_close 通道恢复
	//（原 sameProject 全等 ∥ basename 等值对嵌套布局恒断，M5 三次拦自家工人的病根）。
	// 拒绝文案 handsOnBoundaryGuide 不变（三段式文案不改，只换判据源）。
	if (stewardExempt(opts.callerProject)) return undefined;

	const row = opts.registryRows.find((r) => r.windowId === windowId);
	if (!row || !opts.callerSessionId) return undefined; // 无主行不拦；调用者身份不可知不拦（M1 同款）
	// SELF 判据（origin-retire 后口径）：sessionId 相等 ∨ sessionFile uuid 段命中
	//（callerOwnsRow 原判据；relation() 的 SELF 只比 sessionId，文件段匹配在此补齐）。
	if (callerOwnsRow(row, opts.callerSessionId)) return undefined;
	const g = gate("hands-on");
	if (!g) throw new Error("gate table missing hands-on"); // 结构闸门保证可达
	const rel = relation(
		{ sessionId: opts.callerSessionId, ...(opts.callerProject ? { project: opts.callerProject } : {}) },
		{ kind: "row", ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...(row.project ? { project: row.project } : {}) },
		productionFacts(), // OWN_WORKER 以投递台账为源（fail-closed：台账无记录不给）
		env,
	);
	if (g.allow.includes(rel)) return undefined;
	// 台账派遣血缘（OWN_WORKER）：本单步骤⑤接入 facts 后生效（fail-closed 缺省 = 台账无记录不给）。
	return `Error: ${handsOnBoundaryGuide(row.label ?? windowId, row.project)}`;
}

/* ------------------------------------------------------------------ */
/* 工具接线 helper（工具 execute 侧共用的调用者身份推导）               */
/* ------------------------------------------------------------------ */

/**
 * 调用者项目归属推导（接线侧）：registry 命中本会话角色行（sessionHomeProject
 * 同款匹配）优先，回退本进程 cwd（自家项目——PM/origin 会话的 cwd 即其项目）。
 */
export function deriveActionCallerProject(
	rows: ActionRegistryRow[],
	callerSessionId: string | undefined,
	cwd: string,
): string {
	const viaRegistry = sessionHomeProject(rows as never, callerSessionId);
	return viaRegistry ?? selfProject(cwd);
}
