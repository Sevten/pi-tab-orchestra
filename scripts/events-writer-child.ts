/**
 * events-writer-child.ts — 跨进程并发写者（test/events.test.ts 验收用）。
 * 用法：node events-writer-child.ts <root> <count> <writer>
 */
import { appendEvent } from "../board/events.ts";

const [root, count, writer] = process.argv.slice(2);
const n = parseInt(count ?? "0", 10);
const w = parseInt(writer ?? "0", 10);
for (let i = 0; i < n; i++) {
	appendEvent(root!, { type: "deliver", tab: `t${w}`, writer: w, seq: i });
}
console.log(`writer ${w}: ${n} events done`);
