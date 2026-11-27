// zfr-magpie/router.mjs — execute_chat / send_upstream_once.
// Port of zfr-core src/router.rs (198-466 read verbatim) plus the ONESEARCH lane,
// which is not an OpenAI-compatible upstream: its body/headers/frames all live in
// onesearch.mjs, and only the outer retry/failover loop is shared.
import {
  applyFingerprint, deriveConversationSeed, encodeV2ChatBody, gatewayHeaders,
} from "./fingerprint.mjs";
import { resolveModel, failoverChain, laneConfig, laneTokenEnv } from "./catalog.mjs";
import { FailureClass, classifyHttpFailure, extractErrorMessage } from "./egress.mjs";
import { filteredSseStream, aggregateSseToJson } from "./sse.mjs";
import {
  buildPayload, onesearchHeaders, isRateLimited as onesearchRateLimited,
  onesearchSendWithRing, translateOnesearchStream, aggregateOnesearchToJson,
} from "./onesearch.mjs";
import { OPENCODE_CLIENT_UA, DEFAULT_PROJECT_ID, Lane } from "./constants.mjs";

/** classify_upstream_failure() — lane-aware wrapper over classifyHttpFailure().
 *  Exported so the ONESEARCH quota upgrade is testable without standing up a socket:
 *  begamob answers 4xx with a body that says "usage limit" / "请求过于频繁", and the
 *  generic classifier would file that under UPSTREAM_5XX (45s cooldown instead of
 *  quota's Retry-After window). */
export function classifyUpstreamFailure(lane, status, body) {
  const rateLimited = lane === Lane.ONESEARCH && onesearchRateLimited(status, body);
  return {
    class: rateLimited ? FailureClass.QUOTA_429 : classifyHttpFailure(status, body),
    onesearchRateLimited: rateLimited,
  };
}

/** send_upstream_once() — router.rs 292-466.
 *  Returns {resp, plan, translate} or throws RoutedFailure. `translate` is null for
 *  OpenAI-shaped lanes and set for ONESEARCH, whose streams need a second pass. */
