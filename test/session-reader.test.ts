import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	loadReading,
	renderHistory,
	capLine,
	truncateMiddle,
	countPathTurns,
	BUDGET,
	historyMaxBytes,
} from "../domain/session-reader.ts";

let seq = 0;
function fixture(): { lines: unknown[]; add: (role: string, text: string, parentId?: string) => string } {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	let last: string | null = null;
	const add = (role: string, text: string, parentId?: string) => {
		const id = `e${++seq}`;
		lines.push({
			type: "message",
			id,
			parentId: parentId ?? last,
			timestamp: `t${seq}`,
			message: { role, content: [{ type: "text", text }] },
		});
		last = id;
		return id;
	};
	return { lines, add };
}

function contentOf(lines: unknown[]): string {
	return lines.map((l) => JSON.stringify(l)).join("\n");
}

test("线性会话：轮次编号 = 顶层 user 消息，从 1 起", () => {
	const f = fixture();
	f.add("user", "第一轮问题");
	f.add("assistant", "第一轮回答");
	f.add("user", "第二轮问题");
	f.add("assistant", "第二轮回答");
	const r = loadReading(contentOf(f.lines));
	assert.equal(r.totalRounds, 2);
	assert.equal(r.branches.length, 1);
	assert.equal(r.offPathEntries, 0);
	assert.equal(r.turns[0].messages[0].role, "user");
});

test("树形会话：缺省读活动路径（文件末条 leaf）", () => {
	const f = fixture();
	f.add("user", "问题");
	f.add("assistant", "回答");
	const forkPoint = (f.lines.at(-1) as { id: string }).id;
	const aLeaf = f.add("assistant", "回答A线");
	f.add("assistant", "回答B线", forkPoint); // 分叉后末条 = B 线 leaf
	const r = loadReading(contentOf(f.lines));
	assert.equal(r.totalRounds, 1);
	assert.ok(r.branchLeaf !== aLeaf); // 活动路径 = B 线（文件末条）
	assert.equal(r.branches.length, 2);
	assert.equal(r.branches[0].isCurrent, true);
	// B 线文本在路径上
	const text = renderHistory(r, { view: "messages" }).text;
	assert.ok(text.includes("回答B线"));
	assert.ok(!text.includes("回答A线"));
});

test("branchLeaf 选定分支回放，轮次在所选路径上重数", () => {
	const f = fixture();
	f.add("user", "问题1");
	f.add("assistant", "答1");
	const forkPoint = (f.lines.at(-1) as { id: string }).id;
	const aLeaf = f.add("assistant", "答A");
	f.add("assistant", "答B", forkPoint);
	const r = loadReading(contentOf(f.lines), aLeaf);
	assert.ok(renderHistory(r, { view: "messages" }).text.includes("答A"));
	// forkTurn 相对查询路径标注
	assert.equal(r.branches.find((b) => b.leafId === aLeaf)!.forkTurn, null);
});

test("branchLeaf 不存在时诚实报错，不静默回退", () => {
	const f = fixture();
	f.add("user", "问题");
	assert.throws(() => loadReading(contentOf(f.lines), "no-such-leaf"), /not found/);
});

test("tree 视图：枚举分支含分叉点与轮数", () => {
	const f = fixture();
	f.add("user", "问题1");
	f.add("user", "问题2");
	const forkPoint = (f.lines.at(-1) as { id: string }).id;
	f.add("assistant", "主线回答");
	f.add("assistant", "岔线回答", forkPoint);
	const r = loadReading(contentOf(f.lines));
	const out = renderHistory(r, { view: "tree" }).text;
	assert.ok(out.includes("岔线回答"));
	assert.ok(out.includes("（当前）"));
	assert.ok(out.includes("自第 2 轮分出"));
});

test("范围查询 fromStep/toStep 含两端，结果头部报 totalSteps 与游标", () => {
	const f = fixture();
	for (let i = 1; i <= 5; i++) {
		f.add("user", `问题${i}`);
		f.add("assistant", `回答${i}`);
	}
	const r = loadReading(contentOf(f.lines));
	const out = renderHistory(r, { view: "messages", fromStep: 2, toStep: 3 }).text;
	// 步窗过滤 assistant 条目；步 2/3 的 assistant 消息（及 user 边界行）在窗内
	assert.ok(out.includes("回答2"), "步2 assistant 在窗内");
	assert.ok(out.includes("回答3"), "步3 assistant 在窗内");
	assert.ok(!out.includes("回答1"));
	assert.ok(!out.includes("回答4"));
	assert.match(out, /共 5 步/);
	assert.ok(out.includes("fromStep=6"));
});

