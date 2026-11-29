// zfr-magpie/onesearch.mjs — begamob / OneSearch AI lane adapter.
// Reverse-engineered from `AI 反代网关_1.0.0.apk` (com.aiproxy.gateway.onesearch),
// class Lcom/aiproxy/gateway/OneSearchAi;. Method-level provenance:
//   mintToken()          -> mintToken()
//   userHeaderOf()/buildUserHeader() -> userHeader()
//   userIdOfHeader()     -> userIdOfHeader()
//   upstreamModel()      -> upstreamModel()
//   payload()            -> buildPayload()
//   buildMessages()      -> buildMessages()
//   frame()/textMessage()/toolCallMessage() -> frame / textMessage / toolCallMessage
//   parseToolCall()/deltaOf()/dataOf()      -> dataOf / deltaOf / parseToolCall
//
// What the upstream is: a Java/okhttp SSE endpoint that speaks its OWN envelope
// (`{"type":"text","content":"..."}`, `TOOL_CALL:` markers), NOT OpenAI chunks.
// The APK translated both ways. This module keeps the translation in one place so
// router.mjs can treat ONESEARCH like any other lane.
import { createHmac } from "node:crypto";
import { Lane, ONESEARCH_BASE, ONESEARCH_CHAT_PATH } from "./constants.mjs";

// --- OneSearchAi static fields, verbatim (smali .field blocks 151-215) ---
export const ONESEARCH_SECRET = "stteam-ikameglobal-chatapiopenai";
export const ONESEARCH_BUNDLE_ID = "com.chat.chatai.chatbot.aichatbot";
export const ONESEARCH_APP_VERSION = "1.5.7";
export const ONESEARCH_OS_NAME = "Android";
// Hardcoded in the APK; the real client derives it from Build.VERSION.SDK_INT.
export const ONESEARCH_OS_VERSION = "27";
export const ONESEARCH_TIMEZONE = "Asia/Shanghai";
// smali .line 137: iat_secs + 0x708
export const ONESEARCH_TOKEN_TTL_SECS = 0x708;
export const ONESEARCH_DEFAULT_UPSTREAM_MODEL = "gpt-5-mini";
export const ONESEARCH_TOOL_CALL_MARKER = "TOOL_CALL:";
// smali .field blocks 190-206. The APK ran its own rate-limit ring (5 retries, then
// 1500ms * 2^n) over a 64KiB pipe. This port keeps that ring in
// onesearchSendWithRing() — router.mjs routes the ONESEARCH lane through it — so these
// numbers are load-bearing, not provenance. test-unit.mjs pins both the values and the
// behaviour so a later edit cannot quietly unhook the loop.
export const ONESEARCH_RATE_LIMIT_RETRIES = 5;
export const ONESEARCH_RATE_LIMIT_BASE_DELAY_MS = 0x5dc; // 1500
export const ONESEARCH_PIPE_SIZE = 0x10000;

/** OneSearchAi.MODEL_MAP — @line 72-74 is `mapOf(a to a, b to b)`, i.e. identity. */
export const ONESEARCH_MODEL_MAP = Object.freeze({
  "gpt-5-mini": "gpt-5-mini",
  "gemini-2.5-pro": "gemini-2.5-pro",
});
export const ONESEARCH_MODELS = Object.freeze(Object.keys(ONESEARCH_MODEL_MAP));

/** RATE_LIMIT_MARKERS (smali 194-206 + @line 392 list). Lowercased, substring-matched
 *  by isRateLimited() together with HTTP 429 (0x1ad). */
export const ONESEARCH_RATE_LIMIT_MARKERS = Object.freeze([
  "rate limit", "rate-limit", "ratelimit", "too many requests",
  "quota", "usage limit", "try again later", "请求过于频繁", "频率限制",
]);

// ---------------------------------------------------------------------------
// identity
// ---------------------------------------------------------------------------

const b64u = (s) => Buffer.from(s, "utf8").toString("base64url");

let IDS = new Map();

/** Deterministic identity. The APK generated a random userId/deviceId per install
 *  (buildUserHeader takes them as parameters); we mint from a stable seed so that
 *  session affinity on the upstream survives a host restart. Values never leave
 *  the user-header / JWT pair.
 *
 *  按 seed 分别缓存：之前只存一个 IDS，第一次用哪个 seed 就永远返回它，
 *  换 seed 也拿不到新身份 —— 多账号/多租户会共用同一 userId/deviceId。 */
