/**
 * git-state — tool-loop 判据③「零状态变化」的机械取证（退化模式矩阵单，
 * 2026-12-02）：把「HEAD commit + 工作树 diff 规模」折叠成一个签名串。
 *
 * 设计取舍：
 *  - 签名 = `<commit>|<diff条目数>`：无新 commit（commit 不变）∧ 工作树无新
 *    diff 变化（条目数不变）→ 签名相等。矩阵 §四 A6 判据③原文「无新 commit ∧
 *    工作树无新文件/无 diff 变化」——条目数是对「diff 变化」的最小机械近似
 *    （增/删文件与改动条目都会改变它；同条目内改行不算新变化，属保守放宽，
 *    由输出指纹②兜底）。
 *  - 不可得（非 git 目录/git 崩溃）→ 空串：判据③不可证 → 保守不告警。
 *  - 取证有节流：tool-loop 只在重复 ≥5 时才有意义，采样按墙钟限频
 *    （默认 ≥2s 才真跑 git），重复命令风暴下把 git 开销压到常数量级。
 *  - 零副作用、只读；失败静默（观测者不制造新故障面）。
 */

import { execFileSync } from "node:child_process";

/** 节流窗（毫秒）：窗内直接复用上次签名。 */
const SAMPLE_MIN_INTERVAL_MS = 2000;

let lastRunMs = 0;
let lastSig = "";

function runGit(dir: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, { cwd: dir, encoding: "utf8", timeout: 5000 }).trim();
	} catch {
		return null;
	}
}

/**
 * 当前机器状态签名（节流）。形态 `<commit>|<status条目数>`；不可得 = 空串。
 * @param dir 取证目录（tab 的 cwd；缺省 process.cwd()）
 */
export function gitStateSignature(dir?: string): string {
	const now = Date.now();
	if (now - lastRunMs < SAMPLE_MIN_INTERVAL_MS) return lastSig;
	lastRunMs = now;
	const cwd = dir?.trim() || process.cwd();
	const commit = runGit(cwd, ["rev-parse", "--short=7", "HEAD"]);
	if (commit === null) {
		lastSig = "";
		return lastSig;
	}
	const status = runGit(cwd, ["status", "--porcelain"]);
	const lines = status === null ? 0 : status ? status.split("\n").length : 0;
	lastSig = `${commit}|${lines}`;
	return lastSig;
}

/** 测试钩子：重置节流缓存（仅供单测使用）。 */
export function resetGitStateThrottle(): void {
	lastRunMs = 0;
	lastSig = "";
}
