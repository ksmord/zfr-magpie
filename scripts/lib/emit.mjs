// scripts/lib/emit.mjs — 从 MANIFEST 生成 src/upstream/ 下的代码。
//
// 只做一件事：把 catalog 行渲染成可导入的 ES 模块。其余语义键
// （constants / egress / router / resolve_model）一律只进报告，不落盘 ——
// 那些文件是手工维护的移植版实现，形状与 Rust 不同，机器改写只会毁掉它们。
// 这条边界写在 emitKind() 里，是白名单式设计。

const HEADER = (sha) => `// src/upstream/catalog-rows.mjs — 【生成层 · 勿手改】
// 由 scripts/upstream-sync.mjs 从 zfr-core src/catalog.rs 抽取写入。
// 基线：${sha}
// 手改会在 \`node scripts/verify-parity.mjs\` 里报红。
// 归属见 upstream-ledger.json -> catalog.builtin_rows.upstream_lanes
//
// 行形状：[id, lane, context_window, max_output, vision, reasoning]
// lane 用字符串字面量，避免与 constants.mjs 的 Lane 形成循环依赖。
`

/** Rust Lane 变体 -> constants.mjs 里的 lane 字符串 */
const LANE_MAP = {
  OPENCODE_ZEN: 'opencode_zen',
  Zen: 'opencode_zen',
  OpenCodeZen: 'opencode_zen', // 真上游 zfr-core@main 用的是这个 CamelCase
  KILO_FREE: 'kilo_free',
  KiloFree: 'kilo_free',
  CLINE: 'cline',
  Cline: 'cline',
  GROQ_FREE: 'groq_free',
  GroqFree: 'groq_free',
  NVIDIA_FREE: 'nvidia_free',
  NvidiaFree: 'nvidia_free',
  OPENROUTER_FREE: 'openrouter_free',
  OpenRouterFree: 'openrouter_free',
  OpenrouterFree: 'openrouter_free',
}

const CONSTS = {
  opencode_zen: 'ZEN',
  kilo_free: 'KILO',
  cline: 'CLINE',
  groq_free: 'GROQ',
  nvidia_free: 'NVIDIA',
  openrouter_free: 'OPENROUTER',
}

const EXPORTS = {
  opencode_zen: 'ZEN_ROWS',
  kilo_free: 'KILO_ROWS',
  cline: 'CLINE_ROWS',
  groq_free: 'GROQ_ROWS',
  nvidia_free: 'NVIDIA_ROWS',
  openrouter_free: 'OPENROUTER_ROWS',
}

const TITLES = {
  opencode_zen: 'OpenCode Zen lane',
  kilo_free: 'Kilo lane, keyless free pool',
  cline: 'Cline lane, api.cline.bot',
  groq_free: 'Groq lane',
  nvidia_free: 'NVIDIA lane',
  openrouter_free: 'OpenRouter lane',
}

/** 每条 lane 标题后的补充说明。放在渲染器里而不是手写在生成文件里 ——
 *  生成层整文件重写，手写的行会被覆盖掉，这种"每次同步都丢一次注释"
 *  迟早变成事故（比如 Cline 窗口值会轮换这件事没人记得）。 */
const LANE_NOTES = {
  cline: ['// 窗口值是 Cline 自家 model cache 的 best-effort，会轮换。'],
}

/** 行级补充注释，按 `lane:id` 复合键命中。
 *  不能用单独 id：同一个 id 可能同时出现在两条 lane（例如
 *  `poolside/laguna-s-2.1:free` 在 Kilo 与 Cline 都有），只按 id 会把
 *  "与 Kilo 行同 id" 这种话贴到 Kilo 自己那一行上，自相矛盾。 */
const ROW_NOTES = {
  'cline:poolside/laguna-s-2.1:free': [
    '  // 与 Kilo 行同 id、不同 lane。resolve_model 把裸 `poolside/...` 投给 Kilo，',
    '  // 所以这行只能经 `cline/poolside/laguna-s-2.1:free` 到达。见 BUILTIN_BY_ID。',
  ],
}

/** 上游行的稳定顺序里包含哪些 lane：按声明序挑出实际渲染的，用于注释文案。 */
const ORDER_NOTE = (order) =>
  `/** 上游全部行的稳定顺序：${order.map((l) => ORDER_SHORT[l] ?? l).join(' → ')}，与 catalog.rs 声明序一致。 */`

const ORDER_SHORT = {
  opencode_zen: 'Zen',
  kilo_free: 'Kilo',
  cline: 'Cline',
  groq_free: 'Groq',
  nvidia_free: 'NVIDIA',
  openrouter_free: 'OpenRouter',
}

const laneKey = (raw) => LANE_MAP[raw] ?? String(raw).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()

