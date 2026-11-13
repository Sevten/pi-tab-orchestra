/**
 * 冒烟（收敛任务 ③）：reopen 标签回填会话名——pi SessionManager.list 能读到
 * 回填的 session_info 名。运行：node --test scripts/smoke-reopen.ts
 * 用 PI_AGENT_DIR 指到临时目录，不触碰真实会话库。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { backfillSessionNameLines } from "../domain/reopen-core.ts";

test("reopen 标签回填会话名：pi SessionManager.list 读到回填名", async () => {
	const proj = mkdtempSync(join(tmpdir(), "smoke-reopen-"));
	const agentDir = join(proj, ".pi-agent");
	mkdirSync(join(agentDir, "sessions"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir; // pi config.js ENV_AGENT_DIR
	const safePath = `--${proj.replace(/^\//, "").replace(/\//g, "-")}--`;
	const sessionsDir = join(agentDir, "sessions", safePath);
	mkdirSync(sessionsDir, { recursive: true });

	// 取一份真实会话文件做底，剥掉 session_info 模拟无会话名
	const src = join(homedir(), ".pi", "agent", "sessions", "--opt-workspace-coding--");
	const real = readdirSync(src).find((f) => f.endsWith(".jsonl"))!;
	const stripped = readFileSync(join(src, real), "utf8")
		.split("\n")
		.filter((l) => {
			try {
				return (JSON.parse(l) as { type?: string }).type !== "session_info";
			} catch {
				return true;
			}
		});
	const file = join(sessionsDir, real);
	writeFileSync(file, stripped.join("\n"));

	// 回填（tab_reopen 纳管路径同一函数）
	const bf = backfillSessionNameLines(readFileSync(file, "utf8").split("\n"), "reopen-smoke-label");
	assert.equal(bf.changed, true);
	writeFileSync(file, bf.lines.join("\n"));

	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const list = await SessionManager.list(proj);
	const hit = list.find((s) => s.path === file);
	assert.ok(hit, "session found");
	assert.equal(hit.name, "reopen-smoke-label");
	console.log(`---- smoke OK: pi SessionManager.list 读到回填会话名 "${hit.name}" ----`);
	rmSync(proj, { recursive: true, force: true });
});
