/**
 * path-identity-unify 回归锁（2026-12-04，任务书 docs/TASKBOOK-path-identity-unify.md）：
 * 三实证各一锁 + sameRepo 原语单测。
 *
 * 判定面注入缝：convocation/role 的 sameRepo 调用走默认 runner（真 git），
 * 非真 git 目录退化为目录级嵌套前缀——测试 fixture 用 /tmp 真仓（本仓自身 +
 * git init 临时仓）覆盖 git 签名支路；前缀支路用假路径（无 .git → fallback）。
 */
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	sameRepo,
	sameRepoAsync,
	extractDeclaredRepos,
	declaredRepoRejection,
	repoSignature,
} from "../domain/repo-identity.ts";
import { workerSpawnBlockers, callerIsProjectPm } from "../domain/role.ts";
import { convocationToolError, isForeignProject } from "../domain/convocation.ts";
import { resolveLockKey } from "../domain/dir-lock.ts";
import { findSameKeyHolder } from "../domain/dir-queue-wiring.ts";
import type { TabRecord } from "../domain/registry.ts";
import type { GitRunner } from "../domain/evidence.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-pathid-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "path-id-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	rmSync(tmp, { recursive: true, force: true });
});

/** git init 一个最小仓，返回根路径。 */
function initRepo(dir?: string): string {
	const root = dir ?? mkdtempSync(join(tmpdir(), "repo-"));
	execSync(`git init -q ${JSON.stringify(root)} && git -C ${JSON.stringify(root)} commit -q --allow-empty -m init`);
	// manifest leg 2: declare members so projectOf resolves hub/code/worktrees
	// (judgment layer is declaration-only; undeclared hubs are FOREIGN).
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n    - worktrees/*\n---\n\n# test repo\n");
	return root;
}

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/proj/b",
	createdAt: "t",
	...over,
});

/* ---- sameRepo 原语 ------------------------------------------------- */

test("sameRepo · 枢纽根 vs code/ 子目录：真 git 仓嵌套归一为同仓", () => {
	// 用真仓：本测试进程可自由读写 /tmp 仓
	const hub = initRepo();
	const code = join(hub, "code");
	mkdirSync(code, { recursive: true });
	assert.equal(sameRepo(hub, code), true, "枢纽根 ⇄ code/ 子目录同仓");
	// 方向无关
	assert.equal(sameRepo(code, hub), true);
	// 深层子目录
	assert.equal(sameRepo(join(code, "domain"), hub), true);
	rmSync(hub, { recursive: true, force: true });
});

test("sameRepo · worktree vs 主仓：git common-dir 签名归一", () => {
	const main = initRepo();
	execSync(
		`git -C ${JSON.stringify(main)} worktree add -q -b wt-test ${JSON.stringify(join(tmp, "wt"))}`,
	);
	const wt = join(tmp, "wt");
	writeFileSync(join(wt, "f.txt"), "x");
	assert.equal(sameRepo(main, wt), true, "worktree ⇄ 主仓同仓");
	assert.equal(sameRepo(wt, main), true);
});

test("sameRepo · 无关仓不同仓；非 git 路径回退目录规范化", () => {
	const a = initRepo();
	const b = initRepo();
	assert.equal(sameRepo(a, b), false, "两个无关仓不同仓");
	// 非 git 路径：目录嵌套前缀仍算同仓（治理嵌套），无前缀不算
	assert.equal(sameRepo("/p/r", "/p/r/code"), true, "非 git 嵌套前缀回退支路");
	assert.equal(sameRepo("/p/r", "/p/rx"), false, "前缀非目录边界不算");
	assert.equal(sameRepo("/p/r", "/p/other"), false);
	rmSync(a, { recursive: true, force: true });
	rmSync(b, { recursive: true, force: true });
});

test("sameRepo · 不存在路径：不抛错，退化为 strip 后前缀判定", () => {
	assert.equal(sameRepo("/no/such/dir-a", "/no/such/dir-a/sub"), true);
	assert.equal(sameRepo("/no/such/dir-a", "/no/such/dir-b"), false);
});

test("sameRepoAsync · 注入 runner 与同步版同判", async () => {
	const git: GitRunner = async (args, cwd) => {
		if (args[0] === "rev-parse") {
			if (cwd === "/repo" || cwd === "/repo/sub") return { code: 0, stdout: "/repo/.git\n/repo\n" };
			if (cwd === "/wt") return { code: 0, stdout: "/repo/.git\n/wt\n" };
		}
		return null;
	};
	assert.equal(await sameRepoAsync("/repo", "/repo/sub", { git }), true);
	assert.equal(await sameRepoAsync("/repo", "/wt", { git }), true, "worktree 靠 common dir 归一");
	assert.equal(await sameRepoAsync("/elsewhere", "/wt", { git }), false);
});

/* ---- 回归锁① callerIsProjectPm：PM 钉枢纽根、spawn 目标 code/ -------- */

test("回归锁① · PM 行 project=枢纽根、spawn 目标 code/ → callerIsProjectPm true（实证①不再误判工人）", () => {
	const hub = initRepo();
	const code = join(hub, "code");
	mkdirSync(code, { recursive: true });
	const pmRow = rec({ windowId: "@1", label: "pm", role: "pm", sessionId: "sess-pm", project: hub });
	// PM（枢纽根）派人到 code/ → 豁免成立（不再恒 false）
	assert.equal(callerIsProjectPm([pmRow], code, "sess-pm"), true);
	// 反向：PM 行钉 code/、spawn 目标枢纽根 → 同样成立
	assert.equal(callerIsProjectPm([rec({ role: "pm", sessionId: "s2", project: code })], hub, "s2"), true);
	// workerSpawnBlockers 同步口径：hub 行对 code/ 目标构成 blocker（嵌套同仓）
	assert.equal(workerSpawnBlockers([rec({ project: hub })], code).length, 1);
	// 他仓仍拦
	const other = initRepo();
	assert.equal(callerIsProjectPm([pmRow], other, "sess-pm"), false);
	rmSync(hub, { recursive: true, force: true });
	rmSync(other, { recursive: true, force: true });
});

/* ---- 回归锁② bash 护栏：工人持 code/、目标枢纽根下 worktree 放行 ----- */

test("回归锁② · 工人持 code/、bash 目标为枢纽根下 worktree → 护栏放行（实证②不再 20 连拦）", () => {
	const hub = initRepo();
	const code = join(hub, "code");
	mkdirSync(code, { recursive: true });
	const wt = join(hub, "worktrees", "winid-residue");
	mkdirSync(wt, { recursive: true });
	// worktree 要成为 git 判定下的同仓：用真 worktree
	execSync(
		`git -C ${JSON.stringify(hub)} worktree add -q -b wt-guard ${JSON.stringify(wt)} 2>/dev/null || true`,
	);
	const tabs = [rec({ project: code })]; // 工人登记 project = code/
	// guard leg C: bash-text gate deleted - command text never blocks. The
	// same-repo worktree paths now assert via the file-write gate (structured
	// edit/write) instead: own-hub worktree write passes, foreign hub blocks.
	assert.equal(convocationToolError(tabs, { toolName: "write", input: { file_path: join(wt, "README.md") }, roleProject: code, role: "pm" }), undefined, "本仓 worktree 写放行");
	// isForeignProject（M2 spawn 面）：工人持 code/ spawn 到 worktree 放行
	assert.equal(isForeignProject(tabs, { kind: "pm", project: code }, wt), false);
	// 反向：工人持 worktree 行、写枢纽根/code 放行
	assert.equal(convocationToolError([rec({ project: wt })], { toolName: "write", input: { file_path: join(code, "x.ts") }, roleProject: wt, role: "pm" }), undefined);
	// 真他项目仍拦（file-write 门，guard leg C：write 面直接命中判据；目标须存在）
	const other = initRepo();
	assert.ok(
		convocationToolError([rec({ project: other })], { toolName: "write", input: { file_path: join(other, "AGENTS.md") }, roleProject: code }),
		"他仓文件拦",
	);
	rmSync(hub, { recursive: true, force: true });
	rmSync(other, { recursive: true, force: true });
});

/* ---- 回归锁③ 甲方案①：声明仓与 spawn path 仓根不一致 → 拒绝 -------- */

test("回归锁③ · 任务书声明仓与 spawn path 仓根不一致 → declaredRepoRejection 拒绝", () => {
	const repoA = initRepo();
	const repoB = initRepo();
	const briefingA = `实施单。\n目标仓: ${repoA}\n\n## 验收\n- tsc`;
	const briefingB = `实施单。\n目标仓: ${repoB}\n\n## 验收\n- tsc`;
	// 声明 A、path 在 A 的子目录 → 同仓放行
	assert.equal(declaredRepoRejection(briefingA, join(repoA, "code")), undefined);
	// 声明 B、path 在 A → 不一致拒绝（fail-closed）
	const rej = declaredRepoRejection(briefingB, repoA);
	assert.ok(rej);
	assert.match(rej!, /does not resolve to the same repo/);
	// 无声明 → 放行（强制声明属章程纪律，机械面只拦「声明了但不对」）
	assert.equal(declaredRepoRejection("无声明任务书", repoA), undefined);
	rmSync(repoA, { recursive: true, force: true });
	rmSync(repoB, { recursive: true, force: true });
});

test("甲方案 · extractDeclaredRepos：中英冒号/等号/引号/去重", () => {
	const got = extractDeclaredRepos(
		"目标仓: /repo/a\n改动仓 = /repo/a\nTarget repo: \"/repo/b\"\n无关行",
	);
	assert.deepEqual(got, ["/repo/a", "/repo/b"]);
	assert.deepEqual(extractDeclaredRepos(undefined), []);
	assert.deepEqual(extractDeclaredRepos(""), []);
});

/* ---- 甲方案②③：dir-lock 同仓路径变体不再绕锁（git 签名归一） -------- */

test("甲方案 · dir-lock 同仓枢纽根与 code/ 解析同一锁键（git 签名支路）", async () => {
	const repo = initRepo();
	const code = join(repo, "code");
	mkdirSync(code, { recursive: true });
	// 真仓真 git：rev-parse toplevel 各归各根 → 锁键同为 repo 根（toplevel 支路）
	const kHub = await resolveLockKey(execGitReal, repo);
	const kCode = await resolveLockKey(execGitReal, code);
	assert.equal(kHub, kCode, "枢纽根与 code/ 锁键同一（同仓不绕锁）");
	// findSameKeyHolder：code/ 持有者可被 repo 根目标命中（同仓排队判定不绕）
	const holder = await findSameKeyHolder(kHub, [{ windowId: "@1", label: "w", project: code, sessionId: "s" }] as never, {
		git: execGitReal,
	});
	assert.ok(holder, "同仓持有者命中");
	rmSync(repo, { recursive: true, force: true });
});

/** 真 git runner（本仓测试用）。 */
function execGitReal(args: string[], cwd: string): Promise<{ code: number; stdout: string } | null> {
	try {
		return Promise.resolve({ code: 0, stdout: execSync(`git -C ${JSON.stringify(cwd)} ${args.join(" ")}`, { encoding: "utf8" }) });
	} catch {
		return Promise.resolve(null);
	}
}

/* ---- 文件型目标归一（sig-file-fix 单，2026-12-06）-------------------- */

test("sameRepo · 文件型目标：文件 path 归一到其目录（read/write/edit 消费点受益）", () => {
	const hub = initRepo();
	const code = join(hub, "code");
	mkdirSync(join(code, "domain"), { recursive: true });
	const f = join(code, "domain", "x.ts");
	writeFileSync(f, "x");
	assert.equal(sameRepo(code, f), true, "code/ 目录 vs 文件 path 同仓");
	assert.equal(sameRepo(hub, f), true, "枢纽根 vs 文件 path 同仓");
	assert.equal(sameRepo(f, hub), true, "方向无关");
	// hub 内不存在的文件：文件不存在 → 原样走回落，hub 签名照常命中
	assert.equal(sameRepo(hub, join(hub, "docs", "不存在.md")), true, "hub 内不存在文件仍同仓");
	rmSync(hub, { recursive: true, force: true });
});

test("sameRepo · 文件型目标不跨仓：他仓文件不冒充本仓", () => {
	const a = initRepo();
	const b = initRepo();
	mkdirSync(join(b, "code"), { recursive: true });
	writeFileSync(join(b, "code", "x.ts"), "x");
	assert.equal(sameRepo(a, join(b, "code", "x.ts")), false, "他仓文件不同仓");
	rmSync(a, { recursive: true, force: true });
	rmSync(b, { recursive: true, force: true });
});

test("sameRepo · worktree 内文件 vs 主仓：文件归一后签名交集归一", () => {
	const main = initRepo();
	execSync(
		`git -C ${JSON.stringify(main)} worktree add -q -b wt-file-test ${JSON.stringify(join(tmp, "wt2"))}`,
	);
	const wf = join(tmp, "wt2", "f.txt");
	writeFileSync(wf, "x");
	assert.equal(sameRepo(main, wf), true, "worktree 内文件 ⇄ 主仓同仓");
	rmSync(main, { recursive: true, force: true });
	rmSync(join(tmp, "wt2"), { recursive: true, force: true });
});
