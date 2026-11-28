// scripts/lib/differ.mjs — 三方语义比对。
// base   = 上次同步时的 MANIFEST（upstream/MANIFEST.base.json）
// theirs = 上游新 MANIFEST
// ledger = 归属裁决
// 输出 decision[]：每条要么 adopt / keep / conflict / pending / deprecated。
// 关键不变式：decision 里出现 keep 的项，同步器物理上不产生任何写入。
import { validateLedger } from './guard.mjs'

export const Decision = Object.freeze({
  ADOPT: 'adopt',         // 上游变了，我们没偏离 -> 直接采纳
  KEEP: 'keep',           // ledger 判给我们 -> 跳过，只在 PR 描述里提示
  CONFLICT: 'conflict',   // 上游变了 + 我们也偏离了 + ledger 说跟上游 -> 人工裁决
  PENDING: 'pending',     // 上游新增语义键，ledger 没裁决 -> 挂起
  DEPRECATED: 'deprecated', // 上游删了语义键
  SAME: 'same',           // 无变化
})

/** 找出 ledger 中覆盖某 unitKey 的条目。
 *  只认两种关系：精确相等，或 `ledger 键` 是 `unitKey` 的 dot 前缀 / 反之。
 *  刻意不做段级模糊回退 —— 那会让 `catalog.resolve_model` 抢走
 *  `catalog.kilo_equiv` 的裁决，静默用错 owner。 */
export function findLedgerEntry(ledger, unitKey) {
  const entries = ledger?.entries ?? {}
  if (entries[unitKey]) return { key: unitKey, entry: entries[unitKey] }
  const hits = Object.keys(entries)
    .filter((k) => unitKey.startsWith(k + '.') || k.startsWith(unitKey + '.'))
    .sort((a, b) => b.length - a.length)
  if (hits[0]) return { key: hits[0], entry: entries[hits[0]] }
  return { key: null, entry: null }
}

/**
 * 三方比对。
 * @param {object} baseManifest  可为 null（首次同步）
 * @param {object} nextManifest  上游新
 * @param {object} oursManifest  从当前代码反向抽取（verify-parity 产出，可为 null）
 * @param {object} ledger
 */
export function diff(baseManifest, nextManifest, oursManifest, ledger) {
  const errs = validateLedger(ledger)
  if (errs.length) {
    return { ok: false, ledgerErrors: errs, decisions: [], summary: {} }
  }

  const base = baseManifest?.units ?? {}
  const next = nextManifest?.units ?? {}
  const ours = oursManifest?.units ?? {}
  const decisions = []

  // 本地层钉死的 lane：这些 lane 的键永不参与上游比对。
  // 否则 ledger 的 `catalog.builtin_rows` 兜底键会把 ONESEARCH 也吞进去，
  // 判成"上游新增 -> 采纳"，进而把本地行重写进生成层 —— 正是要防的覆盖。
  const localOnlyLanes = new Set()
  for (const [k, e] of Object.entries(ledger.entries ?? {})) {
    if (e.owner !== 'local-only') continue
    const m = /^catalog\.builtin_rows\.(.+)$/.exec(k)
    if (m) localOnlyLanes.add(m[1].toUpperCase())
  }
  const isLocalUnit = (unitKey) => {
    const m = /^catalog\.builtin_rows\.(.+)$/.exec(unitKey)
    return m ? localOnlyLanes.has(m[1].toUpperCase()) : false
  }

  const allKeys = new Set([...Object.keys(base), ...Object.keys(next)])
    // 本地 lane 从上游语义面整体剔除
  for (const k of [...allKeys]) if (isLocalUnit(k)) allKeys.delete(k)

  for (const unitKey of allKeys) {
    const b = base[unitKey]
    const n = next[unitKey]
    const o = ours[unitKey]
    const { key: ledgerKey, entry } = findLedgerEntry(ledger, unitKey)
    const owner = entry?.owner ?? null

    const baseHash = b?.hash ?? null
    const nextHash = n?.hash ?? null
    const oursHash = o?.hash ?? null

    const upstreamChanged = baseHash !== null && nextHash !== null && baseHash !== nextHash
    const upstreamAdded = baseHash === null && nextHash !== null
    const upstreamRemoved = baseHash !== null && nextHash === null
    const weDrifted = baseHash !== null && oursHash !== null && baseHash !== oursHash

    const rec = {
      unit: unitKey,
      ledgerKey,
      owner,
      upstreamChanged,
      upstreamAdded,
      upstreamRemoved,
      weDrifted,
      baseHash,
      nextHash,
      oursHash,
    }

    // 1) ledger 判给我们 -> 永不写
    if (owner === 'keep-ours' || owner === 'local-only') {
      decisions.push({ ...rec, decision: upstreamChanged || upstreamAdded || upstreamRemoved ? Decision.KEEP : Decision.SAME })
      continue
    }

    // 2) 上游新增
    if (upstreamAdded) {
      decisions.push({
        ...rec,
        decision: owner === 'adopt-upstream' || owner === 'keep-ours-plus-upstream'
          ? Decision.ADOPT : Decision.PENDING,
      })
      continue
    }

    // 3) 上游删除
    if (upstreamRemoved) {
      decisions.push({
        ...rec,
        decision: owner === 'adopt-upstream' ? Decision.DEPRECATED : Decision.KEEP,
      })
      continue
    }

    // 4) 无变化
    if (!upstreamChanged) {
      decisions.push({ ...rec, decision: Decision.SAME })
      continue
    }

    // 5) 上游变了
    if (owner === 'keep-ours-plus-upstream') {
      // 只允许追加：新增项合入，我们 preserve 的部分锁死。
      decisions.push({ ...rec, decision: Decision.ADOPT, mode: 'append-only', preserve: entry.preserve })
      continue
    }
    if (owner === 'adopt-upstream') {
      decisions.push({
        ...rec,
        decision: weDrifted ? Decision.CONFLICT : Decision.ADOPT,
        reason: weDrifted ? '上游变了且我们也偏离，需人工确认是否仍要对齐' : undefined,
      })
      continue
    }

    // 6) 没有裁决
    decisions.push({ ...rec, decision: Decision.PENDING, reason: 'ledger 未覆盖此语义键' })
  }

  const summary = {}
  for (const d of decisions) summary[d.decision] = (summary[d.decision] ?? 0) + 1

  const blockers = decisions.filter(
    (d) => d.decision === Decision.CONFLICT || d.decision === Decision.PENDING,
  )

  // DEPRECATED（上游删了某个语义键）曾经既不在 blockers 也不在 applicable：
  // 它不阻断、不写入、不告警，生成层重渲染时这几行就凭空消失了。
  // 上游下掉一个模型是会直接影响可用性的变更，必须交人工看一眼，
  // 至少要让它出现在报告里并且挡住自动合并。
  const deprecated = decisions.filter((d) => d.decision === Decision.DEPRECATED)

  return {
    ok: blockers.length === 0 && deprecated.length === 0,
    ledgerErrors: [],
    decisions,
    summary,
    blockers: [...blockers, ...deprecated],
    deprecated,
    // 自动可合的项
    applicable: decisions.filter((d) => d.decision === Decision.ADOPT),
    // 只提示、不写的项
    advisory: decisions.filter((d) => d.decision === Decision.KEEP),
  }
}

