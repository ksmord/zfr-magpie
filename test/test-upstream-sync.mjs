// zfr-magpie/test-upstream-sync.mjs — 上游跟随机制的离线自测。
// Run from the repo root: node test/test-upstream-sync.mjs (or `npm test`).
//
// 全程不碰网络：喂内联 Rust 源码给 extract()，拼 base/next/ours 三份 MANIFEST
// 给 diff()，用真实 upstream-ledger.json 校验 guard / emit。这条测试的意义是把
// 「上游更新不会吃掉我们的自有功能」钉成可执行断言，而不是靠 review 时的自觉。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

let pass = 0, fail = 0;
/** 与 test-unit.mjs 同一套串行 runner：每个用例等上一个跑完才计数，
 *  否则异步用例会在排队瞬间就打印 PASS，聚合结果毫无意义。 */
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
const done = () => chain;

import { extract } from "../scripts/lib/extract.mjs";
import { diff, Decision, findLedgerEntry, renderReport } from "../scripts/lib/differ.mjs";
import {
  renderCatalogRows, parseGeneratedRowIds, parseFingerprintBlock, emitKind, canonicalLane,
} from "../scripts/lib/emit.mjs";
import { makeGuard, validateLedger, GuardViolation, underDir } from "../scripts/lib/guard.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const readJson = (rel) => JSON.parse(read(rel));
const sha256 = (s) => "sha256:" + createHash("sha256").update(s).digest("hex");

const LEDGER = readJson("upstream-ledger.json");

// ---- 内联上游样本：形状与 catalog.rs 一致 ---------------------------------
const RS_CATALOG_V1 = `
pub fn builtin_catalog() -> Vec<(&'static str, Lane, usize, usize, bool, bool)> {
    vec![
        ("beam-free", Lane::OPENCODE_ZEN, 1048576, 131072, false, true),
        ("big-pickle", Lane::OPENCODE_ZEN, 200000, 32000, false, true),
        ("kilo-auto/free", Lane::KILO_FREE, 256000, 65536, true, true),
    ]
}
`;

/** v2 同时覆盖上游两种真实更新形态：Zen 新增一行、Kilo 改窗口值。 */
const RS_CATALOG_V2 = `
pub fn builtin_catalog() -> Vec<(&'static str, Lane, usize, usize, bool, bool)> {
    vec![
        ("beam-free", Lane::OPENCODE_ZEN, 1048576, 131072, false, true),
        ("big-pickle", Lane::OPENCODE_ZEN, 200000, 32000, false, true),
        ("fresh-zen-free", Lane::OPENCODE_ZEN, 300000, 64000, true, true),
        ("kilo-auto/free", Lane::KILO_FREE, 512000, 65536, true, true),
    ]
}
`;

const manifestOf = (rs, sha) => {
  const m = extract({ "src/catalog.rs": rs });
  m.sha = sha;
  return m;
};

const BASE = manifestOf(RS_CATALOG_V1, "a".repeat(40));
const NEXT = manifestOf(RS_CATALOG_V2, "b".repeat(40));

/** 从 manifest 反推"我们当前代码"的等价形状，规范化与 upstream-sync.mjs 的
 *  oursManifest() 保持一致（lane 大写、字段序固定），否则 hash 恒不等，
 *  每一项都会被误判成 CONFLICT。mutate 用来模拟"我方偏离"。 */
const oursOf = (manifest, mutate = null) => {
  const units = {};
  for (const [key, u] of Object.entries(manifest.units)) {
    if (u?.kind !== "catalog-rows") continue;
    const rows = u.rows.map((r) => ({
      id: r.id, lane: String(r.lane).toUpperCase(),
      context_window: r.context_window, max_output: r.max_output,
      vision: r.vision, reasoning: r.reasoning,
    }));
    if (mutate) mutate(key, rows);
    const canon = rows.map((r) => [r.id, r.lane, r.context_window, r.max_output, r.vision, r.reasoning]);
    units[key] = { kind: "catalog-rows", lane: u.lane, rows, hash: sha256(JSON.stringify(canon)) };
  }
  return { units };
};

// ===========================================================================
// 1. extract：把 Rust 抽成语义单元
// ===========================================================================
await t("extract: catalog 行按 lane 分组，字段全部就位", () => {
  const zen = BASE.units["catalog.builtin_rows.OPENCODE_ZEN"];
  const kilo = BASE.units["catalog.builtin_rows.KILO_FREE"];
  assert.ok(zen && kilo, "两个 lane 单元都要抽出来");
  assert.equal(zen.rows.length, 2);
  assert.equal(kilo.rows.length, 1);
  assert.deepEqual(
    { id: kilo.rows[0].id, lane: kilo.rows[0].lane, cw: kilo.rows[0].context_window,
      mo: kilo.rows[0].max_output, vision: kilo.rows[0].vision, reasoning: kilo.rows[0].reasoning },
    { id: "kilo-auto/free", lane: "KILO_FREE", cw: 256000, mo: 65536, vision: true, reasoning: true },
    "下游一切窗口值都从这里来，错一个字段就是零 token 预算",
  );
  assert.equal(BASE.unparsed.length, 0, "正常形状不该有 unparsed");
});

