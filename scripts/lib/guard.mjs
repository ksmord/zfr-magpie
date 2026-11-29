// scripts/lib/guard.mjs — 写入白名单 / 黑名单守卫。
// 同步器只能碰 ledger.layers.generated 与 layers.state 里的路径；
// patches/ 与 local/ 在脚本层面是硬拒绝，抛错即退出，不留半成品。
import { resolve, sep, isAbsolute } from 'node:path'

export class GuardViolation extends Error {
  constructor(path, why) {
    super(`GUARD: 拒绝写入 ${path} — ${why}`)
    this.name = 'GuardViolation'
    this.path = path
    this.why = why
  }
}

/** 归一：统一分隔符、去掉 `.` 段、**折叠 `..` 段**，保留结尾斜杠以区分"目录"与"文件"。
 *  折叠是必须的：`src/upstream/../local/x` 若原样保留，`underDir(p,'src/upstream')`
 *  会因前缀匹配把它判成可写，实际却落在 `src/local/` —— 白名单被 `..` 绕过。
 *  纯词法折叠，不碰文件系统；越到根外的 `..` 保留在头部，由 escapesRoot 兜底。 */
const norm = (p) => {
  const raw = String(p).split(sep).join('/')
  const trailing = raw.endsWith('/')
  const out = []
  for (const s of raw.split('/')) {
    if (s === '' || s === '.') continue
    if (s === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop()
      else out.push('..')
    } else out.push(s)
  }
  const joined = out.join('/')
  return trailing && joined ? joined + '/' : joined
}

/** 越界判定：绝对路径，或归一后仍以 `..` 段开头/包含。
 *  只看 `p.startsWith('..')` 有两个漏洞：
 *    1) `.hidden.mjs` 这种合法文件名被误杀；
 *    2) `a/../../etc/x` 不以 `..` 开头，却能穿到仓库外。
 *  按路径段判，两条都堵住。 */
const escapesRoot = (p) => {
  if (isAbsolute(p)) return true
  const segs = p.split('/')
  let depth = 0
  for (const s of segs) {
    if (s === '..') {
      depth--
      if (depth < 0) return true
    } else if (s !== '.' && s !== '') depth++
  }
  return false
}

/** 判断 `target` 是否落在 `dir` 前缀内（目录边界敏感，防 src/localX 冒充 src/local）。 */
export function underDir(target, dir) {
  const t = norm(target).replace(/\/+$/, '')
  const d = norm(dir).replace(/\/+$/, '')
  return t === d || t.startsWith(d + '/')
}

export function makeGuard(ledger, root) {
  const generated = (ledger.layers?.generated ?? []).map(norm)
  const state = (ledger.layers?.state ?? []).map(norm)
  const patches = (ledger.layers?.patches ?? []).map(norm)
  const local = (ledger.layers?.local ?? []).map(norm)

  const writable = [...generated, ...state]

  /** 同步器唯一合法写入面。 */
  function assertWritable(relPath) {
    const p = norm(relPath)
    if (escapesRoot(p)) {
      throw new GuardViolation(relPath, '绝对路径或越界路径')
    }
    if (patches.some((d) => underDir(p, d))) {
      throw new GuardViolation(relPath, '位于 patches 层，同步器永不写入')
    }
    if (local.some((d) => underDir(p, d))) {
      throw new GuardViolation(relPath, '位于 local 层，同步器永不写入')
    }
    const ok = writable.some((d) => (d.endsWith('/') ? underDir(p, d) : p === d))
    if (!ok) {
      throw new GuardViolation(relPath, `不在可写白名单内（${writable.join(', ')}）`)
    }
    // 第二道保险：词法归一之后，再用真实 resolve 确认落点仍在 root 之内。
    // 万一 norm 的分隔符/.. 处理将来被改动出漏，这一道挡住"归一正确但落点出界"。
    const abs = resolve(root, p)
    const rootAbs = resolve(root)
    if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) {
      throw new GuardViolation(relPath, `落点越过仓库根：${abs}`)
    }
    return abs
  }

  /** 只读解析：只拦绝对路径/越界路径，不做分层校验。
   *  同步器本身不主动读 local/、patches/（它只读生成层与状态文件），
   *  所以这里不按层拒绝——保留给外部调用读取任意仓库内文件。 */
  function assertReadable(relPath) {
    const p = norm(relPath)
    if (escapesRoot(p)) {
      throw new GuardViolation(relPath, '绝对路径或越界路径')
    }
    return resolve(root, p)
  }

  return { assertWritable, assertReadable, writable, patches, local }
}

/** ledger 自身的结构校验：owner 必须是四种之一，关键字段必须齐。 */
const OWNERS = new Set(['adopt-upstream', 'keep-ours', 'keep-ours-plus-upstream', 'local-only'])

export function validateLedger(ledger) {
  const errs = []
  if (ledger?.ledgerVersion !== 1) errs.push('ledgerVersion 必须为 1')
  const entries = ledger?.entries
  if (!entries || typeof entries !== 'object') {
    errs.push('缺少 entries')
    return errs
  }
  for (const [key, e] of Object.entries(entries)) {
    if (!OWNERS.has(e?.owner)) errs.push(`${key}: owner 非法 "${e?.owner}"`)
    if (e?.owner === 'adopt-upstream' && !e?.source) errs.push(`${key}: adopt-upstream 缺 source`)
    if (e?.owner === 'adopt-upstream' && !e?.target) errs.push(`${key}: adopt-upstream 缺 target`)
    if (e?.owner === 'local-only' && !e?.target) errs.push(`${key}: local-only 缺 target`)
    if (e?.owner === 'keep-ours-plus-upstream' && !Array.isArray(e?.preserve)) {
      errs.push(`${key}: keep-ours-plus-upstream 必须有 preserve[] 数组`)
    }
    if (!e?.reason) errs.push(`${key}: 缺 reason（每条裁决都要写清为什么）`)
  }
  return errs
}