#!/usr/bin/env node
// scripts/ghpush-parallel.mjs — ghpush 的并发版。
//
// 为什么需要它：ghpush 串行 POST 每个 blob，40+ 个文件就是 40+ 次
// 跨洋往返，在手机上直接撞宿主的命令超时。Git Data API 的 blob 创建
// 互相独立、天然幂等，完全可以并发——这里只改这一处，其余（tree /
// commit / ref PATCH 的顺序保证）与 ghpush 完全一致。
//
// 用法与 ghpush 相同：
//   node scripts/ghpush-parallel.mjs <owner> <repo> <branch> <root> <message> <file...>
//     [--delete path] [--noop] [--force] [--concurrency N]
import { readFileSync, existsSync } from 'node:fs'

const args = process.argv.slice(2)
const opt = { noop: false, force: false, concurrency: 8 }
const files = []
const dels = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--noop') opt.noop = true
  else if (a === '--force') opt.force = true
  else if (a === '--delete') dels.push(args[++i])
  else if (a === '--concurrency') opt.concurrency = Math.max(1, Number(args[++i]) || 8)
  else files.push(a)
}
const [owner, repo, branch, root, message] = files.splice(0, 5)
if (!owner || !repo || !branch || !root || !message || !files.length) {
  console.error('usage: ghpush-parallel <owner> <repo> <branch> <root> <message> <file...> [--delete p] [--noop] [--force]')
  process.exit(2)
}

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim()
  const xml = '/data/data/com.ai.assistance.operit.kong/shared_prefs/env_preferences.xml'
  if (existsSync(xml)) {
    const m = readFileSync(xml, 'utf8').match(/name="GITHUB_TOKEN">([^<]+)</)
    if (m) return m[1].trim()
  }
  return null
}

const TOKEN = token()
if (!TOKEN) { console.error('no GITHUB_TOKEN'); process.exit(2) }
const API = 'https://api.github.com'
const H = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'zfr-magpie-ghpush',
  'Content-Type': 'application/json',
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function api(path, { method = 'GET', body } = {}) {
  const retryable = new Set([429, 502, 503, 504])
  let lastErr
  for (let attempt = 0; attempt <= 5; attempt++) {
    try {
      const res = await fetch(API + path, {
        method,
        headers: H,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      })
      const text = await res.text()
      if (res.ok) return text ? JSON.parse(text) : null
      const err = new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`)
      err.status = res.status
      const ra = Number(res.headers.get('retry-after'))
      err.retryAfter = Number.isFinite(ra) ? Math.min(ra * 1000, 30000) : null
      throw err
    } catch (e) {
      lastErr = e
      const st = e.status || 0
      const idempotent = method === 'GET'
      const canRetry = idempotent ? st === 0 || retryable.has(st) || st >= 500 : retryable.has(st) || st === 0
      if (!canRetry || attempt === 5) throw e
      await sleep(e.retryAfter ?? Math.min(1000 * 2 ** attempt, 16000))
    }
  }
  throw lastErr
}

const enc = encodeURIComponent
const repoPath = `/repos/${enc(owner)}/${enc(repo)}`

const ref = await api(`${repoPath}/git/ref/heads/${enc(branch)}`)
const baseSha = ref.object.sha
const baseCommit = await api(`${repoPath}/git/commits/${baseSha}`)
console.log(`base  ${branch} ${baseSha.slice(0, 8)}`)

// 并发建 blob。顺序由最后 tree 数组里的顺序决定，与完成先后无关。
const todo = []
for (const rel of files) {
  const abs = rel.startsWith('/') ? rel : `${root.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}`
  if (!existsSync(abs)) { console.error(`missing ${abs}`); process.exit(1) }
  todo.push({ rel: rel.replace(/^\/+/, ''), abs })
}

const results = new Array(todo.length)
let next = 0
let done = 0
async function worker() {
  for (;;) {
    const i = next++
    if (i >= todo.length) return
    const { rel, abs } = todo[i]
    const buf = readFileSync(abs)
    const binary = buf.subarray(0, 8000).includes(0)
    const blob = await api(`${repoPath}/git/blobs`, {
      method: 'POST',
      body: binary
        ? { content: buf.toString('base64'), encoding: 'base64' }
        : { content: buf.toString('utf8'), encoding: 'utf-8' },
    })
    results[i] = { path: rel, mode: '100644', type: 'blob', sha: blob.sha }
    done++
    if (done % 10 === 0 || done === todo.length) console.log(`blob  ${done}/${todo.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(opt.concurrency, todo.length) }, worker))

const tree = [...results]
for (const p of dels) {
  tree.push({ path: p, mode: '100644', type: 'blob', sha: null })
  console.log(`del   ${p}`)
}

const newTree = await api(`${repoPath}/git/trees`, {
  method: 'POST',
  body: { base_tree: baseCommit.tree.sha, tree },
})
if (newTree.sha === baseCommit.tree.sha) {
  console.log('changed false — nothing to commit')
  process.exit(0)
}
if (opt.noop) {
  console.log(`changed true  tree ${newTree.sha.slice(0, 8)} (--noop, not committed)`)
  process.exit(0)
}

const commit = await api(`${repoPath}/git/commits`, {
  method: 'POST',
  body: { message, tree: newTree.sha, parents: [baseSha] },
})
await api(`${repoPath}/git/refs/heads/${enc(branch)}`, {
  method: 'PATCH',
  body: { sha: commit.sha, force: opt.force },
})
console.log(`commit ${commit.sha}`)
console.log(`https://github.com/${owner}/${repo}/commit/${commit.sha}`)