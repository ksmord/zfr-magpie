// scripts/lib/extract.mjs — 从上游 Rust 源码抽取语义单元。
// 不追求完整 Rust 语法树：只认 ledger 声明的那几类形状（catalog 行、const、映射表、枚举）。
// 抽取失败的块一律进 unparsed[]，sync 时算 conflict，绝不静默丢弃。
import { createHash } from 'node:crypto'
import { canonicalLane } from './emit.mjs'

const sha256 = (s) => 'sha256:' + createHash('sha256').update(s).digest('hex')

/** 去注释但保留行数，便于报行号。
 *  必须跳过字符串字面量里的 `//`：上游 const 里成片的 URL
 *  （"https://opencode.ai/inference/openai/v1"）会被砍成 "https:，
 *  抽出来的值全残缺，报告里给不出可读的差异。
 *  这里做一次极简的引号状态机，够用且不引 Rust 解析器。 */
function stripComments(src) {
  return src
    .split('\n')
    .map((line) => {
      let inStr = false
      let esc = false
      for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (esc) { esc = false; continue }
        if (c === '\\') { esc = true; continue }
        if (c === '"') { inStr = !inStr; continue }
        if (!inStr && c === '/' && line[i + 1] === '/') return line.slice(0, i)
      }
      return line
    })
    .join('\n')
}

/** 抽取 `pub const NAME: T = <值>;` 与 `const NAME: &str = "..."` */
function extractConsts(src) {
  const out = {}
  const re = /(?:pub\s+)?const\s+([A-Z0-9_]+)\s*:\s*[^=]+=\s*([\s\S]*?);/g
  let m
  while ((m = re.exec(src))) {
    out[m[1]] = m[2].trim().replace(/\s+/g, ' ')
  }
  return out
}

/**
 * 抽取 builtin_catalog() 里的行。
 *
 * 上游有两种写法，必须都能吃：
 *   1) 结构体（现行，zfr-core@main）：
 *        ModelEntry { id: "x".into(), lane: Lane::OpenCodeZen,
 *                     context_window: 1_048_576, max_output: 131_072,
 *                     vision: false, reasoning: true }
 *   2) 元组（旧版）：("x", Lane::X, 200000, 32000, false, true)
 *
 * 只认元组的话，真上游一条都抽不出来 —— 直接进 unparsed，整条 catalog
 * 语义键消失，而"消失"在 diff 里表现为 DEPRECATED，会被误判成上游删模型。
 *
 * 结构体分支按字段名取值，不依赖书写顺序；数字先剥下划线再转。
 * 字段缺失或类型不符的行不猜，整块推进 unparsed，绝不静默丢。
 *
 * 返回 [{id, lane, context_window, max_output, vision, reasoning, raw}]
 */
/** 从 `openIdx`（指向开符号）起按平衡括号找配对闭符号，跳过 Rust 字符串字面量
 *  （`"..."` 与原始字符串 `r"..."` / `r#"..."#`）里的括号。
 *  不跳字符串的话，上游 id 写 `"a}b"` 会让 `}` 提前闭合，把相邻两行吞成一行、
 *  且 unparsed 为 0 —— 不可信输入能悄悄改掉抽取结果。找不到返回 -1。 */
function matchBalanced(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]
    if (c === '"') { // 普通字符串，处理 \ 转义
      i++
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === '"') break
        i++
      }
      continue
    }
    if (c === 'r' && (src[i + 1] === '"' || src[i + 1] === '#')) { // 原始字符串
      let j = i + 1, hashes = 0
      while (src[j] === '#') { hashes++; j++ }
      if (src[j] === '"') {
        const term = '"' + '#'.repeat(hashes)
        const end = src.indexOf(term, j + 1)
        if (end < 0) return -1
        i = end + term.length - 1
        continue
      }
    }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i }
  }
  return -1
}

