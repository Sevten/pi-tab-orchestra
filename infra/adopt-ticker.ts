/**
 * auto-adopt ticker — 「默认全纳管」的常驻认领回路（补录四十七，2026-11-18）。
 *
 * 形状与 idle/exit 看门狗同构：*纯装配在 infra（adopt-auto.ts），接线在
 * handlers.session_start*。每个 pi 进程（origin 席、PM 席、工人席都一样——
 * 「默认纳管」是场所级语义，不按席位分）启动后每 `ADOPT_TICK_MS`（15s）跑一拍：
 *
 *   扫 tmux → 过滤（非死/pi·node/不在册/非本席/不在排除清单）→ 逐个
 *   registry.adoptIfAbsent（锁内 set-if-absent，多实例并发只有一个赢家）
 *   → 赢家写 system(subtype=auto-adopt) 事件 → 看板多一行「自动」。
 *
 * 频率上限与理由见 adopt-auto.ts（ADOPT_TICK_MS / ADOPT_MAX_PER_TICK）：
 * 认领要跨进程写 registry + 落事件，不是纯读；首拍之后绝大多数 tick 是空扫
 * （一次 tmux list-windows），成本可忽略。
 *
 * 硬约束：本席永不自认领（currentWindowId 作 excludeWindowId 传下去）；任何
 * 一拍失败只记 debug，绝不抛出（扩展其它面照常工作）。
 */

import { debugLog } from "../core/debug.ts";
import type { WindowInfo } from "./tabs.ts";
import { emitEvent } from "../core/events.ts";
import type { TabRecord } from "../domain/ownership.ts";
import { adoptAuto, ADOPT_TICK_MS, loadUnmanagedConfig, type AdoptStepResult } from "./adopt-auto.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";

export interface AutoAdoptHandle {
	/** 立即跑一拍（测试/首次启动用）。返回本拍结果。 */
	tick(): Promise<AdoptStepResult>;
	stop(): void;
}

export interface AutoAdoptOptions {
	listWindows(): Promise<WindowInfo[]>;
	currentWindowId(): Promise<string | undefined>;
	adoptIfAbsent(record: TabRecord): boolean;
	patch(windowId: string, fields: Partial<TabRecord>): TabRecord | undefined;
	registryWindows(): string[];
	/** 会话线索（ctl 认窗；可选）。 */
	sessionHint?(windowId: string): Promise<{ sessionId?: string; sessionFile?: string } | undefined>;
	/** 单拍上限覆盖（测试/首次爆发）。 */
	maxPerTick?: number;
	/** 认领成功后的通知面（可选；写卡/状态行由调用方决定）。 */
	onAdopted?(adopted: TabRecord[]): void;
	log?: (tag: string, msg: string) => void;
	stateRoot?: string;
	env?: Record<string, string | undefined>;
}

export type AutoAdoptProject = (window: { windowId: string; currentPath: string }) => string;

export function startAutoAdopt(
	opts: AutoAdoptOptions,
	projectOfWindow: AutoAdoptProject = (w) => w.currentPath,
): AutoAdoptHandle {
	const log = opts.log ?? ((tag: string, msg: string) => debugLog(tag, msg));
	let timer: ReturnType<typeof setInterval> | undefined;
	let running = false;

	const tick = async (): Promise<AdoptStepResult> => {
		if (running) return { adopted: [], deferred: [], skipped: "in-flight", warnings: [] };
		running = true;
		try {
			const result = await adoptAuto({
				listWindows: opts.listWindows,
				currentWindowId: opts.currentWindowId,
				adoptIfAbsent: opts.adoptIfAbsent,
				patch: opts.patch,
				registryWindows: opts.registryWindows,
				...(opts.sessionHint ? { sessionHint: opts.sessionHint } : {}),
				...(opts.maxPerTick !== undefined ? { maxPerTick: opts.maxPerTick } : {}),
				...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}),
				...(opts.env ? { env: opts.env } : {}),
				emit: (record, at) => {
					const project = projectOfWindow({ windowId: record.windowId, currentPath: record.project });
					try {
						emitEvent(
							{
								type: "system",
								subtype: "auto-adopt",
								tab: record.label,
								...(record.sessionId ? { sessionId: record.sessionId } : {}),
								...(project ? { project } : {}),
								windowId: record.windowId,
								source: "auto-adopt",
								hasSessionHint: Boolean(record.sessionId),
								by: "auto-adopt-tick",
								at,
							},
							{},
						);
					} catch (err) {
						log("[pi-project-switcher auto-adopt]", `event write failed for ${record.windowId}: ${String(err)}`);
					}
				},
			});
			for (const w of result.warnings) log("[pi-project-switcher auto-adopt]", w);
			if (result.adopted.length > 0) {
				log(
					"[pi-project-switcher auto-adopt]",
					`adopted ${result.adopted.length} window(s): ${result.adopted.map((r) => r.windowId).join(", ")}` +
						(result.deferred.length ? ` (+${result.deferred.length} deferred to next tick)` : ""),
				);
				try {
					opts.onAdopted?.(result.adopted);
				} catch {
					/* 通知面失败不影响认领本身 */
				}
			}
			return result;
		} catch (err) {
			log("[pi-project-switcher auto-adopt]", `tick failed: ${err instanceof Error ? err.message : String(err)}`);
			return { adopted: [], deferred: [], warnings: [] };
		} finally {
			running = false;
		}
	};

	timer = setInterval(() => {
		void tick();
	}, ADOPT_TICK_MS);
	(timer as { unref?: () => void }).unref?.();

	return {
		tick,
		stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
	};
}

/** 排除清单的现势视图（工具面/命令/看板共用；每次调用重读，/detach 立即生效）。 */
export function currentUnmanaged(stateRoot?: string): ReturnType<typeof loadUnmanagedConfig> {
	return loadUnmanagedConfig(process.env, stateRoot ?? resolveStateRoot());
}
