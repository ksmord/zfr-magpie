#!/usr/bin/env node
// scripts/upstream-sync.mjs — 自动跟随上游 zfr-core。
//
//   node scripts/upstream-sync.mjs              跑完整同步（dry-run 以外的一切）
//   node scripts/upstream-sync.mjs --dry-run    只出报告，一个字节都不写
//   node scripts/upstream-sync.mjs --from upstream.json   复用 check-upstream 的结果
//   node scripts/upstream-sync.mjs --offline FILE...      不给网络，直接读本地 .rs 文件
//
// 退出码：0 = 干净（可自动合并）｜1 = 有 conflict/pending（需人工）｜2 = 出错
//
// 安全边界（三条硬锁，全部在写盘前生效）：
//   1. guard.assertWritable()  —— 只允许写 src/upstream/ 与 .upstream.json
//   2. ledger owner 判定       —— keep-ours / local-only 的项物理上不产生写入
//   3. freeze 文件             —— .sync-freeze.json 存在时整轮拒绝写
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { extract } from './lib/extract.mjs'
import { diff, renderReport } from './lib/differ.mjs'
import { renderCatalogRows, canonicalLane } from './lib/emit.mjs'
import { makeGuard, validateLedger } from './lib/guard.mjs'
import { ungzipAndUntar } from './lib/tarball.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const offlineFiles = []
{
  const i = args.indexOf('--offline')
  if (i !== -1) for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) offlineFiles.push(args[j])
}

const read = (rel, fallback = null) => {
  const p = join(ROOT, rel)
  return existsSync(p) ? readFileSync(p, 'utf8') : fallback
}
const readJson = (rel) => {
  const s = read(rel)
  if (!s) return null
  try { return JSON.parse(s) } catch { return null }
}

function die(msg, code = 2) {
  console.error(`✗ ${msg}`)
  process.exit(code)
}

// ---- 0. 前置：ledger 与 freeze -------------------------------------------
const ledger = readJson('upstream-ledger.json')
if (!ledger) die('缺 upstream-ledger.json，同步器没有裁决依据，拒绝运行。')

const ledgerErrors = validateLedger(ledger)
if (ledgerErrors.length) {
  console.error('✗ ledger 结构不合法：')
  for (const e of ledgerErrors) console.error(`  - ${e}`)
  process.exit(2)
}

const freezeRel = ledger.freezeFile ?? '.sync-freeze.json'
if (existsSync(join(ROOT, freezeRel))) {
  const why = readJson(freezeRel)
  die(`存在冻结文件 ${freezeRel}，本轮拒绝写入。原因：${why?.reason ?? '(未写)'}。人工确认后删除该文件再跑。`)
}

const guard = makeGuard(ledger, ROOT)
console.log(`✓ ledger ${Object.keys(ledger.entries).length} 条裁决，可写面：${guard.writable.join(', ')}`)

// ---- 1. 拿到上游源码 ------------------------------------------------------
async function fetchUpstreamFiles(repo, sha) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'zfr-magpie-sync',
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
  }
  // 走 API 而不是 github.com：与 scripts/ghpush.mjs 同一条通路。
  const tarballUrl = `https://api.github.com/repos/${repo}/tarball/${sha}`
  const res = await fetch(tarballUrl, { headers, redirect: 'follow', signal: AbortSignal.timeout(60000) })
  if (!res.ok) throw new Error(`拉取 tarball 失败：${res.status} ${res.statusText}`)
  // 不引第三方解压库：zlib 解 gzip，tarball.mjs 解 tar。
  const buf = Buffer.from(await res.arrayBuffer())
  return ungzipAndUntar(buf)
}


// ---- 2. 取本次要比对的两份 MANIFEST --------------------------------------
const baseManifest = readJson('upstream/MANIFEST.base.json')

let targetSha, upstreamFiles
if (offlineFiles.length) {
  targetSha = readJson('.upstream.json')?.sha ?? ledger.upstream.baselineSha
  upstreamFiles = {}
  for (const f of offlineFiles) {
    // 保留相对路径做键：只取 basename 会让 src/catalog.rs 与 tests/catalog.rs
    // 相互覆盖，后者会把前者悄悄顶掉，抽出来的语义直接错。
    const rel = f.replace(/\\/g, '/').split('/').filter(Boolean)
    const key = rel.length > 1 ? rel.slice(-2).join('/') : rel[0]
    upstreamFiles[key] = readFileSync(f, 'utf8')
  }
  console.log(`· offline 模式，读入 ${Object.keys(upstreamFiles).length} 个文件`)
} else {
  const upstreamState = readJson('.upstream.json') ?? {}
  // 允许复用 check-upstream 的结果
  const fromIdx = args.indexOf('--from')
  if (fromIdx !== -1) {
    const j = readJson(args[fromIdx + 1])
    targetSha = j?.latest ?? j?.sha
  }
  targetSha = targetSha ?? upstreamState.sha
  if (!targetSha) die('拿不到目标 sha，先跑 node scripts/check-upstream.mjs --json > upstream.json')

  if (targetSha === baseManifest?.sha) {
    console.log(`· 上游无变化（${targetSha.slice(0, 7)}），无需同步。`)
    process.exit(0)
  }

  console.log(`· 拉取上游 ${ledger.upstream.repo}@${targetSha.slice(0, 7)}`)
  try {
    upstreamFiles = await fetchUpstreamFiles(ledger.upstream.repo, targetSha)
  } catch (e) {
    die(`拉取失败：${e.message}\n  提示：网络受限时可用 --offline <local.rs> 直接喂源码。`)
  }
  console.log(`· 取到 ${Object.keys(upstreamFiles).length} 个文件`)
}