export function onesearchIdentity(seed = "") {
  const key = String(seed);
  const hit = IDS.get(key);
  if (hit) return hit;
  const h = createHmac("sha256", ONESEARCH_SECRET).update(`zfr:onesearch:${seed}`).digest("hex");
  const id = {
    userId: h.slice(0, 16),
    deviceId: `${h.slice(16, 24)}-${h.slice(24, 28)}-${h.slice(28, 32)}`,
  };
  IDS.set(key, id);
  return id;
}

/** Test hook — drop all memoised identities. */
export function resetOnesearchIdentity() { IDS = new Map(); }

/** mintToken() — smali 6402-6653.
 *  HS256, url-safe base64 without padding, header {alg,typ},
 *  claims {iat, exp=iat+0x708, bundleId, os, versionApp, timezone, userId, deviceId}. */
export function mintToken(nowSec = Math.floor(Date.now() / 1000), seed = "") {
  const iat = Math.floor(nowSec);
  const id = onesearchIdentity(seed);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iat,
    exp: iat + ONESEARCH_TOKEN_TTL_SECS,
    bundleId: ONESEARCH_BUNDLE_ID,
    os: ONESEARCH_OS_NAME,
    versionApp: ONESEARCH_APP_VERSION,
    timezone: ONESEARCH_TIMEZONE,
    userId: id.userId,
    deviceId: id.deviceId,
  };
  const signingInput = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = createHmac("sha256", ONESEARCH_SECRET).update(signingInput).digest("base64url");
  return `${signingInput}.${sig}`;
}

/** buildUserHeader() — smali 5431-5471, string verbatim:
 *  bundleId:<id>/versionApp:<v>/OS:<os>/osVersion:<n>/userId:<u>/deviceId:<d> */
export function userHeader(seed = "") {
  const id = onesearchIdentity(seed);
  return `bundleId:${ONESEARCH_BUNDLE_ID}`
    + `/versionApp:${ONESEARCH_APP_VERSION}`
    + `/OS:${ONESEARCH_OS_NAME}`
    + `/osVersion:${ONESEARCH_OS_VERSION}`
    + `/userId:${id.userId}`
    + `/deviceId:${id.deviceId}`;
}

/** userIdOfHeader() — smali 5341-5339: split('/') then the segment after "userId:". */
export function userIdOfHeader(header) {
  const parts = String(header ?? "").split("/");
  for (const p of parts) {
    if (p.startsWith("userId:")) return p.slice("userId:".length);
  }
  return "";
}

/** upstreamModel() — smali 5201-5284: trim → lowercase → MODEL_MAP →
 *  strip "onesearch" prefix → default.
 *  The prefix is `onesearch/` (the lane qualifier), so the separator goes with it;
 *  stripping bare `onesearch` left a leading "/" and shipped `/gemini-2.5-pro`. */
export function upstreamModel(modelId) {
  // smali order: trim → toLowerCase → MODEL_MAP → strip prefix → default. Keeping the
  // strip AFTER the lowercase matters: `OneSearch/GPT-5-Mini` otherwise left the
  // caller's capitalisation on the wire. The prefix regex is `onesearch/?` so the
  // separator goes with the word instead of leaving a leading "/".
  const lower = String(modelId ?? "").trim().toLowerCase();
  const mapped = ONESEARCH_MODEL_MAP[lower];
  if (mapped) return mapped;
  const stripped = lower.replace(/^onesearch\/?/, "");
  return ONESEARCH_MODEL_MAP[stripped] || stripped || ONESEARCH_DEFAULT_UPSTREAM_MODEL;
}

// ---------------------------------------------------------------------------
// request body  (OpenAI chat body -> OneSearch envelope)
// ---------------------------------------------------------------------------

const str = (v) => (typeof v === "string" ? v : "");
const arr = (v) => (Array.isArray(v) ? v : []);

/** Flatten one OpenAI message into OneSearch's `{role, content}` shape.
 *  The APK joined multipart content arrays with "\n\n" (buildMessages @line 196)
 *  and kept `tool_calls` out of the visible transcript, appending a
 *  TOOL_CALL: line instead. */
