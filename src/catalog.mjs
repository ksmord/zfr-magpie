// zfr-magpie/catalog.mjs
// Direct rebuild of zfr-core src/catalog.rs @ a8f6cdfc (the commit pinned in
// .upstream.json). Reviewing this file means diffing against that SHA, NOT against
// raw.githubusercontent.com/.../main — main has moved on and no longer matches.
//
// 0.0.1 hand-transcription drift repaired here:
//   - 25 of 28 rows carried context_window/max_output = 0, so the host computed a
//     zero token budget and truncated/compressed every long chat. All values below
//     are read straight off catalog.rs 36-276.
//   - the Cline-lane `poolside/laguna-s-2.1:free` row (catalog.rs 267-274) was
//     missing; upstream's 29 rows / 28 unique ids are restored in full.
//   - KILO_EQUIV kept entries for ids that builtin_catalog() never declares
//     (nemotron-3-super-free, mimo-v2-pro-free, mimo-v2-omni-free,
//     minimax-m3.1-flash-free, minimax-m2.5-free, north-mini-code-free,
//     qwen3.6-plus-free). The table stays verbatim because failover_chain() does
//     legitimately map *into* those ids; `isDeclaredModel()` now lets callers tell
//     a real catalog row from a mapping-only id.
//   - new: OneSearch / begamob lane (APK `com.aiproxy.gateway.onesearch` v1.0.0).
//     Two rows (`gpt-5-mini`, `gemini-2.5-pro`) are appended, so the table is now
//     31 rows / 30 unique ids. Bare ids resolve here via ONESEARCH_BARE_IDS below,
//     because catalog.rs' default arm would hand them to a lane that never
//     declares them.
//   - new: keyed lanes (Cline/Groq/NVIDIA/OpenRouter) refuse to dial without their
//     env var, exactly like router.rs 344-395. `laneTokenEnv()` names the var.
//   - has_env_key() reads the env map the caller passed, so `opts.env` is the single
//     source of truth for gating both the failover tail and those keyed lanes.
import {
  Lane, OPENCODE_ZEN_BASE, KILO_GATEWAY_BASE, CLINE_API_BASE,
  GROQ_API_BASE, NVIDIA_API_BASE, OPENROUTER_API_BASE,
  ONESEARCH_BASE, ONESEARCH_CHAT_PATH,
} from "./constants.mjs";

/** builtin_catalog() — catalog.rs 36-276 verbatim.
 *  Row shape: [id, lane, context_window, max_output, vision, reasoning]. */
