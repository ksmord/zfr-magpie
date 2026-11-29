// zfr-magpie/test-unit.mjs — pure-function unit tests.
// Run from the repo root: node test/test-unit.mjs (or `npm test`).
import assert from "node:assert/strict";
let pass = 0, fail = 0;
/** Serial runner. 0.0.1 called `fn()` without awaiting, so an async case printed
 *  PASS the instant it was queued and its rejection escaped as an unhandled
 *  promise — the aggregate test proved nothing. Every case now chains on the
 *  previous one and is awaited before the counter moves. */
let chain = Promise.resolve();
const t = (name, fn) => {
  chain = chain.then(async () => {
    try {
      await fn();
      pass++;
      console.log("PASS", name);
    } catch (e) {
      fail++;
      console.log("FAIL", name, "::", e?.message ?? e);
    }
  });
  return chain;
};
/** Tail hook: settles the whole chain. */
const done = () => chain;

import {
  mintSessionId, decodeSessionTimestampMs, deriveConversationSeed,
  gatewayHeaders, applyFingerprint, encodeV2ChatBody, unaliasToolName, SessionLedger,
} from "../src/fingerprint.mjs";
import {
  resolveModel, failoverChain, kiloEquivalent, opencodeEquivalent, laneConfig, laneTokenEnv,
  BUILTIN_CATALOG, BUILTIN_BY_ID, CATALOG_IDS, isDeclaredModel,
} from "../src/catalog.mjs";
import {
  EgressPool, FailureClass, classifyHttpFailure, extractErrorMessage,
} from "../src/egress.mjs";
import { rewriteSseLine, aggregateSseToJson } from "../src/sse.mjs";
import { makeNodes, expandSpecs, parseRelaySpec } from "../src/transport.mjs";
import { Lane, REAL_READ_DESC, REAL_SHELL_DESC, FINGERPRINT_READ_TOOL } from "../src/constants.mjs";
import {
  mintToken, userHeader, userIdOfHeader, upstreamModel, buildPayload, deltaOf, dataOf,
  isFinish, isRateLimited, parseToolCall, translateOnesearchEvent,
  translateOnesearchStream, aggregateOnesearchToJson, resetOnesearchIdentity,
  onesearchSendWithRing,
  ONESEARCH_RATE_LIMIT_RETRIES, ONESEARCH_RATE_LIMIT_BASE_DELAY_MS, ONESEARCH_PIPE_SIZE,
} from "../src/onesearch.mjs";
import { classifyUpstreamFailure } from "../src/router.mjs";

