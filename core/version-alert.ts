/**
 * 陈旧进程告警（补录四十）——**不得站在投递主路径上**（补录四十五修正）。
 *
 * 挂点 = 下行落地/领取（`onDownlink`）：信封自带发方 `sender.version`，本进程手上有
 * `LOADED_CODE_VERSION`（模块首载冻结 = 实际在跑的代码），与磁盘版本比一次即可。
 * 判定本身是纯函数（`inspectDownlinkVersion`，在 watchdog.ts）；本模块只负责
 * 「呈现 + 每进程一次」的节流。
 *
 * ## 硬纪律（2026-11-18 实测事故后立的规矩）
 *
 * 下行队列旧实现为**消费即删**：`startPolling` 的 tick 里 `onDownlink(dl)` 返回后
 * 立即 `discardDownlink`。2026-11-20 真机事故（route 信被 compaction 吞、会话零
 * 落地零对账）后已改为**注入事务化**（delivery/downlink-transaction.ts）：
 * `onDownlink` 返回 "consumed" 才删文件；"retry" 文件保留下一 tick 幂等重注入。
 * 因此旧硬纪律「回内抛错 = 永久丢失」已解除，但注入优先/不阻塞/不抛的约束
 * 仍然成立——前置工作失败照样拖住注入，只是不再丢信。
 *
 * 早期实现在注入**之前**同步调 `computeCodeVersion()`（`execFileSync("git")`，
 * timeout 3s）。git 变慢/索引锁/异常时整条注入被拖住或跳过，实测表现为
 * 「kickoff did not self-pick (old extension?) → pasted as fallback」。
 *
 * 现行约束：
 *  ① **注入优先**：调用方必须先 `sendUserMessage` 注入，再调本模块（见 handlers）。
 *  ② **绝不阻塞**：本模块所有工作放进 `setImmediate`，返回 void。
 *  ③ **绝不抛出**：内部全 try/catch，失败只留 debug 日志。
 *  ④ **磁盘版本进程内缓存**：同一进程的磁盘版本不会变（变了要重载 pi），
 *     首次算一次即可——避免每条下行都 fork 一次 git。
 */

import { computeCodeVersion, LOADED_CODE_VERSION } from "./version.ts";
import { inspectDownlinkVersion } from "../watchdog/watchdog.ts";
import type { DownlinkEnvelope } from "./tab-env.ts";

/** 每进程一次（模块级；进程重载即重置——那正是漂移被修好的方式）。 */
let notified = false;

/** 磁盘版本缓存（惰性；进程内不变）。 */
let cachedOnDisk: string | undefined;

/** 测试隔离：清空「已告警」标记与版本缓存。 */
export function resetVersionAlertOnce(): void {
	notified = false;
	cachedOnDisk = undefined;
}

/** 磁盘版本（进程内缓存；计算失败不缓存，下次再试）。 */
function onDiskVersionCached(): string {
	if (cachedOnDisk !== undefined) return cachedOnDisk;
	const v = computeCodeVersion();
	if (v !== "unknown") cachedOnDisk = v; // unknown = 测不出，不缓存，下次重试
	return v;
}

/**
 * 下行落地后的版本指纹比对（调用方：handlers 的 onDownlink，**必须在注入之后调用**）。
 *
 * 同步只做零成本判断（版本比较 + 节流判定），重活（磁盘版本计算 + 通知）放进
 * `setImmediate`：即便 git 卡住也不会拖住下一轮 mailbox tick。
 *
 * 返回值仅供测试与日志（注入路径不使用它）。
 */
export function reportDownlinkVersionDrift(
	dl: Pick<DownlinkEnvelope, "sender">,
	deps?: {
		loaded?: string;
		onDisk?: () => string;
		notify?: (msg: string) => void;
		log?: (msg: string) => void;
	},
): void {
	try {
		const loaded = deps?.loaded ?? LOADED_CODE_VERSION;
		const senderVersion = dl.sender?.version;
		// 零成本短路：发方没声明版本时，只有「进程内已缓存了磁盘版本且与加载版不同」
		// 才值得继续；否则直接结束（绝大多数下行走这条，不产生任何 IO）。
		if (!senderVersion && cachedOnDisk !== undefined && !versionDifferQuick(loaded, cachedOnDisk)) return;
		setImmediate(() => {
			try {
				const onDisk = (deps?.onDisk ?? onDiskVersionCached)();
				const verdict = inspectDownlinkVersion(senderVersion, loaded, onDisk);
				deps?.log?.(verdict.detail);
				if (!verdict.stale || notified) return;
				notified = true;
				deps?.notify?.(verdict.detail);
			} catch (err) {
				/* ③ 绝不抛出：检测失败只留日志，永不影响投递 */
				deps?.log?.(`version check failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		});
	} catch (err) {
		deps?.log?.(`version check failed (sync): ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** 版本差异快速判断（与 versionsDiffer 同口径但不做异常处理——调用方已包 try）。 */
function versionDifferQuick(a: string, b: string): boolean {
	return a.replace(/\+dirty$/, "") !== b.replace(/\+dirty$/, "");
}
