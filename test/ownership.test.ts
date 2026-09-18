import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deadRecords, holderOfSessionFile, openRegistry } from "../ownership.ts";
import type { WindowInfo } from "../tabs.ts";

function win(id: string): WindowInfo {
	return {
		windowId: id,
		paneId: `%${id}`,
		index: 0,
		name: "n",
		dead: false,
		active: false,
		currentCommand: "node",
		currentPath: "/p",
	};
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-registry-"));
}

test("upsert/remove/reconcile roundtrip drops dead windows", () => {
	const dir = tempDir();
	try {
		const reg = openRegistry(join(dir, "tabs.json"));
		reg.upsert({ windowId: "@1", label: "a", project: "/a", createdAt: "t" });
		reg.upsert({ windowId: "@2", label: "b", project: "/b", createdAt: "t" });
		// upsert replaces same windowId
		reg.upsert({ windowId: "@2", label: "b2", project: "/b", createdAt: "t2" });
		assert.equal(reg.load().length, 2);
		assert.equal(reg.load().find((t) => t.windowId === "@2")?.label, "b2");

		const alive = reg.reconcile([win("@2")]);
		assert.deepEqual(alive.map((t) => t.windowId), ["@2"]);
		assert.equal(reg.load().length, 1); // persisted cleanup
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reconcile keeps file untouched when nothing changed", () => {
	const dir = tempDir();
	try {
		const reg = openRegistry(join(dir, "tabs.json"));
		reg.upsert({ windowId: "@1", label: "a", project: "/a", createdAt: "t" });
		const path = join(dir, "tabs.json");
		const before = readFileSync(path, "utf8");
		reg.reconcile([win("@1")]);
		assert.equal(readFileSync(path, "utf8"), before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("corrupt registry file starts fresh", () => {
	const dir = tempDir();
	try {
		writeFileSync(join(dir, "tabs.json"), "{not json");
		const reg = openRegistry(join(dir, "tabs.json"));
		assert.deepEqual(reg.load(), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("holderOfSessionFile finds the single holder", () => {
	const tabs = [
		{ windowId: "@1", label: "a", project: "/a", sessionFile: "/s1.jsonl", createdAt: "t" },
		{ windowId: "@2", label: "b", project: "/b", createdAt: "t" },
	];
	assert.equal(holderOfSessionFile(tabs, "/s1.jsonl")?.windowId, "@1");
	assert.equal(holderOfSessionFile(tabs, "/none.jsonl"), undefined);
	assert.equal(holderOfSessionFile(tabs, undefined), undefined);
});

test("deadRecords lists registry entries without a live window", () => {
	const tabs = [
		{ windowId: "@1", label: "a", project: "/a", createdAt: "t" },
		{ windowId: "@2", label: "b", project: "/b", createdAt: "t" },
	];
	assert.deepEqual(deadRecords(tabs, [win("@2")]).map((t) => t.windowId), ["@1"]);
});