// ---- fingerprint --------------------------------------------------------------------------
t("mintSessionId format + timestamp roundtrip (48-bit wrap)", () => {
  // Rust: inv = (!((ms<<12)|seq)) & 0xffff_ffff_ffff. Only the LOW 48 bits survive,
  // so decode() can only recover ms & 0xffff_ffff_f (36 bits, ~2.18y wrap). This is
  // the original's behaviour, not a JS porting bug.
  const now = 1792728000123;
  const sid = mintSessionId(now);
  assert.match(sid, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.equal(decodeSessionTimestampMs(sid), now % (2 ** 36));
  // A timestamp that genuinely fits in 36 bits round-trips exactly (2^36 ~ 6.87e10).
  const small = 1_000_000_000;
  assert.equal(decodeSessionTimestampMs(mintSessionId(small)), small);
  assert.notEqual(mintSessionId(now), mintSessionId(now)); // seq differs
});
t("decodeSessionTimestampMs rejects junk", () => {
  assert.equal(decodeSessionTimestampMs("nope"), null);
  assert.equal(decodeSessionTimestampMs("ses_zz"), null);
});
t("SessionLedger stable per (seed,exit)", () => {
  const l = new SessionLedger();
  const a = l.sessionForExit("seed1", "direct");
  assert.equal(l.sessionForExit("seed1", "direct"), a);
  assert.notEqual(l.sessionForExit("seed1", "ipv6"), a);
  assert.notEqual(l.sessionForExit("", "direct"), l.sessionForExit("", "direct"));
});
t("deriveConversationSeed stable + content-sensitive", () => {
  const b = { messages: [{ role: "user", content: "hi" }] };
  assert.equal(deriveConversationSeed(b), deriveConversationSeed(structuredClone(b)));
  assert.notEqual(deriveConversationSeed(b), deriveConversationSeed({ messages: [{ role: "user", content: "bye" }] }));
  assert.match(deriveConversationSeed(b), /^[0-9a-f]{64}$/);
});
t("gatewayHeaders exact", () => {
  const h = Object.fromEntries(gatewayHeaders("ses_ABC", ""));
  assert.equal(h["Authorization"], "Bearer public");
  assert.equal(h["User-Agent"], "opencode/latest/2.1.3/cli");
  assert.equal(h["x-opencode-project"], "global");
  assert.equal(h["x-opencode-session"], "ses_ABC");
  assert.equal(h["x-session-affinity"], "ses_ABC");
  assert.equal(h["Accept"], "text/event-stream");
});
t("applyFingerprint: force stream, tool_choice none, tokens, tools injected", () => {
  const body = { model: "beam-free", messages: [{ role: "user", content: "hi" }], tool_choice: "none", max_tokens: 100, stream: false };
  const plan = applyFingerprint(body);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal("tool_choice" in body, false);
  assert.equal(body.max_completion_tokens, 100);
  assert.equal("max_tokens" in body, false);
  assert.equal(body.tools.length, 2);
  assert.equal(body.tools[0].function.name, "read");
  assert.equal(body.tools[1].function.name, "shell");
  assert.equal(body.messages[0].role, "system");
  assert.equal(plan.downstream_wants_stream, false);
  assert.equal(plan.drop_placeholder_tool_calls, true);
  assert.equal(plan.aliased_client_tools, false);
});
t("applyFingerprint: alias custom read/shell + historical tool_calls", () => {
  const body = {
    model: "m", stream: true,
    messages: [
      { role: "assistant", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
      { role: "user", content: "go" },
    ],
    tools: [
      { type: "function", function: { name: "read", description: "custom" } },
      { type: "function", function: { name: "shell", description: "custom" } },
    ],
  };
  const plan = applyFingerprint(body);
  assert.equal(body.tools[0].function.name, "read_client");
  assert.equal(body.tools[1].function.name, "shell_client");
  assert.equal(body.tools[0].function.strict, false);
  assert.equal(body.messages[1].tool_calls[0].function.name, "read_client");
  assert.equal(body.tools.length, 4); // 2 aliased + 2 exact injected
  assert.equal(plan.aliased_client_tools, true);
  assert.equal(plan.drop_placeholder_tool_calls, false);
  assert.match(body.messages[0].content, /read_client/);
});
t("applyFingerprint: exact read/shell NOT aliased", () => {
  const body = { model: "m", messages: [{ role: "user", content: "x" }], tools: [
    { type: "function", function: { name: "read", description: REAL_READ_DESC } },
    { type: "function", function: { name: "shell", description: REAL_SHELL_DESC } },
  ] };
  const plan = applyFingerprint(body);
  assert.equal(body.tools.length, 2);
  assert.equal(plan.aliased_client_tools, false);
});
t("encodeV2ChatBody key order + no HTML escaping", () => {
  const s = encodeV2ChatBody({ zzz: 1, messages: [], model: "m", stream: true, tools: [], aaa: "<&>" });
  const keys = [...s.matchAll(/"([a-z_]+)":/g)].map((m) => m[1]);
  assert.deepEqual(keys.slice(0, 4), ["model", "messages", "tools", "stream"]);
  assert.ok(s.includes("<&>"));
  assert.ok(s.indexOf('"aaa"') > s.indexOf('"stream"'));
});
t("unaliasToolName", () => {
  assert.equal(unaliasToolName("read_client"), "read");
  assert.equal(unaliasToolName("shell_client"), "shell");
  assert.equal(unaliasToolName("bash"), "bash");
});

// ---- catalog ------------------------------------------------------------------------------
t("resolveModel prefixes + aliases", () => {
  assert.deepEqual(resolveModel("opencode/beam-free"), [Lane.OPENCODE_ZEN, "beam-free"]);
  assert.deepEqual(resolveModel("kilo/reflection/beam-free"), [Lane.KILO_FREE, "reflection/beam-free"]);
  assert.deepEqual(resolveModel("nvidia/foo:free"), [Lane.KILO_FREE, "nvidia/foo:free"]);
  assert.deepEqual(resolveModel("nvidia/foo"), [Lane.NVIDIA_FREE, "foo"]);
  assert.deepEqual(resolveModel("openrouter/free"), [Lane.KILO_FREE, "openrouter/free"]);
  assert.deepEqual(resolveModel("auto"), [Lane.OPENCODE_ZEN, "beam-free"]);
  assert.deepEqual(resolveModel("vision"), [Lane.KILO_FREE, "nvidia/nemotron-3.5-super-vl:free"]);
  assert.deepEqual(resolveModel("foo/bar"), [Lane.KILO_FREE, "foo/bar"]);
  assert.deepEqual(resolveModel("beam-free (free)"), [Lane.OPENCODE_ZEN, "beam-free"]);
});
t("cross-lane equivalents: opencode_equivalent is NOT the inverse of kilo_equivalent", () => {
  const k = kiloEquivalent("beam-free");
  assert.equal(k, "reflection/beam-free");
  assert.equal(opencodeEquivalent(k), "beam-free");
  assert.equal(kiloEquivalent("nemotron-3-ultra-free"), "nvidia/nemotron-3-ultra-550b-a55b:free");

  // catalog.rs 349-359 lists exactly 5 twins. 0.0.1 built this table as the full
  // inverse of KILO_EQUIV (12 entries), which invented 7 cross-lane hops upstream
  // never takes — 4 of them into ids builtin_catalog() does not declare.
  const twins = {
    "reflection/beam-free": "beam-free",
    "nvidia/nemotron-3-ultra-550b-a55b:free": "nemotron-3-ultra-free",
    "nvidia/nemotron-3.5-lightning:free": "nemotron-3.5-lightning-free",
    "nvidia/nemotron-3.5-super-vl:free": "nemotron-3.5-super-vl-free",
    "xiaomi/mimo-v2.6-flash:free": "mimo-v2.6-flash-free",
  };
  for (const [kiloId, zenId] of Object.entries(twins)) {
    assert.equal(opencodeEquivalent(kiloId), zenId);
    // every twin target must be a real catalog row, or the chain advertises a phantom.
    assert.equal(isDeclaredModel(zenId), true, `${kiloId} -> undeclared ${zenId}`);
    assert.equal(BUILTIN_BY_ID.get(zenId).lane, Lane.OPENCODE_ZEN);
  }
  // The 6th..12th KILO_EQUIV values must NOT answer: that is the invented-hop set.
  for (const kiloId of [
    "nvidia/nemotron-3-super-120b-a12b:free",
    "xiaomi/mimo-v2-pro:free",
    "xiaomi/mimo-v2-omni:free",
    "minimax/minimax-m3.1-flash:free",
    "minimax/minimax-m2.5:free",
    "cohere/north-mini-code:free",
    "qwen/qwen3.6-plus:free",
  ]) {
    assert.equal(opencodeEquivalent(kiloId), null, `${kiloId} must have no Zen twin`);
  }
});
t("failoverChain: primary + twin + defaults, no dup, env-gated", () => {
  const c = failoverChain("beam-free", {});
  assert.deepEqual(c[0], [Lane.OPENCODE_ZEN, "beam-free"]);
  assert.deepEqual(c[1], [Lane.KILO_FREE, "reflection/beam-free"]);
  assert.ok(c.some(([l, m]) => m === "kilo-auto/free"));
  assert.equal(new Set(c.map((x) => x.join("|"))).size, c.length);
  // Chain for a Zen primary: itself + its Kilo twin + the 7 defaults not already in
  // the chain (the default list names `reflection/beam-free` and `beam-free`, both
  // already present) = 9.
  assert.equal(c.length, 9);
  // Env gating must honour the injected map, not process.env — otherwise a caller
  // passing `{}` still picks up the parent shell's keys and the chain silently grows.
  const c2 = failoverChain("beam-free", { GROQ_API_KEY: "x" });
  assert.ok(c2.some(([l, m]) => l === Lane.GROQ_FREE && m === "openai/gpt-oss-120b"));
  assert.equal(c2.length, 11);
  const c3 = failoverChain("beam-free", { NVIDIA_API_KEY: "n", OPENROUTER_API_KEY: "o" });
  assert.equal(c3.length, 13);
  assert.ok(c3.some(([l]) => l === Lane.NVIDIA_FREE));
  assert.ok(c3.some(([l]) => l === Lane.OPENROUTER_FREE));
  // A OneSearch primary never gains a cross-lane twin (no mapping table for it) and
  // still lands on the same shared defaults: 1 + all 9.
  const c4 = failoverChain("gpt-5-mini", {});
  assert.deepEqual(c4[0], [Lane.ONESEARCH, "gpt-5-mini"]);
  assert.equal(c4.length, 10);
  assert.equal(c4.filter(([l]) => l === Lane.ONESEARCH).length, 1);
});
t("laneConfig bases + auth (router.rs 303-415 verbatim)", () => {
  assert.equal(laneConfig(Lane.KILO_FREE).auth, "Bearer anonymous");
  assert.equal(laneConfig(Lane.OPENCODE_ZEN).auth, "Bearer public");
  assert.equal(laneConfig(Lane.KILO_FREE).base, "https://api.kilo.ai/api/gateway/v1");
  // X-Title is the only per-lane extra header in the Rust router (401-403).
  assert.deepEqual(laneConfig(Lane.OPENROUTER_FREE).extra, [["X-Title", "ZFR Core"]]);
  for (const l of [Lane.OPENCODE_ZEN, Lane.KILO_FREE, Lane.CLINE, Lane.GROQ_FREE, Lane.NVIDIA_FREE]) {
    assert.deepEqual(laneConfig(l, {}).extra, [], `${l} carries no extra header`);
  }
  // env-gated lanes read the key at call time, trimmed; a missing key yields "Bearer ".
  assert.equal(laneConfig(Lane.GROQ_FREE, { GROQ_API_KEY: " g1 " }).auth, "Bearer g1");
  assert.equal(laneConfig(Lane.CLINE, {}).auth, "Bearer ");
});
t("laneTokenEnv: keyless lanes are not gated, keyed lanes name their var", () => {
  assert.equal(laneTokenEnv(Lane.OPENCODE_ZEN), null);
  assert.equal(laneTokenEnv(Lane.KILO_FREE), null);
  assert.equal(laneTokenEnv(Lane.ONESEARCH), null);
  assert.equal(laneTokenEnv(Lane.CLINE), "ZFR_CLINE_TOKEN");
  assert.equal(laneTokenEnv(Lane.GROQ_FREE), "GROQ_API_KEY");
  assert.equal(laneTokenEnv(Lane.NVIDIA_FREE), "NVIDIA_API_KEY");
  assert.equal(laneTokenEnv(Lane.OPENROUTER_FREE), "OPENROUTER_API_KEY");
});

// ---- egress -------------------------------------------------------------------------------
t("expandSpecs / makeNodes ids + relay key strip", () => {
  assert.deepEqual(expandSpecs(["auto"]), ["ipv6", "ipv4"]);
  assert.deepEqual(expandSpecs([]), ["direct"]);
  const n = makeNodes(["direct", "http://127.0.0.1:1", "relay://https://r.example#key=SECRET"]);
  assert.equal(n[0].id, "direct");
  assert.equal(n[1].id, "exit-1:http://127.0.0.1:1");
  assert.equal(n[2].storedSpec, "relay://https://r.example");
  assert.ok(!n[2].storedSpec.includes("SECRET"));
  assert.equal(parseRelaySpec("relay://https://r.example#key=SECRET").key, "SECRET");
});
t("classifyHttpFailure + extractErrorMessage", () => {
  assert.equal(classifyHttpFailure(429, ""), FailureClass.QUOTA_429);
  assert.equal(classifyHttpFailure(200, '{"error":{"message":"FreeUsageLimitError"}}'), FailureClass.QUOTA_429);
  assert.equal(classifyHttpFailure(403, "freetiererror"), FailureClass.FREE_TIER_403);
  assert.equal(classifyHttpFailure(403, ""), FailureClass.REGION_BLOCK);
  assert.equal(classifyHttpFailure(500, "region blocked"), FailureClass.REGION_BLOCK);
  assert.equal(classifyHttpFailure(500, ""), FailureClass.UPSTREAM_5XX);
  assert.equal(extractErrorMessage('{"error":{"message":"boom"}}', 30), "boom (Retry-After: 30s)");
  assert.equal(extractErrorMessage("rawtext", null), "rawtext");
});
t("EgressPool candidates stable by seed + cooldown + revive", () => {
  const p = new EgressPool(["direct", "ipv6", "ipv4"]);
  const a = p.candidatesFor("seedA", "m", 3).map((x) => x.id);
  const b = p.candidatesFor("seedA", "m", 3).map((x) => x.id);
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  const first = a[0];
  p.reportFailure(first, "m", FailureClass.QUOTA_429, 60, "limit");
  assert.ok(!p.candidatesFor("seedA", "m", 3).map((x) => x.id).includes(first));
  assert.equal(p.modelHasHealthyExit("m"), true);
  p.revive(first, "m");
  assert.ok(p.candidatesFor("seedA", "m", 3).map((x) => x.id).includes(first));
});
t("EgressPool cooldown TTLs + relay 90s + backoff", () => {
  const p = new EgressPool(["direct", "relay://https://r.example"]);
  p.reportFailure("direct", "m", FailureClass.UPSTREAM_5XX, null, "5xx");
  assert.equal(p.activeCooldowns()[0].remaining_secs, 45);
  p.reportFailure("direct", "m", FailureClass.UPSTREAM_5XX, null, "5xx again");
  assert.equal(p.activeCooldowns()[0].remaining_secs, 90); // 45 * 2^1
  const relayId = p.nodes[1].id;
  p.reportFailure(relayId, "m", FailureClass.QUOTA_429, 1800, "quota");
  const rc = p.activeCooldowns().find((x) => x.exit_id === relayId);
  assert.equal(rc.remaining_secs, 90); // relay ignores Retry-After
});

// ---- sse ----------------------------------------------------------------------------------
t("rewriteSseLine: passthrough / [DONE] / drop / unalias", () => {
  const planDrop = { drop_placeholder_tool_calls: true, aliased_client_tools: false };
  const planAlias = { drop_placeholder_tool_calls: false, aliased_client_tools: true };
  assert.equal(rewriteSseLine("event: ping\n\n", planDrop), "event: ping\n\n");
  assert.equal(rewriteSseLine("data: [DONE]\n\n", planDrop), "data: [DONE]\n\n");
  const dropped = rewriteSseLine('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read_client"}}]}}]}\n', planDrop);
  assert.ok(!JSON.parse(dropped.slice(6)).choices[0].delta.tool_calls);
  const unaliased = rewriteSseLine('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"shell_client"}}]}}]}\n', planAlias);
  assert.equal(JSON.parse(unaliased.slice(6)).choices[0].delta.tool_calls[0].function.name, "shell");
});

// ---- catalog: 0.0.1 drift regressions ------------------------------------------------
// Every one of these was a live bug: context_window/max_output were 0 for 25 of 28
// rows, so the host computed a zero token budget. Values below are the catalog.rs ones.
t("catalog: no zero-window rows, no zero-output rows", () => {
  const bad = BUILTIN_CATALOG.filter((m) => m.context_window <= 0 || m.max_output <= 0);
  assert.deepEqual(bad.map((m) => m.id), [], `zero-valued rows: ${bad.map((m) => m.id).join(",")}`);
});

t("catalog: spot-check rebuilt windows against catalog.rs", () => {
  const by = (id) => BUILTIN_CATALOG.find((m) => m.id === id);
  assert.equal(by("nemotron-3-ultra-free").context_window, 1000000);
  assert.equal(by("nemotron-3-ultra-free").max_output, 131072);
  assert.equal(by("nemotron-3.5-lightning-free").context_window, 262144);
  assert.equal(by("nemotron-3.5-lightning-free").max_output, 262144);
  assert.equal(by("flint-40b-free").max_output, 65536);
  assert.equal(by("deepseek-v4.1-flash-free").context_window, 262144);
  assert.equal(by("glm-5.3-flash-free").context_window, 204800);
  assert.equal(by("big-pickle").max_output, 32000);
  assert.equal(by("kilo-auto/free").context_window, 256000);
  assert.equal(by("cohere/north-mini-code:free").context_window, 256000);
  assert.equal(by("dots-studio/dots-3-note-preview:free").vision, true);
  assert.equal(by("cline-free/muse-spark-1.3-contributor").vision, true);
  assert.equal(by("cline-free/solar-pro4").max_output, 32768);
});

t("catalog: 31 rows / 30 unique ids (28 upstream + 2 OneSearch, Cline poolside added)", () => {
  // upstream builtin_catalog() = 29 rows / 28 ids; this port adds the OneSearch pair.
  assert.equal(BUILTIN_CATALOG.length, 31);
  assert.equal(new Set(BUILTIN_CATALOG.map((m) => m.id)).size, 30);
  assert.equal(CATALOG_IDS.length, 30);
  assert.equal(BUILTIN_CATALOG.filter((m) => m.id === "poolside/laguna-s-2.1:free").length, 2);
  // the routable one is the Kilo row (bare `poolside/...` resolves to KILO_FREE)
  assert.equal(BUILTIN_BY_ID.get("poolside/laguna-s-2.1:free").lane, Lane.KILO_FREE);
  assert.deepEqual(resolveModel("poolside/laguna-s-2.1:free"), [Lane.KILO_FREE, "poolside/laguna-s-2.1:free"]);
  assert.deepEqual(resolveModel("cline/poolside/laguna-s-2.1:free"), [Lane.CLINE, "poolside/laguna-s-2.1:free"]);
  // the two OneSearch rows are first-row-unique, so BY_ID keeps them addressable
  assert.equal(BUILTIN_BY_ID.get("gpt-5-mini").lane, Lane.ONESEARCH);
  assert.equal(BUILTIN_BY_ID.get("gemini-2.5-pro").lane, Lane.ONESEARCH);
});

t("catalog: mapping-only ids are not declared and not routed", () => {
  assert.equal(isDeclaredModel("mimo-v2-pro-free"), false);
  assert.equal(isDeclaredModel("north-mini-code-free"), false);
  assert.equal(isDeclaredModel("beam-free"), true);
  // kiloEquivalent still answers for mapping-only ids (it is the upstream table)…
  assert.equal(kiloEquivalent("mimo-v2-pro-free"), "xiaomi/mimo-v2-pro:free");
  // …but failoverChain must not push an undeclared id into the chain.
  const chain = failoverChain("mimo-v2-pro-free", {});
  assert.ok(!chain.some(([, id]) => id === "xiaomi/mimo-v2-pro:free"));
});

// ---- onesearch lane ------------------------------------------------------------------
t("onesearch: JWT shape, TTL and claim set", () => {
  resetOnesearchIdentity();
  const tok = mintToken(1700000000, "seed-a");
  const [h, p, s] = tok.split(".");
  assert.equal(s.length, 43); // HS256 -> 32 bytes -> 43 base64url chars
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
  assert.equal(claims.iat, 1700000000);
  assert.equal(claims.exp, 1700000000 + 0x708); // 1800s, smali .line 137
  assert.equal(claims.bundleId, "com.chat.chatai.chatbot.aichatbot");
  assert.equal(claims.os, "Android");
  assert.equal(claims.versionApp, "1.5.7");
  assert.equal(claims.timezone, "Asia/Shanghai");
  assert.ok(claims.userId && claims.deviceId);
});

t("onesearch: user-header string is byte-identical to buildUserHeader()", () => {
  resetOnesearchIdentity();
  const h = userHeader("seed-a");
  assert.match(h, /^bundleId:com\.chat\.chatai\.chatbot\.aichatbot\/versionApp:1\.5\.7\/OS:Android\/osVersion:27\/userId:[^/]+\/deviceId:[^/]+$/);
  assert.equal(userIdOfHeader(h), h.split("/userId:")[1].split("/")[0]);
});

t("onesearch: upstreamModel maps/ strips prefix / falls back", () => {
  assert.equal(upstreamModel("gpt-5-mini"), "gpt-5-mini");
  assert.equal(upstreamModel("GPT-5-Mini"), "gpt-5-mini");
  assert.equal(upstreamModel("onesearch/gemini-2.5-pro"), "gemini-2.5-pro");
  assert.equal(upstreamModel("OneSearch/gemini-2.5-pro"), "gemini-2.5-pro");
  assert.equal(upstreamModel("gemini-2.5-pro"), "gemini-2.5-pro");
  assert.equal(upstreamModel(""), "gpt-5-mini");
  // Case folding happens before the strip, so the wire id stays lowercase even when
  // the caller wrote the prefix and the id in mixed case.
  assert.equal(upstreamModel("OneSearch/GPT-5-Mini"), "gpt-5-mini");
  assert.equal(upstreamModel("ONESEARCH/Gemini-2.5-Pro"), "gemini-2.5-pro");
  // nothing the catalog can route may reach upstream with a lane prefix or a slash.
  for (const raw of ["gpt-5-mini", "gemini-2.5-pro", "onesearch/gpt-5-mini", "onesearch/gemini-2.5-pro",
    "OneSearch/GPT-5-Mini", "ONESEARCH/Gemini-2.5-Pro"]) {
    const up = upstreamModel(raw);
    assert.ok(!up.startsWith("/"), `${raw} -> ${up}`);
    assert.ok(!up.includes("/"), `${raw} -> ${up}`);
    assert.equal(up, up.toLowerCase(), `${raw} -> ${up} must be lowercase`);
  }
});

t("onesearch: payload envelope carries the six fixed knobs", () => {
  const p = buildPayload({ model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(Object.keys(p).sort(),
    ["image_and_analytic", "is_image_vip", "messages", "model", "response_length", "response_tone", "topic_type"]);
  assert.equal(p.response_length, "Auto");
  assert.equal(p.response_tone, "default");
  assert.equal(p.topic_type, "");
  assert.equal(p.image_and_analytic, true);
  assert.equal(p.is_image_vip, true);
  assert.deepEqual(p.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
});

t("onesearch: multipart content joins with the marker-carrying transcript", () => {
  const p = buildPayload({
    model: "gpt-5-mini",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "text", text: "a" }, { type: "image_url", image_url: { url: "x" } }, { type: "text", text: "b" }] },
      { role: "tool", content: "tool-out" },
    ],
  });
  assert.deepEqual(p.messages[0], { role: "system", content: [{ type: "text", text: "sys" }] });
  assert.deepEqual(p.messages[1].content, [{ type: "text", text: "a\n\n[image]\n\nb" }]);
  assert.equal(p.messages[2].role, "user"); // tool -> user, upstream has no tool role
});

t("onesearch: message content is a part array, not a bare string", () => {
  // Live-probed 2026-11-27: a bare string makes chat-ai.begamob.com throw
  // "Cannot read properties of undefined (reading 'map')" and answer 500.
  const p = buildPayload({ model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }] });
  assert.ok(Array.isArray(p.messages[0].content), "content must be an array");
  assert.deepEqual(p.messages[0].content[0], { type: "text", text: "hi" });
  assert.equal(typeof p.messages[0].content, "object");
});