function flattenMessage(msg) {
  const role = str(msg?.role) || "user";
  let content = "";
  if (typeof msg?.content === "string") {
    content = msg.content;
  } else if (Array.isArray(msg?.content)) {
    const parts = [];
    for (const p of msg.content) {
      if (typeof p === "string") parts.push(p);
      else if (p?.type === "text") parts.push(str(p.text));
      else if (p?.type === "image_url") parts.push("[image]");
    }
    content = parts.filter(Boolean).join("\n\n");
  } else if (msg?.content != null) {
    content = String(msg.content);
  }
  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const fn = tc?.function ?? {};
      content += `\n${ONESEARCH_TOOL_CALL_MARKER}${str(fn.name)}(${str(fn.arguments)})`;
    }
  }
  return { role, content };
}

/** Upstream wire shape: `content` is a PART ARRAY, not a string.
 *  A bare string makes the service dereference `undefined.map` and answer 500
 *  (verified against chat-ai.begamob.com on 2026-11-27: `content: "hi"` → 500,
 *  `content: [{type:"text",text:"hi"}]` → 201 + SSE). */
function textParts(text) {
  return [{ type: "text", text: String(text) }];
}

/** buildMessages() — smali 563-... : system prompts first, then the transcript.
 *  `tool` messages are re-labelled as `user` because the upstream only knows
 *  user/assistant. */
export function buildMessages(openaiMessages, systemPrompts = []) {
  const out = [];
  for (const s of arr(systemPrompts)) {
    const text = str(s?.content ?? s);
    if (text) out.push({ role: "system", content: textParts(text) });
  }
  for (const m of arr(openaiMessages)) {
    const flat = flattenMessage(m);
    if (flat.role === "tool") flat.role = "user";
    if (!flat.content) continue;
    out.push({ role: flat.role, content: textParts(flat.content) });
  }
  return out;
}

/** payload() — smali 3379-3457. Fixed envelope; only messages/model vary. */
export function buildPayload(openaiBody, { systemPrompts = [] } = {}) {
  const messages = buildMessages(openaiBody?.messages, systemPrompts);
  return {
    messages,
    model: upstreamModel(openaiBody?.model),
    response_length: "Auto",     // @line 292
    response_tone: "default",    // @line 293
    topic_type: "",              // @line 294
    image_and_analytic: true,    // @line 295
    is_image_vip: true,          // @line 296
  };
}

/** Headers — smali newRequest() 2522-2650 verbatim. `toolDefinitions` is only
 *  serialised when the caller actually passed tools. */
export function onesearchHeaders({ seed = "", token = null, toolDefinitions = null } = {}) {
  const h = [
    ["Authorization", `Bearer ${token ?? mintToken(undefined, seed)}`],
    ["user-header", userHeader(seed)],
    ["x-adjust-id", onesearchIdentity(seed).deviceId],
    ["x-app-version", ONESEARCH_APP_VERSION],
    ["x-app-bundle-id", ONESEARCH_BUNDLE_ID],
    ["x-os", ONESEARCH_OS_NAME.toLowerCase()],
    ["Content-Type", "application/json; charset=UTF-8"],
    ["Accept", "text/event-stream"],
    ["User-Agent", "okhttp/4.12.0"],
  ];
  if (toolDefinitions) h.push(["x-tools", JSON.stringify(toolDefinitions)]);
  return h;
}

export const onesearchUrl = () => `${ONESEARCH_BASE}${ONESEARCH_CHAT_PATH}`;
export const laneOf = () => Lane.ONESEARCH;

export const _internal = { flattenMessage };

// ---------------------------------------------------------------------------
// response side  (OneSearch envelope -> OpenAI chunk / completion)
// ---------------------------------------------------------------------------

/** dataOf() — smali 1794-1832: the upstream wraps payloads in `{data:{...}}`
 *  (sometimes as a JSON *string*). Returns null when there is nothing usable. */
export function dataOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  let d = obj.data;
  if (typeof d === "string") {
    try { d = JSON.parse(d); } catch { return null; }
  }
  if (!d || typeof d !== "object") return null;
  return d;
}

/** deltaOf() — smali 1834-1883: `data.content`, else `data.contentText`. */
export function deltaOf(obj) {
  const d = dataOf(obj);
  if (!d) return "";
  const content = typeof d.content === "string" ? d.content : "";
  if (content.length > 0) return content;
  return typeof d.contentText === "string" ? d.contentText : "";
}

