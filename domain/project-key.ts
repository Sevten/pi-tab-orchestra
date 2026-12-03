/**
 * project-key — 项目键归一（假唤醒修复单 C 拆出，2026-11-28）：原 scope.ts 私有
 * projectKey 提升为 domain 级单一实现——scope 侧血缘判定与 projection.ts fold 侧
 * origin 归属判定（本会话自伤豁免）共用同一判据，禁止第二处 basename 拼装漂移。
 */

/** 去尾斜杠（空路径归 "/"）。 */
export const stripPath = (p: string): string => p.replace(/[\\/]+$/, "") || "/";

/** 项目键归一：绝对路径与 basename 视为同一键（回归修复，2026-11-22；见 docs/DESIGN-final 对应拍板）。
 *  病灶：看板行的 project 是 basename（快照/事件侧写入口径），归属项目是绝对路径
 *  （registry home）——精确等价比较恒 false，PM 域收窄把本会话派出行全滤掉（活窗 0）。
 *  键 = 末段 basename；两侧同键即同项目。 */
export const projectKey = (p: string): string => stripPath(p).split(/[\\/]/).pop() ?? stripPath(p);