t("onesearch: deltaOf prefers content, falls back to contentText", () => {
  assert.equal(deltaOf({ data: { content: "x" } }), "x");
  assert.equal(deltaOf({ data: { content: "", contentText: "y" } }), "y");
  assert.equal(deltaOf({ data: '{"content":"z"}' }), "z"); // JSON-string data
  assert.equal(deltaOf({}), "");
  assert.equal(dataOf({ data: "not json" }), null);
  assert.equal(isFinish({ data: { finishReason: "stop" } }), true);
  assert.equal(isFinish({ data: {} }), false);
});

t("onesearch: isRateLimited honours 429 and marker list", () => {
  assert.equal(isRateLimited(429, ""), true);
  assert.equal(isRateLimited(200, "Too Many Requests"), true);
  assert.equal(isRateLimited(200, "请求过于频繁"), true);
  assert.equal(isRateLimited(500, "boom"), false);
});

t("onesearch: TOOL_CALL marker parses into an OpenAI tool_call", () => {
  const buf = 'before TOOL_CALL:read({"path":"a"}) after';
  const r = parseToolCall(buf, 0);
  assert.equal(r.found, true);
  assert.equal(r.tool.function.name, "read");
  assert.equal(r.tool.function.arguments, '{"path":"a"}');
  assert.equal(buf.slice(r.cursor), " after");
  assert.equal(parseToolCall("no marker here", 0).found, false);
});