await t("extract: 上游新增行能被看见", () => {
  const zen = NEXT.units["catalog.builtin_rows.OPENCODE_ZEN"];
  assert.equal(zen.rows.length, 3);
  assert.ok(zen.rows.some((r) => r.id === "fresh-zen-free"));
});

await t("extract: 元组形状变了进 unparsed，绝不静默丢弃", () => {
  const broken = extract({
    "src/catalog.rs": `pub fn builtin_catalog() { let x = ("only-id", Lane::OPENCODE_ZEN); }`,
  });
  assert.equal(broken.unparsed.length, 1);
  assert.match(broken.unparsed[0].what, /builtin_catalog rows/);
});

await t("extract: 纯注释变动不推动 manifestHash", () => {
  const withComment = extract({
    "src/catalog.rs": RS_CATALOG_V1.replace("pub fn", "// 上游顺手加的一行注释\npub fn"),
  });
  assert.equal(withComment.manifestHash, BASE.manifestHash,
    "注释若参与 hash，每轮同步都会被当成上游更新，基线永远不动");
});

// ===========================================================================
// 2. diff：三方裁决 —— "不覆盖自有功能"就写在这一层
// ===========================================================================
const ledgerWith = (patch) => ({ ...LEDGER, entries: { ...LEDGER.entries, ...patch } });

await t("diff: 上游变、我方没偏离、ledger 判 adopt -> ADOPT", () => {
  const r = diff(BASE, NEXT, oursOf(BASE), LEDGER);
  const kilo = r.decisions.find((d) => d.unit === "catalog.builtin_rows.KILO_FREE");
  assert.equal(kilo.decision, Decision.ADOPT);
  assert.equal(r.ok, true, "无冲突时应可自动合并");
});

await t("diff: keep-ours 的项物理上不产生写入", () => {
  const ledger = ledgerWith({
    "catalog.builtin_rows.KILO_FREE": {
      owner: "keep-ours", target: "src/netutil.mjs",
      reason: "测试用：把这条 lane 判成我们的",
    },
  });
  const r = diff(BASE, NEXT, oursOf(BASE), ledger);
  const kilo = r.decisions.find((d) => d.unit === "catalog.builtin_rows.KILO_FREE");
  assert.equal(kilo.decision, Decision.KEEP);
  assert.ok(!r.applicable.some((d) => d.unit === "catalog.builtin_rows.KILO_FREE"),
    "KEEP 项绝不能出现在 applicable 里，否则同步器会去写它");
});

await t("diff: 上游变 + 我方也偏离 + adopt -> CONFLICT，交人工", () => {
  const ours = oursOf(BASE, (key, rows) => {
    if (key.endsWith("KILO_FREE")) rows[0].context_window = 999999; // 我方手改过
  });
  const r = diff(BASE, NEXT, ours, LEDGER);
  const kilo = r.decisions.find((d) => d.unit === "catalog.builtin_rows.KILO_FREE");
  assert.equal(kilo.decision, Decision.CONFLICT);
  assert.equal(r.ok, false);
  assert.ok(r.blockers.length >= 1);
});

await t("diff: ledger 没裁决的新语义键 -> PENDING，不猜", () => {
  // 上游把 Kilo lane 换成一条 ledger 里根本没有的 Groq lane，同时移除兜底键，
  // 逼出"完全无裁决"的路径。
  const next = manifestOf(RS_CATALOG_V2.replace("Lane::KILO_FREE", "Lane::GROQ_FREE"), "c".repeat(40));
  const l2 = { ...LEDGER, entries: { ...LEDGER.entries } };
  delete l2.entries["catalog.builtin_rows"];
  const r = diff(BASE, next, oursOf(BASE), l2);
  const groq = r.decisions.find((d) => d.unit === "catalog.builtin_rows.GROQ_FREE");
  assert.equal(groq?.decision, Decision.PENDING,
    "没有兜底裁决时必须挂起，不能自己认定 owner");
  assert.equal(r.ok, false);
});

