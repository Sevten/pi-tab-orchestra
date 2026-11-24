/**
 * compaction-convergence — 累积摘要体积收敛机制（2026-11-24 拍板单）。
 *
 * 用户总目标拍板：/compact 本身无意见，唯一要实现的是「多次压缩后累积摘要
 * 不得无限制增长」，支撑「几乎不开新会话、长期单会话续跑」。原生 UPDATE 语义
 * （PRESERVE all existing）是线性增长——本模块在不改内核 prompt 的前提下，
 * 通过 previousSummary 注入面（beforeCompact 改写喂料）+ customInstructions
 * 收敛指令（generateSummaryWithUsage 会把它追加进 UPDATE prompt）实现收敛。
 *
 * 机制三件（方案 C「注入面收敛」，拍板采纳）：
 * ① 硬坐标留存清单（retainSet）：从上一张摘要机械提取文件路径/commit SHA/分支名
 *    等硬坐标——收敛指令承诺这些逐字保留（保真底线不随收敛损失）；
 * ② 收敛指令（convergenceInstructions）：写进 UPDATE prompt 的机械规则——
 *    Done 条目折叠单行（带验证结论一句）、被取代决策降为一句指针、
 *    Non-critical Context 只留指针，硬坐标清单 verbatim 保留；
 * ③ 体积水位监控（convergencePressure）：字符水位三档——normal（不加压）/
 *    tighten（收紧指令）/ hard（强制出清指令），水位越高指令越强；
 *    10 轮累积曲线由单测钉住（不发散验收判据）。
 *
 * 红线：纯函数、零 IO、零 LLM 调用（指令是喂给摘要 LLM 的文本，不自己调）；
 * 不改内核文件；previousSummary 改写仅发生在拦截面（原生 /compact 不经此路）。
 */

/** 硬坐标留存清单：从上一张摘要机械提取（零 LLM）。 */
export interface RetainSet {
	/** 文件路径（/ 开头或含扩展名的 token）。 */
	paths: string[];
	/** commit SHA（7-40 位十六进制）。 */
	commits: string[];
	/** 分支/会话 id（ownership-refactor / 01a2b3c4… 形态）。 */
	ids: string[];
}

const PATH_RE = /(?:\/[\w@.\-]+){2,}|[\w\-]+\.(?:ts|js|md|json|py|sh|ya?ml|toml|mdx)/g;
const COMMIT_RE = /\b[0-9a-f]{7,40}\b/g;
const ID_RE = /\b(?:ownership|compact|feat|fix)[-/][\w-]+|01a[0-9a-f]{4,8}\b/gi;

/** 机械提取上一张摘要的硬坐标（去重）。 */
export function extractRetainSet(previousSummary: string): RetainSet {
	const uniq = (a: string[]) => [...new Set(a)];
	return {
		paths: uniq(previousSummary.match(PATH_RE) ?? []),
		commits: uniq((previousSummary.match(COMMIT_RE) ?? []).filter((c) => /[a-f]/.test(c))),
		ids: uniq(previousSummary.match(ID_RE) ?? []),
	};
}

/** retainSet 清单文本（收敛指令内嵌）。 */
function formatRetainSet(r: RetainSet): string {
	const parts: string[] = [];
	if (r.paths.length) parts.push(`文件路径：${r.paths.join("、")}`);
	if (r.commits.length) parts.push(`commit：${r.commits.join("、")}`);
	if (r.ids.length) parts.push(`分支/会话 id：${r.ids.join("、")}`);
	return parts.join("\n");
}

/** 收敛压力档位。 */
export type ConvergencePressure = "normal" | "tighten" | "hard";

/** 体积水位阈值（字符）：tighten 起 12k、hard 起 20k（单会话摘要合理上界≈3-5k tokens）。 */
export const CONVERGE_TIGHTEN_CHARS = 12_000;
export const CONVERGE_HARD_CHARS = 20_000;

/** 水位判定（纯函数）：字符数 → 档位。 */
export function convergencePressure(summaryChars: number): ConvergencePressure {
	if (summaryChars >= CONVERGE_HARD_CHARS) return "hard";
	if (summaryChars >= CONVERGE_TIGHTEN_CHARS) return "tighten";
	return "normal";
}

/**
 * 收敛指令（customInstructions 通道，追加进原生 UPDATE prompt；纯函数）。
 * - normal：只带硬坐标保留承诺 + 基线折叠纪律（防新增长，不强制出清）；
 * - tighten：追加收缩目标（非硬坐标信息压到指针）；
 * - hard：追加强制出清（Done 全折叠、非留存 Critical Context 全指针化）。
 * 所有档位共同红线：硬坐标清单 verbatim 保留（保真底线）。
 */
export function convergenceInstructions(pressure: ConvergencePressure, retain: RetainSet): string {
	const retainText = formatRetainSet(retain);
	const base = [
		"体积收敛纪律（优先级低于硬坐标保留，高于 PRESERVE all）：",
		"- Progress 的 Done 条目每条折叠为一行（结论+验证凭据一句），已完成的细步合并；",
		"- 被新决策取代的 Key Decisions 降为一句指针（「被 <新决策> 取代」），不再保留完整理由；",
		"- Critical Context 中不在下方留存清单且可由文件/会话追溯的内容，压为一句指针；",
		"- 下方留存清单中的硬坐标必须逐字保留（verbatim），不得改写、合并或省略。",
		retainText ? `留存清单（硬坐标）：\n${retainText}` : "留存清单：空。",
	].join("\n");
	if (pressure === "normal") return base;
	if (pressure === "tighten") {
		return `${base}\n收紧档：本次合并后摘要总长不得超过上一张的 90%——压缩优先于补充，新信息与旧信息冲突时优先收敛旧信息。`;
	}
	return `${base}\n强制出清档：摘要已超体积上界——本次合并必须净收缩（目标 ≤60%）：Done 全部折叠单行、In Progress 只留当前线头、Next Steps 只留前 3 项、Critical Context 只留留存清单内条目。`;
}

/**
 * previousSummary 注入面改写（拦截面专用，纯函数）：
 * 原生 /compact 的 previousSummary 原样透传；unified 拦截面在此注入「体积水位头」，
 * 让摘要 LLM 看见上一张的体量（收敛指令的量级锚）。返回改写后的喂料与压力档。
 * 改写形态：<volume-header> 段缀在原文之前——下一届摘要产出不含此段（prompt 只
 * 要求读不改），且 previousSummary 的 UNIFIED 识别无锚依赖（原生 UPDATE 语义）。
 */
export function injectVolumeHeader(previousSummary: string): { fed: string; pressure: ConvergencePressure } {
	const pressure = convergencePressure(previousSummary.length);
	const fed = `<summary-volume>${previousSummary.length} chars, pressure=${pressure}</summary-volume>\n${previousSummary}`;
	return { fed, pressure };
}