test("summary 视图：只给最后一条 assistant 文本", () => {
	const f = fixture();
	f.add("user", "问题1");
	f.add("assistant", "回答1");
	f.add("user", "问题2");
	f.add("assistant", "回答2");
	const out = renderHistory(loadReading(contentOf(f.lines)), { view: "summary" }).text;
	assert.ok(out.includes("回答2"));
	assert.ok(!out.includes("回答1"));
});

test("full 视图含工具调用名与 toolResult 摘要，messages 不含", () => {
	const f = fixture();
	f.add("user", "跑一下测试");
	// 直接构造带 toolCall/toolResult 的 entry
	const lines = f.lines;
	let parent = (lines.at(-1) as { id: string }).id;
	lines.push({
		type: "message",
		id: `e${++seq}`,
		parentId: parent,
		timestamp: "tx",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm test" } }],
		},
	});
	parent = `e${seq}`;
	lines.push({
		type: "message",
		id: `e${++seq}`,
		parentId: parent,
		timestamp: "ty",
		message: {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "bash",
			content: [{ type: "text", text: "95 passing" }],
			isError: false,
		},
	});
	const full = renderHistory(loadReading(contentOf(lines)), { view: "full" }).text;
	assert.ok(full.includes("bash"));
	assert.ok(full.includes("npm test"));
	assert.ok(full.includes("95 passing"));
	const msgs = renderHistory(loadReading(contentOf(lines)), { view: "messages" }).text;
	assert.ok(!msgs.includes("npm test"));
	assert.ok(!msgs.includes("95 passing"));
});

test("tail 统一条目数：超 tail 丢最老条目（history-step 单③）", () => {
	const f = fixture();
	for (let i = 1; i <= 5; i++) {
		f.add("user", `问题${i}`);
		f.add("assistant", `回答${i}`);
	}
	const out = renderHistory(loadReading(contentOf(f.lines)), { view: "messages", tail: 2 }).text;
	// tail 统一条目数（history-step 单③）：末 2 条 = 用户5 + 回答5
	assert.ok(out.includes("回答5"));
	assert.ok(!out.includes("回答1\n"));
});

test("截断纯函数：单行限长带账、中段截断保头尾", () => {
	const longLine = "x".repeat(600);
	assert.ok(capLine(longLine).startsWith("x".repeat(500)));
	assert.ok(capLine(longLine).includes("[line truncated, 600 chars]"));
	const longText = `HEAD${"m".repeat(20000)}TAIL`;
	const mid = truncateMiddle(longText, 100);
	assert.ok(mid.startsWith("HEAD"));
	assert.ok(mid.endsWith("TAIL"));
	assert.ok(mid.includes("chars truncated"));
});

test("全局预算：超体积从最老轮丢起并标注", () => {
	const f = fixture();
	for (let i = 1; i <= 12; i++) {
		f.add("user", `问题${i}`);
		// 多行文本：单行不超行预算，整条被 message 预算截住，整体超全局预算
		f.add("assistant", `${("内容".repeat(100) + "\n").repeat(120)}${i}`);
	}
	const r = loadReading(contentOf(f.lines));
	assert.ok(r.turns.length === 12);
	const out = renderHistory(r, { view: "messages" }).text;
	assert.ok(out.includes("最老块先丢"));
	assert.ok(out.includes("12")); // 最新步保留（步12 末尾编号）
	assert.ok(!out.includes("问题1\n")); // 最老轮被丢
	assert.ok(Buffer.byteLength(out, "utf8") < historyMaxBytes() * 2.5); // 单条 message 预算 6KB 本身可超 8KB（clipMessage 先于总量上限，单块诚实保留）
});

test("countPathTurns：数指定路径轮次（快照基座用）", () => {
	const f = fixture();
	f.add("user", "问题1");
	f.add("assistant", "答");
	const forkPoint = (f.lines.at(-1) as { id: string }).id;
	f.add("user", "主线问题2");
	f.add("user", "岔线问题2", forkPoint);
	const entries = loadReading(contentOf(f.lines));
	assert.equal(countPathTurns([] as never), 0);
	assert.equal(entries.totalRounds, 2); // 活动路径（岔线）：问题1 + 岔线问题2
});

test("空会话与未知视图输入不崩溃", () => {
	const r = loadReading(
		contentOf([{ type: "session", version: 3, id: "s", timestamp: "t", cwd: "/tmp" }]),
	);
	assert.equal(r.totalRounds, 0);
	const out = renderHistory(r, { view: "messages" }).text;
	assert.ok(out.includes("尚无轮次记录"));
});

