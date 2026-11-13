/**
 * remodel-core — tab_remodel（DESIGN-final「开放设计项补录五」）纯逻辑。
 *
 * 运行时换当前会话模型：origin 工具经 ctl 直通 tab 扩展，tab 侧用
 * ctx.modelRegistry 目录把用户给的模型名解析成 Model 对象后调 pi.setModel
 * （pi 扩展 API 现成入口，实测 types.d.ts:1274——不改新会话默认值）。
 * 本模块只做名字解析（可单测），registry 读取与 setModel 接线在 index.ts。
 */

import { modelSearchSpec } from "../dispatch/model.ts";

/** 目录条目的最小形状（真实 Model<Api> 含更多字段，此处只依赖寻址两字段）。 */
export interface RegistryModelLike {
	provider: string;
	id: string;
}

export type ThinkingLevelName = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export type ResolveModelResult<T extends RegistryModelLike> =
	| { ok: true; model: T; thinkingLevel?: ThinkingLevelName }
	| { ok: false; error: string };

/**
 * 把 `--model` 风格的名字解析为目录条目：
 * - `provider/id` 精确寻址；否则按 id 精确匹配，歧义时优先当前 provider；
 * - 可选 `:level` 后缀（sonnet:high）随结果返回，由调用方在换模型后应用
 *   （pi 的 setThinkingLevel 会自行 clamp 到模型能力）。
 */
export function resolveRegistryModel<T extends RegistryModelLike>(
	models: readonly T[],
	spec: string,
	currentProvider?: string,
): ResolveModelResult<T> {
	const raw = spec.trim();
	if (!raw) return { ok: false, error: "remodel requires a non-empty model name" };
	const base = modelSearchSpec(raw);
	let thinkingLevel: ThinkingLevelName | undefined;
	if (base !== raw) {
		const suffix = raw.slice(base.length + 1).trim().toLowerCase();
		if (!THINKING_LEVELS.includes(suffix)) {
			return { ok: false, error: `invalid thinking level suffix ":${suffix}" (expected one of ${THINKING_LEVELS.join("/")})` };
		}
		thinkingLevel = suffix as ThinkingLevelName;
	}
	if (!base) return { ok: false, error: "remodel requires a model name" };

	const slash = base.indexOf("/");
	const matches =
		slash > 0
			? models.filter((m) => m.provider === base.slice(0, slash) && m.id === base.slice(slash + 1))
			: models.filter((m) => m.id === base);
	if (matches.length === 0) {
		return { ok: false, error: `model "${base}" not found in this session's model catalog` };
	}
	let picked = matches[0];
	if (matches.length > 1) {
		const preferred = currentProvider ? matches.find((m) => m.provider === currentProvider) : undefined;
		if (preferred) picked = preferred;
		else
			return {
				ok: false,
				error: `model id "${base}" is ambiguous across providers (${matches.map((m) => `${m.provider}/${m.id}`).join(", ")}); address it as provider/id`,
			};
	}
	return { ok: true, model: picked, ...(thinkingLevel ? { thinkingLevel } : {}) };
}