export const BUILTIN_CATALOG = [
  // --- OpenCode Zen lane (catalog.rs 39-118) ---
  ["beam-free", Lane.OPENCODE_ZEN, 1048576, 131072, false, true],
  ["cat-jam-free", Lane.OPENCODE_ZEN, 1000000, 131072, false, true],
  ["nemotron-3-ultra-free", Lane.OPENCODE_ZEN, 1000000, 131072, false, true],
  ["nemotron-3.5-lightning-free", Lane.OPENCODE_ZEN, 262144, 262144, false, true],
  ["flint-40b-free", Lane.OPENCODE_ZEN, 262144, 65536, false, true],
  ["deepseek-v4.1-flash-free", Lane.OPENCODE_ZEN, 262144, 65536, false, true],
  ["glm-5.3-flash-free", Lane.OPENCODE_ZEN, 204800, 131072, false, true],
  ["mimo-v2.6-flash-free", Lane.OPENCODE_ZEN, 262144, 65536, false, true],
  ["nemotron-3.5-super-vl-free", Lane.OPENCODE_ZEN, 262144, 65536, true, true],
  ["big-pickle", Lane.OPENCODE_ZEN, 200000, 32000, false, true],

  // --- Kilo lane, keyless free pool (catalog.rs 120-223) ---
  ["kilo-auto/free", Lane.KILO_FREE, 256000, 65536, true, true],
  ["reflection/beam-free", Lane.KILO_FREE, 1048576, 131072, false, true],
  ["nvidia/nemotron-3.5-super-vl:free", Lane.KILO_FREE, 1000000, 65536, true, true],
  ["nvidia/nemotron-3-ultra-550b-a55b:free", Lane.KILO_FREE, 1000000, 65536, false, true],
  ["nvidia/nemotron-3-super-120b-a12b:free", Lane.KILO_FREE, 262144, 65536, false, true],
  ["nvidia/nemotron-3.5-lightning:free", Lane.KILO_FREE, 1000000, 65536, false, true],
  ["cohere/north-mini-code:free", Lane.KILO_FREE, 256000, 65536, false, true],
  ["poolside/laguna-s-2.1:free", Lane.KILO_FREE, 262144, 65536, false, true],
  ["dots-studio/dots-3-note-preview:free", Lane.KILO_FREE, 512000, 65536, true, true],
  ["recursive/flint-v1.0:free", Lane.KILO_FREE, 262144, 65536, false, true],
  ["xingchen-agi/xing4.0-29b-a4b:free", Lane.KILO_FREE, 262144, 65536, false, true],
  ["stealth/glyph-cluster", Lane.KILO_FREE, 256000, 65536, false, true],
  ["openrouter/free", Lane.KILO_FREE, 200000, 65536, false, true],

  // --- Cline lane, api.cline.bot (catalog.rs 224-274) ---
  // catalog.rs notes these windows are "best-effort from Cline's own model cache"
  // and that per-model limits rotate.
  ["z-ai/glm-5.3-flash", Lane.CLINE, 204800, 131072, false, true],
  ["cline-free/deepseek-v4.1-flash", Lane.CLINE, 1000000, 65536, false, true],
  ["cline-free/mimo-v2.6-flash", Lane.CLINE, 262144, 65536, false, true],
  ["cline-free/muse-spark-1.3-contributor", Lane.CLINE, 262144, 65536, true, true],
  ["cline-free/solar-pro4", Lane.CLINE, 131072, 32768, false, true],
  // catalog.rs 267-274 — same id as the Kilo row above, different lane.
  // `resolve_model` sends a bare `poolside/...` to Kilo, so this row is reachable
  // only as `cline/poolside/laguna-s-2.1:free`. See BUILTIN_BY_ID below.
  ["poolside/laguna-s-2.1:free", Lane.CLINE, 262144, 65536, false, true],

  // --- OneSearch / begamob lane (new) ---
  // Upstream model ids are taken from OneSearchAi.MODELS in the APK; MODEL_MAP is
  // an identity map (gpt-5-mini -> gpt-5-mini, gemini-2.5-pro -> gemini-2.5-pro),
  // so the id we advertise is the id we send.
  // The two windows below are the *published* model specs, NOT values observed in
  // the APK — the APK never exposes a context limit. Treat them as declared caps.
  ["gpt-5-mini", Lane.ONESEARCH, 400000, 128000, true, true],
  ["gemini-2.5-pro", Lane.ONESEARCH, 1048576, 65536, true, true],
].map(([id, lane, context_window, max_output, vision, reasoning]) =>
  ({ id, lane, context_window, max_output, vision, reasoning }));

/** First row wins on duplicate ids, matching `Object.fromEntries` order used by the
 *  host config while keeping the *routable* (first) lane addressable. */
export const BUILTIN_BY_ID = new Map();
for (const m of BUILTIN_CATALOG) if (!BUILTIN_BY_ID.has(m.id)) BUILTIN_BY_ID.set(m.id, m);

export const CATALOG_IDS = [...BUILTIN_BY_ID.keys()];

/** True only for ids builtin_catalog() actually declares. `kiloEquivalent()` may
 *  return mapping-only ids (see header note); route them only when this is true. */