function extractCatalogRows(src) {
  const rows = []
  const broken = []

  // ---- 1) 结构体形状 -------------------------------------------------------
  // 只扫 `ModelEntry {` 之后的平衡花括号块，避免把 struct ModelEntry 的
  // 字段声明（`pub id: String,`）当成一行数据。
  const openRe = /\bModelEntry\s*\{/g
  let om
  while ((om = openRe.exec(src))) {
    const openBrace = om.index + om[0].length - 1
    const closeBrace = matchBalanced(src, openBrace)
    if (closeBrace < 0) break // 块没闭合 = 源码被截断，交给上层 unparsed
    const body = src.slice(openBrace + 1, closeBrace)

    // 字段声明里 `id: String` 会命中 id 正则但取不到字符串字面量 -> 跳过
    const idM = /\bid\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(body)
    if (!idM) continue

    const laneM = /\blane\s*:\s*Lane\s*::\s*([A-Za-z0-9_]+)/.exec(body)
    const numOf = (field) => {
      const m = new RegExp(`\\b${field}\\s*:\\s*([0-9][0-9_]*)`).exec(body)
      return m ? Number(m[1].replace(/_/g, '')) : NaN
    }
    const boolOf = (field) => {
      const m = new RegExp(`\\b${field}\\s*:\\s*(true|false)`).exec(body)
      return m ? m[1] === 'true' : null
    }

    const context_window = numOf('context_window')
    const max_output = numOf('max_output')
    const vision = boolOf('vision')
    const reasoning = boolOf('reasoning')

    // 任一字段缺/类型不对 -> 不猜，也不静默产出 undefined 行。
    if (!laneM || !Number.isFinite(context_window) || !Number.isFinite(max_output)
        || vision === null || reasoning === null) {
      broken.push({ id: idM[1], raw: `ModelEntry { ${body.replace(/\s+/g, ' ').trim()} }`.slice(0, 200) })
      continue
    }

    rows.push({
      id: idM[1], lane: laneM[1], context_window, max_output, vision, reasoning,
      raw: `ModelEntry { ${body.replace(/\s+/g, ' ').trim()} }`.slice(0, 200),
    })
  }

  if (rows.length || broken.length) return { rows, broken }

  // ---- 2) 元组形状（旧版兜底）---------------------------------------------
  const re = /\(\s*"([^"]+)"\s*,\s*Lane::([A-Za-z0-9_]+)\s*,\s*([0-9_]+)\s*,\s*([0-9_]+)\s*,\s*(true|false)\s*,\s*(true|false)\s*,?\s*\)/g
  let m
  while ((m = re.exec(src))) {
    rows.push({
      id: m[1],
      lane: m[2],
      context_window: Number(m[3].replace(/_/g, '')),
      max_output: Number(m[4].replace(/_/g, '')),
      vision: m[5] === 'true',
      reasoning: m[6] === 'true',
      raw: m[0].replace(/\s+/g, ' '),
    })
  }
  return { rows, broken }
}

/** 从 `fn xxx` 起点截到配对的花括号末尾（跳过字符串字面量里的括号）。
 *  原来用 `src.slice(idx, idx + 4000)` 是个固定的魔法窗口：函数变长就截断，
 *  变短就把后面别的函数吞进来，两种都会让 hash 随机漂移。 */
function sliceFn(src, idx) {
  const brace = src.indexOf('{', idx)
  if (brace === -1) return src.slice(idx)
  const end = matchBalanced(src, brace)
  return end < 0 ? src.slice(idx) : src.slice(idx, end + 1)
}

/** 抽取 `match` 臂，支持三种真上游形态：
 *    "pat" => [Lane::X, "id"]          数组元组
 *    "pat" => (Lane::X, "id")          括号元组
 *    "pat" => (Lane::X, "id".to_string())  带 to_string() 后缀
 *    "pat" => "id"                     纯字符串
 *  另外或模式 `"auto" | "main" | "fast" => ...` 要拆成多条臂 ——
 *  旧正则只认单个字符串，这些臂会被整段漏掉。 */