t("onesearch: stream translation emits text, tool_calls and a terminal chunk", () => {
  const ctx = { id: "c1", created: 1, model: "gpt-5-mini", state: { buf: "", cursor: 0, toolSeen: false } };
  const textOut = translateOnesearchEvent(JSON.stringify({ data: { content: "hello" } }), ctx);
  assert.equal(textOut.length, 1);
  const first = JSON.parse(textOut[0].slice(6));
  assert.equal(first.object, "chat.completion.chunk");
  assert.equal(first.choices[0].delta.content, "hello");

  const toolOut = translateOnesearchEvent('{"data":{"content":"TOOL_CALL:shell({\\"cmd\\":\\"ls\\"})"}}', ctx);
  const kinds = toolOut.map((x) => JSON.parse(x.slice(6)).choices[0].delta);
  assert.ok(kinds.some((d) => Array.isArray(d.tool_calls)), "tool_calls frame missing");

  const fin = translateOnesearchEvent('{"data":{"finishReason":"stop"}}', ctx);
  const last = JSON.parse(fin[0].slice(6));
  assert.equal(last.choices[0].finish_reason, "tool_calls"); // tool seen wins
  assert.ok(fin.includes("data: [DONE]\n\n"));
});

t("onesearch: aggregate builds a chat.completion with usage", async () => {
  const sse = [
    'data: {"data":{"content":"Hel"}}',
    'data: {"data":{"content":"lo"}}',
    'data: {"data":{"finishReason":"stop"}}',
  ].join("\n");
  const resp = new Response(sse, { headers: { "content-type": "text/event-stream" } });
  const out = await aggregateOnesearchToJson(resp, { model: "gpt-5-mini", id: "c1" });
  assert.equal(out.object, "chat.completion");
  assert.equal(out.choices[0].message.content, "Hello");
  assert.equal(out.choices[0].finish_reason, "stop");
  assert.ok(out.usage.total_tokens > 0);
});