/** isFinish() — smali 1996-2039: non-empty `data.finishReason`. */
export function isFinish(obj) {
  const d = dataOf(obj);
  const fr = d && typeof d.finishReason === "string" ? d.finishReason : "";
  return fr.length > 0;
}

/** isRateLimited() — smali 2042-2100: HTTP 429 (0x1ad) always, otherwise
 *  lowercase body substring match against ONESEARCH_RATE_LIMIT_MARKERS. */
export function isRateLimited(status, body) {
  if (status === 0x1ad) return true;
  const low = String(body ?? "").toLowerCase();
  return ONESEARCH_RATE_LIMIT_MARKERS.some((m) => low.includes(m));
}

// ---------------------------------------------------------------------------
// rate-limit ring  (OneSearchAi's own retry loop, smali .field 190-206)
// ---------------------------------------------------------------------------

/** Abortable sleep. The APK used a plain Thread.sleep; honouring `signal` keeps a
 *  cancelled request from parking here for the full backoff window. */
function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
    const id = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(signal.reason ?? new Error("aborted")); };
    const cleanup = () => { clearTimeout(id); signal?.removeEventListener("abort", onAbort); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Peek at most `limit` bytes of a Response body without losing the rest.
 *  Returns the buffered head, a live reader positioned after it, and its text.
 *
 *  Two guards keep the ring from hurting a *good* response:
 *   - `timeoutMs`: a slow-but-healthy stream must not park here until it reaches
 *     `limit`. On timeout we stop peeking and hand back what we have.
 *   - `shouldStop(head)`: an SSE body is a live completion, not a limit notice, so
 *     it is released as soon as the first `data:` line proves what it is.
 *
 *  `pending` carries the in-flight `reader.read()` when the deadline wins the race.
 *  A ReadableStream reader allows only one outstanding read, so the tail pull must
 *  await it instead of issuing a second one — that is the difference between
 *  "peek timed out" and "first chunk silently swallowed". */
async function peekBody(resp, limit, { timeoutMs = 8000, shouldStop = null } = {}) {
  const reader = resp.body.getReader();
  const chunks = [];
  let size = 0;
  // Resolves once the deadline passes; every read races against it so a stalled
  // upstream cannot hold the ring for longer than `timeoutMs`.
  const deadline = new Promise((resolve) => {
    if (!(timeoutMs > 0)) return;
    const t = setTimeout(resolve, timeoutMs);
    if (typeof t?.unref === "function") t.unref();
  });
  let pending = null;
  while (size < limit) {
    pending = reader.read();
    const winner = await Promise.race([pending.then(() => "read"), deadline.then(() => "timeout")]);
    if (winner === "timeout") break;          // `pending` stays live for rejoinBody
    const { done, value } = await pending;
    pending = null;
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (shouldStop) {
      const probe = new TextDecoder().decode(concatChunks(chunks));
      if (shouldStop(probe)) break;
    }
  }
  const head = concatChunks(chunks);
  return { head, reader, text: new TextDecoder().decode(head), pending };
}

function concatChunks(chunks) {
  let size = 0;
  for (const c of chunks) size += c.byteLength;
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** Headers for a rebuilt Response.
 *
 *  `resp` has already been consumed through `resp.body`, which fetch handed us
 *  **decoded** (gzip/br undone) while the original headers still advertise the
 *  compressed form. Replaying those headers on the rebuilt Response makes the
 *  downstream try to decode plain bytes: `content-encoding` fails the client's
 *  gunzip and `content-length` under-counts the moment the tail is longer than the
 *  head. Both are length/encoding-of-the-old-body facts, so both are dropped; the
 *  new Response sets its own framing. */
function rebuiltHeaders(resp) {
  const h = new Headers(resp.headers);
  h.delete("content-encoding");
  h.delete("content-length");
  h.delete("transfer-encoding");
  return h;
}

/** Rebuild a Response that yields the already-read head, then the untouched tail. */
function rejoinBody(resp, head, reader, pending = null) {
  if (reader === null) {
    return new Response(head, { status: resp.status, statusText: resp.statusText, headers: rebuiltHeaders(resp) });
  }
  let first = pending;
  const stream = new ReadableStream({
    start(controller) {
      if (head.byteLength) controller.enqueue(head);
    },
    async pull(controller) {
      try {
        if (first) {
          // Settle the read that was already in flight before asking for another,
          // otherwise the reader rejects with "already reading".
          const inflight = first;
          first = null;
          const { done, value } = await inflight;
          if (done) { controller.close(); return; }
          if (value) controller.enqueue(value);
          return;
        }
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) { controller.error(e); }
    },
    cancel() { reader.cancel().catch(() => {}); },
  });
  return new Response(stream, { status: resp.status, statusText: resp.statusText, headers: rebuiltHeaders(resp) });
}

/** sendWithRateLimitRing() — the APK's RATE_LIMIT_RETRIES / BASE_DELAY / PIPE_SIZE loop.
 *
 *  The APK did not trust the status code: it read up to PIPE_SIZE bytes of the body
 *  and looked for a limit sentence, because begamob answers **200** with
 *  `{"msg":"usage limit reached"}` instead of a 4xx. Only the first 64KiB are
 *  inspected, so a normal stream still reaches the caller before it finishes.
 *
 *  On a hit the attempt is discarded and retried up to `retries` times with
 *  BASE_DELAY * 2^n backoff (1500, 3000, 6000, 12000, 24000 ms). Exhausting the
 *  ring returns `{resp:null, last}` so the caller can cool the exit and move on.
 */
export async function onesearchSendWithRing(attempt, {
  signal = null,
  retries = ONESEARCH_RATE_LIMIT_RETRIES,
  baseDelayMs = ONESEARCH_RATE_LIMIT_BASE_DELAY_MS,
  pipeSize = ONESEARCH_PIPE_SIZE,
  onRetry = null,
  peekTimeoutMs = 8000,
} = {}) {
  let last = null;
  for (let n = 0; n <= retries; n++) {
    if (n > 0) await sleep(baseDelayMs * Math.pow(2, n - 1), signal);
    const resp = await attempt();
    // A body-less response (204/304) has nothing to classify; hand it straight back.
    if (!resp.body) return { resp, last: null, attempts: n + 1 };

    // A real completion is an SSE stream; a limit notice is a short JSON sentence.
    // Reading up to `pipeSize` before deciding would stall every good answer, so the
    // peek stops at the first `data:` line and stops waiting after `peekTimeoutMs`.
    const ctype = String(resp.headers?.get?.("content-type") ?? "").toLowerCase();
    const looksLikeSse = ctype.includes("text/event-stream");
    // A 4xx/5xx is a failure no matter what content-type the upstream slapped on it;
    // begamob does send `text/event-stream` on some rate-limit replies. Honour the
    // status first, so the body is classified even when it looks like a stream.
    const failed = resp.status >= 400;
    const { head, reader, text, pending } = await peekBody(resp, pipeSize, {
      timeoutMs: looksLikeSse ? 1500 : peekTimeoutMs,
      // Enough bytes to classify, in this order of preference:
      //  - any newline: SSE first line, or a pretty-printed JSON notice
      //  - a closing brace: single-line JSON notice (`{"msg":"usage limit"}`)
      //  - the `data:` prefix alone: SSE without a trailing newline yet
      // Otherwise keep reading to `pipeSize`, bounded by the timeout above.
      shouldStop: (probe) => probe.includes("\n") || probe.includes("}")
        || probe.trimStart().startsWith("data:"),
    });
    // Marker matching applies to a *notice*, never to a live completion: a 200 whose body
    // is already SSE is a real answer, even when the model's own words mention a quota.
    // The APK's 200-limit case is a short JSON sentence, which this still catches.
    //
    // A transient upstream fault (5xx) is also not the ring's business: the APK only
    // re-sent on quota vocabulary. Re-sending six times against a broken gateway burns
    // ~45s of backoff and then reports the *last* status instead of the first, so 5xx is
    // handed back untouched and left to the router's exit cooldown.
    const bodyIsStream = text.trimStart().startsWith("data:");
    const classifyAsLimit = (failed ? resp.status < 500 : !bodyIsStream);
    if (classifyAsLimit && isRateLimited(resp.status, text)) {
      last = { status: resp.status, text };
      // Cancel first: it settles the in-flight read. Awaiting `pending` *before*
      // cancelling would park here forever on an upstream that never sends another
      // byte, which is exactly the case the ring exists to escape.
      try { await reader.cancel(); } catch {}
      try { await pending; } catch {}
      // The last attempt has nothing left to retry: reporting it would put a
      // phantom "attempt 6" in the host log with no matching request.
      if (onRetry && n < retries) { try { onRetry(n + 1, resp.status, text); } catch {} }
      continue;
    }
    // Not a limit sentence: give the caller its bytes back, head first.
    return { resp: rejoinBody(resp, head, reader, pending), last: null, attempts: n + 1 };
  }
  return { resp: null, last, attempts: retries + 1 };
}

/** textMessage() — smali 5055-5105: `{type:"text", content}`. */
export const textMessage = (content) => ({ type: "text", content: str(content) ?? "" });

/** toolCallMessage() — smali 6069-6120: `{id, type:"function", function:{name, arguments}}`. */
export function toolCallMessage(call) {
  const fn = call?.function ?? {};
  return {
    id: str(call?.id),
    type: "function",
    function: { name: str(fn.name), arguments: str(fn.arguments) },
  };
}

/** frame() — smali 1886-1994. Builds one OpenAI chunk:
 *  {index, delta, finish_reason} inside {id, object:"chat.completion.chunk", created, model, choices}. */
export function frame({ id, created, model, delta, finishReason = null }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: delta ?? {}, finish_reason: finishReason }],
  };
}

