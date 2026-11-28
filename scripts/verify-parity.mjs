#!/usr/bin/env node
// scripts/verify-parity.mjs — CI 门禁。
//
// 校验五件事：
//   1. ledger 结构合法，且每条 adopt-upstream 的 target 文件真实存在。
//   2. 生成层未被手改：GENERATED_FINGERPRINT 必须与实际行一致。
//   3. 生成层与 MANIFEST 逐行对账。
//   4. 本地层完整：ledger 声明的 OneSearch 行必须在。
//   5. 串层检查 + 运行时合成可用性（导入 catalog.mjs 实测）。
//
// 退出码：0 = 全绿｜1 = 有违规
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseGeneratedRowIds, parseFingerprintBlock } from './lib/emit.mjs'
import { validateLedger } from './lib/guard.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const problems = []
const notes = []

const read = (rel) => {
  const p = join(ROOT, rel)
  return existsSync(p) ? readFileSync(p, 'utf8') : null
}
const readJson = (rel) => {
  const s = read(rel)
  if (!s) return null
  try { return JSON.parse(s) } catch { return null }
}

// ---- 1. ledger 结构 -------------------------------------------------------
const ledger = readJson('upstream-ledger.json')
if (!ledger) {
  problems.push('缺 upstream-ledger.json')
} else {
  for (const e of validateLedger(ledger)) problems.push(`ledger: ${e}`)
  for (const [key, e] of Object.entries(ledger.entries ?? {})) {
    if (e.owner !== 'adopt-upstream') continue
    const targetPath = String(e.target).split('#')[0]
    if (!existsSync(join(ROOT, targetPath))) {
      problems.push(`ledger ${key}: target 文件不存在 -> ${targetPath}`)
    }
  }
}

// ---- 2. 生成层 vs 自身指纹 -----------------------------------------------
const genRel = 'src/upstream/catalog-rows.mjs'
const genSrc = read(genRel)
const manifest = readJson('upstream/MANIFEST.base.json')
let srcIds = []

if (!genSrc) {
  problems.push(`缺生成层 ${genRel}`)
} else {
  const fp = parseFingerprintBlock(genSrc)
  srcIds = parseGeneratedRowIds(genSrc)

  if (!fp) {
    problems.push(`${genRel}: 找不到 GENERATED_FINGERPRINT 块`)
  } else {
    if (fp.rowCount !== null && fp.rowCount !== srcIds.length) {
      problems.push(`${genRel}: rowCount=${fp.rowCount} 与实际行数 ${srcIds.length} 不符（有人手删/手加了行）`)
    }
    if (fp.rowIds.length && fp.rowIds.join('|') !== srcIds.join('|')) {
      problems.push(`${genRel}: rowIds 指纹与实际行 id 序列不符（行被手改或重排）`)
    }
    const stateSha = readJson('.upstream.json')?.sha
    if (stateSha && fp.baselineSha && fp.baselineSha !== stateSha) {
      notes.push(`${genRel} 基线 ${fp.baselineSha.slice(0, 7)} 与 .upstream.json 的 ${stateSha.slice(0, 7)} 不同（同步可能未收尾）`)
    }
  }

  // ---- 3. 与 MANIFEST 逐行对账 ----
  if (manifest?.units) {
    // 渲染器会跳过 ledger 判给我们（keep-ours / local-only）的 lane，
    // 所以对账时也要把这些 lane 从 expected 里剔掉，否则每轮都误报
    // "生成层缺上游行" —— 而它其实是故意不写的。
    const frozenLanes = new Set()
    for (const [k, e] of Object.entries(ledger?.entries ?? {})) {
      if (e?.owner !== 'keep-ours' && e?.owner !== 'local-only') continue
      const m = /^catalog\.builtin_rows\.(.+)$/.exec(k)
      if (m) frozenLanes.add(m[1].toUpperCase())
    }

    const expected = []
    for (const unit of Object.values(manifest.units)) {
      if (unit?.kind !== 'catalog-rows') continue
      if (frozenLanes.has(String(unit.lane ?? '').toUpperCase())) continue
      for (const r of unit.rows ?? []) expected.push(r.id)
    }
    if (expected.length) {
      if (expected.join('|') !== srcIds.join('|')) {
        const missing = expected.filter((id) => !srcIds.includes(id))
        const extra = srcIds.filter((id) => !expected.includes(id))
        if (missing.length) problems.push(`生成层缺上游行：${missing.join(', ')}`)
        if (extra.length) problems.push(`生成层多出上游没有的行：${extra.join(', ')}（本地行应放 src/local/）`)
      } else {
        notes.push(`生成层 ${srcIds.length} 行与 MANIFEST 完全一致`)
      }
    }
  } else {
    notes.push('无 upstream/MANIFEST.base.json，跳过 MANIFEST 对账（首次同步前正常）')
  }
}

