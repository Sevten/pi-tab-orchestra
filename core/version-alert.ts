/**
 * 陈旧进程告警（补录四十，2026-11-17 用户拍板：只允许**进程内**路径，外部 cron/timer
 * 探针明确否决）。
 *
 * 挂点 = 下行落地/领取（`onDownlink`）：信封自带发方 `sender.version`，本进程手上有
 * `LOADED_CODE_VERSION`（模块首载冻结 = 实际在跑的代码），磁盘此刻版本现算一次即可
 * 比对。判定本身是纯函数（`inspectDownlinkVersion`，在 watchdog.ts），本模块只负责
 * 「呈现 + 每进程一次」的节流：同一进程内反复收下行不该刷屏（挂点的天然频率是每次
 * 下行，而版本漂移是进程级事实，一次说清就够）。
 *
 * 失败的呈现通道与 watchdog 版本漂移通知同源（`pi.sendMessage` customType tab-counts，
 * triggerTurn:false）——不唤醒回合、不抢对话，只让用户看见事实。
 */

import { computeCodeVersion, LOADED_CODE_VERSION } from "./version.ts";
import { inspectDownlinkVersion } from "../watchdog/watchdog.ts";
import type { DownlinkEnvelope } from "./tab-env.ts";

/** 每进程一次（模块级；进程重载即重置——那正是漂移被修好的方式）。 */
let notified = false;

/** 测试隔离：清空「已告警」标记。 */
export function resetVersionAlertOnce(): void {
	notified = false;
}

/**
 * 下行落地时的版本指纹比对（调用方：handlers 的 onDownlink）。
 * 返回判定结果（供测试/日志），`notify` 只在检测到陈旧且本进程尚未告警过时调用一次。
 */
export function reportDownlinkVersionDrift(
	dl: Pick<DownlinkEnvelope, "sender">,
	deps?: {
		loaded?: string;
		onDisk?: () => string;
		notify?: (msg: string) => void;
		log?: (msg: string) => void;
	},
): ReturnType<typeof inspectDownlinkVersion> {
	const loaded = deps?.loaded ?? LOADED_CODE_VERSION;
	const onDisk = (deps?.onDisk ?? (() => computeCodeVersion()))();
	const verdict = inspectDownlinkVersion(dl.sender?.version, loaded, onDisk);
	deps?.log?.(verdict.detail);
	if (!verdict.stale || notified) return verdict;
	notified = true;
	deps?.notify?.(verdict.detail);
	return verdict;
}
