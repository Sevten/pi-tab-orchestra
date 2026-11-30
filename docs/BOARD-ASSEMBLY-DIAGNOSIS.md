# board-assembly-regression 单·结构诊断报告（根治方案级）

> 作者：T169·board-assembly-regression 工人席（worktree /tmp/wt-boardfix，分支
> `fix/board-assembly-regression`）。日期：2026-11-30。用户拍板：看板渲染/装配链
> 反复出回归 → 评估是否需要彻底重构。

## 一、本轮三个回归实例（全部真机实证 + 已修复）

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 他席 PM 行（@11/@89）「待处置/最后回复」列仍显示 | 标签同源化（aa10a44）后活窗行 label = tmux 窗名真值（`@11·a·pm·adaptixc2`），`isPmSeatRow` 行身份对账按 label 等值判——registry 简式 label 漂移 → 静默 miss → fail-closed 不瘦身 | 对账键改 `registryLabel ?? label`（取数层 rename 翻译时随行携带原 label）；commit 600cf5f |
| 2 | 新 spawn 工人行（@106/T121）首个看板不出现 | `refreshOwnershipContext` fire-and-forget 竞态：windowIdByLabel 未含新行 → 归属 verdict=fresh → 行进历史区 | registry 现势（label→windowId 单一真源）逐行补缺 + liveness 事实存活集为界的 aliveWindowIds 补判；commit 600cf5f + f47acbd |
| 3（追加②） | 已退行 ack 后「待处置 1↔0」反复翻转 → 判变 → 无新事项唤醒 | **双重账面源**：头部 totals 已走台账单源（@98），但投影 fold 的自伤豁免（修复单 C）把本席 ack 的 lastDisposition/unacked 也豁免——selfOrigin fold 留 unacked（账面待处置），full fold（watchdog/tab_ledger/无参读）落已交付**并写投影快照**；下次 selfOrigin 读命中快照 → 账面翻面 → 摆动 | 豁免收窄为只豁 ackCount（账面态读法无关）；commit 567eb6f |
| 4（追加③） | tab_ack 出口锚定后同回合+下一 tick 仍判变化 | anchorWakeBaseline 独立 readProjection 且 `if (p.degraded) return`——事件写盘→投影可读窗口期内锚定冻进旧指纹；@98 一路化后锚定读源未同步 | anchor 切唯一读点 + degraded 不再冻结基线；commit 567eb6f |

## 二、renderBoard opts 面与装配链盘点

**opts 面**（`domain/board/board-render.ts` renderBoard 第二参）：约 **27 个可选字段**，
含 3 个 Map（windowIdByLabel / tabIdByLabel / foreignPmLabelMap）、约 12 个布尔/开关
（allHistory / detail / stewardView / labelFiltered / debtOnly / scopeGlobal…）、
若干函数字段（identityOf / taskbookLookup）。全部可选、全部缺省有「保守行为」，
**缺省 miss 零报错**。

**装配链**：三条消费线（① 装配体 assembleBoard；② pushBoard 注入线；③ tab_board
工具线）各自调 `assembleRenderInputs`（2026-11-27 已归一为唯一参数拼装点）+ 各自
跑 `prepareBoard`/scope 解析 + 各自调 collectRecords。归一单消灭了「参数拼装双路径」，
但**取数点与判据双源**没归一——本轮 4 个实例全部是「同一份账面，两条读法」：
- 头部 totals（台账）vs 行级 pendingCol（投影/事件流）→ 实例 3；
- 锚定（投影）vs 判变键（台账）→ 实例 4；
- 行 label（tmux 窗名）vs 对账键（registry label）→ 实例 1；
- windowIdByLabel（归属缓存）vs registry 现势 → 实例 2。

**结构性缺陷候选（明确回答用户）**：是的——「可选 opts + miss 静默降级」是本链的
系统性病灶。每个可选字段的缺省行为都是一条隐性分支，回归不是「写错代码」而是
「上游数据形态变化（窗名改名/行换 id/账面换源）落入某条 miss 分支」。@80（头部）、
@84（判变键）、@98（计数一路化）、本轮四例——同族回归已出 7 次，模式恒定：
**新增一个真源切换时，下游还有一个消费点没切**。

## 三、根治方案（已落地部分 + 建议后续单）

### 已落地（本分支，commits 600cf5f→2fd0b59）
1. **账面单一读点 `readBoardLedgerSnapshot()`**（domain/dispositions.ts）：严格台账读
   + 投影叠加 + 提问超时联动一次产出。五处消费全部切换并锁死：头部 totals、行级
   pendingCol（同一 records.counts 下发）、判变键 boardChangeSegments、anchorWakeBaseline、
   wakeChangePending 快查。tab_ledger deliveryRecords 同参同源。
2. **结构性防线**：test/board-ledger-single-read.test.ts A①②③——grep 级断言锁死
   「四处只许调唯一读点」，任何一处改回独立取数即测试红。
3. **判据①-④ 回归锁**：tab_ack 后同回合+下一 tick 判变不翻（全链路 anchor 形态）、
   已退行 ack 后 N 次渲染行段恒定、他席 PM 行六列全空、新 spawn 行首 tick 必现。

### 建议后续单（未实施，供拍板）
1. **渲染 opts 必填化 + miss 显式报错**（中代价）：把「缺省 = 保守降级」的字段按
   危险度分档——账面/身份/归属类（foreignPmLabelMap / selfIds / ownership）改必填，
   miss 即抛；视图形态类（detail/full/debtOnly）保持可选。代价：renderBoard 签名
   变更 + 三条消费线 + ~30 个测试文件触点；收益：miss 分支从「静默降级」变「当场
   报错」，同族回归从「真机发现」变「测试发现」。
2. **prepareBoard 唯一出口**（中代价）：三条消费线的 prepareBoard/scope 解析/collect
   Records 三连收敛为一个 `assembleBoardContext()`，消费线只传视图形态参数。
   代价：装配体重排，测试触点多；收益：杜绝「同参不同源」的最后一类缝隙。
3. **判据键与渲染行同源断言常驻**（低代价，强烈建议先行）：boardChangeSegments 与
   renderBoard 行集的逐字段一致性 fuzz（同一 records 双出口 diff 恒空），已在
   wake-gate-source-unify 有雏形，补齐为常驻测试。

## 四、验收判据状态
- ① tab_ack 后同回合+下一 tick 判变不翻：✅（B/C 节测试 + 19:00 形态端到端 anchor 形态）
- ② 已退行 ack 后 N 次渲染行段恒定：✅（C/D①②）
- ③ 他席 PM 行六列全空：✅（E① + repro 实证）
- ④ 新 spawn 工人行首 tick 必现：✅（F① + repro 实证）
- ⑤ 四处同源断言测试（结构性锁）：✅（A①②③，扩展至五处）
- ⑥ grep 证明无独立账面读点残留：✅（collectRecords/anchor/tab_ledger/快查全部经
  readBoardLedgerSnapshot；board.ts 残余 readProjection 仅 2 处：legacy MSG_BOARD
  渲染器与 tab_ledger 销读——均为非账面消费面）

测试：1348 条，1347 绿（唯一失败 = self-check worktree 预存，与本单无关）。