/** parseToolCall() — smali 2933-... : scan a text buffer for `TOOL_CALL:<name>(<args>)`.
 *  Returns {tool, cursor, found} where cursor is the index just past the match.
 *
 *  必须按括号配平找闭合的 `)`，不能用 lastIndexOf：
 *  缓冲区里若出现第二个 `TOOL_CALL:`，lastIndexOf 会把它的尾部并进第一个的 args，
 *  结果只解析出一个调用、第二个调用消失。args 里本身也可能含 `)` 或引号，
 *  所以要跳过字符串字面量再数括号。 */
export function parseToolCall(buf, from = 0) {
  const text = String(buf ?? "");
  const at = text.indexOf(ONESEARCH_TOOL_CALL_MARKER, from);
  if (at < 0) return { tool: null, cursor: from, found: false };
  const after = at + ONESEARCH_TOOL_CALL_MARKER.length;
  const open = text.indexOf("(", after);
  if (open < 0) return { tool: null, cursor: after, found: false };

  let depth = 0;
  let inStr = false;
  let quote = "";
  let esc = false;
  let close = -1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { inStr = true; quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) { close = i; break; } }
  }
  // 括号还没闭合 = 调用被流式拆到下一块，先不产出，等更多数据。
  if (close < 0) return { tool: null, cursor: at, found: false };

  const name = text.slice(after, open).trim();
  const args = text.slice(open + 1, close).trim();
  return {
    tool: { id: `call_${at.toString(36)}`, type: "function", function: { name, arguments: args } },
    cursor: close + 1,
    found: true,
  };
}