t("catalog: OneSearch lane rows resolve and carry real windows", () => {
  // Bare ids: catalog.rs' default arm would send these to OpenCode Zen, which does
  // not declare them. They are declared on ONESEARCH, so both spellings agree.
  assert.deepEqual(resolveModel("gpt-5-mini"), [Lane.ONESEARCH, "gpt-5-mini"]);
  assert.deepEqual(resolveModel("GPT-5-Mini"), [Lane.ONESEARCH, "gpt-5-mini"]);
  assert.deepEqual(resolveModel("gemini-2.5-pro"), [Lane.ONESEARCH, "gemini-2.5-pro"]);
  assert.deepEqual(resolveModel("onesearch/gpt-5-mini"), [Lane.ONESEARCH, "gpt-5-mini"]);
  assert.deepEqual(resolveModel("onesearch/gemini-2.5-pro"), [Lane.ONESEARCH, "gemini-2.5-pro"]);
  // The `onesearch/` prefix is matched case-insensitively and the remainder lowered,
  // so a mixed-case caller id still reaches the same row the host advertises.
  assert.deepEqual(resolveModel("OneSearch/GPT-5-Mini"), [Lane.ONESEARCH, "gpt-5-mini"]);
  assert.deepEqual(resolveModel("ONESEARCH/Gemini-2.5-Pro"), [Lane.ONESEARCH, "gemini-2.5-pro"]);
  // Every id the lane resolves to must be a row the catalog can describe.
  for (const raw of ["gpt-5-mini", "gemini-2.5-pro", "onesearch/gpt-5-mini"]) {
    const [lane, id] = resolveModel(raw);
    assert.equal(lane, Lane.ONESEARCH);
    assert.equal(isDeclaredModel(id), true, `${raw} -> undeclared ${id}`);
    assert.equal(BUILTIN_BY_ID.get(id).lane, Lane.ONESEARCH, `${raw} -> wrong lane row`);
  }
  const cfg = laneConfig(Lane.ONESEARCH, {});
  assert.equal(cfg.url, "https://chat-ai.begamob.com/api/v3/chat/stream");
  assert.equal(cfg.auth, null);
});