await t("diff: 本地 lane 被整体剔出上游语义面", () => {
  // 构造一个"上游也有 ONESEARCH"的病态输入：ledger 判 local-only，
  // 该键必须压根不出现在裁决里，否则兜底键会把它判成 ADOPT 并写进生成层。
  const next = manifestOf(RS_CATALOG_V2.replace(
    '("fresh-zen-free", Lane::OPENCODE_ZEN, 300000, 64000, true, true),',
    '("gpt-5-mini", Lane::ONESEARCH, 400000, 128000, true, true),',
  ), "d".repeat(40));
  const r = diff(BASE, next, oursOf(BASE), LEDGER);
  assert.ok(!r.decisions.some((d) => d.unit === "catalog.builtin_rows.ONESEARCH"),
    "本地 lane 一旦进入裁决，就有被写进 src/upstream/ 的风险");
  assert.ok(!r.applicable.some((d) => String(d.unit).includes("ONESEARCH")));
});

await t("diff: append-only 模式标记出来，preserve 锁死", () => {
  const ledger = ledgerWith({
    "catalog.builtin_rows.KILO_FREE": {
      owner: "keep-ours-plus-upstream",
      target: "src/upstream/catalog-rows.mjs",
      emit: "catalog-rows",
      preserve: ["gpt-5-mini"],
      reason: "测试用",
    },
  });
  const r = diff(BASE, NEXT, oursOf(BASE), ledger);
  const kilo = r.decisions.find((d) => d.unit === "catalog.builtin_rows.KILO_FREE");
  assert.equal(kilo.decision, Decision.ADOPT);
  assert.equal(kilo.mode, "append-only");
  assert.deepEqual(kilo.preserve, ["gpt-5-mini"]);
});

await t("diff: ledger 结构不合法时直接拒绝比对", () => {
  const bad = { ledgerVersion: 1, entries: { x: { owner: "乱写的" } } };
  const r = diff(BASE, NEXT, oursOf(BASE), bad);
  assert.equal(r.ok, false);
  assert.ok(r.ledgerErrors.length > 0);
  assert.equal(r.decisions.length, 0, "结构不合法时一条裁决都不该产出");
});

await t("diff: renderReport 把每类裁决都写进报告", () => {
  // advisory 为空时 renderReport 不渲染「保留自有」那一节（section 有 && 守卫），
  // 所以要造一份真的产生 KEEP 的 ledger，否则断言必然落空。
  const ledger = {
    ...LEDGER,
    entries: {
      ...LEDGER.entries,
      "catalog.builtin_rows.KILO_FREE": {
        owner: "keep-ours", target: "src/netutil.mjs", reason: "测试用：判给我们",
      },
    },
  };
  const r = diff(BASE, NEXT, oursOf(BASE), ledger);
  assert.ok(r.advisory.length > 0, "要先真的产生 KEEP 项");
  const md = renderReport(r, { repo: "wayne091106-hash/zfr-core", branch: "main",
    baseSha: BASE.sha, nextSha: NEXT.sha, manifestHash: NEXT.manifestHash });
  assert.match(md, /上游同步报告/);
  assert.match(md, /自动采纳/);
  assert.match(md, /保留自有/);
  assert.match(md, new RegExp(NEXT.sha));
});

// ===========================================================================
// 3. guard：写入面的白名单 / 黑名单
// ===========================================================================
await t("guard: src/local/ 与 src/patches/ 是硬拒绝路径", () => {
  const g = makeGuard(LEDGER, ROOT);
  assert.throws(() => g.assertWritable("src/local/catalog-local.mjs"), GuardViolation,
    "本地层被写 = 我们的 OneSearch 行被上游覆盖，这是最不能发生的事");
  assert.throws(() => g.assertWritable("src/patches/foo.mjs"), GuardViolation);
  assert.throws(() => g.assertWritable("src/plugin_magpie.mjs"), GuardViolation,
    "白名单外的路径一律拒绝");
});

await t("guard: 生成层与状态文件可写", () => {
  const g = makeGuard(LEDGER, ROOT);
  assert.doesNotThrow(() => g.assertWritable("src/upstream/catalog-rows.mjs"));
  assert.doesNotThrow(() => g.assertWritable(".upstream.json"));
  assert.doesNotThrow(() => g.assertWritable("upstream/MANIFEST.base.json"));
});

await t("guard: 路径穿越被挡住", () => {
  const g = makeGuard(LEDGER, ROOT);
  assert.throws(() => g.assertWritable("../outside.mjs"), GuardViolation);
  assert.throws(() => g.assertWritable("/etc/passwd"), GuardViolation);
});

await t("guard: underDir 目录边界敏感（src/localX 不能冒充 src/local）", () => {
  assert.equal(underDir("src/local/catalog-local.mjs", "src/local"), true);
  assert.equal(underDir("src/localx/catalog.mjs", "src/local"), false,
    "前缀匹配写成 startsWith 就会漏判，这个用例就是钉子");
});