const nextManifest = extract(upstreamFiles)
nextManifest.sha = targetSha

// ---- 3. 反向抽取我们当前代码的语义（用于判断"我方是否偏离"） --------------
// 只覆盖生成层：手工维护的 constants/egress/router 不参与 hash 对账，
// 它们的偏离由 ledger 的 keep-ours 裁决兜住，而不是靠 hash 猜。
function oursManifest() {
  const src = read('src/upstream/catalog-rows.mjs')
  if (!src) return { units: {} }

  const rows = []
  const rowRe = /^\s*\["([^"]+)",\s*([^,]+),\s*(\d+),\s*(\d+),\s*(true|false),\s*(true|false)\]/gm
  let m
  while ((m = rowRe.exec(src))) {
    rows.push({
      id: m[1],
      laneRef: m[2].trim().replace(/^"|"$/g, ''),
      context_window: Number(m[3]),
      max_output: Number(m[4]),
      vision: m[5] === 'true',
      reasoning: m[6] === 'true',
    })
  }

  const laneConst = {}
  const cRe = /^const\s+([A-Z_]+)\s*=\s*"([^"]+)";/gm
  while ((m = cRe.exec(src))) laneConst[m[1]] = m[2]

  const byLane = {}
  for (const r of rows) {
    const lane = canonicalLane(laneConst[r.laneRef] ?? r.laneRef)
    ;(byLane[lane] ??= []).push({
      id: r.id, lane, context_window: r.context_window,
      max_output: r.max_output, vision: r.vision, reasoning: r.reasoning,
    })
  }

  const units = {}
  for (const [lane, rs] of Object.entries(byLane)) {
    // 与 extract.mjs 完全相同的规范化顺序与大小写，否则 hash 恒不等，
    // 上游一有变动就会被误判成 CONFLICT。
    const canon = rs.map((r) => [r.id, r.lane, r.context_window, r.max_output, r.vision, r.reasoning])
    const hash = 'sha256:' + createHash('sha256').update(JSON.stringify(canon)).digest('hex')
    units[`catalog.builtin_rows.${lane}`] = {
      kind: 'catalog-rows', lane, rows: rs, hash,
    }
  }
  return { units }
}

const ours = oursManifest()

// ---- 3.5 抽取器版本对齐 ------------------------------------------------
// base MANIFEST 是旧抽取器算的、next 是新抽取器算的，两边 hash 的定义不同，
// 直接比对会把每一条都判成"上游变了"（甚至 CONFLICT），白开一堆 PR。
// 版本不匹配时把 base 视作不存在，本轮只重建基线。
const sameExtractor = !baseManifest
  || baseManifest.extractorVersion === nextManifest.extractorVersion
const baseForDiff = sameExtractor ? baseManifest : null
if (!sameExtractor) {
  console.log(`\n· 抽取器版本从 ${baseManifest.extractorVersion ?? '?'} 升到 ${nextManifest.extractorVersion}：`)
  console.log('  旧基线不可比，本轮只重建基线，不对历史差异开待办。')
}

// ---- 4. 三方比对 ----------------------------------------------------------
const result = diff(baseForDiff, nextManifest, ours, ledger)
if (result.ledgerErrors?.length) {
  console.error('✗ ledger 校验失败：')
  for (const e of result.ledgerErrors) console.error(`  - ${e}`)
  process.exit(2)
}

const report = renderReport(result, {
  repo: ledger.upstream.repo,
  branch: ledger.upstream.branch,
  baseSha: baseManifest?.sha ?? null,
  nextSha: targetSha,
  manifestHash: nextManifest.manifestHash,
})

console.log('')
console.log(report)

if (nextManifest.unparsed?.length) {
  console.log('\n⚠ 以下块抽取失败（计入 conflict，请人工核对）：')
  for (const u of nextManifest.unparsed) console.log(`  - ${u.file}: ${u.what}${u.hint ? ` — ${u.hint}` : ''}`)
}

// ---- 5. 落盘（受 guard 保护） --------------------------------------------
const writes = []

if (!result.ok) {
  console.log(`\n⚠ 存在 ${result.blockers.length} 项待人工裁决，本轮不写生成层。`)
  console.log('  处理方式：把这些语义键补进 upstream-ledger.json 的 entries，再重跑。')
}

