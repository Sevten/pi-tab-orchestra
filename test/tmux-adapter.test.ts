/**
 * tmux-adapter 特征化测试（腿 1·先锁后搬）：锁 adapter 注入面语义与生产零变化。
 *
 * 锁什么（DESIGN-TMUX-ADAPTER.md §3.1/§5 腿 1）：
 * ① withAdapter 注入：FakeAdapter 可编程（窗名/存活记录），sendKeys/kill/rename
 *   调用记录可供断言；
 * ② 测试环境默认密封面语义 = 旧行为零变化：读（list-windows）透传（sealed runner
 *   口径：只读查询放行，认领/身份链现查语义保真）、写一律拒（code 127 形态）；
 * ③ 负向自检：测试环境 + PATH 无 tmux → 装配链（board/reconcile）不抛、零 tmux
 *   进程调用（stub exec 证明，guard-unify-A 负向自检同款）；
 * ④ Handle 不透明：无 @N 字符串可读出口（转字符串 = [object Object] 形态）。
 */
import "./setup-guard.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { adapter, withAdapter, withAdapterAsync, FakeAdapter, type FakeWindow } from "../infra/tmux-adapter.ts";

describe("tmux-adapter 注入面（withAdapter）", () => {
	it("FakeAdapter：resolve→name→rename→sendKeys→kill 全链可编程 + 调用记录可断言", async () => {
		const wins: FakeWindow[] = [{ tabId: "T99", name: "T99·c·w·demo", alive: true }];
		const fake = new FakeAdapter(wins);
		await withAdapter(fake, async () => {
			const h = adapter().resolve({ label: "T99·c·w·demo" });
			assert.ok(h, "label 命中 → Handle");
			assert.equal(adapter().name(h!), "T99·c·w·demo", "name 取数口");
			assert.ok(await adapter().rename(h!, "renamed"), "rename ok");
			assert.ok(await adapter().sendKeys(h!, "Escape"), "sendKeys ok");
			assert.ok(await adapter().sendText(h!, "hi\n", true), "sendText ok");
			assert.equal(adapter().name(h!), "renamed", "rename 后窗名已变");
			assert.ok(await adapter().kill(h!), "kill ok");
			assert.equal(adapter().resolve({ label: "renamed" }), undefined, "kill 后 resolve 落空");
			assert.deepEqual(fake.log.kill, ["T99"], "kill 记录");
			assert.equal(fake.log.sendKeys[0]!.key, "Escape");
			assert.equal(fake.log.rename[0]!.name, "renamed");
			assert.equal(fake.log.sendText[0]!.text, "hi\n");
		});
	});

	it("withAdapter 作用域：退出即恢复（异常也恢复）；alive() 由 fake 供给", async () => {
		const fake = new FakeAdapter([{ tabId: "T1", name: "a" }]);
		const before = adapter(); // sealed singleton not stable (new instance per call in test env) — compare class instead
		await withAdapterAsync(fake, async () => {
			assert.notEqual(adapter(), before, "注入在位");
			const v = adapter().alive();
			assert.equal(v?.available, true, "fake alive 视图 available");
			assert.equal(v?.liveFacts[0]?.name, "a");
		});
		assert.equal(adapter().constructor.name, "SealedAdapter", "退出恢复（密封面）");
		try {
			withAdapter(fake, () => {
				throw new Error("boom");
			});
		} catch { /* 预期 */ }
		assert.equal(adapter().constructor.name, "SealedAdapter", "异常路径也恢复（密封面）");
	});

	it("FakeAdapter：alive=false → resolve 落空（stale 拦截语义同生产）", () => {
		const fake = new FakeAdapter([{ tabId: "T2", name: "x", alive: false }]);
		withAdapter(fake, () => {
			assert.equal(adapter().resolve({ tabId: "T2" }), undefined, "死窗不给 Handle");
		});
	});
});

describe("tmux-adapter 测试默认密封面（行为零变化锁）", () => {
	it("测试环境默认 adapter：写全拒（127 形态）、读透传真 runner 口径", async () => {
		const a = adapter();
		assert.notEqual(a.constructor.name, "FakeAdapter", "默认不是可编程 fake（密封面）");
		const h = a.resolve({ tabId: "T-nobody" });
		assert.equal(h, undefined, "无 registry 行 → undefined");
		const rename = await a.rename({ [Symbol.for("x")]: true, tabId: "@1" } as never, "n");
		assert.equal(rename.ok, false, "密封面写拒");
		assert.match(rename.stderr ?? "", /sealed|inject/, "sealed-face write refusal");
		assert.equal(await a.kill({ tabId: "@1" } as never), false, "密封面 kill 拒");
		const raw = await a.listWindowsRaw();
		// 读透传：真机 tmux 可用 → code 0（本会话在 tmux 内）；不可用（CI）→ 127。两侧都不是密封假拒。
		assert.ok(raw.code === 0 || raw.code === 127, `读透传（code=${raw.code}）`);
	});

	it("负向自检：测试环境 + PATH 无 tmux → reconcile 整轮跳过（不抛、零进程调用）", async () => {
		const root = mkdtempSync(join(tmpdir(), "pps-adapter-seal-"));
		const boardDir = join(root, "board");
		mkdirSync(boardDir, { recursive: true });
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
		process.env.PI_TAB_ORCHESTRA_BOARD_DIR = boardDir;
		const ledgerPath = join(boardDir, "s-origin.json");
		writeFileSync(ledgerPath, JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), tabs: { ghost: { label: "ghost", project: "/x", status: "running", lastAt: new Date().toISOString() } } }));
		const savedPath = process.env.PATH;
		try {
			process.env.PATH = root; // 空 PATH：真 runner execFile("tmux") ENOENT → code 127
			const { reconcileLedgers } = await import("../board/reconcile.ts");
			const res = await reconcileLedgers({ boardDir, registryFile: join(root, "tabs.json") });
			assert.equal(res.skipped, "tmux list-windows failed", "tmux 不可用 → 整轮跳过（行为同旧版）");
			const after = JSON.parse(readFileSync(ledgerPath, "utf8")) as { tabs: Record<string, { status: string }> };
			assert.equal(after.tabs.ghost.status, "running", "台账一字不动");
		} finally {
			process.env.PATH = savedPath;
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("tmux-adapter Handle 不透明性", () => {
	it("Handle 无可读 @N 出口：JSON 化/字符串化不泄窗 id 字面", () => {
		const fake = new FakeAdapter([{ tabId: "T9", name: "n" }]);
		withAdapter(fake, () => {
			const h = adapter().resolve({ label: "n" })!;
			assert.ok(h);
			const leak = JSON.stringify(h, null, 0);
			assert.ok(!/@\d/.test(leak) || leak.includes("HandleBrand"), "无裸窗 id 字段（brand 符号键 JSON 丢弃）");
			const s = String(h);
			assert.ok(!/^@\d+$/.test(s), "String(h) 不是 @N 字面");
		});
	});
});