async function sendUpstreamOnce(exit, lane, modelId, convSeed, rawBody, pool, opts) {
  const body = structuredClone(rawBody);
  body.model = modelId;

  let url, headers, plan, payload, translate = null;
  // ONESEARCH installs a per-lane sender down below (the APK's retry ring, which
  // validates the *body* of a 200); every other lane leaves this null and dials
  // `exit.send` directly. Declared here because the lane branches below assign it.
  let sendAttempt = null;

  // router.rs 344-395: every keyed lane returns a transport failure *before* dialing
  // when its env var is missing. Doing this here (not in laneConfig) keeps the
  // `Bearer ` + empty string from being sent upstream and lets failover move on.
  // Same env resolution as laneConfig(): an omitted map means process.env.
  const envMap = opts.env ?? process.env;
  const tokenEnv = laneTokenEnv(lane);
  if (tokenEnv && !String(envMap?.[tokenEnv] ?? "").trim()) {
    const f = new Error(`${tokenEnv} is not set — the ${lane} lane cannot be used`);
    f.routed = {
      status: 500,
      class: FailureClass.TRANSPORT,
      detail: f.message,
      retryAfter: null,
    };
    throw f;
  }

  if (lane === Lane.OPENCODE_ZEN) {
    plan = applyFingerprint(body);
    const sid = pool.sessions.sessionForExit(convSeed, exit.id);
    headers = gatewayHeaders(sid, DEFAULT_PROJECT_ID);
    const cfg = laneConfig(lane, opts.env);
    const base = opts.baseOverrides?.[lane] ?? cfg.base;
    url = `${base}/chat/completions`;
    payload = encodeV2ChatBody(body);
  } else if (lane === Lane.ONESEARCH) {
    // begamob: own envelope, own JWT, own SSE shape. `plan` still has to exist
    // because executeChat() reads plan.downstream_wants_stream.
    plan = {
      downstream_wants_stream: rawBody?.stream === true,
      drop_placeholder_tool_calls: false,
      aliased_client_tools: false,
    };
    const cfg = laneConfig(lane, opts.env);
    url = opts.baseOverrides?.[lane] ?? cfg.url;
    payload = JSON.stringify(buildPayload(body));
    translate = "onesearch";
    // OneSearch keeps the APK's own retry ring: begamob answers **200** with a
    // rate-limit sentence in the body, so the status code alone is not enough.
    // Headers are rebuilt per attempt because the JWT/`user-header` pair is
    // minted from a timestamp — reusing them across a 24s backoff would ship a
    // stale signature.
    const toolDefinitions = Array.isArray(body.tools) && body.tools.length ? body.tools : null;
    const headersFor = () => onesearchHeaders({ seed: convSeed, toolDefinitions });
    headers = headersFor();
    sendAttempt = () => onesearchSendWithRing(
      () => exit.send(url, headersFor(), payload, { signal: opts.signal }),
      { signal: opts.signal, onRetry: opts.onOnesearchRetry ?? null },
    );
  } else {
    plan = { downstream_wants_stream: rawBody?.stream === true, drop_placeholder_tool_calls: false, aliased_client_tools: false };
    body.stream = true;
    const cfg = laneConfig(lane, opts.env);
    const base = opts.baseOverrides?.[lane] ?? cfg.base;
    url = `${base}/chat/completions`;
    headers = [
      ["Authorization", cfg.auth],
      ["Content-Type", "application/json"],
      ["Accept", "text/event-stream"],
      ["User-Agent", OPENCODE_CLIENT_UA],
      ...(cfg.extra ?? []),
    ];
    payload = JSON.stringify(body);
  }

  let resp;
  try {
    if (sendAttempt) {
      // ONESEARCH path: the ring already re-sent on rate-limit bodies and hands back
      // a Response whose body is rewound to the start (peekBody + rejoinBody). When
      // every attempt hit a limit it returns `{resp: null, last}` instead of throwing;
      // fold that into a routed quota failure so the exit cools for its full window
      // and executeChat() moves on to the next exit / model.
      const ring = await sendAttempt();
      if (!ring.resp) {
        const f = new Error(ring.last?.text || "OneSearch rate limit (all retries exhausted)");
        f.routed = {
          status: ring.last?.status >= 400 ? ring.last.status : 429,
          class: FailureClass.QUOTA_429,
          detail: f.message,
          retryAfter: null,
        };
        throw f;
      }
      resp = ring.resp;
    } else {
      resp = await exit.send(url, headers, payload, { signal: opts.signal });
    }
  } catch (e) {
    // A quota failure raised by the ring is already classified; re-wrapping it as
    // TRANSPORT would cool the exit for 30s instead of the quota window and lose the
    // 429 in the diagnostics. Only genuine socket errors become transport failures.
    if (e?.routed) throw e;
    const f = new Error(`transport error via ${exit.id}: ${e?.message ?? e}`);
    f.routed = { status: 502, class: FailureClass.TRANSPORT, detail: f.message, retryAfter: null };
    throw f;
  }

  if (resp.status >= 400) {
    const raRaw = resp.headers.get("retry-after");
    const retryAfter = raRaw != null && /^\d+$/.test(raRaw.trim()) ? Number(raRaw.trim()) : null;
    let errText = "";
    try { errText = await resp.text(); } catch {}
    // ONESEARCH speaks its own rate-limit vocabulary; reuse router classification
    // unless it is a 429 the generic classifier already understands.
    // The flag has to be *consumed*, not just reported: a begamob 4xx whose body says
    // "usage limit" is a quota event, and cooling it under `upstream5xx` (45s) would
    // send the next request straight back into the same wall.
    const { class: cls, onesearchRateLimited: osLimited } =
      classifyUpstreamFailure(lane, resp.status, errText);
    const detail = extractErrorMessage(errText, retryAfter);
    const f = new Error(detail);
    f.routed = {
      status: resp.status,
      class: cls,
      detail,
      retryAfter,
      // quirk carried over from OneSearchAi: a rate-limit *body text* counts even when
      // the status is not 429.
      onesearchRateLimited: osLimited,
    };
    throw f;
  }
  return { resp, plan, translate };
}