await t("guard: 现有 ledger 通过结构校验", () => {
  assert.deepEqual(validateLedger(LEDGER), []);
  assert.equal(LEDGER.ledgerVersion, 1);
});

// ===========================================================================
// 4. emit：渲染生成层 + 指纹
// ===========================================================================
await t("emit: 渲染出的模块可被解析，行数与顺序正确", () => {
  const src = renderCatalogRows(NEXT, NEXT.sha);
  const ids = parseGeneratedRowIds(src);
  assert.deepEqual(ids, ["beam-free", "big-pickle", "fresh-zen-free", "kilo-auto/free"],
    "行序必须与上游声明序一致，否则 BUILTIN_BY_ID 首行优先规则会错位");
  const fp = parseFingerprintBlock(src);
  assert.equal(fp.rowCount, 4, "指纹必须写字面量数值，不能是表达式");
  assert.equal(fp.baselineSha, NEXT.sha);
  assert.deepEqual(fp.rowIds, ids);
});

await t("emit: 只允许 catalog-rows 落盘，其余一律 advisory", () => {
  assert.equal(emitKind({ emit: "catalog-rows" }), "write");
  assert.equal(emitKind({ emit: "advisory" }), "advisory");
  assert.equal(emitKind({ emit: "const" }), "advisory",
    "constants 是手工维护的移植实现，机器改写只会毁掉它");
  assert.equal(emitKind(undefined), "advisory");
});