// advisory 项：上游变了、ledger 也说跟上游，但它是手工维护的移植实现
// （constants 的 UA 版本串、router 的重试语义…），机器不能改写。
// 关键：这类项**不能**随基线一起推进，否则这次变更会被永久标记成"已同步"，
// 以后再检测不到。所以单独落一份 pending 清单，并让 parity 门禁盯着它。
//
// 首次同步（无 base MANIFEST）例外：那时每一条都算"新增"，若照此规则
// 就永远推不动基线，会死锁。首次只建基线，历史差异不进 pending。
const isFirstSync = !baseForDiff
const advisoryPending = isFirstSync ? [] : result.applicable.filter(
  (d) => (ledger.entries[d.ledgerKey]?.emit ?? 'advisory') !== 'catalog-rows',
)
if (isFirstSync) {
  console.log('\n· 首次同步：只建立基线，不对历史差异开待办（否则会永久卡住）。')
}

if (result.ok) {
  const needCatalogRender = result.applicable.some(
    (d) => ledger.entries[d.ledgerKey]?.emit === 'catalog-rows',
  )
  if (needCatalogRender) {
    const out = renderCatalogRows(nextManifest, targetSha, {
      ledger,
      // 冻结 lane 的既有行从当前生成层反推，原样带回 —— 不传的话
      // keep-ours / local-only 的 lane 会在整文件重写时被直接抹掉。
      frozen: Object.fromEntries(
        Object.entries(ours.units)
          .filter(([, u]) => u?.kind === 'catalog-rows')
          // 用 canonicalLane 归一，与 renderCatalogRows 里的 laneKey 对齐；
          // 直接用 toLowerCase() 会在 `groq_free` 这类带下划线的 lane 上错位。
          .map(([, u]) => [canonicalLane(u.lane), u.rows]),
      ),
    })
    const rel = 'src/upstream/catalog-rows.mjs'
    writes.push({ rel, abs: guard.assertWritable(rel), content: out })
  }

  // 状态文件：只有 advisory 全空时才推进 .upstream.json 的基线。
  if (advisoryPending.length === 0) {
    const stateRel = '.upstream.json'
    const prevState = readJson(stateRel) ?? {}
    const nextState = {
      ...prevState,
      repo: ledger.upstream.repo,
      branch: ledger.upstream.branch,
      sha: targetSha,
      checkedAt: new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
      manifestHash: nextManifest.manifestHash,
      extractorVersion: nextManifest.extractorVersion,
      blobs: Object.fromEntries(
        Object.entries(nextManifest.files ?? {}).map(([k, v]) => [k, v.blob]),
      ),
    }
    writes.push({
      rel: stateRel,
      abs: guard.assertWritable(stateRel),
      content: JSON.stringify(nextState, null, 2) + '\n',
    })

    const baseRel = 'upstream/MANIFEST.base.json'
    mkdirSync(join(ROOT, 'upstream'), { recursive: true })
    writes.push({
      rel: baseRel,
      abs: guard.assertWritable(baseRel),
      content: JSON.stringify({ ...nextManifest, syncedFrom: targetSha }, null, 2) + '\n',
    })
  } else {
    console.log(`\n⚠ ${advisoryPending.length} 项 advisory 待人工移植，基线本轮不推进：`)
    for (const d of advisoryPending) console.log(`  - ${d.unit} -> ${ledger.entries[d.ledgerKey]?.target ?? '?'}`)
    console.log('  这些文件是手工维护的移植实现，机器不改写。处理完再重跑，基线才会前进。')

    const pendRel = '.sync-pending.json'
    writes.push({
      rel: pendRel,
      abs: guard.assertWritable(pendRel),
      content: JSON.stringify({
        targetSha,
        detectedAt: new Date().toISOString(),
        items: advisoryPending.map((d) => ({
          unit: d.unit,
          ledgerKey: d.ledgerKey,
          target: ledger.entries[d.ledgerKey]?.target ?? null,
          reason: ledger.entries[d.ledgerKey]?.reason ?? null,
        })),
      }, null, 2) + '\n',
    })
  }
}

if (dryRun) {
  console.log(`\n· dry-run：将写入 ${writes.length} 个文件，未实际写入。`)
  for (const w of writes) console.log(`  - ${w.rel} (${w.content.length} bytes)`)
  process.exit(result.ok ? 0 : 1)
}

if (!writes.length) {
  console.log('\n· 没有需要写入的文件。')
  process.exit(result.ok ? 0 : 1)
}

for (const w of writes) {
  writeFileSync(w.abs, w.content, 'utf8')
  console.log(`✓ 写入 ${w.rel}`)
}

// 报告落盘（供 PR 描述用）
const reportRel = 'upstream/SYNC-REPORT.md'
try {
  writeFileSync(guard.assertWritable(reportRel), report + '\n', 'utf8')
  console.log(`✓ 写入 ${reportRel}`)
} catch (e) {
  console.log(`· 报告未落盘：${e.message}`)
}

console.log(`\n下一步：npm run check && npm test && node scripts/verify-parity.mjs`)
process.exit(result.ok ? 0 : 1)