/** execute_chat() — router.rs 198-290.
 *  OneSearch's quirk: begamob sometimes answers **200** with a rate-limit sentence in
 *  the body instead of a 4xx. That is handled *before* the stream reaches the caller:
 *  sendUpstreamOnce() routes ONESEARCH through onesearchSendWithRing(), which peeks a
 *  bounded head, retries the APK's 5 times on a limit sentence, and only hands back a
 *  Response once it is either a real completion or the ring is exhausted. An exhausted
 *  ring becomes a QUOTA_429 routed failure here, so the exit cools for its full window
 *  instead of leaking a limit notice to the caller as content.
 *
 *  The peek is bounded (first `data:` line, or a short deadline) precisely so the
 *  streaming contract survives — see peekBody() in onesearch.mjs. */
export async function executeChat(pool, rawBody, opts = {}) {
  const requestedModel = typeof rawBody?.model === "string" ? rawBody.model : "beam-free";
  const convSeed = deriveConversationSeed(rawBody);
  const allowFailover = opts.allowModelFailover !== false;
  const chain = allowFailover ? failoverChain(requestedModel, opts.env ?? process.env) : [resolveModel(requestedModel)];

  let lastErr = { status: 502, detail: "no upstream candidates" };
  const anyHealthy = chain.length > 1 && chain.some(([, m]) => pool.modelHasHealthyExit(m));

  for (const [lane, modelId] of chain) {
    if (anyHealthy && !pool.modelHasHealthyExit(modelId)) continue;
    const exits = pool.candidatesFor(convSeed, modelId, pool.maxExitRetries);
    for (const exit of exits) {
      try {
        const { resp, plan, translate } = await sendUpstreamOnce(exit, lane, modelId, convSeed, rawBody, pool, opts);
        pool.revive(exit.id, modelId);
        // ONESEARCH: the body is a Java SSE stream in its own envelope, so neither
        // filteredSseStream nor aggregateSseToJson can read it. Downstream shape is
        // still decided by what the caller asked for.
        const streamId = `chatcmpl-${modelId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}-${Math.floor(Date.now() / 1000)}`;
        if (translate === "onesearch") {
          if (plan.downstream_wants_stream) {
            return {
              kind: "stream", served_model: modelId, exit_id: exit.id,
              body: translateOnesearchStream(resp, { model: modelId, id: streamId }),
            };
          }
          return {
            kind: "json", served_model: modelId, exit_id: exit.id,
            body: await aggregateOnesearchToJson(resp, { model: modelId, id: streamId }),
          };
        }
        if (plan.downstream_wants_stream) {
          return {
            kind: "stream", served_model: modelId, exit_id: exit.id,
            body: filteredSseStream(resp, plan, opts.signal),
          };
        }
        return {
          kind: "json", served_model: modelId, exit_id: exit.id,
          body: await aggregateSseToJson(resp, modelId, plan),
        };
      } catch (e) {
        const r = e.routed ?? { status: 502, class: FailureClass.TRANSPORT, detail: e.message, retryAfter: null };
        pool.reportFailure(exit.id, modelId, r.class, r.retryAfter, r.detail);
        // router.rs 259-274: an OpenCodeZen free-usage-limit 429 also cools the
        // same exit for every other OpenCodeZen model in this chain.
        if (lane === Lane.OPENCODE_ZEN && r.class === FailureClass.QUOTA_429
            && String(r.detail).toLowerCase().includes("free usage limit")) {
          for (const [otherLane, otherModel] of chain) {
            if (otherLane === Lane.OPENCODE_ZEN && otherModel !== modelId) {
              pool.reportFailure(exit.id, otherModel, r.class, r.retryAfter, r.detail);
            }
          }
        }
        lastErr = { status: Math.max(400, r.status), detail: r.detail };
      }
    }
  }
  const f = new Error(lastErr.detail);
  f.routed = {
    status: lastErr.status,
    body: { error: { type: "upstream_error", message: lastErr.detail } },
  };
  throw f;
}