// src/upstream/catalog-rows.mjs — 【生成层 · 勿手改】
// 由 scripts/upstream-sync.mjs 从 zfr-core src/catalog.rs 抽取写入。
// 基线：a8f6cdfc341610068277f0627c8d8520cdba682d
// 手改会在 `node scripts/verify-parity.mjs` 里报红。
// 归属见 upstream-ledger.json -> catalog.builtin_rows.upstream_lanes
//
// 行形状：[id, lane, context_window, max_output, vision, reasoning]
// lane 用字符串字面量，避免与 constants.mjs 的 Lane 形成循环依赖。

const ZEN = "opencode_zen";
const KILO = "kilo_free";
const CLINE = "cline";

// --- OpenCode Zen lane (catalog.rs) ---
export const ZEN_ROWS = [
  ["beam-free", ZEN, 1048576, 131072, false, true],
  ["cat-jam-free", ZEN, 1000000, 131072, false, true],
  ["nemotron-3-ultra-free", ZEN, 1000000, 131072, false, true],
  ["nemotron-3.5-lightning-free", ZEN, 262144, 262144, false, true],
  ["flint-40b-free", ZEN, 262144, 65536, false, true],
  ["deepseek-v4.1-flash-free", ZEN, 262144, 65536, false, true],
  ["glm-5.3-flash-free", ZEN, 204800, 131072, false, true],
  ["mimo-v2.6-flash-free", ZEN, 262144, 65536, false, true],
  ["nemotron-3.5-super-vl-free", ZEN, 262144, 65536, true, true],
  ["big-pickle", ZEN, 200000, 32000, false, true],
];

// --- Kilo lane, keyless free pool (catalog.rs) ---
export const KILO_ROWS = [
  ["kilo-auto/free", KILO, 256000, 65536, true, true],
  ["reflection/beam-free", KILO, 1048576, 131072, false, true],
  ["nvidia/nemotron-3.5-super-vl:free", KILO, 1000000, 65536, true, true],
  ["nvidia/nemotron-3-ultra-550b-a55b:free", KILO, 1000000, 65536, false, true],
  ["nvidia/nemotron-3-super-120b-a12b:free", KILO, 262144, 65536, false, true],
  ["nvidia/nemotron-3.5-lightning:free", KILO, 1000000, 65536, false, true],
  ["cohere/north-mini-code:free", KILO, 256000, 65536, false, true],
  // 与 Kilo 行同 id、不同 lane。resolve_model 把裸 `poolside/...` 投给 Kilo，
  // 所以这行只能经 `cline/poolside/laguna-s-2.1:free` 到达。见 BUILTIN_BY_ID。
  ["poolside/laguna-s-2.1:free", KILO, 262144, 65536, false, true],
  ["dots-studio/dots-3-note-preview:free", KILO, 512000, 65536, true, true],
  ["recursive/flint-v1.0:free", KILO, 262144, 65536, false, true],
  ["xingchen-agi/xing4.0-29b-a4b:free", KILO, 262144, 65536, false, true],
  ["stealth/glyph-cluster", KILO, 256000, 65536, false, true],
  ["openrouter/free", KILO, 200000, 65536, false, true],
];

// --- Cline lane, api.cline.bot (catalog.rs) ---
// 窗口值是 Cline 自家 model cache 的 best-effort，会轮换。
export const CLINE_ROWS = [
  ["z-ai/glm-5.3-flash", CLINE, 204800, 131072, false, true],
  ["cline-free/deepseek-v4.1-flash", CLINE, 1000000, 65536, false, true],
  ["cline-free/mimo-v2.6-flash", CLINE, 262144, 65536, false, true],
  ["cline-free/muse-spark-1.3-contributor", CLINE, 262144, 65536, true, true],
  ["cline-free/solar-pro4", CLINE, 131072, 32768, false, true],
  // 与 Kilo 行同 id、不同 lane。resolve_model 把裸 `poolside/...` 投给 Kilo，
  // 所以这行只能经 `cline/poolside/laguna-s-2.1:free` 到达。见 BUILTIN_BY_ID。
  ["poolside/laguna-s-2.1:free", CLINE, 262144, 65536, false, true],
];

/** 上游全部行的稳定顺序：Zen → Kilo → Cline，与 catalog.rs 声明序一致。 */
export const UPSTREAM_ROWS = [...ZEN_ROWS, ...KILO_ROWS, ...CLINE_ROWS];

/** 生成层指纹：verify-parity 拿它与 MANIFEST 比对，手改即失配。
 *  必须写字面量 —— 写成 UPSTREAM_ROWS.length 之类，校验器解析不到数值，
 *  那道"防手改"的锁就形同虚设。 */
export const GENERATED_FINGERPRINT = {
  baselineSha: "a8f6cdfc341610068277f0627c8d8520cdba682d",
  rowCount: 29,
  rowIds: [
    "beam-free", "cat-jam-free", "nemotron-3-ultra-free",
    "nemotron-3.5-lightning-free", "flint-40b-free", "deepseek-v4.1-flash-free",
    "glm-5.3-flash-free", "mimo-v2.6-flash-free", "nemotron-3.5-super-vl-free",
    "big-pickle", "kilo-auto/free", "reflection/beam-free",
    "nvidia/nemotron-3.5-super-vl:free", "nvidia/nemotron-3-ultra-550b-a55b:free", "nvidia/nemotron-3-super-120b-a12b:free",
    "nvidia/nemotron-3.5-lightning:free", "cohere/north-mini-code:free", "poolside/laguna-s-2.1:free",
    "dots-studio/dots-3-note-preview:free", "recursive/flint-v1.0:free", "xingchen-agi/xing4.0-29b-a4b:free",
    "stealth/glyph-cluster", "openrouter/free", "z-ai/glm-5.3-flash",
    "cline-free/deepseek-v4.1-flash", "cline-free/mimo-v2.6-flash", "cline-free/muse-spark-1.3-contributor",
    "cline-free/solar-pro4", "poolside/laguna-s-2.1:free",
  ],
};
