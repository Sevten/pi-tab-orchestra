// 根入口 shim：实现迁至 board/board.ts（目录分层单）。pi.extensions 指向本文件，
// 用户级软链与 package.json 不变；named + default 双路转发。
export * from "./board/board.ts";
export { default } from "./board/board.ts";
