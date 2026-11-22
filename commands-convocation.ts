/**
 * commands-convocation — M4：`/route` 用户命令（召集制显式触发档，补录六十二
 * 拍板三档之一·短期档，2026-11-20）。
 *
 * - 执行 = 携带信封召集目标席位：信封由用户在命令参数里给（`/route <目标> <信封>`），
 *   机械层复用 route 工具同一 deps 管线（runRoute；解析/供给/面包屑/焦点全同）；
 * - 参数补全：目标名（label 精确/唯一前缀）与 registry 项目清单（knownProjects），
 *   经 registerCommand 的 getArgumentCompletions 提供；
 * - 目标缺省 = 只列候选（教学：告诉用户怎么用）；信封缺省 = 显式报错指路 go
 *   （「route 了但没带话」在机械上不可表达，与 route 工具同口径）。
 *
 * overlay 席位选择面板 = 中期档 stretch goal（拍板可不做）；输入框内联 @ 属上游
 * feature request，不在本单。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { notifyQuiet } from "./core/ui-util.ts";
import type { ExtensionState } from "./context.ts";
import type { RouteDeps } from "./tools/route.ts";
import { runRoute } from "./tools/route.ts";

type CommandCtx = ExtensionCommandContext;

export function registerConvocationCommands(
	pi: ExtensionAPI,
	s: ExtensionState,
	deps: { depsFor: (ctx: CommandCtx) => RouteDeps },
): void {
	pi.registerCommand("route", {
		description: "召集目标项目席位（携带信封的 route；用法 /route <项目> <信封>）",
		getArgumentCompletions: (argumentPrefix: string) => {
			const known = new Map<string, string>();
			try {
				for (const t of s.registry.load()) {
					known.set(t.project, t.label);
				}
			} catch {
				/* registry 读失败 → 空候选（不猜） */
			}
			const p = argumentPrefix.toLowerCase();
			const items = [...known.entries()]
				.filter(([project, label]) => !p || project.toLowerCase().includes(p) || label.toLowerCase().includes(p))
				.slice(0, 20)
				.map(([project, label]) => ({
					value: project,
					label,
					description: project,
				}));
			return items.length > 0 ? items : null;
		},
		handler: async (args: string, ctx: CommandCtx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				// 无参教学：列 registry 项目候选 + 用法（机械投影，零 LLM）。
				const known = new Map<string, string>();
				try {
					for (const t of s.registry.load()) known.set(t.project, t.label);
				} catch {
					/* 不猜 */
				}
				const lines = [...known.entries()]
					.slice(0, 20)
					.map(([project, label]) => `  ${label} — ${project}`);
				notifyQuiet(
					ctx,
					`用法：/route <项目路径或 label> <信封正文>（召集 = 携带三段信封把目标席位请进对话）\n` +
						(lines.length ? `在册项目：\n${lines.join("\n")}` : "registry 暂无在册项目。"),
					"info",
				);
				return;
			}
			// 目标 = 第一个空白前段；其余 = 信封（用户原话，verbatim，不增删改写）。
			const m = trimmed.match(/^(\S+)\s+([\s\S]+)$/);
			if (!m) {
				notifyQuiet(
					ctx,
					"route 需要携带信封（用户原话/任务/交接说明）；纯切现场用 go。用法：/route <目标> <信封正文>",
					"warning",
				);
				return;
			}
			const outcome = await runRoute(deps.depsFor(ctx), {
				target: m[1],
				message: m[2],
				// 回发弹确认（2026-11-22）：用户命令由用户本人发起（无静默 agent 失误
				// 风险），显式确认放行，不吃确认门。
				confirm: true,
			});
			notifyQuiet(ctx, outcome.message, outcome.ok ? "info" : "error");
		},
	});
}
