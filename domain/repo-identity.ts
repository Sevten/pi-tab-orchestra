/**
 * repo-identity — path & identity nesting-unification primitives
 * (path-identity-unify taskbook, 2026-12-04).
 *
 * SCOPE (narrowed, project-manifest leg 3): this module answers REPO identity
 * only — "same git repo" (dir-lock's worktree ⇄ main-repo unification). It is
 * NOT for project ownership: which project a path belongs to is decided by
 * the hub declaration (domain/project-manifest.ts projectOf). Call sites of
 * sameRepo are a closed set (dir-lock + the two gate-1-whitelisted fallbacks).
 *
 * 病根（三实证收敛，任务书 docs/TASKBOOK-path-identity-unify.md）：全仓路径判定
 * 做字面值/前缀相等，无「枢纽根 ⇄ code/ 子目录 ⇄ worktree」嵌套归一——
 * ① callerIsProjectPm 精确相等恒 false（PM 钉枢纽根、spawn 目标 code/）；
 * ② bash 护栏把本仓 worktree 判「目标属其他项目」（20 连拦）；
 * ③ dir-lock 字面值绕锁（§96 甲方案）。
 *
 * 归一语义（sameRepo，repo identity only）：
 *  1. 先解析仓身份：git rev-parse（--git-common-dir + --show-toplevel 一次取回）；
 *     解析失败（非 git / git 不可用 / 路径不存在）回退目录级规范化（realpath，
 *     失败再退 strip 尾斜杠）。
 *  2. 同仓判据（任一命中即同仓）：
 *     a. 身份签名交集（git common dir 相等 = 真同仓，worktree⇄主仓靠它归一）；
 *     b. 目录级嵌套前缀（目录边界前缀关系，枢纽根⇄code/ 靠它归一）。
 *  歧义 fail-closed 纪律在消费点侧：判定不明确（解析失败）时回退保守前缀，
 *  消费点（护栏/门禁）对「不一致」一律拒绝优先。
 *
 * 纯度：git 调用与 realpath 经注入（同步 runner 给护栏纯函数用，异步 runner 给
 * dir-lock 排队面用，复用 domain/evidence.ts GitRunner 口径）；默认 runner 带进程级
 * 签名缓存（仓身份进程内静态，防 bash 热路径反复 exec）。
 */
import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { GitRunner } from "./evidence.ts";

/**
 * 文件型目标归一（sig-file-fix 单，2026-12-06）：路径存在且是文件 → 取 dirname。
 * 仓身份是目录概念；read/write/edit 的 path 是文件，直接对文件跑 git 必失败，
 * 回落 dir 签名用的是文件本身 → 嵌套前缀判定恒 false → M1 误拦。不存在 → 原样
 * （回落逻辑照旧不猜）。
 */
function fileToDir(p: string): string {
	try {
		return statSync(p).isFile() ? dirname(p) : p;
	} catch {
		return p;
	}
}

export const stripPath = (p: string): string => p.replace(/[\\/]+$/, "") || "/";

export interface SameRepoDeps {
	/** 同步 git runner：返回 stdout 或 null（失败）。缺省 = execFileSync 真跑。 */
	git?: (args: string[], cwd: string) => string | null;
	realpath?: (p: string) => string;
}

export interface SameRepoAsyncDeps {
	git: GitRunner;
	realpath?: (p: string) => string;
}

const defaultRealpath = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};

