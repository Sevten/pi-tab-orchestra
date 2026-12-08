/**
 * 版本戳（2026-11-11 单 4：watchdog 与扩展代码版本对齐）。
 *
 * 背景：watchdog 跑在**每个 origin pi 进程内**（startWatchdog 的 setInterval），
 * pi 重载只影响被重载的那个进程；另一个还活着的旧进程会继续用旧代码发告警
 * （实测：用户重载后仍收到已退役的 `[silent-idle]` 旧格式信）。
 *
 * 因此需要两件事：
 *  1. **加载时自报版本**：模块首次 import 时算一次 `LOADED_CODE_VERSION`
 *     （= 该进程实际加载的代码版本），随每轮 tick 与告警信封一起输出；
 *  2. **运行期对账**：每轮 tick 现算磁盘版本，与加载版不一致 → 说明「进程里的
 *     代码已过期」，watchdog 拒绝再发告警（宁可静默，不可发旧口径噪音）。
 *
 * 版本戳取值 = git 短 SHA（工作树有改动则加 `+dirty`）。非 git 环境（发布包）
 * 退回 package.json 的 version；都拿不到则 `unknown`（unknown 不参与对账，
 * 避免把「测不出来」误判成「版本不一致」）。
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 本模块所在目录 = 扩展代码目录（ESM 默认解析符号链接，即真实仓库路径）。 */
export function extensionDir(): string {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		return process.cwd();
	}
}

function run(cmd: string, args: string[], cwd: string): string | null {
	try {
		return execFileSync(cmd, args, {
			cwd,
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return null;
	}
}

/** 现算一次代码版本（磁盘上此刻的版本）。 */
export function computeCodeVersion(dir: string = extensionDir()): string {
	const sha = run("git", ["rev-parse", "--short=7", "HEAD"], dir);
	if (sha) {
		// 只关心本扩展目录内的改动（仓库可能同时有别的项目在改）
		const dirty = run("git", ["status", "--porcelain", "--", "."], dir);
		return dirty ? `${sha}+dirty` : sha;
	}
	try {
		const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string };
		if (pkg.version) return `v${pkg.version}`;
	} catch {
		/* 无 package.json：走 unknown */
	}
	return "unknown";
}

/** 进程实际加载的代码版本（模块首载冻结；重载 pi 才会变）。 */
export const LOADED_CODE_VERSION = computeCodeVersion();

/** 信号面清单（对外可观测：debug tick 行与文档引用同一常量）。退化模式矩阵单
 *  （2026-12-02）新增 tool-loop / output-repetition（与 watchdog-core SignalKind 同源）。 */
export const WATCHDOG_SIGNAL_KINDS = [
	"err-burst",
	"provider-error",
	"tool-void-burst",
	"out-stuck",
	"turn-hung",
	"tool-loop",
	"output-repetition",
	// watchdog-abn-turn-end 单（2026-12-08）：turn-hung 的李生信号（截断类收尾→idle 盲窗）
	"abn-turn-end",
] as const;

/** 剥掉 `+dirty` 后缀只留提交 SHA（非 SHA 形态的版本戳原样返回）。 */
function shaOnly(v: string): string {
	return v.replace(/\+dirty$/, "");
}

/**
 * 两版本是否「可比且不一致」。**只比提交 SHA，`+dirty` 后缀不参与判定**（P1，
 * 2026-11-11 实证）：dirty 只说明工作树有未提交改动——常常是**另一个 tab 正在改代码**，
 * 与本进程加载的代码是否过期无关。旧口径把 `bdf40da+dirty` 判成与 `bdf40da` 不同，
 * 导致「只要有 tab 在写代码，所有 origin 的 watchdog 同时失明」，而那正是最需要
 * 监督的时段。dirty 仍保留在版本戳里作 debug 展示。unknown 一律视为不可比。
 */
export function versionsDiffer(loaded: string, onDisk: string): boolean {
	const a = shaOnly(loaded);
	const b = shaOnly(onDisk);
	return a !== "unknown" && b !== "unknown" && a !== b;
}