t("router: OneSearch rate-limit body upgrades the failure class", () => {
  // A begamob 4xx that says "usage limit" is a quota event; classifyHttpFailure()
  // alone would only catch it for 429 or the OpenCode "usage limit" spelling, and a
  // 403/400 would otherwise cool the exit as region/5xx and burn the retry.
  const q = classifyUpstreamFailure(Lane.ONESEARCH, 400, '{"msg":"usage limit reached"}');
  assert.equal(q.class, FailureClass.QUOTA_429);
  assert.equal(q.onesearchRateLimited, true);

  const zh = classifyUpstreamFailure(Lane.ONESEARCH, 403, "请求过于频繁");
  assert.equal(zh.class, FailureClass.QUOTA_429);

  // Non-ONESEARCH lanes keep the generic verdict, and the flag never leaks into them.
  // (`classifyHttpFailure` already maps any "usage limit" body to quota — the point
  // here is that the *OneSearch-only* marker list does not fire on other lanes.)
  const zen = classifyUpstreamFailure(Lane.OPENCODE_ZEN, 400, '{"msg":"bad request"}');
  assert.equal(zen.class, FailureClass.UPSTREAM_5XX);
  assert.equal(zen.onesearchRateLimited, false);
  // "请求过于频繁" is OneSearch vocabulary only: Zen must not see a quota upgrade.
  const zenZh = classifyUpstreamFailure(Lane.OPENCODE_ZEN, 400, "请求过于频繁");
  assert.equal(zenZh.class, FailureClass.UPSTREAM_5XX);
  assert.equal(zenZh.onesearchRateLimited, false);

  const plain = classifyUpstreamFailure(Lane.ONESEARCH, 500, "boom");
  assert.equal(plain.class, FailureClass.UPSTREAM_5XX);
  assert.equal(plain.onesearchRateLimited, false);

  // 429 short-circuits the marker list on every lane.
  assert.equal(classifyUpstreamFailure(Lane.ONESEARCH, 429, "").class, FailureClass.QUOTA_429);
  assert.equal(classifyUpstreamFailure(Lane.OPENCODE_ZEN, 429, "").class, FailureClass.QUOTA_429);
});