/** 把 diff 结果渲染成给 PR 描述用的 markdown。 */
export function renderReport(result, meta = {}) {
  const L = []
  L.push(`# 上游同步报告`)
  L.push('')
  L.push(`- 上游：\`${meta.repo ?? '?'}\` @ \`${meta.branch ?? 'main'}\``)
  L.push(`- 基线：\`${meta.baseSha ?? '(无)'}\``)
  L.push(`- 目标：\`${meta.nextSha ?? '?'}\``)
  L.push(`- MANIFEST：\`${meta.manifestHash ?? '?'}\``)
  L.push('')

  const s = result.summary ?? {}
  L.push(`## 汇总`)
  L.push('')
  L.push(`| 裁决 | 数量 |`)
  L.push(`|---|---|`)
  for (const k of [Decision.ADOPT, Decision.KEEP, Decision.CONFLICT, Decision.PENDING, Decision.DEPRECATED, Decision.SAME]) {
    if (s[k]) L.push(`| \`${k}\` | ${s[k]} |`)
  }
  L.push('')

  if (result.ledgerErrors?.length) {
    L.push(`## ❌ ledger 校验失败`)
    for (const e of result.ledgerErrors) L.push(`- ${e}`)
    L.push('')
  }

  const section = (title, list, hint) => {
    if (!list?.length) return
    L.push(`## ${title}`)
    L.push('')
    if (hint) { L.push(hint); L.push('') }
    for (const d of list) {
      const flags = [
        d.upstreamAdded && '上游新增',
        d.upstreamRemoved && '上游删除',
        d.weDrifted && '我方偏离',
      ].filter(Boolean).join(' · ')
      L.push(`- \`${d.unit}\`${flags ? `（${flags}）` : ''}`)
      L.push(`  - ledger: \`${d.ledgerKey ?? '—'}\` / owner: \`${d.owner ?? '—'}\``)
      if (d.reason) L.push(`  - ${d.reason}`)
      if (d.mode === 'append-only') L.push(`  - 追加模式，锁死：${(d.preserve ?? []).join(', ')}`)
    }
    L.push('')
  }

  section('✅ 自动采纳', result.applicable, '以下项由同步器写入 `src/upstream/`。')
  section('🔒 保留自有（只提示，不写）', result.advisory, '以下项上游变过，但 ledger 判给我们；同步器一个字节都没动。')
  section('⚠️ 冲突（需人工）', result.blockers?.filter((d) => d.decision === Decision.CONFLICT))
  section('🕓 待裁决（需人工）', result.blockers?.filter((d) => d.decision === Decision.PENDING))
  section('🗑️ 上游已删除（需人工确认）', result.deprecated,
    '以下语义键在上游已不存在。确认要下线就更新 ledger 并重跑；不想下线就在 ledger 里判成 keep-ours。')

  if (!result.ok) {
    L.push(`---`)
    L.push(``)
    L.push(`**此 PR 打了 \`needs-human\` 标签，不会自动合并。** 请逐条裁决上面的冲突/待定/删除项，`)
    L.push(`补进 \`upstream-ledger.json\` 的 \`entries\`，然后重跑 \`node scripts/upstream-sync.mjs\`。`)
  }

  return L.join('\n')
}