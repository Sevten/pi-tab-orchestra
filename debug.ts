/**
 * debug — 内部诊断日志开关（2026-11-11 拍板「诊断噪音不进用户窗口」）。
 *
 * 扩展运行在用户 TUI 里：裸 stderr/console.error 会直接糊到用户窗口，令人误以为
 * 是过时/报错代码。故所有内部诊断（骨架审计违规、GC/reconcile/watchdog 过程、
 * env 配置告警等）统一走本模块——默认**静默**，`PI_PPS_DEBUG=1` 才输出；真需要
 * 用户知晓的异常走既有通知/投递注入通道（ui.notify / delivery），不裸奔 stderr。
 */
export const DEBUG_ENV_VAR = "PI_PPS_DEBUG";

export function isDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[DEBUG_ENV_VAR] === "1";
}

/** 诊断输出（默认丢弃）。tag 形如 "[pi-project-switcher reconcile]"。 */
export function debugLog(tag: string, msg: string, env: NodeJS.ProcessEnv = process.env): void {
	if (!isDebugEnabled(env)) return;
	console.error(`${tag} ${msg}`);
}

/** 预绑定 tag 的 logger（给只接受 (m: string) => void 的回调面用）。 */
export function debugLogger(tag: string, env: NodeJS.ProcessEnv = process.env): (m: string) => void {
	return (m: string) => debugLog(tag, m, env);
}