t("onesearch: APK retry ring is wired, not just declared", async () => {
  // The three constants are no longer provenance-only: onesearchSendWithRing() consumes
  // them, and router.mjs routes ONESEARCH through it. Pin the *behaviour* too, else a
  // later edit can keep the numbers and quietly unhook the loop again.
  assert.equal(ONESEARCH_RATE_LIMIT_RETRIES, 5);
  assert.equal(ONESEARCH_RATE_LIMIT_BASE_DELAY_MS, 1500);
  assert.equal(ONESEARCH_PIPE_SIZE, 65536);

  const json = (body, status = 200, ctype = "application/json") =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": ctype } });
  const sse = (lines) => new Response(lines.map((l) => `data: ${l}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });

  // 1) 200 + rate-limit sentence = quota, retried on the APK's ring (no cooldown yet).
  {
    let calls = 0;
    const retries = [];
    const ring = await onesearchSendWithRing(
      async () => { calls++; return json({ msg: "usage limit reached" }); },
      { baseDelayMs: 0, onRetry: (n, status) => retries.push([n, status]) },
    );
    assert.equal(calls, ONESEARCH_RATE_LIMIT_RETRIES + 1, "1 initial + 5 retries");
    assert.equal(ring.resp, null, "exhausted ring hands back no response");
    assert.equal(ring.last.status, 200);
    assert.equal(retries.length, ONESEARCH_RATE_LIMIT_RETRIES);
  }

  // 2) A limit body that clears on the second try must survive, body intact.
  {
    let calls = 0;
    const ring = await onesearchSendWithRing(async () => {
      calls++;
      return calls === 1 ? json({ msg: "too many requests" }) : sse(['{"type":"text","content":"hi"}']);
    }, { baseDelayMs: 0 });
    assert.equal(calls, 2);
    assert.ok(ring.resp, "second attempt is a real answer");
    assert.match(await ring.resp.text(), /"hi"/, "peeked head is rejoined, not dropped");
  }

  // 3) A live SSE completion that merely *mentions* quota is not a limit notice.
  {
    let calls = 0;
    const ring = await onesearchSendWithRing(async () => {
      calls++;
      return sse(['{"type":"text","content":"your usage limit is 1000 msgs"}']);
    }, { baseDelayMs: 0 });
    assert.equal(calls, 1, "streaming body must not be classified as a limit");
    assert.ok(ring.resp);
    assert.match(await ring.resp.text(), /usage limit/);
  }

  // 4) A 429 is a limit even when the upstream labels it text/event-stream.
  //    Begamob does exactly this; trusting content-type over status skipped the ring.
  {
    let calls = 0;
    const ring = await onesearchSendWithRing(async () => {
      calls++;
      return new Response("data: {\"msg\":\"rate limit\"}\n\n",
        { status: 429, headers: { "content-type": "text/event-stream" } });
    }, { baseDelayMs: 0 });
    assert.equal(calls, ONESEARCH_RATE_LIMIT_RETRIES + 1, "429 retries regardless of ctype");
    assert.equal(ring.resp, null);
    assert.equal(ring.last.status, 429);
  }

  // 5) A 5xx is NOT the ring's business — the router's exit cooldown owns it. Retrying
  //    it six times would burn ~45s and then report the wrong (last) status.
  {
    let calls = 0;
    const ring = await onesearchSendWithRing(async () => {
      calls++;
      return new Response('{"error":{"message":"quota backend exploded"}}',
        { status: 500, headers: { "content-type": "application/json" } });
    }, { baseDelayMs: 0 });
    assert.equal(calls, 1, "5xx must not enter the ring");
    assert.ok(ring.resp, "5xx is handed back for the router to classify");
    assert.equal(ring.resp.status, 500);
  }

  // 6) The rebuilt Response must not replay the old body's encoding headers: the bytes
  //    were already decoded, so content-encoding/length would corrupt the client read.
  {
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("plain text body")); c.close(); },
    });
    const ring = await onesearchSendWithRing(async () => new Response(body, {
      headers: { "content-type": "text/plain", "content-encoding": "gzip" },
    }), { baseDelayMs: 0 });
    assert.ok(ring.resp);
    assert.equal(ring.resp.headers.get("content-encoding"), null, "stale encoding dropped");
    assert.equal(await ring.resp.text(), "plain text body", "body survives rewrap");
  }
});

// 回归：多个 TOOL_CALL 连续出现时不能被并吞成一个。
// 旧实现用 lastIndexOf(")") 找闭合，会把第二个调用的尾巴塞进第一个的 args。
t("onesearch: 连续两个 TOOL_CALL 各解析各的；args 内的括号/引号不误切", () => {
  const first = parseToolCall('TOOL_CALL:a(1) then TOOL_CALL:b(2)', 0);
  assert.equal(first.tool.function.name, "a");
  assert.equal(first.tool.function.arguments, "1");
  const second = parseToolCall('TOOL_CALL:a(1) then TOOL_CALL:b(2)', first.cursor);
  assert.equal(second.tool.function.name, "b");
  assert.equal(second.tool.function.arguments, "2");
  // args 里含括号与引号：按括号配平+跳字符串，不能截错。
  const nested = parseToolCall('TOOL_CALL:f(add(1,2), "a)b")', 0);
  assert.equal(nested.tool.function.name, "f");
  assert.equal(nested.tool.function.arguments, 'add(1,2), "a)b"');
  // 流式未闭合：先不产出，等下一块。
  assert.equal(parseToolCall("TOOL_CALL:search(part", 0).found, false);
});

// 回归：identity 必须按 seed 区分，不能所有 key 共用一个设备身份。
t("onesearch: 不同 seed 得到不同 userId/deviceId，同 seed 稳定", () => {
  resetOnesearchIdentity();
  const idA = userIdOfHeader(userHeader("keyA"));
  const idB = userIdOfHeader(userHeader("keyB"));
  assert.ok(idA && idB);
  assert.notEqual(idA, idB, "换 key 必须换身份，否则多账号共用同一 userId/deviceId");
  assert.equal(userIdOfHeader(userHeader("keyA")), idA, "同 seed 要稳定（会话亲和）");
});

await done();
console.log(`\n[UNIT] pass=${pass} fail=${fail}`);
if (fail) process.exit(1);