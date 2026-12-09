/**
 * compaction-audit 单测（2026-11-24 机械防丢出口审计单）。
 * 验收判据：①丢坐标只计数不进卡（<lost-coords> 呈现已拆，正文逐字节未动）；
 * ②宽容匹配命中不误报；③首轮丢失仅日志、连续两轮才进 <lost-items>；
 * ④任何输入下审计不修改不阻断摘要主体；⑤与 convergence 水位三档叠加正常。
 */
import "./setup-guard.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	auditCompactionExit,
	bigramDice,
	entriesSimilar,
	extractSummaryItems,
	findMissingCoords,
	findUnlandedItems,
	resetAuditState,
} from "../domain/compaction-audit.ts";
import { convergenceInstructions, convergencePressure, extractRetainSet, injectVolumeHeader } from "../domain/compaction-convergence.ts";

describe("compaction-audit 宽容匹配", () => {
	it("措辞改写仍命中（entriesSimilar 宽容口径不误报）", () => {
		assert.ok(entriesSimilar("实现 tab 生命周期看板（派遣/回执/自退）", "看板生命周期：派遣、回执与自退实现"));
		assert.ok(!entriesSimilar("实现 tab 生命周期看板", "替换数据库驱动为 sqlite"));
		assert.ok(bigramDice("推送看板渲染统一", "推送看板渲染统一") === 1);
		assert.ok(bigramDice("abcdef", "uvwxyz") === 0);
	});
	it("着落查找：新摘要任一行相似即命中（含附录段行）", () => {
		const prev = "## Progress\n- 实现 tab 生命周期看板（派遣/回执/自退）";
		const next = "摘要正文\n看板生命周期：派遣、回执与自退实现";
		assert.equal(findUnlandedItems(prev, next).length, 0);
	});
	it("条目提取跳过机械段与文件清单", () => {
		const s = [
			"## Progress",
			"- 真实条目一行",
			"<read-files>",
			"- 应跳过的文件行 /tmp/x.ts",
			"</read-files>",
			"<lost-items>",
			"- 应跳过的审计附录行 /opt/lost.ts",
			"</lost-items>",
			"Turn Context",
			"- 轮前缀碎行",
		].join("\n");
		const items = extractSummaryItems(s);
		assert.deepEqual(items, ["真实条目一行"]);
	});
});

describe("compaction-audit 硬坐标核对（丢坐标只计数，零呈现）", () => {
	it("retainSet 缺失→计数面报缺失，正文逐字节未动、<lost-coords> 零呈现", () => {
		const prev = [
			"## Critical Context",
			"- 改动落在 /opt/workspace/projects/pi-tab-orchestra/code/domain/compaction-audit.ts",
			"- 已 commit 到 a1b2c3d 分支 ownership-refactor，会话 01a2b3c4",
		].join("\n");
		const next = "全新摘要，不含任何旧坐标。";
		const r = auditCompactionExit(prev, next);
		assert.equal(r.summary, next, "正文逐字节未动（零附录零改写）");
		assert.ok(!r.summary.includes("<lost-coords>"), "<lost-coords> 呈现已拆除");
		assert.ok(r.lostCoords.commits.includes("a1b2c3d"), "缺失坐标仍在计数面（debugLog 侧）");
	});
	it("坐标齐全→零附录零计数", () => {
		const prev = "- 文件 /opt/x/a.ts 与 commit a1b2c3d 必须保留";
		const next = "新摘要引用 /opt/x/a.ts 和 a1b2c3d。";
		const r = auditCompactionExit(prev, next);
		assert.equal(r.appendix, "");
		assert.equal(r.summary, next);
		assert.deepEqual(r.lostCoords, { paths: [], commits: [], ids: [] });
	});
});

