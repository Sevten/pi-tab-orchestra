# 红测定性：board.test.ts 两用例（接线冒烟 / 压缩清空台账兜底）flaky 判据

日期：2026-11-30。作者：T·restructure-s1s2 工人席。

## 现象
- 全量并发跑下偶发（16 连跑中 0 次复现 → 此前 8 连跑 0 次；特定负载下曾复现）：
  ① 「board.ts: session_compact 注入 + /board 命令 + 台账落盘」断言
    `--full 展开逐行全史`（`| api-9 |` 缺席，实见生产 registry 的
    `pi-tab-orchestra [管家]` 行占了活窗区）；
  ② 「压缩清空台账合并兜底」waitAnchored 超时（首个合格 tick 未锚定）。

## 定性判据

判据 1（环境隔离缺失，非产品缺陷）——成立：
- 两用例**均未设 PI_TAB_ORCHESTRA_REGISTRY**（test/board.test.ts 29 处
  makeLiveHarness 里仅 2 处显式设 registry；本两用例不在其中）。
- registryPath() 无注入时直读生产 tabs.json（domain/registry.ts REGISTRY_PATH），
  而 isTestEnv 护栏只覆盖 isPmSeatRow 一处（domain/scope.ts:139 注释明示
  「不触生产 registry」），refreshOwnershipContext / collectRecords /
  assembleRenderInputs / prepareBoard 的 openRegistry 调用**无此护栏**。
- 本席调试期间（T1561 排查 tickdbg.mjs 未设 REGISTRY env）确实在生产
  tabs.json 留下了 `pm-harness/sess-live-1` 与 `pi-tab-orchestra` 两行——
  与红测实见行完全吻合（ft3/ft4 复现：清除生产行后同一断言 20 连跑全绿）。

判据 2（产品缺陷）——未发现：
- 单进程复现脚本（/tmp/ftx2/ft4.mjs，同参同场地）`--full` 逐行展开、
  锚定/唤醒/基线推进全链路正确；c8b 修补后全量 16+ 连跑仅 self-check
  环境性预存失败。
- S1 fuzz 套件（双跑逐字符 diff 恒空 + 判变键恒等）18/18 恒绿，
  产品渲染/判变等价性有常驻锁。

## 结论
**疑似测试基建隔离缺失（isTestEnv 护栏未覆盖 registry 全部读点），
非 S1S2 产品代码缺陷。** 生产 registry 被本席调试运行污染是直接诱因。
转后续单：①test-guard 扩展到 openRegistry 全读点（或测试强制注入
PI_TAB_ORCHESTRA_REGISTRY）；②生产 tabs.json 清理 pm-harness/
pi-tab-orchestra 调试残留行（T1561 调试遗留）。
