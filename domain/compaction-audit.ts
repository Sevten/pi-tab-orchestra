/**
 * compaction-audit — 机械防丢出口审计层（2026-11-24 用户拍板「恢复吸收」单）。
 *
 * 用户在 /unified 对齐 /compact（03f7379）后实测，决定恢复旧分拣员管线中唯一有
 * 复用价值的「机械防丢审计」，但红线严明：
 * ① 摘要内核（native compact() 调用、prompt 面、七段结构、字数自由度）零改动——
 *    审计是出口旁路观察员，不是门卫；
 * ② 旧病灶绝不复发：逐条申报 / 字数钳制 / 重新分拣 / clamp 降级一律不恢复；
 *    本模块零 LLM、纯机械核对、任何情况下不触发重新生成/拦截失败/正文改写。
 *
 * 机制两件：
 * ① 硬坐标 verbatim 出口断言：extractRetainSet（与 compaction-convergence 同源）
 *    提取上一张摘要的路径/commit/分支 id，逐个在新摘要全文查找；缺失的机械补一段
 *    `<lost-coords>` 附录（只增不改正文）。
 * ② 普通条目着落核对（宽容口径）：从上一张摘要提取实质条目，用 entriesSimilar
 *    宽容匹配（考古 9a55e04 旧分拣审计③，改造为骨架段名解耦的通用版：相等/互含/
 *    公共前缀/字符二元组 Dice）在新摘要全文（含 Turn Context/附录段）找相似着落。
 *    双轮升级权衡（设计拍板，写死在此）：首轮丢失只记日志+统计，不进卡——卡面干净
 *    是 /compact 水准的一部分，且首轮「丢失」多半是收敛指令下的合法折叠/指针化
 *    （假阳代价：污染卡面）；连续两轮都无着落才升级 `<lost-items>` 附录段列出，
 *    给下一轮摘要 LLM 的可见信号（此时多半是真丢，假阴代价已用一轮观察换证据）。
 * ③ TTL 超期标注不恢复（无毕业段）；永不阻断（本模块无返回失败通路，异常静默）。
 *
 * 红线：纯函数 + 会话级 miss 计数内存态（不落盘、不进状态目录）；零 IO、零 LLM。
 */

import { extractRetainSet, type RetainSet } from "./compaction-convergence.ts";

/* ── 宽容匹配（考古 9a55e04 board-core entriesSimilar，段名解耦通用版） ── */

export const ENTRY_SIMILARITY_MIN = 0.45;

function grams(s: string): Set<string> {
	const t = s.replace(/[\s\p{P}]/gu, "");
	const out = new Set<string>();
	for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
	return out;
}

/** 字符二元组 Dice 系数（0..1）。 */
export function bigramDice(a: string, b: string): number {
	const A = grams(a);
	const B = grams(b);
	if (A.size === 0 || B.size === 0) return 0;
	let inter = 0;
	for (const g of A) if (B.has(g)) inter++;
	return (2 * inter) / (A.size + B.size);
}

/**
 * 两条条目是否「同一件事的两种措辞」（宽容口径，任一命中即有着落）：
 * ①归一化相等；②互含且较短方 ≥4 字；③公共前缀 ≥8 字；④Dice ≥ 阈值。
 */
export function entriesSimilar(a: string, b: string, threshold = ENTRY_SIMILARITY_MIN): boolean {
	const na = a.replace(/[\s\p{P}]/gu, "");
	const nb = b.replace(/[\s\p{P}]/gu, "");
	if (!na || !nb) return false;
	if (na === nb) return true;
	if ((na.includes(nb) || nb.includes(na)) && Math.min(na.length, nb.length) >= 4) return true;
	let prefix = 0;
	while (prefix < na.length && prefix < nb.length && na[prefix] === nb[prefix]) prefix++;
	if (prefix >= 8) return true;
	return bigramDice(na, nb) >= threshold;
}

/* ── 上一张摘要的实质条目提取（宽容机械口径） ── */

