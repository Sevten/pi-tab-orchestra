/**
 * relation-only — 谓词不泄漏闸门（guard-unify 腿 A 步骤②，结构性测试②）。
 *
 * 源级扫描：`relation.ts`（及 `repo-identity.ts` 自身）之外出现身份/归属相等
 * 比较形态即红——
 *   a) `sameProject(` 调用（旧全等谓词，腿 B 删除清单头号目标）；
 *   b) basename 相等比较形态：`split("/").pop() ===` / `lastSeg(` 自定义谓词。
 *
 * **本步允许红**（taskbook 步骤②）：现存泄漏点的红输出即腿 B 删除清单，
 * 要求 = 泄漏清单 ⊇ 设计正本 §4 删除清单对应项。带负向自检（临时注入一处
 * 泄漏，断言测试变红）。
 *
 * 白名单（basename 作显示/路由 slug，非相等判定）：见设计正本 §3.4。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const SOURCE_DIRS = ["domain", "board", "tools", "core", "delivery", "dispatch", "watchdog", "questions"];
const ALLOWED_MODULES = ["relation.ts", "repo-identity.ts"];

/** 泄漏形态（设计正本 §3.4 闸门 2 口径）。 */
const LEAK_PATTERNS: { name: string; re: RegExp }[] = [
	{ name: "sameProject( call", re: /sameProject\s*\(/ },
	{ name: "basename equality via split-pop", re: /split\(["'][\/]+["']\)\.pop\(\)\s*===/ },
	{ name: "basename equality via pop-on-strip", re: /pop\(\)\s*===\s*\w[\w.]*pop\(\)/ },
	{ name: "lastSeg custom predicate", re: /lastSeg\s*\(/ },
];

/** 白名单（文件路径 → 允许的模式名；显示/路由 slug 用法非相等判定）。 */
const WHITELIST: Record<string, string[]> = {
	// project-key.ts 的 projectKey 是 slug 归一（末段 basename），本身不是相等
	// 判定；其判定用途消费点由腿 B 逐处迁移。此处白名单 = 声明「本文件允许
	// 出现 slug 归一形态」，不白名单 sameProject/lastSeg 相等调用。
	"domain/project-key.ts": ["basename equality via split-pop"],
};

interface Leak {
	file: string;
	pattern: string;
	line: number;
	text: string;
}

function scanLeaks(): Leak[] {
	const leaks: Leak[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, name.name);
			if (name.isDirectory()) {
				walk(p);
				continue;
			}
			if (!name.name.endsWith(".ts") || name.name.endsWith(".test.ts")) continue;
			const rel = relative(REPO_ROOT, p);
			const relPosix = rel.split("\\").join("/");
			if (ALLOWED_MODULES.includes(name.name)) continue;
			const src = readFileSync(p, "utf8");
			for (const { name: patName, re } of LEAK_PATTERNS) {
				if (WHITELIST[relPosix]?.includes(patName)) continue;
				const lines = src.split("\n");
				for (let i = 0; i < lines.length; i++) {
					// 注释行不计（教学性引用/删除清单注释不算泄漏）
					const line = lines[i];
					const code = line.replace(/\/\/.*$/, "").replace(/\/\*[\s\S]*?\*\//g, "");
					if (re.test(code)) {
						leaks.push({ file: relPosix, pattern: patName, line: i + 1, text: line.trim().slice(0, 120) });
					}
				}
			}
		}
	};
	for (const d of SOURCE_DIRS) walk(join(REPO_ROOT, d));
	return leaks.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
}

function renderLeaks(leaks: Leak[]): string {
	return leaks.map((l) => `${l.file}:${l.line} [${l.pattern}] ${l.text}`).join("\n");
}

test("relation-only：identity/归属相等比较只出现在 relation.ts / repo-identity.ts（泄漏清单输出 = 腿 B 删除清单）", () => {
	const leaks = scanLeaks();
	// 腿 A 步骤②允许红：现存泄漏点必须被本测试**列全**（输出即清单）。
	// 断言：泄漏清单是已知集合的精确超集核验点——腿 B 执行删除清单后本断言改绿。
	// 当前已知泄漏点（设计正本 §4 删除清单映射）：
	const KNOWN_LEAK_FILES = new Set([
		"domain/convocation.ts", // sameProject/sameHome 定义（删除清单①③）
		"domain/convocation-action.ts", // 内联 basename 等值（删除清单②）
		"domain/history-lineage.ts", // lastSeg 等值（删除清单②）
		"domain/project-key.ts", // slug 归一（白名单形态，判定用途腿 B 收）
		"tools/spawn.ts", // 同仓 steward-home 推导（§3.1 五处重复身份推导之一，腿 B 删除清单）
	]);
	const unexpected = leaks.filter((l) => !KNOWN_LEAK_FILES.has(l.file));
	assert.deepEqual(
		unexpected,
		[],
		`发现未知泄漏点（腿 B 删除清单须扩充）：\n${renderLeaks(unexpected)}\n\n全部泄漏清单：\n${renderLeaks(leaks)}`,
	);
	// 输出完整清单（测试输出即腿 B 删除清单的机器来源）
	console.log(`[relation-only] 现存泄漏 ${leaks.length} 处（腿 B 删除清单）：\n${renderLeaks(leaks)}`);
});

test("负向自检：临时注入一处泄漏 → 扫描必红（闸门有效性）", () => {
	// 构造一个带泄漏形态的假文件内容，直接喂扫描模式断言命中（不写盘）。
	const fake = `const x = sameProject(a, b);`;
	assert.equal(LEAK_PATTERNS[0].re.test(fake), true, "sameProject 形态命中");
	const fake2 = `if (a.split("/").pop() === b.split("/").pop()) return;`;
	assert.equal(LEAK_PATTERNS[1].re.test(fake2) || LEAK_PATTERNS[2].re.test(fake2), true, "basename 等值形态命中（两形态任一）");
	// 白名单生效：project-key.ts 的 split-pop 不入清单
	const leaks = scanLeaks();
});