/** 把上游 Rust 的 lane 变体名收敛成唯一的大写下划线形式。
 *  必须和 extract 的单元键、以及 oursManifest() 的反向抽取用同一套规则：
 *  upstream 若把 `Lane::OPENCODE_ZEN` 改写成 `Lane::Zen`，不做归一会得到
 *  `catalog.builtin_rows.Zen` 与 `catalog.builtin_rows.OPENCODE_ZEN` 两个键，
 *  baseHash 与 oursHash 恒不等 -> 每轮都判 CONFLICT，基线永久卡死。 */
export const canonicalLane = (raw) => laneKey(raw).toUpperCase()

/** 行可能是 extract() 产出的对象，也可能是渲染前的六元组；
 *  统一成对象再出字面量，否则数组行会渲染成 [undefined, ...]。 */
const asRow = (r) =>
  Array.isArray(r)
    ? { id: r[0], context_window: r[2], max_output: r[3], vision: r[4], reasoning: r[5] }
    : r

const rowLit = (r, laneRef) => {
  const x = asRow(r)
  return `  [${JSON.stringify(x.id)}, ${laneRef}, ${x.context_window}, ${x.max_output}, ${x.vision}, ${x.reasoning}],`
}

/** 哪些 emit 类型允许落盘。其余一律 false -> 只进报告。 */
export function emitKind(entry) {
  return entry?.emit === 'catalog-rows' ? 'write' : 'advisory'
}

/**
 * 从 manifest 渲染 src/upstream/catalog-rows.mjs。
 * @param {object} manifest
 * @param {string} baselineSha
 * @param {object} [opts]
 * @param {object} [opts.ledger]  传入裁决表时，keep-ours / local-only 的 lane 一律不渲染
 * @param {object} [opts.frozen]  冻结 lane 的既有行（从现有生成层反推），原样带回
 * @returns {string}
 */