/** 段头行：七段结构标题或短冒号头（非条目）。 */
function isHeaderLike(line: string): boolean {
	const t = line.replace(/^[#\s*-]+/, "").trim();
	if (!t) return true;
	if (/[:：]$/.test(t) && t.length <= 30) return true;
	// 七段结构标题（含 ## 前缀或裸标题）
	if (/^(Goal|Constraints( & Preferences)?|Progress|Key Decisions|Next Steps|Critical Context|目标|约束|偏好|进度|关键决定|后续步骤|关键上下文)\b/i.test(t) && t.length <= 40) return true;
	return false;
}

/** 从摘要提取实质条目（bullet/编号行，剥壳归一；零 LLM）。 */
export function extractSummaryItems(summary: string): string[] {
	const items: string[] = [];
	let inSkip = false;
	for (const raw of summary.split("\n")) {
		const line = raw.trim();
		// 机械段/附录段块级跳过：<read-files>、<modified-files>、<lost-coords>、
		// <lost-items>、<summary-volume> 与 Turn Context 段内容不按实质条目核对
		//（坐标另走 retainSet；审计附录自身产出的条目也不得参与下一轮条目核对）。
		if (/<(read-files|modified-files|lost-coords|lost-items|summary-volume)>/.test(line)) {
			inSkip = !line.includes("</");
			continue;
		}
		if (inSkip) continue;
		if (/^Turn Context/.test(line)) continue; // 标头行本身非条目；段体按普通行参与着落查找
		const m = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
		if (!m) continue;
		const body = m[1].replace(/\s*⚠️[^\s]*\s*$/, "").trim();
		if (body.length < 6) continue; // 过短碎片不按条目核对（假阳控制）
		if (isHeaderLike(body)) continue;
		items.push(body);
	}
	return items;
}

/** 逐行查找着落：条目在新摘要任一行（含 Turn Context/附录段）有相似着落即命中。 */
export function hasLanding(item: string, newSummary: string): boolean {
	for (const line of newSummary.split("\n")) {
		if (line.trim().length < 4) continue;
		if (entriesSimilar(item, line)) return true;
	}
	return false;
}

/* ── 出口审计主体 ── */

/** 硬坐标缺失核对（纯函数）：上一张 retainSet 中未在新摘要全文出现的坐标。 */
export function findMissingCoords(previousSummary: string, newSummary: string): RetainSet {
	const r = extractRetainSet(previousSummary);
	const pick = (arr: string[]) => arr.filter((c) => !newSummary.includes(c));
	return { paths: pick(r.paths), commits: pick(r.commits), ids: pick(r.ids) };
}

/** 未着落条目核对（纯函数）：上一张实质条目在新摘要全文找不到相似着落的清单。 */
export function findUnlandedItems(previousSummary: string, newSummary: string): string[] {
	return extractSummaryItems(previousSummary).filter((it) => !hasLanding(it, newSummary));
}

/** 审计结果（appendix = "" 表示零附录，摘要正文逐字节未动）。 */
export interface ExitAuditResult {
	/** 硬坐标缺失（已补进 <lost-coords> 附录）。 */
	lostCoords: RetainSet;
	/** 连续两轮无着落、升级 <lost-items> 的条目。 */
	lostItems: string[];
	/** 首轮丢失（仅日志+统计，不进卡）。 */
	firstLossItems: string[];
	/** 机械附录文本（含前导换行；空串 = 无附录）。 */
	appendix: string;
}

/** 条目 miss 计数内存态（会话级；无会话 id 用全局键——单进程单席足够）。 */
const missCounts = new Map<string, number>();
const MISS_STATE_CAP = 500;

function bumpMiss(item: string, landed: boolean): number {
	const key = item.slice(0, 120);
	if (landed) {
		missCounts.delete(key);
		return 0;
	}
	const n = (missCounts.get(key) ?? 0) + 1;
	missCounts.set(key, n);
	// 内存态封顶：超限时丢弃最旧一半（防无界增长；审计是旁路，容忍有损）
	if (missCounts.size > MISS_STATE_CAP) {
		const keys = [...missCounts.keys()].slice(0, Math.floor(MISS_STATE_CAP / 2));
		for (const k of keys) missCounts.delete(k);
	}
	return n;
}

/** 测试/会话切换用：清空 miss 计数态。 */
export function resetAuditState(): void {
	missCounts.clear();
}

const LOST_COORDS_RE = /<(read-files|modified-files|lost-coords|lost-items|summary-volume)|Turn Context/;

/**
 * 出口审计（unified 落卡前调用；零 LLM、永不阻断、只增不改正文）。
 * previousSummary 为空 = 首次压缩，无对象可核对，零附录。
 * appendOnly：返回值只含「原摘要 + 可选机械附录」的拼接结果，调用方拿 result.summary
 * 直接用；审计内部任何异常都被吞掉（静默返回原摘要）——审计绝不阻断压缩。
 */
export function auditCompactionExit(previousSummary: string, newSummary: string): ExitAuditResult & { summary: string } {
	const empty: ExitAuditResult = {
		lostCoords: { paths: [], commits: [], ids: [] },
		lostItems: [],
		firstLossItems: [],
		appendix: "",
	};
	if (!previousSummary.trim() || !newSummary.trim()) return { ...empty, summary: newSummary };
	try {
		// ① 硬坐标 verbatim 断言
		const lostCoords = findMissingCoords(previousSummary, newSummary);
		// ② 宽容条目着落核对 + 双轮升级（权衡见文件头注）
		const unlanded = findUnlandedItems(previousSummary, newSummary);
		const lostItems: string[] = [];
		const firstLossItems: string[] = [];
		for (const it of unlanded) {
			if (bumpMiss(it, false) >= 2) lostItems.push(it);
			else firstLossItems.push(it);
		}
		// 有着落的条目清零计数（下轮再丢从 1 数起）
		for (const it of extractSummaryItems(previousSummary)) {
			if (!unlanded.includes(it)) bumpMiss(it, true);
		}
		// ③ 机械附录（只增不改正文；段内行不参与下轮条目核对——由 SKIP 口径保证）
		const parts: string[] = [];
		const coordsFlat = [
			...lostCoords.paths.map((p) => `路径 ${p}`),
			...lostCoords.commits.map((c) => `commit ${c}`),
			...lostCoords.ids.map((i) => `id ${i}`),
		];
		if (coordsFlat.length) {
			parts.push(`<lost-coords>以下硬坐标在上一张摘要中存在、本次摘要全文未出现（机械核对，非正文改写）：`, ...coordsFlat.map((s) => `- ${s}`), `</lost-coords>`);
		}
		if (lostItems.length) {
			parts.push(`<lost-items>以下条目连续两轮摘要无相似着落（宽容匹配口径；请确认其去向或恢复要点）：`, ...lostItems.map((s) => `- ${s}`), `</lost-items>`);
		}
		const appendix = parts.length ? `\n${parts.join("\n")}` : "";
		return { lostCoords, lostItems, firstLossItems, appendix, summary: newSummary + appendix };
	} catch {
		// 永不阻断：审计异常静默，原摘要原样返回
		return { ...empty, summary: newSummary };
	}
}

/** 判断一段文本是否处于审计附录/机械段（下轮条目提取跳过用；导出供测试）。 */
export function isAuditBlockLine(line: string): boolean {
	return LOST_COORDS_RE.test(line);
}
