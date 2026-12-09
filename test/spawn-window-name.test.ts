// 新增验收断言：dispatch 初始名与 recalcWindowName 同源 —— 独立单测
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-spawnname-mailbox-"));

test("spawn 初始窗名 === recalcWindowName 同源重算值（根因①修复断言）", async () => {
  const { dispatchToTab } = await import("../dispatch/dispatch.ts");
  const { openRegistry } = await import("../domain/registry.ts");
  const { recalcWindowName } = await import("../domain/role-identity-backfill.ts");
  const dir = mkdtempSync(join(tmpdir(), "pps-spawnname-"));
  process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
  try {
    const renames: { windowId: string; name: string }[] = [];
    const tmux = {
      spawnTab: async () => ({ ok: true, windowId: "@8", paneId: "%8", message: "" }),
      renameWindow: async (windowId: string, name: string) => { renames.push({ windowId, name }); return { ok: true, stderr: "" }; },
    };
    const registry = openRegistry(join(dir, "tabs.json"));
    const outcome = await dispatchToTab(
      { tmux: tmux as never, registry, tabs: [] as never, origin: { cwd: "/a", sessionId: "o1" }, maxTabs: 5, mailboxDir: dir },
      { mode: "clean", targetCwd: "/proj/b", briefing: "fix the login bug" } as never,
    );
    assert.equal(outcome.ok, true);
    const row = registry.load().find((t) => t.windowId === "@8");
    assert.ok(row, "行已落");
    const expected = recalcWindowName(row, "@8");
    // tab-id 单（TAB-IDENTITY 规则 7）：spawn 落行即发号，窗名寻址段 = T 号。
    assert.ok(expected && expected.startsWith(`${row.tabId}·`), `四段名（T 形态）：${expected}`);
    assert.deepEqual(renames, [{ windowId: "@8", name: expected }], "spawn 即按 recalcWindowName 重算 rename（同源）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
  }
});