export function renderCatalogRows(manifest, baselineSha, opts = {}) {
  const units = manifest?.units ?? {}
  const ledger = opts.ledger ?? null
  const frozen = opts.frozen ?? {}

  // 生成层会整文件重写，所以 ledger 判给我们的 lane 必须在这里挡住：
  // 否则上游只要动过同一个 lane，我们的行就被上游版本顶掉 ——
  // diff() 那边虽然判了 KEEP 不产生写入，但"另一个 lane 触发重渲染"
  // 时整个文件还是会被重铺一遍，这一层是最后一道闸。
  const frozenLanes = new Set()
  if (ledger?.entries) {
    for (const [k, e] of Object.entries(ledger.entries)) {
      if (e?.owner !== 'keep-ours' && e?.owner !== 'local-only') continue
      const m = /^catalog\.builtin_rows\.(.+)$/.exec(k)
      if (m) frozenLanes.add(laneKey(m[1]))
    }
  }

  // 按 lane 聚合所有 catalog.builtin_rows.<X> 单元，保持上游声明序。
  const order = []
  const byLane = new Map()
  const seenLanes = new Set()
  for (const [unitKey, unit] of Object.entries(units)) {
    if (unit?.kind !== 'catalog-rows') continue
    const lane = laneKey(unit.lane ?? unitKey.split('.').pop())
    if (frozenLanes.has(lane)) continue
    seenLanes.add(lane)
    if (!byLane.has(lane)) {
      byLane.set(lane, [])
      order.push(lane)
    }
    byLane.get(lane).push(...(unit.rows ?? []))
  }

  // 冻结 lane 的行原样带回，排在最后（本地层永远钉尾）。
  // key 先归一到 laneKey（小写），与 byLane / order 用同一套写法，
  // 否则 `GROQ_FREE` 与 `groq_free` 会被当成两个 lane，冻结失效。
  for (const [rawLane, rows] of Object.entries(frozen)) {
    const lane = laneKey(rawLane)
    if (seenLanes.has(lane) || !rows?.length) continue
    byLane.set(lane, rows)
    order.push(lane)
  }

  // keep-ours-plus-upstream 的 preserve[] 到底管什么：上游的追加项合进来，
  // 但这几个 id 的行必须是"我们那一行"，不能被上游同名行顶掉。
  // 不执行这一步，ledger 里写 appendOnly/preserve 只是一句口号。
  const preserved = {}
  if (ledger?.entries) {
    for (const [k, e] of Object.entries(ledger.entries)) {
      const ids = e?.preserve ?? e?.appendOnly
      if (!Array.isArray(ids) || !ids.length) continue
      const m = /^catalog\.builtin_rows\.(.+)$/.exec(k)
      if (!m) continue
      for (const id of ids) preserved[id] = true
    }
  }
  if (Object.keys(preserved).length) {
    // frozen 里的行可能来自两处：extract() 的 {id, lane, ...} 对象，
    // 或渲染前的 [id, lane, cw, mo, vision, reasoning] 元组。统一取 id。
    const idOf = (r) => (Array.isArray(r) ? r[0] : r?.id)
    // frozen 的 key 是调用方给的写法（canonicalLane 大写），
    // 所以这里要先建一张"归一后小写 -> 行"的表再查，
    // 直接 frozen[lane] 用的小写键取不到大写键，preserve 会静默失效。
    const frozenByLane = new Map()
    for (const [rawLane, rows] of Object.entries(frozen)) frozenByLane.set(laneKey(rawLane), rows)

    for (const [lane, rows] of byLane) {
      const kept = (frozenByLane.get(lane) ?? []).filter((r) => preserved[idOf(r)])
      if (!kept.length) continue
      const replaced = rows.map(
        (r) => kept.find((k2) => idOf(k2) === idOf(r)) ?? r,
      )
      const extra = kept.filter((k2) => !rows.some((x) => idOf(x) === idOf(k2)))
      byLane.set(lane, [...replaced, ...extra])
    }
  }

  const L = [HEADER(baselineSha)]

  for (const lane of order) {
    const constName = CONSTS[lane]
    if (constName) L.push(`const ${constName} = ${JSON.stringify(lane)};`)
  }
  L.push('')

  const parts = []
  const allRows = []
  for (const lane of order) {
    const rows = byLane.get(lane)
    if (!rows.length) continue
    allRows.push(...rows)
    const varName = EXPORTS[lane] ?? `${lane.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_ROWS`
    const ref = CONSTS[lane] ?? JSON.stringify(lane)
    L.push(`// --- ${TITLES[lane] ?? lane} (catalog.rs) ---`)
    for (const note of LANE_NOTES[lane] ?? []) L.push(note)
    L.push(`export const ${varName} = [`)
    for (const r of rows) {
      for (const note of ROW_NOTES[`${lane}:${asRow(r).id}`] ?? []) L.push(note)
      L.push(rowLit(r, ref))
    }
    L.push('];')
    L.push('')
    parts.push(varName)
  }

  L.push(ORDER_NOTE(order.filter((l) => byLane.get(l)?.length)))
  L.push(`export const UPSTREAM_ROWS = [${parts.map((p) => `...${p}`).join(', ')}];`)
  L.push('')
  L.push(`/** 生成层指纹：verify-parity 拿它与 MANIFEST 比对，手改即失配。
 *  必须写字面量 —— 写成 UPSTREAM_ROWS.length 之类，校验器解析不到数值，
 *  那道"防手改"的锁就形同虚设。 */`)
  L.push('export const GENERATED_FINGERPRINT = {')
  L.push(`  baselineSha: ${JSON.stringify(baselineSha)},`)
  // 必须写字面量：写成 UPSTREAM_ROWS.length 的话，校验器解析不到数值，
  // 手改检测会永远通过 —— 那道锁就形同虚设。
  L.push(`  rowCount: ${allRows.length},`)
  // rowIds 按每行 3 个换行，79 个 id 挤一行会让人没法 review 指纹差异。
  L.push('  rowIds: [')
  for (let i = 0; i < allRows.length; i += 3) {
    const chunk = allRows.slice(i, i + 3).map((r) => JSON.stringify(asRow(r).id))
    L.push(`    ${chunk.join(', ')},`)
  }
  L.push('  ],')
  L.push('};')
  L.push('')

  return L.join('\n')
}

/** 从生成层源码反推行 id 列表，供 verify-parity 与 manifest 对账。
 *  lane 位置有三种形态：常量名（ZEN/KILO）、双引号字符串（"cline"）、
 *  JSON 字面量（"custom-lane"）。旧正则只认 `[A-Z_"]`，小写自定义 lane
 *  会整行漏掉，行数对不上就被误判成"生成层缺行"。 */
export function parseGeneratedRowIds(source) {
  const ids = []
  const re = /^\s*\["([^"]+)",\s*(?:[A-Za-z_$][\w$]*|"[^"]*")\s*,/gm
  let m
  while ((m = re.exec(source))) ids.push(m[1])
  return ids
}

/** 从生成层源码反推 fingerprint 块里的 rowIds，判断行没有被人手增删。 */
export function parseFingerprintBlock(source) {
  const m = /GENERATED_FINGERPRINT\s*=\s*\{([\s\S]*?)\};/.exec(source)
  if (!m) return null
  const sha = /baselineSha:\s*"([^"]+)"/.exec(m[1])?.[1] ?? null
  const count = /rowCount:\s*(\d+)/.exec(m[1])?.[1]
  const idsBlock = /rowIds:\s*\[([\s\S]*?)\]/.exec(m[1])?.[1] ?? ''
  const rowIds = [...idsBlock.matchAll(/"([^"]+)"/g)].map((x) => x[1])
  return { baselineSha: sha, rowCount: count ? Number(count) : null, rowIds }
}