test("q 内容过滤：只留命中轮并报命中数；零命中诚实说", () => {
	const f = fixture();
	for (let i = 1; i <= 4; i++) {
		f.add("user", `问题${i}`);
		f.add("assistant", i === 2 ? `出现了 Error: EACCES` : `正常回答${i}`);
	}
	const r = loadReading(contentOf(f.lines));
	const hit = renderHistory(r, { view: "messages", q: "error" }).text; // 大小写不敏感
	assert.ok(hit.includes("命中 1 条"));
	assert.ok(hit.includes("EACCES"));
	assert.ok(!hit.includes("正常回答1"));
	const miss = renderHistory(r, { view: "messages", q: "不存在的词" }).text;
	assert.ok(miss.includes("命中 0 条"));
	assert.ok(miss.includes("无命中"));
});

test("q 与范围组合：先裁范围再过滤", () => {
	const f = fixture();
	for (let i = 1; i <= 6; i++) {
		f.add("user", `问题${i}`);
		f.add("assistant", i % 2 === 0 ? `关键字命中${i}` : `普通${i}`);
	}
	const r = loadReading(contentOf(f.lines));
	const out = renderHistory(r, { view: "messages", fromStep: 1, toStep: 3, q: "关键字" }).text;
	// q 条目化：只保留命中条目
	assert.ok(out.includes("命中2"));
	assert.ok(!out.includes("命中4"));
	assert.ok(!out.includes("命中6"));
});

test("q 匹配工具调用与结果（full 视图找报错场景）", () => {
	const f = fixture();
	f.add("user", "跑测试");
	const lines = f.lines;
	let parent = (lines.at(-1) as { id: string }).id;
	lines.push({
		type: "message",
		id: `e${++seq}`,
		parentId: parent,
		timestamp: "tx",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc9", name: "bash", arguments: { command: "npm test" } }],
		},
	});
	parent = `e${seq}`;
	lines.push({
		type: "message",
		id: `e${++seq}`,
		parentId: parent,
		timestamp: "ty",
		message: {
			role: "toolResult",
			toolCallId: "tc9",
			toolName: "bash",
			content: [{ type: "text", text: "AssertionError: expected 3 to equal 4" }],
			isError: true,
		},
	});
	const out = renderHistory(loadReading(contentOf(lines)), { view: "full", q: "assertionerror" }).text;
	assert.ok(out.includes("命中 1 条"));
	assert.ok(out.includes("AssertionError"));
});

test("tree 视图与 footer 输出完整 leaf id（可原样回传）", () => {
	const f = fixture();
	f.add("user", "问题");
	const forkPoint = (f.lines.at(-1) as { id: string }).id;
	f.add("assistant", "主线");
	const bLeaf = `leaf-branch-${"x".repeat(20)}`;
	f.lines.push({
		type: "message",
		id: bLeaf,
		parentId: forkPoint,
		timestamp: "tz",
		message: { role: "assistant", content: [{ type: "text", text: "岔线" }] },
	});
	const r = loadReading(contentOf(f.lines), bLeaf);
	const tree = renderHistory(r, { view: "tree" }).text;
	assert.ok(tree.includes(`@${bLeaf}`));
	const footer = renderHistory(r, { view: "messages" }).text;
	assert.ok(footer.includes(`branchLeaf=${bLeaf}`));
});

/* ---------------- COMM-ARCH-V2 §4：作者标记 from=user ---------------- */

test('from=user：只留含 [reply from user …] 的轮，且轮内成对含 tab 回复', () => {
	const f = fixture();
	f.add("user", "任务书：修登录页");
	f.add("assistant", "收到，开始检查");
	f.add("user", "[reply from user steward] 回答你的问题「A or B?」：用 A");
	f.add("assistant", "明白，按 A 执行");
	f.add("user", "[steer from dispatcher steward] 继续做第②条");
	f.add("assistant", "继续");

	const out = renderHistory(loadReading(contentOf(f.lines)), { view: "messages", from: "user" }).text;
	assert.match(out, /from=user：/);
	assert.match(out, /用 A/);
	assert.match(out, /明白，按 A 执行/, "轮内成对包含 tab 紧随回复");
	assert.ok(!out.includes("收到，开始检查"), "非直通回合的 assistant 条目被过滤");
	assert.ok(!out.includes("继续做第②条"), "机器 steer 不命中");
});

test('from=user：没有直通回复时诚实说明', () => {
	const f = fixture();
	f.add("user", "任务书");
	f.add("assistant", "好");
	const out = renderHistory(loadReading(contentOf(f.lines)), { view: "messages", from: "user" }).text;
	assert.match(out, /无用户直通回复/);
});
