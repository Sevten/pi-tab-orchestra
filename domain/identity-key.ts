/**
 * identity-key — 身份判定键归一原语（identity-key-unify 单，2026-12-05）。
 *
 * 原则（任务书正本 docs/TASKBOOK-identity-key-unify.md）：
 * **sessionId 是身份唯一主键；label / tab 字符串 / windowId / tabId 全部是从属
 * 属性（显示/寻址用），不得作身份对账键。**
 *
 * identityKeyOf({sessionId?, tab?, label?}) → string：
 *   ① sessionId 非空 → 它（主键）；
 *   ② 缺 sessionId 回落 tab 字符串（老事件兼容：deliver/ack 无 sessionId 的
 *      考古事件按 tab 聚合，不丢行——实测全库 1291 条 deliver 覆盖率 100%，
 *      回落纯为鲁棒性）；
 *   ③ 再缺回落 label；全空 → "_"（单例占位，同 fold keyOf 现状）。
 *
 * 纯函数零依赖（不读盘/env/时钟）；fold/聚合/join 各消费点共用本函数，
 * 归一键只有一个出处，不再各处手写 `sessionId ?? tab ?? "_"` 三层链。
 */

export interface IdentityKeyInput {
	sessionId?: string | null;
	tab?: string | null;
	label?: string | null;
}

/** 全空占位（与 projection.fold 的 keyOf 现状同值）。 */
export const IDENTITY_KEY_EMPTY = "_";

/** 非空 trim 字符串，否则 undefined（机械归一，不猜）。 */
function nonEmpty(v: string | null | undefined): string | undefined {
	if (typeof v !== "string") return undefined;
	const t = v.trim();
	return t ? t : undefined;
}

/**
 * 身份归一键（纯函数）：sessionId → tab → label 三层回落，全空 "_"。
 * 语义与 domain/projection.ts fold 的 keyOf 同源（本函数是它的正本）。
 */
export function identityKeyOf(i: IdentityKeyInput): string {
	return (
		nonEmpty(i.sessionId) ??
		nonEmpty(i.tab) ??
		nonEmpty(i.label) ??
		IDENTITY_KEY_EMPTY
	);
}
