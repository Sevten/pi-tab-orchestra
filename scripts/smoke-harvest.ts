/**
 * 补录九冒烟：机械收割机制回路（隔离场地，无模型）。
 * Run: npx tsx scripts/smoke-harvest.ts
 *
 * 覆盖：tab 会话文件 →（tombstone 到达、grace 窗满、台账未 reported）→
 * harvestTab 零 LLM 抓最后一条正式回复 → 信封（可解析头/meta/来源标记）→
 * 注入文本 + 真实 markLedgerTab 落盘 → readMergedLedger/extractTabRecords
 * 读回 reported + source=harvest；快车道已交付（reported）时跳过。
 * 全回路（真实 tab 自退 → origin 注入）靠实际使用验证：见 DESIGN-final 补录九
 * 实施记录（2026-11-08 现场冒烟 harvest-smoke-2）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harvestTab, buildHarvestEnvelope, resolveHarvestGraceMs } from "../harvest.ts";
import { markLedgerTab, readMergedLedger } from "../board.ts";
import { extractTabRecords, parseHarvestMessage } from "../board-core.ts";

const tmp = mkdtempSync(join(tmpdir(), "pps-smoke-harvest-"));
process.env["PI_PROJECT_SWITCHER_BOARD_DIR"] = join(tmp, "board");
const ORIGIN_SID = "smoke-origin";
const TAB_FILE = join(tmp, "tab.jsonl");
const label = "smoke-1";

// 1) tab 会话文件：任务 + 中间回复 + 最终交付陈述（不调 return_project）
const lines = [
	{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: tmp },
	{ type: "message", id: "e1", timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "小单任务" }] } },
	{ type: "message", id: "e2", parentId: "e1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "中间进度" }] } },
	{ type: "message", id: "e3", parentId: "e2", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "[steer from dispatcher] 继续" }] } },
	{ type: "message", id: "e4", parentId: "e3", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "result.txt 已写入，任务完成。" }] } },
];
writeFileSync(TAB_FILE, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

// 2) 模拟 tombstone 到达后的台账相位（origin 收到自退留痕即落 exited）
markLedgerTab(ORIGIN_SID, label, { status: "exited", project: tmp, exitedAt: "2026-11-08T21:00:00Z" });

// 3) grace 窗配置可达（冒烟用 env 整体覆盖）
process.env["PI_PPS_HARVEST_GRACE_MS"] = "10";
if (resolveHarvestGraceMs("exited") !== 10) throw new Error("grace env override broken");

// 4) 收割：零 LLM 抓最后一条正式回复 → 信封注入 + 台账落盘
const delivered: string[] = [];
const r = await harvestTab(
	{
		ledgerStatus: () => readMergedLedger(ORIGIN_SID).tabs[label]?.status ?? null,
		tabOf: () => ({ sessionFile: TAB_FILE, project: tmp }),
		git: async () => null, // 非 git 项目：commit 不可知路径
		deliver: (t) => delivered.push(t),
		markHarvested: (p) =>
			markLedgerTab(ORIGIN_SID, label, {
				status: "reported",
				source: p.source,
				project: p.project,
				outcome: p.outcome,
				lastAt: p.at,
			}),
	},
	label,
	"exited",
);
if (!r.delivered) throw new Error(`harvest did not deliver: ${r.message}`);
const env = delivered[0];
const expects: Array<[string, boolean]> = [
	["[harvest from tab smoke-1 (", env.startsWith("[harvest from tab smoke-1 (")],
	["相位 exited", env.includes("相位 exited")],
	["commit 不可知", env.includes("commit 不可知")],
	["来源: 机械收割", env.includes("来源: 机械收割")],
	["最终回复全文", env.includes("result.txt 已写入，任务完成。")],
];
for (const [name, ok] of expects) if (!ok) throw new Error(`envelope missing: ${name}`);
console.log("envelope:\n" + buildHarvestEnvelope({ label, project: "smoke", phase: "exited", at: "t", reply: "(见上)" }));

// 5) 台账读回：reported + source=harvest；信封可解析、extractTabRecords 同口径
const rec = readMergedLedger(ORIGIN_SID).tabs[label];
if (rec?.status !== "reported" || rec?.source !== "harvest") throw new Error(`ledger wrong: ${JSON.stringify(rec)}`);
const parsed = parseHarvestMessage(env);
if (parsed?.outcome !== "result.txt 已写入，任务完成。") throw new Error(`parse wrong: ${JSON.stringify(parsed)}`);
const viaExtract = extractTabRecords([
	{ type: "message", id: "e9", timestamp: "t9", message: { role: "user", content: [{ type: "text", text: env }] } },
]).find((x) => x.label === label);
if (viaExtract?.status !== "reported" || viaExtract?.source !== "harvest") throw new Error("extractTabRecords wrong");

// 6) 快车道优先：已 reported 再触发收割 → 跳过不重复投递
const r2 = await harvestTab(
	{
		ledgerStatus: () => readMergedLedger(ORIGIN_SID).tabs[label]?.status ?? null,
		tabOf: () => ({ sessionFile: TAB_FILE, project: tmp }),
		deliver: (t) => delivered.push(t),
		markHarvested: () => {},
	},
	label,
	"exited",
);
if (r2.delivered || delivered.length !== 1) throw new Error("fast-lane skip broken");

rmSync(tmp, { recursive: true, force: true });
console.log("smoke-harvest: all assertions passed");
