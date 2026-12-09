import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { findLastEnter, findLastLeave, writeEnter, writeLeave, type EntryLike } from "../core/breadcrumbs.ts";

const ENTER = "project-switch-enter";
const LEAVE = "project-switch-leave";

test("findLastEnter: returns the latest enter marker data", () => {
	const entries = [
		{ type: "custom", customType: ENTER, data: { from: { cwd: "/a" }, at: "t1" } },
		{ type: "message" },
		{ type: "custom", customType: ENTER, data: { from: { cwd: "/b" }, at: "t2" } },
	] as EntryLike[];
	assert.equal(findLastEnter(entries)?.from.cwd, "/b");
});

test("findLastEnter: null when absent", () => {
	assert.equal(findLastEnter([{ type: "message" }] as EntryLike[]), null);
});

test("findLastLeave: finds marker, ignores enter", () => {
	const entries = [
		{ type: "custom", customType: ENTER, data: {} },
		{ type: "custom", customType: LEAVE, data: { to: { cwd: "/x" }, at: "t", reason: "r" } },
	] as EntryLike[];
	const leave = findLastLeave(entries);
	assert.equal(leave?.to.cwd, "/x");
	assert.equal(leave?.reason, "r");
});

test("write markers append via the given sink", () => {
	const appended: { type: string; data?: unknown }[] = [];
	const sink = { appendCustomEntry: (type: string, data?: unknown) => appended.push({ type, data }) };
	writeEnter(sink, { cwd: "/a", sessionId: "s1", file: "/a.jsonl" });
	writeLeave(sink, { cwd: "/b" }, "why");
	assert.equal(appended.length, 2);
	assert.equal(appended[0].type, ENTER);
	assert.deepEqual((appended[0].data as { from: { cwd: string } }).from, { cwd: "/a", sessionId: "s1", file: "/a.jsonl" });
	assert.equal(appended[1].type, LEAVE);
	assert.equal((appended[1].data as { reason?: string }).reason, "why");
});
