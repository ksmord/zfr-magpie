// src/local/catalog-local.mjs — 【本地层 · 同步器永不写入】
// 移植版独有、上游 catalog.rs 不存在的模型行。
// 归属见 upstream-ledger.json -> catalog.builtin_rows.onesearch
//
// OneSearch / begamob lane（新）：
// 上游 model id 取自 APK 里的 OneSearchAi.MODELS，MODEL_MAP 是恒等映射
// （gpt-5-mini -> gpt-5-mini，gemini-2.5-pro -> gemini-2.5-pro），
// 所以对外宣告的 id 就是实际发出的 id。
//
// 下面两个窗口是**公开模型规格**，不是从 APK 观测到的值 —— APK 从不暴露
// context limit。把它们当作声明上限，而不是实测值。

/** 行形状与生成层一致：[id, lane, context_window, max_output, vision, reasoning] */
export const ONESEARCH_ROWS = [
  ["gpt-5-mini", "onesearch", 400000, 128000, true, true],
  ["gemini-2.5-pro", "onesearch", 1048576, 65536, true, true],
];

/** 裸 id 表：这些 id 在 catalog.rs 里没有行，其 default 臂会把裸 id 投给
 *  OpenCode Zen —— 而 Zen 并未声明它们，等于 404。OneSearch lane 声明了它们，
 *  所以裸 id 在这里被提前截住。`gpt-5-mini` 与 `onesearch/gpt-5-mini` 落到同一 (lane, id)。 */
export const ONESEARCH_BARE_IDS = new Set(ONESEARCH_ROWS.map((r) => r[0]));

/** 追加区尾部锚点：同步器只允许把上游新行插在这些 id 之前，尾部锁死。 */
export const LOCALS_TAIL_ANCHOR = ONESEARCH_ROWS[0][0];