/** One upstream SSE `data:` payload -> zero or more OpenAI chunk strings.
 *  Mirrors streamSse$lambda…: text deltas stream through, `TOOL_CALL:` blocks are
 *  buffered until the closing paren, finish emits the final chunk. */
export function translateOnesearchEvent(payload, ctx) {
  const out = [];
  const { id, created, model, state } = ctx;
  let v;
  try { v = JSON.parse(payload); } catch { return out; }

  const text = deltaOf(v);
  if (text) {
    // Buffer through the marker parser so a call split across chunks still lands.
    state.buf += text;
    const parsed = parseToolCall(state.buf, state.cursor);
    if (parsed.found) {
      const head = state.buf.slice(state.cursor, state.buf.indexOf(ONESEARCH_TOOL_CALL_MARKER, state.cursor));
      if (head) out.push(`data: ${JSON.stringify(frame({
        id, created, model, delta: { content: head },
      }))}\n\n`);
      out.push(`data: ${JSON.stringify(frame({
        id, created, model, delta: { tool_calls: [{ index: 0, ...toolCallMessage(parsed.tool) }] },
      }))}\n\n`);
      state.cursor = parsed.cursor;
      state.buf = state.buf.slice(parsed.cursor);
      state.cursor = 0;
      state.toolSeen = true;
    } else if (!state.buf.includes(ONESEARCH_TOOL_CALL_MARKER)) {
      // No marker pending — flush immediately, keep nothing buffered.
      if (state.buf) {
        out.push(`data: ${JSON.stringify(frame({ id, created, model, delta: { content: state.buf } }))}\n\n`);
        state.buf = "";
        state.cursor = 0;
      }
    }
  }

  if (isFinish(v)) {
    const tail = state.buf.slice(state.cursor);
    if (tail && !state.toolSeen) {
      out.push(`data: ${JSON.stringify(frame({ id, created, model, delta: { content: tail } }))}\n\n`);
    }
    state.buf = "";
    state.cursor = 0;
    out.push(`data: ${JSON.stringify(frame({
      id, created, model, delta: {}, finishReason: state.toolSeen ? "tool_calls" : "stop",
    }))}\n\n`);
    out.push("data: [DONE]\n\n");
  }
  return out;
}