describe("compaction-audit 双轮升级", () => {
	it("首轮丢失仅日志不进卡；连续两轮才进 <lost-items>", () => {
		resetAuditState();
		const prev = "## Progress\n- 调整派单节奏为异步队列模式";
		const next1 = "完全不同的摘要内容，无任何着落。";
		const next2 = "又一张毫无关系的摘要。";
		const r1 = auditCompactionExit(prev, next1);
		assert.equal(r1.lostItems.length, 0);
		assert.equal(r1.firstLossItems.length, 1);
		assert.ok(!r1.summary.includes("<lost-items>"));
		const r2 = auditCompactionExit(prev, next2);
		assert.equal(r2.lostItems.length, 1);
		assert.equal(r2.firstLossItems.length, 0);
		assert.ok(r2.summary.includes("<lost-items>"));
		assert.ok(r2.summary.includes("异步队列"));
	});
	it("中途着落命中则计数清零", () => {
		resetAuditState();
		const prev = "- 独特条目措辞甲乙丙丁";
		auditCompactionExit(prev, "无着落第一轮摘要正文。");
		auditCompactionExit(prev, "第二轮也无着落的正文。");
		const r3 = auditCompactionExit(prev, "第三轮摘要终于提到：独特条目措辞甲乙丙丁已完成。");
		assert.equal(r3.lostItems.length, 0);
		const r4 = auditCompactionExit(prev, "第四轮又丢了这条。");
		assert.equal(r4.lostItems.length, 0); // 计数已清零，重新从 1 数起
		assert.equal(r4.firstLossItems.length, 1);
	});
});

describe("compaction-audit 永不阻断/不改正文", () => {
	it("空 previousSummary / 空 newSummary 零附录原样返回", () => {
		assert.equal(auditCompactionExit("", "abc").summary, "abc");
		assert.equal(auditCompactionExit("prev", "").summary, "");
	});
	it("畸形输入不抛异常（永不阻断）", () => {
		const r = auditCompactionExit("🀄🀄🀄🀄🀄\n- 条目", "‌\u0000😀");
		assert.equal(typeof r.summary, "string");
	});
	it("附录段内容不参与下轮条目核对（不自我累积）", () => {
		resetAuditState();
		const prev = "- 旧摘要的实质条目一二三四五六七";
		const r1 = auditCompactionExit(prev, "第一轮正文无着落而已。");
		const r2 = auditCompactionExit(prev, "第二轮正文也无着落。");
		assert.ok(r2.summary.includes("<lost-items>"));
		const r3 = auditCompactionExit(r2.summary, "第三轮正文同样无着落。");
		// <lost-items> 附录段里的旧条目不得被当作「上一张实质条目」再核对（SKIP 口径）
		assert.ok(!r3.summary.split("<lost-items>")[1]?.includes("旧摘要的实质条目一二三四五六七</lost-items>"));
	});
});

describe("compaction-audit 与 convergence 水位三档叠加", () => {
	it("水位三档判定与注入面正常，审计在收敛喂料下照常工作", () => {
		assert.equal(convergencePressure(100), "normal");
		assert.equal(convergencePressure(13_000), "tighten");
		assert.equal(convergencePressure(25_000), "hard");
		const prev = "- 路径 /opt/a/b.ts 与 commit deadbee 要保留\n- 实质条目：把派单改异步队列模式执行";
		const { fed, pressure } = injectVolumeHeader(prev);
		assert.ok(fed.startsWith("<summary-volume>"));
		assert.ok(convergenceInstructions(pressure, extractRetainSet(prev)).includes("deadbee"));
		// 收敛压力下摘要仍引用坐标 → 零附录；丢坐标 → 仅计数零呈现（审计独立于水位档）
		const good = "新摘要保留 /opt/a/b.ts、deadbee，并把派单改为异步队列模式执行（收敛折叠）。";
		assert.equal(auditCompactionExit(prev, good).appendix, "");
		const bad = "收敛出清后的短摘要。";
		const rb = auditCompactionExit(prev, bad);
		assert.ok(rb.summary.startsWith(bad), "正文逐字节未动（后续若有 <lost-items> 属双轮升级，非丢坐标呈现）");
		assert.ok(!rb.summary.includes("<lost-coords>"), "丢坐标零呈现");
			assert.ok(rb.lostCoords.paths.includes("/opt/a/b.ts"), "缺失仅计数面可见");
	});
});

describe("compaction-audit findMissingCoords 纯函数", () => {
	it("只报缺失坐标，齐全为空", () => {
		const prev = "/opt/x/a.ts a1b2c3d ownership-refactor";
		assert.deepEqual(findMissingCoords(prev, "含 /opt/x/a.ts、a1b2c3d、ownership-refactor"), {
			paths: [],
			commits: [],
			ids: [],
		});
		assert.equal(findMissingCoords(prev, "无").paths.length, 1);
	});
});