function extractMatchArms(src, fnName) {
  const idx = src.indexOf(fnName)
  if (idx === -1) return null
  const body = sliceFn(src, idx)
  const arms = []
  // 先抓「模式列表 => 目标」整体，模式列表允许 `|` 连接多个字符串
  const re = /((?:"(?:[^"\\]|\\.)*"\s*\|\s*)*"(?:[^"\\]|\\.)*")\s*=>\s*([\s\S]*?)(?=\n\s*(?:(?:"(?:[^"\\]|\\.)*"\s*\|\s*)*"(?:[^"\\]|\\.)*"\s*=>|\}|$))/g
  let m
  while ((m = re.exec(body))) {
    const pats = [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1])
    const target = m[2].replace(/\s+/g, ' ').trim()
    const lane = /Lane\s*::\s*([A-Za-z0-9_]+)/.exec(target)
    // 目标里若出现多个字符串字面量，**第一个**才是返回的 id：
    // `(Lane::KiloFree, "nvidia/nemotron-3.5-super-vl:free".to_string())`
    // 取最后一个会把 id 截成 ":free"（"free" 是后缀判断里的字面量）。
    const ids = [...target.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1])
    for (const pat of pats) {
      const arm = { pat }
      if (lane) arm.lane = lane[1]
      if (ids.length) arm.id = ids[0]
      arms.push(arm)
    }
  }
  return arms.length ? arms : null
}

