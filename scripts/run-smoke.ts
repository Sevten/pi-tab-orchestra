#!/usr/bin/env npx tsx
/**
 * run-smoke — 零模型冒烟常规入口（2026-11-17 体检单拍板：`npm run smoke`）。
 *
 * 为什么要有它（DESIGN-final 补录三十六的根因条）：`scripts/` 的冒烟长期不在常规入口，
 * 产品口径演进后无人复跑，断言变成「过期的现状」——守卫自己坏了而无人知。本 runner
 * 把「跑一遍」变成 package.json 里的一行命令，并逐条记账：
 *   ① 每个脚本必须**自己给出明确结论**——退出码 0 且输出含 PASS 标记（`✔` / `PASS` /
 *      `OK` / `对照一致` / node:test 的 `tests N`）才算通过；退出码 0 却无结论标记 =
 *      「哑绿」（脚本半路静默、断言被删空），按失败计——这是本次体检暴露的第二类病灶。
 *   ② 每个脚本有**断言下限**（`minMarks`）：输出里 ✔/PASS 计数少于下限即失败，防
 *      「悄悄删断言」。增删断言时同单更新下限。
 *   ③ 超时兜底（`TIMEOUT_MS`，默认 90s，独立进程组整组杀）：冒烟必须自限，挂死不拖整批。
 *
 * 零模型 / 零 tmux 配置 / 隔离场地：被跑脚本自行 `mkdtemp` + STATE_ROOT 指 tmp；本 runner
 * 额外注入 `PI_PPS_TEST=1` 与 `PI_PPS_EVENTS_PROJECT=smoke-junk`（与 npm test 同口径），
 * 防任何脚本漏设时把造数写进生产事件日志。
 *
 * 跑法：`npm run smoke`（= `npx tsx scripts/run-smoke.ts`）；只跑部分：
 *   `npx tsx scripts/run-smoke.ts smoke-counts smoke-board`
 *
 * 不在本入口内（需真 tmux / 真模型，按需手动）：`e2e-*.ts`、`smoke-qchannel-tui.mjs`、
 * `smoke-reopen.ts`（node --test 形态，可单跑）。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

interface Case {
	/** 脚本文件名（scripts/ 下）。 */
	file: string;
	/** 断言下限：输出中 ✔/PASS 计数不得少于该值（0 = 该脚本只用结尾结论行，无逐条 ✔）。 */
	minMarks: number;
	/** 一句话说明该脚本守的是什么（产物可读性）。 */
	guards: string;
}

/** 零模型冒烟清单（13 个；顺序 = 由基础到集成）。 */
const CASES: Case[] = [
	{ file: "smoke-17.ts", minMarks: 12, guards: "信封结构化 / 处置台账 / 系统通知入队（补录十七）" },
	{ file: "smoke-align.ts", minMarks: 6, guards: "COMM-ARCH-V2 对齐：接收人 / 懒注入折叠 / 死信 / 作者标记" },
	{ file: "smoke-board.ts", minMarks: 3, guards: "tab_board ≡ /tab-board 逐行一致 + 否定对照" },
	{ file: "smoke-board-zones.ts", minMarks: 3, guards: "看板三区呈现 + 存活核对（补录二十八）" },
	{ file: "smoke-counts.ts", minMarks: 7, guards: "注入面零改写 + 计数真源（补录八）" },
	{ file: "smoke-delivery.ts", minMarks: 0, guards: "settle 自动投递机制全回路（补录十三①）" },
	{ file: "smoke-downlink.ts", minMarks: 12, guards: "下行队列建窗/投递分离 + 队列隔离 + TTL 收尾" },
	{ file: "smoke-guard20-coexist.ts", minMarks: 3, guards: "护栏 20 收窄 × 席位唯一（PM/工人同仓共存）" },
	{ file: "smoke-origin-budget.ts", minMarks: 0, guards: "origin 回合预算：无配置场地软提醒、长动作不拦截" },
	{ file: "smoke-retire.ts", minMarks: 10, guards: "退役≠移除：真实注册面 + 顾问行为面 + 反向" },
	{ file: "smoke-seat-pm.ts", minMarks: 2, guards: "SEAT-SINGLE-PM 路径 A：正席唯一 + go 零下行" },
	{ file: "smoke-seat-backfill.ts", minMarks: 10, guards: "裸行收编+钉座回填+本席自认领解禁（2026-11-20 拍板①②③）" },
	{ file: "events-smoke.ts", minMarks: 0, guards: "事件日志与旧存储真机对照（BOARD §12 P1）" },
];

/** 通过标记（任一出现即视为脚本给出了结论）：✔/PASS/OK/对照一致 或 node:test 的 tests N。 */
const PASS_RE = /✔|PASS|\bOK\b|对照一致|tests \d+/;
/**
 * 断言计数：`✔` + `PASS ` 两项。老脚本的结尾口径（`smoke-*: OK`、`对照一致 ✅`）不算
 * 断言数，故其 minMarks 记 0——底线仍是「退出码 0 + 有结论标记」（哑绿照样拦）。
 */
const MARK_RE = /✔|PASS /g;
const TIMEOUT_MS = 90_000;

const argv = process.argv.slice(2);
const picked = argv.length ? CASES.filter((c) => argv.some((a) => c.file.startsWith(a))) : CASES;
if (argv.length && picked.length === 0) {
	console.error(`没有匹配的冒烟脚本：${argv.join(" ")}`);
	console.error(`可选：${CASES.map((c) => c.file.replace(/\.ts$/, "")).join(" ")}`);
	process.exit(2);
}

const root = join(import.meta.dirname, "..");
const env: NodeJS.ProcessEnv = {
	...process.env,
	PI_PPS_TEST: "1",
	PI_PPS_EVENTS_PROJECT: process.env.PI_PPS_EVENTS_PROJECT ?? "smoke-junk",
};

