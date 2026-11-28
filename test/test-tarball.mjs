// zfr-magpie/test/test-tarball.mjs — untar 的真实字节测试。
//
// 为什么必须造真 tar：untar 是手写解析器，最容易错的不是逻辑分支，
// 是 512 字节块布局、八进制字段、\0 填充。用手搓的假 Buffer 测不出来。
// 这里现场构造合法 tar，再 gzip，喂给 ungzipAndUntar —— 与线上同一条路径。
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

let pass = 0, fail = 0;
let chain = Promise.resolve();
const t = (name, fn) => {
  chain = chain.then(async () => {
    try { await fn(); pass++; console.log("PASS", name) }
    catch (e) { fail++; console.log("FAIL", name, "::", e?.message ?? e) }
  });
  return chain;
};
const done = () => chain;

import { untar, ungzipAndUntar } from "../scripts/lib/tarball.mjs";

/** 造一个 USTAR 头块。size 用八进制，右侧 \0 填充到 12 字节。 */
function tarHeader({ name, size, type = "0", prefix = "" }) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");          // mode
  h.write("0000000\0", 108, 8, "ascii");          // uid
  h.write("0000000\0", 116, 8, "ascii");          // gid
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");     // mtime
  h.write("        ", 148, 8, "ascii");           // chksum 占位
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  if (prefix) h.write(prefix, 345, 155, "utf8");
  // 校验和：先把 chksum 区当空格求和，再写成 "000NNNNN\0"
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

/** 把 {path: content, prefix?} 列表打成 tar 字节，附两段全零结束块。 */
function makeTar(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.content, "utf8");
    parts.push(tarHeader({ name: e.name, size: data.length, type: e.type ?? "0", prefix: e.prefix ?? "" }));
    parts.push(data);
    const pad = Math.ceil(data.length / 512) * 512 - data.length;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024)); // 两个 null block 表示归档结束
  return Buffer.concat(parts);
}

// ---- 1. 基本形状：GitHub tarball 的 <repo>-<sha>/ 前缀要被剥掉 ----
await t("untar: 剥掉唯一顶层目录，路径变相对", () => {
  const tar = makeTar([
    { name: "zfr-core-abc1234/src/catalog.rs", content: "pub fn builtin_catalog() {}" },
    { name: "zfr-core-abc1234/src/router.rs", content: "pub fn execute_chat() {}" },
  ]);
  const files = untar(tar);
  assert.deepEqual(Object.keys(files).sort(), ["src/catalog.rs", "src/router.rs"]);
  assert.equal(files["src/catalog.rs"], "pub fn builtin_catalog() {}");
});

await t("untar: 只留 .rs 与 Cargo.toml，其余丢弃", () => {
  const tar = makeTar([
    { name: "r-1/src/a.rs", content: "a" },
    { name: "r-1/Cargo.toml", content: "[package]" },
    { name: "r-1/README.md", content: "# hi" },
    { name: "r-1/.github/workflows/ci.yml", content: "on: push" },
  ]);
  const files = untar(tar);
  assert.deepEqual(Object.keys(files).sort(), ["Cargo.toml", "src/a.rs"]);
});

// ---- 2. 平铺输入不能被误剥 ----
await t("untar: 平铺在根目录的 .rs 不被砍掉第一段", () => {
  const tar = makeTar([{ name: "catalog.rs", content: "flat" }]);
  const files = untar(tar);
  assert.deepEqual(Object.keys(files), ["catalog.rs"],
    "单个文件也满足 tops.size===1，但它没有仓库前缀；盲剥会变成空路径");
});

await t("untar: 多顶层时一层也不剥", () => {
  const tar = makeTar([
    { name: "a/x.rs", content: "1" },
    { name: "b/y.rs", content: "2" },
  ]);
  const files = untar(tar);
  assert.deepEqual(Object.keys(files).sort(), ["a/x.rs", "b/y.rs"]);
});

// ---- 3. USTAR 长路径：prefix 字段必须参与拼接 ----
await t("untar: USTAR 长路径用 prefix 拼回完整路径", () => {
  const longName = "very_long_file_name_that_exceeds_nothing.rs";
  // 配一个第二文件，让"剥顶层"的行为确定：两个文件同在 repo-1/ 下，
  // 剥掉 repo-1 后应得到 src/deeply/.../long.rs。
  const tar = makeTar([
    { name: longName, prefix: "repo-1/src/deeply/nested/dir", content: "long" },
    { name: "repo-1/src/catalog.rs", content: "c" },
  ]);
  const files = untar(tar);
  const key = `src/deeply/nested/dir/${longName}`;
  assert.ok(files[key],
    `只用 name(0..100) 会丢掉 prefix，实际键：${Object.keys(files).join(', ')}`);
  assert.equal(files[key], "long");
});