export const isDeclaredModel = (id) => BUILTIN_BY_ID.has(String(id ?? "").trim());

/** resolve_model() — catalog.rs 279-327 verbatim, plus the ONESEARCH additions:
 *  a case-insensitive `onesearch/` prefix and the bare-id table below. Everything
 *  else (prefix order, role aliases, the `default` arm) stays byte-faithful. */
const ONESEARCH_BARE_IDS = new Set(["gpt-5-mini", "gemini-2.5-pro"]);

export function resolveModel(raw) {
  const trimmed = String(raw ?? "").trim();
  const idx = trimmed.lastIndexOf("(");
  const base = (idx >= 0 && trimmed.endsWith(")")) ? trimmed.slice(0, idx).trim() : trimmed;

  const prefixes = [
    ["opencode/", Lane.OPENCODE_ZEN],
    ["kilo/", Lane.KILO_FREE],
    ["cline/", Lane.CLINE],
    ["groq/", Lane.GROQ_FREE],
  ];
  for (const [p, lane] of prefixes) if (base.startsWith(p)) return [lane, base.slice(p.length)];

  // `onesearch/` is matched case-insensitively and the remainder is lowercased, so
  // `OneSearch/GPT-5-Mini`, `onesearch/gpt-5-mini` and bare `GPT-5-Mini` all land on
  // the same (lane, id). The other prefixes stay case-sensitive like catalog.rs.
  // This arm sits where the prefix loop would have it (after `groq/`) and before
  // the `nvidia/` / `openrouter/` arms, so a `onesearch/` id can never fall into a
  // partner pool.
  const lowerBase = base.toLowerCase();
  if (lowerBase.startsWith("onesearch/")) return [Lane.ONESEARCH, lowerBase.slice("onesearch/".length)];

  // catalog.rs has no bare-id row for these two, so its `default` arm would hand
  // `gpt-5-mini` to OpenCode Zen — a model that lane does not declare, i.e. a 404.
  // The OneSearch lane declares them, so a bare id resolves there. Both forms stay
  // valid: `gpt-5-mini` and `onesearch/gpt-5-mini` land on the same (lane, id).
  if (ONESEARCH_BARE_IDS.has(base.toLowerCase())) {
    return [Lane.ONESEARCH, base.toLowerCase()];
  }

  if (base.startsWith("nvidia/")) {
    const rest = base.slice("nvidia/".length);
    return rest.endsWith(":free") ? [Lane.KILO_FREE, `nvidia/${rest}`] : [Lane.NVIDIA_FREE, rest];
  }
  if (base.startsWith("openrouter/")) {
    const rest = base.slice("openrouter/".length);
    return rest === "free" ? [Lane.KILO_FREE, "openrouter/free"] : [Lane.OPENROUTER_FREE, rest];
  }

  switch (base) {
    case "auto": case "main": case "fast": return [Lane.OPENCODE_ZEN, "beam-free"];
    case "deep": return [Lane.OPENCODE_ZEN, "nemotron-3-ultra-free"];
    case "code": return [Lane.OPENCODE_ZEN, "deepseek-v4.1-flash-free"];
    case "vision": case "vl": return [Lane.KILO_FREE, "nvidia/nemotron-3.5-super-vl:free"];
    default:
      if (base.includes("/") || base.endsWith(":free")) return [Lane.KILO_FREE, base];
      return [Lane.OPENCODE_ZEN, base];
  }
}

/** kilo_equivalent() — catalog.rs 331-346 verbatim.
 *  Contains ids that builtin_catalog() never declares; gate with isDeclaredModel(). */