/** Drain a OneSearch SSE Response into OpenAI chunks. Same start()+full-drain
 *  shape as sse.mjs filteredSseStream, for the same Bun pull-scheduling reason. */
export function translateOnesearchStream(resp, { model, id }) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const ctx = {
    id, created: Math.floor(Date.now() / 1000), model,
    state: { buf: "", cursor: 0, toolSeen: false },
  };
  return new ReadableStream({
    async start(controller) {
      let buf = "";
      const handle = (line) => {
        const t = line.trim();
        if (!t.startsWith("data:")) return;
        const payload = t.slice("data:".length).trim();
        if (!payload || payload === "[DONE]") return;
        for (const chunk of translateOnesearchEvent(payload, ctx)) {
          controller.enqueue(enc.encode(chunk));
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let pos;
          while ((pos = buf.indexOf("\n")) >= 0) {
            handle(buf.slice(0, pos));
            buf = buf.slice(pos + 1);
          }
        }
        if (buf.trim()) handle(buf);
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
    cancel() { reader.cancel().catch(() => {}); },
  });
}

/** Aggregate a OneSearch SSE Response into one `chat.completion` object.
 *  Same field set the APK's non-stream path produced, including the
 *  "token count glued on from the same variable" quirk — kept, but derived from
 *  the body instead of a shared counter. */
export async function aggregateOnesearchToJson(resp, { model, id }) {
  const text = await resp.text();
  const content = [];
  const toolCalls = [];
  let state = { buf: "", cursor: 0, toolSeen: false };
  let finish = "stop";

  for (const rawLine of text.split("\n")) {
    const t = rawLine.trim();
    if (!t.startsWith("data:")) continue;
    const payload = t.slice("data:".length).trim();
    if (!payload || payload === "[DONE]") continue;
    let v;
    try { v = JSON.parse(payload); } catch { continue; }

    const d = deltaOf(v);
    if (d) {
      state.buf += d;
      for (;;) {
        const parsed = parseToolCall(state.buf, state.cursor);
        if (!parsed.found) break;
        const head = state.buf.slice(state.cursor, state.buf.indexOf(ONESEARCH_TOOL_CALL_MARKER, state.cursor));
        if (head) content.push(head);
        toolCalls.push(toolCallMessage(parsed.tool));
        state.cursor = parsed.cursor;
        state.buf = state.buf.slice(parsed.cursor);
        state.cursor = 0;
        state.toolSeen = true;
      }
      if (!state.buf.includes(ONESEARCH_TOOL_CALL_MARKER) && state.buf) {
        content.push(state.buf);
        state.buf = "";
        state.cursor = 0;
      }
    }
    if (isFinish(v)) {
      if (state.buf && !state.toolSeen) content.push(state.buf);
      state.buf = "";
      const fr = dataOf(v)?.finishReason;
      finish = state.toolSeen ? "tool_calls" : (typeof fr === "string" && fr ? fr : "stop");
      break;
    }
  }

  const joined = content.join("");
  const message = { role: "assistant", content: joined };
  if (toolCalls.length) message.tool_calls = toolCalls;

  // The APK wrote the same integer into prompt/completion/total; no usage frame
  // exists upstream. Estimate so clients that budget on usage still function.
  const completionTokens = Math.max(1, Math.ceil(joined.length / 4));

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: {
      prompt_tokens: 0,
      completion_tokens: completionTokens,
      total_tokens: completionTokens,
    },
  };
}