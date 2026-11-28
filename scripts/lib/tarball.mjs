// scripts/lib/tarball.mjs — 极简 tar 解析，只取普通文件。
//
// 单独成模块的唯一理由是可测：untar 原先写在 upstream-sync.mjs 里，
// 那是个一被 import 就立刻发网络请求、跑完整同步流程的脚本，
// 任何测试都没法碰它。搬出来之后能拿真实 gzip 字节直接验。
//
// 三个必须处理的细节，缺一个就会静默丢文件：
//   1) 顶层目录前缀不能盲目 slice(1)。GitHub tarball 是 `<repo>-<sha>/src/...`，
//      但如果上游改了打包方式，砍掉第一段等于把所有路径都搞错。
//      改成"所有文件都在同一顶层目录下才剥"。
//   2) USTAR 的长路径分两段：name(0..100) + prefix(345..500)，只用前者会截断。
//   3) size/off 必须做边界校验，损坏的 tarball 会让 subarray 读到越界数据。

/** @param {Buffer} buf 未压缩的 tar 字节
 *  @returns {Record<string,string>} 相对路径 -> 文件内容 */
export function untar(buf) {
  const raw = {}
  let off = 0
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512)
    if (header.every((b) => b === 0)) break
    const readStr = (from, to) =>
      header.subarray(from, to).toString('utf8').replace(/\0.*$/, '').trim()
    const name = readStr(0, 100)
    const prefix = readStr(345, 500)
    const sizeField = readStr(124, 136)
    const size = sizeField === '' ? 0 : parseInt(sizeField, 8)
    const type = header.subarray(156, 157).toString('utf8')
    off += 512
    if (!Number.isFinite(size) || size < 0) break
    if (type === '0' || type === '\0' || type === '') {
      if (off + size > buf.length) break
      const full = prefix ? `${prefix}/${name}` : name
      raw[full] = buf.subarray(off, off + size).toString('utf8')
    }
    // 归档尾部是两段全零块；若 size 解析成 0 而 name 也空，说明已到尽头。
    // 不 break 会 off += 0 死循环。
    const step = Math.ceil(size / 512) * 512
    if (!step && !name) break
    off += step
  }

  // 剥掉唯一公共顶层目录（GitHub tarball 的 `<repo>-<sha>/`），平铺输入则原样保留。
  // "唯一顶层"必须真是一个目录：若所有文件都在 `<top>/` 下才剥。
  // 单个文件 `src/catalog.rs` 也满足 tops.size===1，但它没有仓库前缀，
  // 直接剥会把路径变成 `catalog.rs`，与 --offline 通路的键就不可比了。
  const names = Object.keys(raw)
  const tops = new Set(names.map((n) => n.split('/')[0]))
  const allUnderOneTop = tops.size === 1 && names.every((n) => n.includes('/'))

  const files = {}
  for (const [n, data] of Object.entries(raw)) {
    const rel = allUnderOneTop ? n.split('/').slice(1).join('/') : n
    if (!rel) continue
    if (rel.endsWith('.rs') || rel.endsWith('Cargo.toml')) files[rel] = data
  }
  return files
}

/** 解 gzip 后调 untar。GitHub tarball API 给的是 .tar.gz。 */
export async function ungzipAndUntar(gzBuf) {
  const { gunzipSync } = await import('node:zlib')
  return untar(gunzipSync(gzBuf))
}