const KILO_EQUIV = {
  "beam-free": "reflection/beam-free",
  "nemotron-3-ultra-free": "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nemotron-3.5-lightning-free": "nvidia/nemotron-3.5-lightning:free",
  "nemotron-3.5-super-vl-free": "nvidia/nemotron-3.5-super-vl:free",
  "nemotron-3-super-free": "nvidia/nemotron-3-super-120b-a12b:free",
  "mimo-v2.6-flash-free": "xiaomi/mimo-v2.6-flash:free",
  "mimo-v2-pro-free": "xiaomi/mimo-v2-pro:free",
  "mimo-v2-omni-free": "xiaomi/mimo-v2-omni:free",
  "minimax-m3.1-flash-free": "minimax/minimax-m3.1-flash:free",
  "minimax-m2.5-free": "minimax/minimax-m2.5:free",
  "north-mini-code-free": "cohere/north-mini-code:free",
  "qwen3.6-plus-free": "qwen/qwen3.6-plus:free",
};
export const kiloEquivalent = (id) => KILO_EQUIV[id] ?? null;

/** opencode_equivalent() — catalog.rs 349-359, verbatim.
 *  Deliberately NOT the inverse of KILO_EQUIV: upstream only lists 5 ids here, so
 *  a Kilo-row primary gains a Zen twin only for those 5. Rebuilding it as a full
 *  inverse (as 0.0.1 did) invented 7 extra cross-lane hops that upstream never
 *  takes — and 4 of them pointed at ids builtin_catalog() does not declare. */
const OPENCODE_EQUIV = {
  "reflection/beam-free": "beam-free",
  "nvidia/nemotron-3-ultra-550b-a55b:free": "nemotron-3-ultra-free",
  "nvidia/nemotron-3.5-lightning:free": "nemotron-3.5-lightning-free",
  "nvidia/nemotron-3.5-super-vl:free": "nemotron-3.5-super-vl-free",
  "xiaomi/mimo-v2.6-flash:free": "mimo-v2.6-flash-free",
};
export const opencodeEquivalent = (id) => OPENCODE_EQUIV[id] ?? null;

/** Lanes that cannot run without a key — the `ok_or` arms of router.rs 344-395.
 *  Zen / Kilo / OneSearch are keyless. */
const LANE_TOKEN_ENV = {
  [Lane.CLINE]: "ZFR_CLINE_TOKEN",
  [Lane.GROQ_FREE]: "GROQ_API_KEY",
  [Lane.NVIDIA_FREE]: "NVIDIA_API_KEY",
  [Lane.OPENROUTER_FREE]: "OPENROUTER_API_KEY",
};
export const laneTokenEnv = (lane) => LANE_TOKEN_ENV[lane] ?? null;

/** has_env_key() — catalog.rs 360-364 verbatim, but reading the env object the caller
 *  passed in (Rust reads the process env; taking the map here is what makes the whole
 *  chain testable and keeps `opts.env` authoritative). */
const hasEnvKey = (name, env) => {
  const v = env?.[name];
  return typeof v === "string" && v.trim() !== "";
};

/** failover_chain() — catalog.rs 369-425 verbatim.
 *  primary → cross-lane twin → fixed default list → env-gated lanes.
 *  Mapping-only ids from kiloEquivalent() are skipped here so the chain never
 *  advertises a model the catalog cannot describe. */