await t("emit: 生成层的 lane 常量可被 catalog.mjs 正确解析", () => {
  // 渲染结果把 lane 收在常量上（ZEN/KILO），导入后 BUILTIN_BY_ID 才建得对。
  // catalog-rows.mjs 的注释里说明了这条约束：用字符串字面量会让
  // constants.mjs 与生成层互相依赖，形成循环 import。
  const src = renderCatalogRows(NEXT, NEXT.sha);
  assert.match(src, /const ZEN = "opencode_zen";/);
  assert.match(src, /const KILO = "kilo_free";/);
  assert.match(src, /export const UPSTREAM_ROWS = \[/);
});

await t("emit: 上游把 Lane::OPENCODE_ZEN 改写成 Lane::Zen 也不会错位", async () => {
  const renamed = manifestOf(
    RS_CATALOG_V1.replace(/Lane::OPENCODE_ZEN/g, "Lane::Zen"), "e".repeat(40),
  );
  assert.ok(renamed.units["catalog.builtin_rows.OPENCODE_ZEN"],
    "lane 变体名换了写法，归一到同一个单元键，否则整条 lane 会被当成新 lane");
  assert.ok(!renamed.units["catalog.builtin_rows.ZEN"]);
  const src = renderCatalogRows(renamed, renamed.sha);
  assert.match(src, /const ZEN = "opencode_zen";/, "渲染时也要落到同一个常量上");
});

// ---- 回归：审计中查出的三个真 bug ------------------------------------------
await t("regress: stripComments 不砍字符串里的 //（URL 不会被截断）", () => {
  const env = extract({
    "src/fingerprint.rs": `
      pub const ZEN_BASE: &str = "https://opencode.ai/inference/openai/v1";
      const UA: &str = "opencode/latest/2.1.3/cli"; // 真注释
    `,
  });
  const consts = env.units["constants.fingerprint"]?.consts ?? {};
  assert.equal(consts.ZEN_BASE, '"https://opencode.ai/inference/openai/v1"',
    "URL 里的 // 被当注释砍掉，抽出来的值就是 \"https:，报告全错");
  assert.equal(consts.UA, '"opencode/latest/2.1.3/cli"');
});

await t("regress: 多状态码臂不丢中间码（400|401|403 三个都要在）", () => {
  const env = extract({
    "src/egress.rs": `
      pub enum FailureClass { Quota429, FreeTier403, RegionBlock }
      fn classify(status: u16) -> FailureClass {
        match status {
          400 | 401 | 403 => FailureClass::FreeTier403,
          429 => FailureClass::Quota429,
          451 => FailureClass::RegionBlock,
        }
      }
    `,
  });
  const arms = env.units["egress.failure_classify"]?.arms ?? [];
  const free = arms.find((a) => a.to === "FreeTier403");
  assert.deepEqual(free?.codes, [400, 401, 403],
    "重复捕获组只留最后一次，400/401 会丢，等于把 400 一起错归成额度封禁");
  const quota = arms.find((a) => a.to === "Quota429");
  assert.deepEqual(quota?.codes, [429]);
});

await t("regress: guard 堵住 a/../../etc 穿越，同时不误杀 .hidden", () => {
  const g = makeGuard(LEDGER, ROOT);
  assert.throws(() => g.assertWritable("src/../../etc/passwd"), GuardViolation,
    "不以 .. 开头也能穿出仓库，旧判断 startsWith('..') 漏放");
  assert.throws(() => g.assertWritable("src/upstream/../../../x"), GuardViolation);
  // 合法名字不该被误杀：这里会因"不在白名单"被拒，
  // 但错误原因必须是白名单，而不是"越界路径"。
  try {
    g.assertWritable(".hidden.mjs");
    assert.fail("应该被白名单拒绝");
  } catch (e) {
    assert.ok(!/越界/.test(e.why ?? ""), `.hidden.mjs 被误判成路径穿越：${e.why}`);
  }
});

await t("regress: 渲染时 ledger 判给我们的 lane 不会被上游顶掉", () => {
  // 造一份 keep-ours 的 ledger，把 Kilo lane 判给我们。
  const ledger = {
    ...LEDGER,
    entries: {
      ...LEDGER.entries,
      "catalog.builtin_rows.KILO_FREE": {
        owner: "keep-ours", target: "src/netutil.mjs", reason: "测试用",
      },
    },
  };
  const frozen = { kilo_free: [{ id: "kilo-auto/free", context_window: 1, max_output: 1, vision: true, reasoning: true }] };
  const src = renderCatalogRows(NEXT, NEXT.sha, { ledger, frozen });
  const ids = parseGeneratedRowIds(src);
  assert.ok(!ids.includes("kilo-auto/free") || src.includes("KILO_ROWS"),
    "上游的 Kilo 行不该被渲染进来");
  // 上游 v2 里 kilo 的窗口已改成 512000，冻结后必须还是我们那行。
  const kiloBlock = src.slice(src.indexOf("KILO_ROWS"));
  assert.match(kiloBlock, /\["kilo-auto\/free", KILO, 1, 1, true, true\]/,
    "冻结 lane 的行必须原样带回，不能被上游 512000 覆盖");
});

await t("regress: preserve[] 真正生效（同名 id 用我们那行）", () => {
  const ledger = {
    ...LEDGER,
    entries: {
      ...LEDGER.entries,
      "catalog.builtin_rows.KILO_FREE": {
        owner: "keep-ours-plus-upstream",
        target: "src/upstream/catalog-rows.mjs",
        emit: "catalog-rows",
        preserve: ["kilo-auto/free"],
        reason: "测试用",
      },
    },
  };
  const frozen = { kilo_free: [{ id: "kilo-auto/free", context_window: 42, max_output: 7, vision: true, reasoning: true }] };
  const src = renderCatalogRows(NEXT, NEXT.sha, { ledger, frozen });
  const kiloBlock = src.slice(src.indexOf("KILO_ROWS"), src.indexOf("];", src.indexOf("KILO_ROWS")));
  assert.match(kiloBlock, /\[\"kilo-auto\/free\", KILO, 42, 7, true, true\]/,
    "preserve[] 写了却没执行，等于 ledger 里那句 appendOnly 是空话");
});

await t("regress: parseGeneratedRowIds 认得出小写自定义 lane", () => {
  const src = renderCatalogRows(NEXT, NEXT.sha);
  const ids = parseGeneratedRowIds(src);
  assert.equal(ids.length, 4, "四种行都要数到，漏一行行数对不上就误报");
});

await t("regress: 上游删行不再静默丢弃，会挡住自动合并", () => {
  // 上游把 Kilo lane 整个删掉：旧逻辑判 DEPRECATED，
  // 但它既不在 blockers 也不在 applicable —— 不阻断、不告警，行就没了。
  const shrunk = manifestOf(
    RS_CATALOG_V1.replace('        ("kilo-auto/free", Lane::KILO_FREE, 256000, 65536, true, true),\n', ''),
    "f".repeat(40),
  );
  const r = diff(BASE, shrunk, oursOf(BASE), LEDGER);
  const kilo = r.decisions.find((d) => d.unit === "catalog.builtin_rows.KILO_FREE");
  assert.equal(kilo.decision, Decision.DEPRECATED);
  assert.equal(r.ok, false, "上游下掉一个模型必须交人工确认，不能自动合");
  assert.ok(r.blockers.some((d) => d.unit === "catalog.builtin_rows.KILO_FREE"),
    "DEPRECATED 要进 blockers，否则 PR 会被当成全绿自动合并");
  const md = renderReport(r, { repo: "x/y", branch: "main", nextSha: shrunk.sha });
  assert.match(md, /上游已删除/, "报告里要有一节专门讲删除项");
});

// ===========================================================================
// 5. 真实仓库一致性：现在的代码必须与 ledger 自洽
// ===========================================================================
await t("repo: 现有生成层指纹与实际行一致（没人手改过）", () => {
  const src = read("src/upstream/catalog-rows.mjs");
  const fp = parseFingerprintBlock(src);
  const ids = parseGeneratedRowIds(src);
  assert.ok(fp, "生成层必须带 GENERATED_FINGERPRINT");
  assert.equal(fp.rowCount, ids.length, "行数被手改过");
  assert.deepEqual(fp.rowIds, ids, "行 id 序列被手改或重排过");
});

await t("repo: 本地层保留了 ledger 声明的 OneSearch 锚点行", () => {
  const local = read("src/local/catalog-local.mjs");
  const declared = LEDGER.entries["catalog.builtin_rows.ONESEARCH"]?.appendOnly ?? [];
  assert.deepEqual(declared, ["gpt-5-mini", "gemini-2.5-pro"]);
  for (const id of declared) {
    assert.ok(local.includes(`"${id}"`), `本地行 ${id} 不见了 —— 被覆盖了？`);
  }
});

await t("repo: 本地行没有串进生成层", () => {
  const gen = read("src/upstream/catalog-rows.mjs");
  for (const id of ["gpt-5-mini", "gemini-2.5-pro"]) {
    assert.ok(!gen.includes(`"${id}"`), `${id} 出现在生成层 = 串层写入`);
  }
});

await t("repo: catalog.mjs 的合成顺序是「上游在前、本地钉尾」", () => {
  const cat = read("src/catalog.mjs");
  const upstreamAt = cat.indexOf("...UPSTREAM_ROWS");
  const localAt = cat.indexOf("...ONESEARCH_ROWS");
  assert.ok(upstreamAt > 0 && localAt > upstreamAt,
    "本地行必须排在上游行之后：BUILTIN_BY_ID 首行优先，上游一旦出现同 id，" +
    "我们的 OneSearch 行就会被抢走，且生成层重写时会连它的位置一起冲掉");
});

await t("repo: findLedgerEntry 命中兜底键而不是漏判", () => {
  const hit = findLedgerEntry(LEDGER, "catalog.builtin_rows.GROQ_FREE");
  assert.equal(hit.key, "catalog.builtin_rows",
    "上游新增 lane 必须落到兜底裁决上，否则每加一个 lane 都要改 ledger");
  assert.equal(hit.entry.owner, "adopt-upstream");
});

await t("repo: 未覆盖的语义键命中为 null（走 PENDING）", () => {
  const hit = findLedgerEntry(LEDGER, "completely.unknown.unit");
  assert.equal(hit.entry, null);
});

// ---- 回归：真上游（zfr-core@main）形状差异 ---------------------------------
// 这一批全部来自 `node scripts/upstream-sync.mjs --dry-run` 拉真源码后暴露的问题。
// 共同点：抽取器"看起来通过了"，实际一条都没抽到 —— 静默失效。

const REAL_CATALOG = `
pub struct ModelEntry {
    pub id: String,
    pub lane: Lane,
    pub context_window: u64,
}

pub fn builtin_catalog() -> Vec<ModelEntry> {
    vec![
        ModelEntry {
            id: "beam-free".into(),
            lane: Lane::OpenCodeZen,
            context_window: 1_048_576,
            max_output: 131_072,
            vision: false,
            reasoning: true,
        },
        ModelEntry {
            id: "kilo-auto/free".into(),
            lane: Lane::KiloFree,
            context_window: 256_000,
            max_output: 65_536,
            vision: true,
            reasoning: true,
        },
        ModelEntry {
            id: "poolside/laguna-s-2.1:free".into(),
            lane: Lane::Cline,
            context_window: 128_000,
            max_output: 32_768,
            vision: false,
            reasoning: false,
        },
    ]
}
`;

await t("regress: 结构体形状的 catalog 行能抽出来（真上游不是元组）", () => {
  const env = extract({ "src/catalog.rs": REAL_CATALOG });
  const zen = env.units["catalog.builtin_rows.OPENCODE_ZEN"];
  assert.ok(zen, "ModelEntry{..} 抽不出来 = 整条 catalog 语义键蒸发");
  assert.equal(zen.rows.length, 1);
  assert.deepEqual(
    [zen.rows[0].id, zen.rows[0].context_window, zen.rows[0].max_output, zen.rows[0].vision, zen.rows[0].reasoning],
    ["beam-free", 1048576, 131072, false, true],
    "带下划线的数字要剥掉再转，否则 1_048_576 会变成 NaN",
  );
  assert.ok(!env.unparsed.length, `不该有 unparsed：${JSON.stringify(env.unparsed)}`);
});

await t("regress: struct 字段声明不会被当成一行数据", () => {
  const env = extract({ "src/catalog.rs": REAL_CATALOG });
  const total = Object.values(env.units)
    .filter((u) => u.kind === "catalog-rows")
    .reduce((a, u) => a + u.rows.length, 0);
  assert.equal(total, 3, "vec![] 里 3 条，struct ModelEntry 的字段声明不能被算成第 4 条");
});

await t("regress: 字段缺失的行进 unparsed，不静默丢", () => {
  const env = extract({
    "src/catalog.rs": `
      pub fn builtin_catalog() -> Vec<ModelEntry> {
        vec![
          ModelEntry { id: "ok".into(), lane: Lane::Cline, context_window: 1, max_output: 2, vision: true, reasoning: false },
          ModelEntry { id: "no-max".into(), lane: Lane::Cline, context_window: 1, vision: true, reasoning: false },
        ]
      }
    `,
  });
  assert.equal(env.units["catalog.builtin_rows.CLINE"].rows.length, 1);
  assert.ok(env.unparsed.some((u) => u.what.includes("no-max")),
    "缺字段的行必须报出来，否则等于把模型悄悄从分发里摘掉");
});

await t("regress: LANE_MAP 覆盖真上游的 CamelCase 变体", () => {
  for (const [variant, want] of [
    ["OpenCodeZen", "OPENCODE_ZEN"],
    ["KiloFree", "KILO_FREE"],
    ["Cline", "CLINE"],
    ["GroqFree", "GROQ_FREE"],
    ["NvidiaFree", "NVIDIA_FREE"],
    ["OpenRouterFree", "OPENROUTER_FREE"],
  ]) {
    assert.equal(canonicalLane(variant), want,
      `${variant} 归一失败会让单元键漂移成 ${variant.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}，与 ledger 对不上`);
  }
});

await t("regress: resolve_model 的 strip_prefix 链 + 或模式都能抽到", () => {
  const env = extract({
    "src/catalog.rs": `
      pub fn resolve_model(raw: &str) -> (Lane, String) {
          let base = raw.trim();
          if let Some(rest) = base.strip_prefix("opencode/") {
              return (Lane::OpenCodeZen, rest.to_string());
          }
          if let Some(rest) = base.strip_prefix("nvidia/") {
              if rest.ends_with(":free") {
                  return (Lane::KiloFree, format!("nvidia/{rest}"));
              }
              return (Lane::NvidiaFree, rest.to_string());
          }
          match base {
              "auto" | "main" | "fast" => (Lane::OpenCodeZen, "beam-free".to_string()),
              "vision" | "vl" => (Lane::KiloFree, "nvidia/nemotron-3.5-super-vl:free".to_string()),
              other => (Lane::KiloFree, other.to_string()),
          }
      }
    `,
  });
  const u = env.units["catalog.resolve_model.arms"];
  assert.ok(u, "只认 match 臂会让这个键直接蒸发，上游怎么改都报 SAME");
  assert.deepEqual(u.prefixes, ["opencode/", "nvidia/"]);
  const byPat = Object.fromEntries(u.arms.map((a) => [a.pat, a]));
  for (const p of ["auto", "main", "fast"]) {
    assert.equal(byPat[p]?.id, "beam-free", `或模式 "${p}" 要单独成臂`);
  }
  assert.equal(byPat.vl?.id, "nvidia/nemotron-3.5-super-vl:free",
    "目标里有多个字面量时取第一个，取最后会截成 \":free\"");
});

await t("regress: kilo_equivalent 的 Some(\"id\") 能抽成映射表", () => {
  const env = extract({
    "src/catalog.rs": `
      pub fn kilo_equivalent(opencode_id: &str) -> Option<&'static str> {
          match opencode_id {
              "beam-free" => Some("reflection/beam-free"),
              "deepseek-v4.1-flash-free" => Some("nvidia/deepseek-v4.1-flash:free"),
              _ => None,
          }
      }
    `,
  });
  const pairs = env.units["catalog.kilo_equiv"]?.pairs ?? {};
  assert.equal(Object.keys(pairs).length, 2,
    "只认 (\\(\\\"a\\\", \\\"b\\\"\\)) 元组会抽成空对象 —— 键在、内容恒空、hash 永不变");
  assert.equal(pairs["beam-free"], "reflection/beam-free");
  assert.ok(!("_" in pairs), "通配臂不该进映射表");
});

await t("regress: failover_chain 的 defaults 数组 + env 门都能抽到", () => {
  const env = extract({
    "src/catalog.rs": `
      pub fn failover_chain(primary: &str) -> Vec<(Lane, String)> {
          let mut chain = vec![];
          let defaults = [
              (Lane::KiloFree, "kilo-auto/free"),
              (Lane::OpenCodeZen, "beam-free"),
          ];
          if has_env_key("GROQ_API_KEY") {
              chain.push((Lane::GroqFree, "llama-4".to_string()));
          }
          chain
      }
    `,
  });
  const c = env.units["catalog.failover_chain"];
  assert.ok(c, "defaults 不是 match 臂，旧解析抽出来是空数组");
  assert.deepEqual(c.defs, [
    { lane: "KiloFree", id: "kilo-auto/free" },
    { lane: "OpenCodeZen", id: "beam-free" },
  ]);
  assert.equal(c.envGates[0].env, "GROQ_API_KEY");
  assert.deepEqual(c.envGates[0].ids, ["llama-4"]);
});

await t("regress: 四个函数都抽不到时报 unparsed，不静默", () => {
  const env = extract({
    "src/catalog.rs": `
      pub fn resolve_model(raw: &str) -> (Lane, String) {
          let x = totally_different_impl(raw);
          x
      }
    `,
  });
  assert.ok(env.unparsed.some((u) => u.what.includes("resolve_model")),
    "形状彻底变了必须报出来，否则上游改实现我们永远不知道");
});

await t("repo: constants.tool_descriptions 有裁决，不再挂「待裁决」", () => {
  const hit = findLedgerEntry(LEDGER, "constants.tool_descriptions");
  assert.equal(hit.key, "constants.tool_descriptions", "命中自己而不是借 constants 兜底");
  assert.equal(hit.entry.owner, "adopt-upstream");
  assert.equal(hit.entry.emit, "const");
});

await t("regress: guard 挡住 `子目录/../local` 这类同根绕过（折叠 .. 后落点须仍在白名单）", () => {
  const g = makeGuard(LEDGER, ROOT);
  // 这些都以可写前缀 "src/upstream" 开头，旧 norm 不折叠 .. 时会被放行，
  // 实际落点却在 src/local / src/patches —— 白名单形同虚设。
  for (const p of [
    "src/upstream/../local/catalog-local.mjs",
    "src/upstream/../patches/p.mjs",
    "src/upstream/a/../../local/x.mjs",
  ]) {
    assert.throws(() => g.assertWritable(p), GuardViolation, `${p} 必须被拒（会落到 local/patches）`);
  }
  // 合法生成层路径不受影响。
  assert.ok(g.assertWritable("src/upstream/catalog-rows.mjs").endsWith("src/upstream/catalog-rows.mjs"));
});

await t("regress: 字符串里的 `}` 不会把相邻两条 catalog 行吞成一条", () => {
  const mk = (id) => `
pub fn builtin_catalog() -> Vec<ModelEntry> {
  vec![
    ModelEntry { id: "${id}".into(), lane: Lane::Cline, context_window: 1, max_output: 2, vision: true, reasoning: false },
    ModelEntry { id: "second".into(), lane: Lane::Cline, context_window: 3, max_output: 4, vision: false, reasoning: true },
  ]
}
`;
  // 只在括号计数里跳过字符串才能防住：不跳的话 "a}b" 会让第一条提前闭合，
  // 第二条被并进残块而静默丢失，且 unparsed 为 0。
  for (const id of ["a}b", "a{b", "plain"]) {
    const env = extract({ "src/catalog.rs": mk(id) });
    const u = env.units["catalog.builtin_rows.CLINE"];
    assert.equal(u?.rows.length, 2, `id=${JSON.stringify(id)} 时两行都要在`);
    assert.deepEqual(u.rows.map((r) => r.id), [id, "second"]);
  }
});

await t("regress: 行级注释按 lane:id 命中，不贴到同名 id 的另一条 lane", () => {
  const manifest = {
    sha: "a".repeat(40),
    units: {
      "catalog.builtin_rows.KILO_FREE": {
        kind: "catalog-rows", lane: "kilo_free",
        rows: [{ id: "poolside/laguna-s-2.1:free", context_window: 1, max_output: 2, vision: true, reasoning: false }],
      },
      "catalog.builtin_rows.CLINE": {
        kind: "catalog-rows", lane: "cline",
        rows: [{ id: "poolside/laguna-s-2.1:free", context_window: 1, max_output: 2, vision: true, reasoning: false }],
      },
    },
  };
  const src = renderCatalogRows(manifest, manifest.sha);
  // 注释里说的是"与 Kilo 行同 id"，只能出现在 Cline 段，不能在 Kilo 段里自相矛盾。
  const kiloBlock = src.slice(src.indexOf("KILO_ROWS = ["), src.indexOf("CLINE_ROWS = ["));
  const clineBlock = src.slice(src.indexOf("CLINE_ROWS = ["));
  assert.ok(!kiloBlock.includes("与 Kilo 行同 id"), "注释不该贴在 Kilo 自己的行上");
  assert.ok(clineBlock.includes("与 Kilo 行同 id"), "注释应贴在 Cline 那一行");
});

// ---- 收尾 ----------------------------------------------------------------
await done();
console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);