// ---- 4. 本地层完整性 -----------------------------------------------------
const localRel = 'src/local/catalog-local.mjs'
const localSrc = read(localRel)
// ledger 里的键可能是大写（如 catalog.builtin_rows.ONESEARCH），不能硬编码小写取属性，
// 否则 localDeclared 永远为 []，OneSearch 锚点行完整性检查形同虚设。
const oneSearchEntry = Object.entries(ledger?.entries ?? {}).find(
  ([k, e]) => e?.owner === 'local-only' && /^catalog\.builtin_rows\./i.test(k) && k.toLowerCase().endsWith('.onesearch')
)
const localDeclared = oneSearchEntry?.[1]?.appendOnly ?? []

if (!localSrc) {
  problems.push(`缺本地层 ${localRel}`)
} else {
  for (const id of localDeclared) {
    if (!localSrc.includes(`"${id}"`)) {
      problems.push(`${localRel}: 缺少 ledger 声明的本地行 "${id}"（被覆盖了？）`)
    }
  }
  notes.push(`本地层锚点行：${localDeclared.join(', ') || '(未声明)'}`)
}

// ---- 5. 串层检查 ---------------------------------------------------------
if (genSrc && localSrc) {
  const localIds = [...localSrc.matchAll(/^\s*\["([^"]+)",/gm)].map((m) => m[1])
  for (const id of localIds) {
    if (genSrc.includes(`"${id}"`)) {
      problems.push(`${genRel} 出现了本地行 "${id}" — 生成层被串层写入`)
    }
  }
}

// ---- 6. 运行时合成可用性 -------------------------------------------------
try {
  const mod = await import(new URL('../src/catalog.mjs', import.meta.url).href)
  const rows = mod.BUILTIN_CATALOG ?? []
  const ids = mod.CATALOG_IDS ?? []
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (dupes.length) problems.push(`BUILTIN_CATALOG 有重复 id：${[...new Set(dupes)].join(', ')}`)
  notes.push(`运行时合成：${rows.length} 行 / ${ids.length} 个唯一 id`)

  for (const id of localDeclared) {
    const [lane, rid] = mod.resolveModel(id)
    if (lane !== 'onesearch' || rid !== id) {
      problems.push(`本地行 ${id} 解析错位：得到 (${lane}, ${rid})，应为 (onesearch, ${id})`)
    }
  }
  const [zLane, zId] = mod.resolveModel('beam-free')
  if (zLane !== 'opencode_zen' || zId !== 'beam-free') {
    problems.push(`上游行 beam-free 解析错位：得到 (${zLane}, ${zId})`)
  }
  // cline/poolside 前缀必须能到 Cline lane（与 Kilo 同 id 那行）
  const [cLane, cId] = mod.resolveModel('cline/poolside/laguna-s-2.1:free')
  if (cLane !== 'cline') {
    problems.push(`cline/ 前缀失效：cline/poolside/... 得到 lane=${cLane}`)
  }
} catch (e) {
  problems.push(`导入 src/catalog.mjs 失败：${e.message}`)
}

// ---- 输出 ----------------------------------------------------------------
for (const n of notes) console.log(`· ${n}`)

// advisory 未清 -> 不算绿：这些项上游已变，但手工移植还没跟上。
const pending = readJson('.sync-pending.json')
if (pending?.items?.length) {
  console.error('')
  console.error(`✗ 有 ${pending.items.length} 项上游变更尚未移植（.sync-pending.json）：`)
  for (const it of pending.items) {
    console.error(`  - ${it.unit} -> ${it.target ?? '?'}`)
    if (it.reason) console.error(`    ${it.reason}`)
  }
  console.error(`  目标 sha: ${pending.targetSha}`)
  problems.push('上游变更待人工移植')
}

if (problems.length) {
  console.error('')
  for (const p of problems) console.error(`✗ ${p}`)
  console.error(`\n✗ parity 门禁未通过（${problems.length} 项）`)
  process.exit(1)
}

console.log('\n✓ parity 门禁通过：生成层未被手改，本地层完整，未串层。')
process.exit(0)