/** 默认同步 git runner（真跑；失败 → null，不猜）。 */
function defaultGit(args: string[], cwd: string): string | null {
	try {
		return execFileSync("git", ["-C", cwd, ...args], {
			timeout: 5000,
			maxBuffer: 1 << 20,
			encoding: "utf8",
			// slug 撞名回归修复单（2026-12-05）：stderr 吃掉——同步 exec 缺省把子进程
			// stderr 直通父进程，git 对不存在目录的 `fatal: cannot change to …` 曾经
			// stderr 直漏到 /tab-board 下方（现象 2 实证）。对齐 core/version.ts 既有做法。
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
}

/** 一次 rev-parse 同时取回 common dir 与 toplevel（顺序 = 参数顺序）。 */
const REV_PARSE_ARGS = ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"];

/** 目录级规范化：realpath 优先，失败退 strip（目录消失不猜）。 */
function normalizeDir(p: string, realpath: (p: string) => string): string {
	const s = stripPath(p);
	try {
		return realpath(s);
	} catch {
		return s;
	}
}

/**
 * 解析 rev-parse 输出为身份签名：["git:<commonDir>", "dir:<toplevel>"]。
 * common dir 相对路径（老 git 不认 --path-format）按 cwd 拼绝对。
 */
export function signatureFromGitOutput(
	cwd: string,
	stdout: string,
	realpath: (p: string) => string = defaultRealpath,
): string[] {
	const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
	if (lines.length < 2) return [];
	let [common, top] = lines;
	if (!common.startsWith("/")) common = stripPath(cwd) + "/" + common.replace(/[\\/]+$/, "");
	return ["git:" + realpath(common), "dir:" + realpath(top)];
}

/** 回退签名（非 git / git 失败）：仅目录级规范化一项。 */
export function fallbackSignature(
	dir: string,
	realpath: (p: string) => string = defaultRealpath,
): string[] {
	return ["dir:" + normalizeDir(dir, realpath)];
}

/** 默认 runner 的进程级签名缓存（仓身份进程内静态；仅缓存真跑结果）。 */
const defaultSigCache = new Map<string, string[]>();

/** 同步解析目录身份签名（git → 回退目录规范化）。 */
export function repoSignature(dir: string, deps?: SameRepoDeps): string[] {
	const d = stripPath(fileToDir(dir));
	if (!d || d === "/") return ["dir:/"];
	if (!deps?.git) {
		const hit = defaultSigCache.get(d);
		if (hit) return hit;
	}
	const realpath = deps?.realpath ?? defaultRealpath;
	const out = deps?.git
		? (() => {
				const stdout = deps.git!(REV_PARSE_ARGS, d);
				return stdout ? signatureFromGitOutput(d, stdout, realpath) : fallbackSignature(d, realpath);
			})()
		: (() => {
				const stdout = defaultGit(REV_PARSE_ARGS, d);
				const sig = stdout ? signatureFromGitOutput(d, stdout, realpath) : fallbackSignature(d, realpath);
				defaultSigCache.set(d, sig);
				return sig;
			})();
	return out;
}

/** 异步解析目录身份签名（注入 GitRunner，同 parse 口径；无缓存）。 */
export async function repoSignatureAsync(dir: string, deps: SameRepoAsyncDeps): Promise<string[]> {
	const d = stripPath(fileToDir(dir));
	if (!d || d === "/") return ["dir:/"];
	const realpath = deps.realpath ?? defaultRealpath;
	try {
		const res = await deps.git(REV_PARSE_ARGS, d);
		const stdout = res?.stdout ?? "";
		return stdout ? signatureFromGitOutput(d, stdout, realpath) : fallbackSignature(d, realpath);
	} catch {
		return fallbackSignature(d, realpath);
	}
}

/** 目录级嵌套前缀（目录边界；任一方向）。 */
function nestedPrefix(a: string, b: string): boolean {
	return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/**
 * sameRepo — repo identity ONLY. Answers "do these two paths live in the
 * same git repo (dir-lock worktree ⇄ main-repo unification)". It is NOT
 * for project ownership: attribution/ownership judgment goes through
 * projectOf (domain/project-manifest.ts, declared identity). Call sites
 * are a closed set enforced by the gate-1 test: dir-lock (declaredRepoRejection)
 * plus the sanctioned undeclared-hub fallbacks in delivery/watchdog.
 */
export function sameRepo(a: string, b: string, deps?: SameRepoDeps): boolean {
	const sa = repoSignature(a, deps);
	const sb = repoSignature(b, deps);
	if (sa.some((x) => sb.includes(x))) return true;
	const dirsA = sa.filter((s) => s.startsWith("dir:")).map((s) => s.slice(4));
	const dirsB = sb.filter((s) => s.startsWith("dir:")).map((s) => s.slice(4));
	return dirsA.some((x) => dirsB.some((y) => nestedPrefix(x, y)));
}

/** 异步版 sameRepo（dir-lock 排队面用；注入 GitRunner；repo identity only, not project ownership）。 */
export async function sameRepoAsync(a: string, b: string, deps: SameRepoAsyncDeps): Promise<boolean> {
	const [sa, sb] = await Promise.all([repoSignatureAsync(a, deps), repoSignatureAsync(b, deps)]);
	if (sa.some((x) => sb.includes(x))) return true;
	const dirsA = sa.filter((s) => s.startsWith("dir:")).map((s) => s.slice(4));
	const dirsB = sb.filter((s) => s.startsWith("dir:")).map((s) => s.slice(4));
	return dirsA.some((x) => dirsB.some((y) => nestedPrefix(x, y)));
}

/* ------------------------------------------------------------------ */
/* 甲方案①（BACKLOG §96）：任务书显式声明目标仓 + 校验                    */
/* ------------------------------------------------------------------ */

/**
 * 声明行提取（纯）：任务书中 `目标仓: <path>` / `改动仓:` / `仓根:` /
 * `Target repo:` 行（冒号或等号，中英冒号均可）。返回声明的路径 token 列表
 * （去引号）；无声明 → 空数组（不校验——强制声明属章程纪律②，机械面只校验
 * 「声明了但不一致」的 fail-closed 面）。
 */
const DECLARED_REPO_RE = /^[ \t]*(?:目标仓|改动仓|改动面|仓根|target repo|repo root)\s*[:：=]\s*(.+)$/gim;

export function extractDeclaredRepos(briefing: string | undefined): string[] {
	if (!briefing) return [];
	const out: string[] = [];
	for (const m of briefing.matchAll(DECLARED_REPO_RE)) {
		const v = m[1].trim().replace(/^["']+|["']+$/g, "").trim();
		if (v) out.push(v);
	}
	return [...new Set(out)];
}

export interface DeclaredRepoDeps {
	git?: (args: string[], cwd: string) => string | null;
	realpath?: (p: string) => string;
}

/**
 * 甲方案①校验（纯，可单测）：任务书显式声明了目标仓 → 每条声明都必须与
 * spawn path 同仓（sameRepo）；任一不一致/不可解析 → 拒绝文案（fail-closed）。
 * 无声明 → undefined（放行；「必须声明」由 CHARTER-PM 派单纪律②把守）。
 */
export function declaredRepoRejection(
	briefing: string | undefined,
	spawnPath: string,
	deps?: DeclaredRepoDeps,
): string | undefined {
	const declared = extractDeclaredRepos(briefing);
	if (declared.length === 0) return undefined;
	for (const d of declared) {
		if (!sameRepo(d, spawnPath, deps)) {
			return (
				`Error: declared repo in task book (${d}) does not resolve to the same repo as spawn path (${spawnPath}) — ` +
				`refusing to dispatch (fail-closed, BACKLOG §96 方案甲). ` +
				`Pass the repo the task actually belongs to as path, or fix the 目标仓 declaration line.`
			);
		}
	}
	return undefined;
}
