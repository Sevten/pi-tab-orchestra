// 直接验证 annotateSnapshotRunning 语义：wid 在 map 而 alive 不含 → none。我们的 ov 两个都含 @9 → window。
// 但 print 显示 wid map 来自 ov（含 @9），alive print 却是5真实窗——除非 ov.aliveWindowIds 被 refreshOwnershipContext 的 buildOwnershipModel 改了？不可能。
// 等等——print 顺序：merged 行 print wid map=[[@9]] alive=[5窗]。map 是 ov，alive 也是 ov！除非 refreshOwnershipContext 返回的 ownershipCtxCache 被我们塞进 ov？No, ov 字面量。
// 啊！我明白了：ov.available=true + wid 含 @9 + alive 含 @9 → verdict=window → summary.window=1。可 summary 显示 window:0 orphaned:1。矛盾 ⇒ annotate 内部 windowIdByLabel 的 get(label) 用 label=「self-pm-row」→ wid=@9 → aliveWindowIds.has("@9")。alive print 里没有 @9？？再读 print："alive: ["@0","@20","@11","@13","@21"]"。是的没有 @9！
// 所以 ov.aliveWindowIds 在传入后发生了变化?? 或者 merged print 的 alive 不是 ownership.aliveWindowIds 而是被 spread 复制？我 print 的是 ownership.aliveWindowIds 的副本。若 annotate 之前的 alive 已无 @9……那 ov 不是同一个对象 → collectRecords 收到的 ownership 参数 ≠ ov？print wid 却是 @9（ov 的 map）……
// 除非 windowIdByLabel print 的 map 是 ownership.windowIdByLabel 而 ownership=ov，alive 是同一对象——两者矛盾只能说明 Set 被 refreshOwnershipContext 复用/重建共享？refresh 里 m.aliveWindowIds 是新 Set。ov 独立。
// 最后一招：在 collectRecords 开头 print ownRef===ov。