export function failoverChain(primary, env = process.env) {
  const [primaryLane, primaryId] = resolveModel(primary);
  const chain = [[primaryLane, primaryId]];
  const push = (lane, id) => {
    if (!chain.some(([l, m]) => l === lane && m === id)) chain.push([lane, id]);
  };
  const pushMapped = (lane, id) => {
    if (id && isDeclaredModel(id)) push(lane, id);
  };

  if (primaryLane === Lane.OPENCODE_ZEN) {
    pushMapped(Lane.KILO_FREE, kiloEquivalent(primaryId));
  } else if (primaryLane === Lane.KILO_FREE) {
    pushMapped(Lane.OPENCODE_ZEN, opencodeEquivalent(primaryId));
  }

  // catalog.rs 384-393 — fixed default list, verbatim order.
  const defaults = [
    [Lane.KILO_FREE, "kilo-auto/free"],
    [Lane.KILO_FREE, "reflection/beam-free"],
    [Lane.KILO_FREE, "nvidia/nemotron-3.5-super-vl:free"],
    [Lane.OPENCODE_ZEN, "beam-free"],
    [Lane.OPENCODE_ZEN, "nemotron-3-ultra-free"],
    [Lane.OPENCODE_ZEN, "deepseek-v4.1-flash-free"],
    [Lane.OPENCODE_ZEN, "glm-5.3-flash-free"],
    [Lane.OPENCODE_ZEN, "cat-jam-free"],
    [Lane.OPENCODE_ZEN, "nemotron-3.5-lightning-free"],
  ];
  for (const [lane, id] of defaults) push(lane, id);

  // catalog.rs 402-422 — env-gated tail, verbatim order.
  // The env map is the one the caller handed to failoverChain(); reading process.env
  // here would make `opts.env` a half-truth (the plan's own tests pass `{}`).
  if (hasEnvKey("NVIDIA_API_KEY", env)) {
    for (const id of ["z-ai/glm-5.3-flash", "deepseek-ai/deepseek-v4.1-flash"]) {
      push(Lane.NVIDIA_FREE, id);
    }
  }
  if (hasEnvKey("GROQ_API_KEY", env)) {
    for (const id of ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]) {
      push(Lane.GROQ_FREE, id);
    }
  }
  if (hasEnvKey("OPENROUTER_API_KEY", env)) {
    for (const id of ["minimax/minimax-m3.1-flash:free", "cohere/north-mini-code:free"]) {
      push(Lane.OPENROUTER_FREE, id);
    }
  }

  return chain;
}

/** Lane → base URL / auth builder. Replaces router.rs 302-415 per-lane header arms.
 *  New: ONESEARCH needs neither `auth` nor `extra` — onesearch.mjs mints its own
 *  Bearer JWT and `user-header` value per request, so both fields stay empty here. */
export function laneConfig(lane, env = process.env) {
  switch (lane) {
    case Lane.OPENCODE_ZEN:
      return { base: OPENCODE_ZEN_BASE, auth: "Bearer public", extra: [] };
    case Lane.KILO_FREE:
      // router.rs 313-324 — the Kilo arm hardcodes `Bearer anonymous`, not `public`.
      // (`public` is the OpenCode Zen value that gatewayHeaders() emits.)
      return { base: KILO_GATEWAY_BASE, auth: "Bearer anonymous", extra: [] };
    case Lane.CLINE:
      return {
        base: CLINE_API_BASE,
        auth: `Bearer ${String(env.ZFR_CLINE_TOKEN ?? "").trim()}`,
        extra: [],
      };
    case Lane.GROQ_FREE:
      return {
        base: GROQ_API_BASE,
        auth: `Bearer ${String(env.GROQ_API_KEY ?? "").trim()}`,
        extra: [],
      };
    case Lane.NVIDIA_FREE:
      return {
        base: NVIDIA_API_BASE,
        auth: `Bearer ${String(env.NVIDIA_API_KEY ?? "").trim()}`,
        extra: [],
      };
    case Lane.OPENROUTER_FREE:
      return {
        base: OPENROUTER_API_BASE,
        auth: `Bearer ${String(env.OPENROUTER_API_KEY ?? "").trim()}`,
        // router.rs 401-403 — OpenRouter is the only lane with an extra header.
        extra: [["X-Title", "ZFR Core"]],
      };
    case Lane.ONESEARCH:
      // Full URL is not `base + /chat/completions` — the upstream path is
      // /api/v3/chat/stream. router.mjs branches on the lane before touching `base`.
      return { base: ONESEARCH_BASE, url: `${ONESEARCH_BASE}${ONESEARCH_CHAT_PATH}`, auth: null, extra: [] };
    default:
      throw new Error(`unknown lane: ${lane}`);
  }
}