/** 跑一个脚本（异步 + 超时杀整个进程组：冒烟必须自限）。 */
function run(
	file: string,
	stateRoot: string,
): Promise<{ status: number | null; signal: NodeJS.Signals | null; out: string; timedOut: boolean }> {
	rmSync(stateRoot, { recursive: true, force: true });
	mkdirSync(stateRoot, { recursive: true });
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", file], {
			cwd: root,
			// 隔离场地兜底：脚本自己的 mkdtemp 仍优先（多数脚本内部会覆盖）；本 env 只防
			// 「漏设的一方」（如写路径的 degraded 记录落在固定状态根）被测试护栏拦下。
			env: { ...env, PI_PROJECT_SWITCHER_STATE_ROOT: process.env.PI_PROJECT_SWITCHER_STATE_ROOT ?? stateRoot },
			stdio: ["ignore", "pipe", "pipe"],
			detached: true, // 独立进程组：超时可整组杀（脚本可能起子进程）
		});
		let out = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, TIMEOUT_MS);
		child.stdout?.on("data", (b: Buffer) => (out += b.toString()));
		child.stderr?.on("data", (b: Buffer) => (out += b.toString()));
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ status: null, signal: null, out: `${out}\nspawn error: ${e.message}`, timedOut });
		});
		child.on("close", (status, signal) => {
			clearTimeout(timer);
			resolve({ status, signal, out, timedOut });
		});
	});
}

interface Result {
	file: string;
	ok: boolean;
	why: string;
	marks: number;
	ms: number;
}

async function main(): Promise<void> {
	const results: Result[] = [];
	// 软链消失单（2026-11-18）：首查项——用户级安装软链存在且 resolve 到有效 index.ts。
	// 这是「新派 tab 能否加载本扩展」的前提；缺失不 crash，明确报 FAILED（连同修复命令）。
	// 注：检查的是**真实用户级安装面**（~/.pi/agent/extensions/pi-project-switcher），
	// 不受测试 env/STATE_ROOT 影响。
	{
		const { userLevelExtensionLink } = await import("../core/self-check.ts");
		const link = userLevelExtensionLink();
		let linkOk = false;
		let linkWhy = "";
		try {
			const target = realpathSync(link);
			if (statSync(join(target, "index.ts")).isFile()) {
				linkOk = true;
				linkWhy = `→ ${target}`;
			} else linkWhy = `resolve 到 ${target} 但无 index.ts`;
		} catch {
			linkWhy = "缺失或悬空（新派 tab 将加载不到扩展，dispatch 全部 paste fallback）"
				+ ` — 修复：ln -sfn ${root} ${link}`;
		}
		console.log(`${linkOk ? "✔" : "✖"} user-level-link        --  ${linkOk ? linkWhy : linkWhy}（用户级安装软链 = 新 tab 加载面的前提）`);
		if (!linkOk) {
			console.log("✖ run-smoke 前置检查失败：用户级安装软链不可用，后续冒烟照跑（隔离场地），但安装面已破。");
			process.exit(1);
		}
	}
	for (const c of picked) {
		const file = join(root, "scripts", c.file);
		if (!existsSync(file)) {
			results.push({ file: c.file, ok: false, why: "脚本不存在（清单陈旧？）", marks: 0, ms: 0 });
			console.log(`✖ ${c.file} — 脚本不存在（清单陈旧？）`);
			continue;
		}
		const startedAt = Date.now();
		const r = await run(file, join(import.meta.dirname, "..", ".tmp", `run-smoke-${c.file.replace(/\.ts$/, "")}`));
		const ms = Date.now() - startedAt;
		const marks = (r.out.match(MARK_RE) ?? []).length;
		let ok = true;
		let why = `${marks} 项断言`;
		if (r.timedOut) {
			ok = false;
			why = `超时（>${TIMEOUT_MS / 1000}s，冒烟必须自限）`;
		} else if (r.status !== 0) {
			ok = false;
			why = `退出码 ${r.status ?? "null"}（${r.signal ?? "无信号"}）`;
		} else if (!PASS_RE.test(r.out)) {
			ok = false;
			why = "哑绿：退出码 0 但无结论标记（断言被删空/半路静默？）";
		} else if (marks === 0 && c.minMarks === 0) {
		why = "结论行通过（该脚本无逐条断言计数）";
	} else if (marks < c.minMarks) {
			ok = false;
			why = `断言数 ${marks} < 下限 ${c.minMarks}（断言被删减？同单更新 minMarks）`;
		}
		results.push({ file: c.file, ok, why, marks, ms });
		console.log(`${ok ? "✔" : "✖"} ${c.file.padEnd(26)} ${(ms / 1000).toFixed(1)}s  ${why}  — ${c.guards}`);
		if (!ok) {
			// 失败时贴出尾段输出（定位用；成功不刷屏）
			const tail = r.out.trimEnd().split("\n").slice(-25).join("\n");
			console.log(tail.replace(/^/gm, "    | "));
		}
	}

	const failed = results.filter((r) => !r.ok);
	const totalMs = results.reduce((a, r) => a + r.ms, 0);
	const marksTotal = results.reduce((a, r) => a + r.marks, 0);
	console.log(
		`\nrun-smoke：${results.length - failed.length}/${results.length} 通过 · 断言合计 ${marksTotal} · ${(totalMs / 1000).toFixed(1)}s`,
	);
	if (failed.length) {
		console.log(`失败：${failed.map((f) => f.file).join("、")}`);
		process.exit(1);
	}
}

await main().catch((e) => {
	console.error(e);
	process.exit(1);
});
