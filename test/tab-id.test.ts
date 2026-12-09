/**
 * tab-id 单（TAB-IDENTITY §一，2026-11-30）：T 序号作为 tab 标识（窗 id 退役单 2026-12-01 收敛呈现）。
 * 断言：
 * - A1 换窗保号寻的成功（resolveTabIdRow 按 tabId 命中行，行 windowId 现查）；
 * - A2 会话替换后旧号报「已终止」不投递（行 tabId 清位 → 查不到）；
 * - A3 重启不复用号（counter 持久单调）；counter 缺失按现有最大号+1 且留痕
 *   （tab-id 事件 action=bootstrap）；损坏 fail-closed 报错不猜号；
 * - A4 [退役] 窗 id 别名路径已删除；aliasHintFor 仅存测试引用。
 * 全套单测：发号锁、幂等惰性发号、upsert/patch/adoptIfAbsent 自动补号、
 * 窗名/呈现层 T 形态。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	TAB_COUNTER_FILE,
	TAB_ID_FIELD,
	readTabCounter,
	allocateTabIdLocked,
	ensureRowTabIdLocked,
	isTabIdRef,
	isWindowIdRef,
	resolveTabIdRow,
	tabTerminatedError,
	aliasHintFor,
} from "../domain/tab-id.ts";
import { openRegistry, physicalKeyOf } from "../domain/registry.ts";
import { appendEvent, readEvents } from "../core/events.ts";
import { formatWindowName, stripWindowNamePrefixes } from "../domain/role-identity-backfill.ts";
import { windowDisplayForm, translateWindowIdsInMessage } from "../domain/role.ts";
import { hasIndexPrefix } from "../domain/window-name-refresher.ts";
import type { TabRecord } from "../domain/registry.ts";

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "pps-tab-id-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	return dir;
}

function row(over: Partial<TabRecord> & { windowId: string }): TabRecord {
	return {
		label: "t",
		project: "/p",
		createdAt: "2026-11-30T00:00:00.000Z",
		...over,
	} as TabRecord;
}

describe("tab-id 发号与持久化", () => {
	test("counter 缺失 → 惰性起步 max+1；连续发号单调", () => {
		const root = tempRoot();
		try {
			const tabs = [row({ windowId: "@1", tabId: "T5" }), row({ windowId: "@2" })];
			const first = allocateTabIdLocked(tabs, root);
			assert.equal(first.tabId, "T6");
			assert.equal(first.bootstrapped, 6);
			const second = allocateTabIdLocked(tabs, root);
			assert.equal(second.tabId, "T7");
			assert.equal(second.bootstrapped, undefined, "起步只发生一次");
			// 持久化：重启（重新读盘）不复用
			const again = allocateTabIdLocked(tabs, root);
			assert.equal(again.tabId, "T8");
			assert.equal(readTabCounter(root)?.next, 9);
		} finally {
			rmSync(root, { recursive: true, force: true });
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		}
	});

	test("counter 损坏 → fail-closed 报错，不猜号不从记录推断", () => {
		const root = tempRoot();
		try {
			writeFileSync(join(root, TAB_COUNTER_FILE), "{not json");
			assert.throws(() => readTabCounter(root), /corrupted/);
			assert.throws(() => allocateTabIdLocked([row({ windowId: "@1", tabId: "T9" })], root), /corrupted/);
		} finally {
			rmSync(root, { recursive: true, force: true });
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		}
	});

	test("counter 缺失 + 无记录 → 从 T1 起步", () => {
		const root = tempRoot();
		try {
			const first = allocateTabIdLocked([], root);
			assert.equal(first.tabId, "T1");
			assert.equal(first.bootstrapped, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		}
	});

	test("惰性发号幂等：已有 T 号的行原样返回", () => {
		const root = tempRoot();
		try {
			const r = row({ windowId: "@1", tabId: "T3" });
			const tabs = [r];
			let written: TabRecord | undefined;
			const id = ensureRowTabIdLocked(r, tabs, (n) => { written = n; }, root);
			assert.equal(id, "T3");
			assert.equal(written, undefined, "幂等不重写不发新号");
		} finally {
			rmSync(root, { recursive: true, force: true });
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		}
	});

	test("发号落 tab-id 事件留痕（assign + bootstrap）", () => {
		const root = tempRoot();
		try {
			const tabs = [row({ windowId: "@1", tabId: "T2" })];
			ensureRowTabIdLocked(row({ windowId: "@3", label: "w" }), tabs, () => {}, root);
			// fsync 是调度的（scheduleFsync）：立即读可能残行（readEvents 丢弃无换行
			// 尾行）。留痕断言读原始文本（写路径本身已同步写完）。
			const raw = readFileSync(join(root, "events.jsonl"), "utf8");
			const tabIdEvs = raw.split("\n").filter((l) => l.includes('"type":"tab-id"'));
			assert.equal(tabIdEvs.length, 1);
			const ev = JSON.parse(tabIdEvs[0]!);
			assert.equal(ev.action, "bootstrap");
			assert.equal(ev.tabId, "T3");
		} finally {
			rmSync(root, { recursive: true, force: true });
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		}
	});
});

describe("tab-id registry 接线", () => {
	test("upsert 首落行即发号；adoptIfAbsent 同拍发号；patch 惰性补号", () => {
		const root = tempRoot();
		process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "tabs.json");
		try {
			const reg = openRegistry(join(root, "tabs.json"));
			reg.upsert(row({ windowId: "@1", label: "a" }));
			const r1 = reg.load()[0]!;
			assert.match(r1.tabId ?? "", /^T\d+$/);
			reg.upsert({ ...r1 }); // 再落同行：保持原号
			assert.equal(reg.load()[0]!.tabId, r1.tabId);
			reg.adoptIfAbsent(row({ windowId: "@2", label: "b" }));
			const r2 = reg.load().find((t) => t.windowId === "@2")!;
			assert.match(r2.tabId ?? "", /^T\d+$/);
			assert.notEqual(r2.tabId, r1.tabId);
			// patch 惰性补号：手工造无号行
			reg.upsert({ ...row({ windowId: "@3", label: "c" }), tabId: undefined });
			// upsert 带显式 undefined 也发号（T 号规则：登记即有号）
			const r3 = reg.load().find((t) => t.windowId === "@3")!;
			assert.match(r3.tabId ?? "", /^T\d+$/);
			// patch 显式清位（换会话作废）：行号消失
			const patched = reg.patch("@3", { tabId: undefined, sessionId: "new-sid" });
			assert.equal(patched?.tabId, undefined);
		} finally {
			rmSync(root, { recursive: true, force: true });
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		}
	});
});

describe("tab-id 解析与断言", () => {
	test("A1 换窗保号寻的：tabId 命中行，行 windowId 即现查窗口", () => {
		const rows = [row({ windowId: "@9", tabId: "T4", label: "moved" })];
		const res = resolveTabIdRow(rows as never[], "T4");
		assert.ok(res);
		assert.equal(physicalKeyOf(res!.row as never), "@9");
		assert.equal(res!.label, "moved");
		// 同一 T 号换窗（行 windowId 更新）仍命中
		const moved = [row({ windowId: "@12", tabId: "T4", label: "moved" })];
		assert.equal(physicalKeyOf(resolveTabIdRow(moved as never[], "T4")!.row as never), "@12");
	});

	test("A2 会话替换（tabId 清位）→ 查不到 → 已终止文案，不回退同号窗口", () => {
		const rows = [row({ windowId: "@9", label: "replaced" })]; // tabId 无（已作废）
		assert.equal(resolveTabIdRow(rows as never[], "T4"), null);
		assert.match(tabTerminatedError("T4"), /已终止/);
		// 已关闭（released）行同样终止
		const closed = [row({ windowId: "@9", tabId: "T4", releasedAt: "2026-11-30T00:00:00Z" })];
		assert.equal(resolveTabIdRow(closed as never[], "T4"), null);
	});

	test("A4 [退役保留] aliasHintFor：命中行带 T 号 → 建议文案；无号 → 空串", () => {
		const rows = [row({ windowId: "@9", tabId: "T4", label: "x" })];
		assert.match(aliasHintFor("@9", rows as never[]), /prefer its tab id T4/);
		const noId = [row({ windowId: "@9", label: "x" })];
		assert.equal(aliasHintFor("@9", noId as never[]), "");
	});

	test("形态判定：T 号 / 窗 id / 其他", () => {
		assert.ok(isTabIdRef("T37"));
		assert.ok(!isTabIdRef("@37"));
		assert.ok(!isTabIdRef("37"));
		assert.ok(isWindowIdRef("@37"));
		assert.ok(!isWindowIdRef("T37"));
	});

	test("寻的前置解析（退役保留）：T 号未命中 → terminated；窗 id → identity（旧路）", async () => {
		const { resolveTargetRef } = await import("../context.ts");
		const tabs = [row({ windowId: "@9", tabId: "T4", label: "x" })];
		assert.equal(resolveTargetRef("@9", tabs as never[]).kind, "identity");
		assert.equal(resolveTargetRef("some-label", tabs as never[]).kind, "identity");
		const term = resolveTargetRef("T99", tabs as never[]);
		assert.equal(term.kind, "terminated");
		assert.match((term as { error: string }).error, /T99 已终止/);
	});
});

describe("tab-id 呈现层", () => {
	test("窗名：有 T 号 → T37·proj·w·label；无号无前缀（窗 id 不示人）；strip 双形态", () => {
		const withT = formatWindowName({ role: "worker", project: "/x/a", label: "fix", tabId: "T7" }, "@2");
		assert.equal(withT, "T7·a·w·fix");
		const noT = formatWindowName({ role: "worker", project: "/x/a", label: "fix" }, "@2");
		assert.equal(noT, "a·w·fix", "无 T 号 → 无寻址段前缀（窗 id 退役单 2026-12-01）");
		assert.equal(stripWindowNamePrefixes("T7·a·w·fix"), "fix");
		assert.equal(stripWindowNamePrefixes("@2·a·w·fix"), "fix", "旧窗 id 前缀形态仍可剥（存量收编）");
		assert.ok(hasIndexPrefix("T7·a·w·fix", 7), "T-form counts as a conformant prefix");
	});

	test("回执呈现：windowDisplayForm/translate 用 T 号；无号行只显 label/不替换", () => {
		const rows = [{ windowId: "@5", label: "task", tabId: "T11" }, { windowId: "@6", label: "old" }];
		assert.equal(windowDisplayForm("@5", rows as never[]), "T11·task");
		assert.equal(windowDisplayForm("@6", rows as never[]), "old", "无号只显 label");
		const msg = translateWindowIdsInMessage("check @5 and @6", rows as never[]);
		assert.ok(msg.includes("T11·task"));
		assert.ok(msg.includes("@6"), "无号行不替换（不猜号）");
	});
});