/** 抽取枚举变体 `enum Lane { A, B, C }` */
function extractEnumVariants(src, enumName) {
  const m = new RegExp(`enum\\s+${enumName}\\s*\\{([\\s\\S]*?)\\}`).exec(src)
  if (!m) return null
  return m[1]
    .split(',')
    .map((s) => s.trim().split(/[\s({]/)[0])
    .filter((s) => s && !s.startsWith('//'))
}

/** 抽取固定失败分类枚举 + 状态码归类臂。
 *  形如 `400 | 401 | 403 => FailureClass::FreeTier403`。
 *  旧写法用 `(?:\|\s*(\d{3}))*` 做重复捕获：JS 的重复捕获组只保留**最后一次**
 *  匹配，中间状态码全丢（400|401|403 只剩 403），且 from 永远是第一个码，
 *  等于把 400/401 一起错归到 FreeTier403。先把整段状态码列表整体抓下来再 split。 */
function extractFailureClasses(src) {
  const variants = extractEnumVariants(src, 'FailureClass')
  const arms = []
  const re = /((?:\d{3}\s*\|\s*)*\d{3})\s*=>\s*(?:FailureClass::)?([A-Za-z0-9_:]+)/g
  let m
  while ((m = re.exec(src))) {
    const codes = m[1].split('|').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
    arms.push({ codes, to: m[2] })
  }
  return { variants, arms }
}

/**
 * 主抽取入口。files: { "src/catalog.rs": "<源码>", ... }
 * 返回 { manifestVersion, files, units, unparsed }
 */
export function extract(files) {
  const units = {}
  const unparsed = []
  const fileMeta = {}

  for (const [path, rawSrc] of Object.entries(files)) {
    const src = stripComments(rawSrc)
    fileMeta[path] = { blob: sha256(rawSrc), bytes: rawSrc.length }

    if (path.endsWith('catalog.rs')) {
      const { rows, broken } = extractCatalogRows(src)
      // 解析出 id 但字段缺失的行不能静默丢：上游改了字段名/类型时必须报出来，
      // 否则整条 lane 少一行而我们毫无察觉，等于把模型从分发里悄悄摘掉。
      for (const b of broken) unparsed.push({ file: path, what: `builtin_catalog 行字段不全 (${b.id})`, hint: b.raw })
      if (rows.length) {
        const byLane = {}
        // lane 归一到同一种写法：上游可能写 `Lane::OPENCODE_ZEN`，也可能写成
        // `Lane::Zen`。不归一的话单元键会随写法漂移，base/ours 的键对不上，
        // 整条 lane 会被误判成"上游新增 + 我方旧键消失"。
        for (const r of rows) (byLane[canonicalLane(r.lane)] ??= []).push({ ...r, lane: canonicalLane(r.lane) })
        for (const [lane, rs] of Object.entries(byLane)) {
          // 只对规范字段做 hash：`raw` 是展示用的原文，参与 hash 会让
          // 反向抽取（不含 raw）永远失配，进而把每一项都误判成 CONFLICT。
          // lane 也必须用归一后的值 —— 行内保留原始写法同样会让 hash 恒不等。
          const canon = rs.map((r) => [r.id, r.lane, r.context_window, r.max_output, r.vision, r.reasoning])
          units[`catalog.builtin_rows.${lane}`] = {
            kind: 'catalog-rows', file: path, lane, rows: rs, hash: sha256(JSON.stringify(canon)),
          }
        }
      } else unparsed.push({ file: path, what: 'builtin_catalog rows', hint: '元组形状变了？' })

      // ---- resolve_model ------------------------------------------------------
      // 真上游用 `strip_prefix("prefix/")` 链 + 尾部 `match base`，
      // 不是纯 match 臂。只认 match 的话 arms=，语义键直接蒸发，
      // 上游怎么改前缀都报 SAME —— 静默失效比报错可怕得多。
      const resolveIdx = src.indexOf('fn resolve_model')
      if (resolveIdx !== -1) {
        const body = sliceFn(src, resolveIdx)
        const prefixes = [...body.matchAll(/strip_prefix\(\s*"([^"]+)"\s*\)/g)].map((x) => x[1])
        const stripArms = [...body.matchAll(
          /strip_prefix\(\s*"([^"]+)"\s*\)\s*\)\s*\{([\s\S]*?)\n\s{4}\}/g,
        )].map((x) => {
          const lane = /Lane\s*::\s*([A-Za-z0-9_]+)/.exec(x[2])
          return { pat: x[1], lane: lane ? lane[1] : null, snippet: x[2].replace(/\s+/g, ' ').trim().slice(0, 160) }
        })
        const matchArms = extractMatchArms(body, 'match base')
        const arms = stripArms.length || matchArms?.length ? [...stripArms, ...(matchArms ?? [])] : null
        if (arms) {
          units['catalog.resolve_model.arms'] = {
            kind: 'match-arms', file: path, prefixes, arms, hash: sha256(JSON.stringify({ prefixes, arms })),
          }
        } else {
          unparsed.push({ file: path, what: 'resolve_model 分支', hint: '既无 strip_prefix 也无 match base，形状变了' })
        }
      }

      // ---- kilo_equivalent / opencode_equivalent -----------------------------
      // 真上游返回 `Some("id")`，不是元组 `("a", "b")`。extractPairs 只认
      // 括号对，抽出来恒为空对象 —— 键在、内容空、hash 恒定不变。
      for (const [fn, key] of [
        ['fn kilo_equivalent', 'catalog.kilo_equiv'],
        ['fn opencode_equivalent', 'catalog.opencode_equiv'],
      ]) {
        const idx = src.indexOf(fn)
        if (idx === -1) continue
        const body = sliceFn(src, idx)
        const pairs = {}
        for (const x of body.matchAll(/"([^"]+)"\s*=>\s*(?:Some\(\s*)?"([^"]*)"/g)) pairs[x[1]] = x[2]
        if (Object.keys(pairs).length) {
          units[key] = { kind: 'mapping-table', file: path, pairs, hash: sha256(JSON.stringify(pairs)) }
        } else {
          unparsed.push({ file: path, what: `${fn.replace('fn ', '')} 映射表`, hint: '不再返回 Some("id")' })
        }
      }

      // ---- failover_chain ----------------------------------------------------
      // 真上游的默认链是 `let defaults = [ (Lane::X, "id"), ... ]` 数组字面量，
      // 不是 match 臂；`has_env_key` 后面还跟着按 env 注入的 id 列表。
      const chainIdx = src.indexOf('fn failover_chain')
      if (chainIdx !== -1) {
        const body = sliceFn(src, chainIdx)
        const defs = [...body.matchAll(
          /\(\s*Lane\s*::\s*([A-Za-z0-9_]+)\s*,\s*"([^"]*)"\s*\)/g,
        )].map((x) => ({ lane: x[1], id: x[2] }))
        const envGates = []
        for (const g of body.matchAll(/has_env_key\(\s*"([A-Z0-9_]+)"\s*\)\s*\{/g)) {
          // 门内可能有多层嵌套（for + if），用平衡花括号截取，
          // 不能靠固定缩进 —— 缩进差一格就整段抓空，gate 静默失踪。
          const open = g.index + g[0].length - 1
          let depth = 0
          let end = open
          for (let i = open; i < body.length; i++) {
            if (body[i] === '{') depth++
            else if (body[i] === '}') { depth--; if (depth === 0) { end = i; break } }
          }
          const inner = body.slice(open + 1, end)
          // 真上游的门内是 `for id in ["a", "b"] { chain.push((Lane::X, id.to_string())) }`，
          // 也有直接 `chain.push((Lane::X, "id"))` 的。两种都抓。
          const forList = /for\s+\w+\s+in\s*\[([^\]]*)\]/.exec(inner)
          const ids = forList
            ? [...forList[1].matchAll(/"([^"]+)"/g)].map((y) => y[1])
            : [...inner.matchAll(/\(\s*Lane\s*::\s*[A-Za-z0-9_]+\s*,\s*"([^"]+)"/g)].map((y) => y[1])
          const lanes = [...new Set([...inner.matchAll(/Lane\s*::\s*([A-Za-z0-9_]+)/g)].map((y) => y[1]))]
          envGates.push({ env: g[1], ids, lanes })
        }
        if (defs.length || envGates.length) {
          units['catalog.failover_chain'] = {
            kind: 'chain', file: path, defs, envGates,
            hash: sha256(JSON.stringify({ defs, envGates })),
          }
        } else {
          unparsed.push({ file: path, what: 'failover_chain defaults', hint: '默认链不再是 (Lane, "id") 数组' })
        }
      }

      const laneVariants = extractEnumVariants(src, 'Lane')
      if (laneVariants) {
        units['constants.lane_enum'] = {
          kind: 'enum', file: path, variants: laneVariants, hash: sha256(JSON.stringify(laneVariants)),
        }
      }
      continue
    }

    if (path.endsWith('fingerprint.rs')) {
      const consts = extractConsts(src)
      const keys = Object.keys(consts)
      if (keys.length) {
        units['constants.fingerprint'] = {
          kind: 'consts', file: path, consts, hash: sha256(JSON.stringify(consts)),
        }
      } else unparsed.push({ file: path, what: 'fingerprint consts' })
      const toolIdx = src.indexOf('fingerprint_shell_tool')
      if (toolIdx !== -1) {
        const body = src.slice(toolIdx, toolIdx + 6000)
        const descs = [...body.matchAll(/description:\s*"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1])
        units['constants.tool_descriptions'] = {
          kind: 'descriptions', file: path, descriptions: descs, hash: sha256(JSON.stringify(descs)),
        }
      }
      continue
    }

    if (path.endsWith('egress.rs')) {
      const { variants, arms } = extractFailureClasses(src)
      if (variants?.length || arms.length) {
        units['egress.failure_classify'] = {
          kind: 'failure', file: path, variants, arms, hash: sha256(JSON.stringify({ variants, arms })),
        }
      } else unparsed.push({ file: path, what: 'FailureClass / classify_http_failure' })
      continue
    }

    if (path.endsWith('router.rs')) {
      // 只抽三个布尔太粗：上游把 max_retries 从 3 改成 5、或者调了退避基数，
      // 布尔值一个都不变，同步器完全看不到 —— 而这三个量直接决定配额消耗速度。
      // 这里把关键数值一并抽出来参与 hash。
      const body = src
      const hasExecute = /fn\s+execute_chat/.test(body)
      const hasOnce = /fn\s+send_upstream_once/.test(body)
      const numOf = (re) => {
        const mm = re.exec(body)
        return mm ? Number(mm[1]) : null
      }
      const retries = numOf(/max_retries\s*[:=]\s*(\d+)/)
        ?? numOf(/RETRY_LIMIT\s*:\s*usize\s*=\s*(\d+)/)
      const backoff = numOf(/backoff[_(]?\w*[^=]*=\s*(\d+)/i)
      units['router.execute_chat'] = {
        kind: 'router', file: path, hasExecute, hasOnce, retries, backoff,
        hash: sha256(JSON.stringify({ hasExecute, hasOnce, retries, backoff })),
      }
      continue
    }

    // 其它文件：只记 blob，不进 units —— 否则上游任何文件改动都会变成
    // 无敌的 PENDING，把每一轮同步都卡死。文件级变化看 manifest.files。
  }

  const core = Object.fromEntries(
    Object.entries(units).filter(([, u]) => u.kind !== 'blob').map(([k, u]) => [k, u.hash]),
  )

  return {
    manifestVersion: 1,
    // 抽取器一改，同一份上游源码算出的 hash 就变了。版本号必须跟着改：
    // 否则旧 base 与新 next 的 hash 天然不等，会被逐条判成"上游变了"，
    // 甚至判成 CONFLICT。upstream-sync 靠这个号决定能否直接比对。
    extractorVersion: 2,
    files: fileMeta,
    units,
    unparsed,
    manifestHash: sha256(JSON.stringify(core)),
  }
}