// ---- 4. 多字节内容与 512 对齐 ----
await t("untar: 大小跨块的内容完整读出", () => {
  const big = "x".repeat(1500); // 跨 3 个 512 块
  const tar = makeTar([
    { name: "r-1/src/big.rs", content: big },
    { name: "r-1/src/small.rs", content: "tail" },
  ]);
  const files = untar(tar);
  assert.equal(files["src/big.rs"].length, 1500);
  assert.equal(files["src/small.rs"], "tail", "跨块后偏移算错就会读丢后续文件");
});

await t("untar: 非 ASCII 内容按 UTF-8 还原", () => {
  const tar = makeTar([
    { name: "r-1/src/zh.rs", content: "// 中文注释：多出口轮换" },
  ]);
  const files = untar(tar);
  assert.equal(files["src/zh.rs"], "// 中文注释：多出口轮换");
});

// ---- 5. 损坏输入不能死循环 / 越界 ----
await t("untar: 空 buffer 返回空对象，不死循环", () => {
  assert.deepEqual(untar(Buffer.alloc(0)), {});
});

await t("untar: 只有结束块的 buffer 返回空对象", () => {
  assert.deepEqual(untar(Buffer.alloc(1024)), {});
});

await t("untar: 被截断的内容不会越界读出垃圾", () => {
  const full = makeTar([{ name: "r-1/src/a.rs", content: "y".repeat(2000) }]);
  // 砍掉内容后半段，模拟下载中断
  const broken = full.subarray(0, 512 + 600);
  const files = untar(broken);
  // size 声明 2000，但 off+size 超出 buffer -> 直接 break，不产出该文件
  assert.deepEqual(Object.keys(files), [], "截断的归档必须丢文件而不是读出半截垃圾");
});

// ---- 6. gzip 端到端：与线上 fetchUpstreamFiles 同一条路径 ----
await t("ungzipAndUntar: 真实 gzip 字节可解", async () => {
  const tar = makeTar([
    { name: "zfr-core-deadbee/src/catalog.rs", content: "pub fn builtin_catalog() { }" },
    { name: "zfr-core-deadbee/src/egress.rs", content: "pub struct ExitPool;" },
  ]);
  const gz = gzipSync(tar);
  const files = await ungzipAndUntar(gz);
  assert.deepEqual(Object.keys(files).sort(), ["src/catalog.rs", "src/egress.rs"]);
  assert.equal(files["src/egress.rs"], "pub struct ExitPool;");
});

await t("ungzipAndUntar: 解出的内容能喂给 extract 抽语义", async () => {
  const rs = `
pub fn builtin_catalog() -> Vec<(&'static str, Lane, usize, usize, bool, bool)> {
    vec![
        ("beam-free", Lane::OPENCODE_ZEN, 1048576, 131072, false, true),
    ]
}
`;
  const tar = makeTar([{ name: "zfr-core-x/src/catalog.rs", content: rs }]);
  const files = await ungzipAndUntar(gzipSync(tar));
  const { extract } = await import("../scripts/lib/extract.mjs");
  const m = extract(files);
  const zen = m.units["catalog.builtin_rows.OPENCODE_ZEN"];
  assert.ok(zen, "tarball -> untar -> extract 这条链路要能通");
  assert.equal(zen.rows[0].id, "beam-free");
  assert.equal(zen.rows[0].context_window, 1048576);
});

await t("untar: 首块是 pax_global_header 时不影响顶层剥离", () => {
  // 真实 GitHub tarball 第一个块是 PAX 全局头（type 'g'，size>0），
  // 它不是普通文件，不该进 raw；但它的 size 必须被正确跳过，
  // 否则后面所有块的偏移全错，最后解出 0 个文件。
  const paxBody = Buffer.from("26 comment=0123456789012345678901\n", "utf8");
  const rest = makeTar([
    { name: "zfr-core-x/src/catalog.rs", content: "fn a() {}" },
    { name: "zfr-core-x/Cargo.toml", content: "[package]" },
  ]);
  const buf = Buffer.concat([
    tarHeader({ name: "pax_global_header", size: paxBody.length, type: "g" }),
    paxBody,
    Buffer.alloc(512 - (paxBody.length % 512 || 512)),
    rest,
  ]);
  const files = untar(buf);
  assert.ok(files["src/catalog.rs"], "PAX 头之后的文件照样要解出来并剥掉顶层");
  assert.ok(files["Cargo.toml"]);
  assert.ok(!Object.keys(files).some((k) => k.includes("pax_global_header")),
    "PAX 头不是普通文件，不能出现在结果里");
});

await t("untar: 目录项（type 5）不参与顶层判定", () => {
  const buf = makeTar([
    { name: "zfr-core-x/", content: "", type: "5" },
    { name: "zfr-core-x/src/catalog.rs", content: "fn a() {}" },
  ]);
  const files = untar(buf);
  assert.deepEqual(Object.keys(files), ["src/catalog.rs"]);
});

await done();
console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);