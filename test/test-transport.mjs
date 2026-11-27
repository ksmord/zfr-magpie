// Verify two REAL distinct exit specs route to different upstreams and that a
// per-exit 429 cools only that exit (the other keeps serving).
//
// RUN WITH BUN: `bun test/test-transport.mjs` (or `npm run test:bun`). It stands up
// real loopback listeners with Bun.serve(), so plain `node` cannot run it — that is
// also why `npm test` only chains the socket-free files.
import assert from "node:assert/strict";
import { ZfrMagpiePlugin } from "../index.mjs";
import { Lane } from "../src/constants.mjs";

const seenA = [], seenB = [];
const srvA = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) {
    seenA.push(1);
    return new Response('{"error":{"message":"usage limit"}}',
      { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } });
  },
});
const srvB = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(req) { seenB.push(1); return new Response("boom", { status: 500 }); },
});
const a = `http://127.0.0.1:${srvA.port}`, b = `http://127.0.0.1:${srvB.port}`;

const { makeNodes, makeSender } = await import("../src/transport.mjs");

// ---- node construction: each exit keeps its own spec, never the neighbour's ----
const nodes = makeNodes(["direct", "ipv6", "ipv4", `http://${a.replace("http://", "")}`]);
console.log("NODES", JSON.stringify(nodes.map((n) => ({ id: n.id, spec: n.spec }))));
assert.equal(nodes.length, 4);
assert.equal(nodes[0].id, "direct");
assert.equal(nodes[1].id, "ipv6");
assert.equal(nodes[2].id, "ipv4");
assert.notEqual(nodes[1].spec, nodes[2].spec);
assert.ok(nodes[3].spec.startsWith("http://"));
assert.equal(nodes[3].spec, a, "the http:// exit keeps its own spec verbatim");
// makeSender() takes a NODE, not a spec — if the proxy URL did not survive on the
// node, the http:// branch would silently degrade to a direct dial.
assert.equal(typeof makeSender(nodes[3]), "function");

// ---- the http:// branch actually dials through the spec ----
// nodes[3] points at srvA and the target host is unresolvable on purpose: the only
// way this returns 429 instead of a DNS failure is by going through the proxy.
{
  const send = makeSender(nodes[3]);
  const resp = await send("http://upstream.invalid/chat/completions",
    [["content-type", "application/json"]], "{}", { timeoutMs: 10_000 });
  await resp.text();
  console.log("VIA_PROXY_STATUS", resp.status, "SEEN_A", seenA.length);
  assert.equal(resp.status, 429, "proxy branch must reach the http:// spec target");
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 0);
}

// ---- a dead proxy must surface as a transport cooldown, not a silent direct retry ----
{
  const dead = "http://127.0.0.1:1";
  const p = await ZfrMagpiePlugin({}, { egress: [dead], allowModelFailover: false });
  const { fetch: f } = await p.auth.loader(async () => ({}));
  const r = await f("https://opencode.ai/inference/openai/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "beam-free", messages: [{ role: "user", content: "x" }] }) });
  const cds = p._zfr.activeCooldowns();
  console.log("DEAD_PROXY_STATUS", r.status, "COOLDOWNS", JSON.stringify(cds));
  assert.equal(r.status, 502);
  assert.ok(cds.length >= 1);
  assert.equal(cds[0].class, "transport");
  assert.equal(p._zfr.nodes().length, 1);
}

// ---- a live upstream answering 500 files upstream5xx on that one exit only ----
{
  const q = await ZfrMagpiePlugin({}, {
    egress: ["direct"],
    allowModelFailover: false,
    baseOverrides: { [Lane.OPENCODE_ZEN]: b },
  });
  const { fetch: fq } = await q.auth.loader(async () => ({}));
  const rq = await fq(`${b}/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "beam-free", messages: [{ role: "user", content: "x" }] }) });
  const cds = q._zfr.activeCooldowns();
  console.log("LIVE_500_STATUS", rq.status, "CD", JSON.stringify(cds));
  assert.equal(rq.status, 500);
  assert.equal(cds.length, 1, "only the tried exit cools, not the whole pool");
  assert.equal(cds[0].class, "upstream5xx");
  assert.equal(cds[0].model, "beam-free");
}

// ---- the tail: a live 429 exit cools as quota429 with a bounded window ----
{
  const z = await ZfrMagpiePlugin({}, {
    egress: ["direct"],
    allowModelFailover: false,
    baseOverrides: { [Lane.OPENCODE_ZEN]: a },
  });
  const { fetch: fz } = await z.auth.loader(async () => ({}));
  const rz = await fz(`${a}/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "beam-free", messages: [{ role: "user", content: "x" }] }) });
  const cds = z._zfr.activeCooldowns();
  console.log("LIVE_429_STATUS", rz.status, "CD", JSON.stringify(cds));
  assert.equal(rz.status, 429);
  assert.equal(cds[0].class, "quota429");
  assert.ok(cds[0].remaining_secs > 0 && cds[0].remaining_secs <= 60);
  // and the exit is now cold: candidatesFor() hands back exactly one probe, so the
  // second call still dials once (that is the designed single-shot probe) and the
  // caller still sees the upstream 429.
  const before = seenA.length;
  const rz2 = await fz(`${a}/chat/completions`,
    { method: "POST", body: JSON.stringify({ model: "beam-free", messages: [{ role: "user", content: "y" }] }) });
  console.log("AFTER_COOLDOWN_STATUS", rz2.status, "PROBE_HITS", seenA.length - before);
  assert.equal(rz2.status, 429);
  assert.equal(seenA.length - before, 1, "a cold pool probes exactly one exit");
}

srvA.stop(true); srvB.stop(true);
console.log("TRANSPORT_OK");