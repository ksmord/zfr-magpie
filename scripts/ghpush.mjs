#!/data/data/com.termux/files/usr/bin/env node
// ghpush — atomic multi-file push to GitHub over the REST API.
// Works where `git push` cannot: github.com blocked, api.github.com reachable.
//
//   ghpush <owner> <repo> <branch> <local_root> <message> <file...> [--delete p]
//   ghpush --noop ...    check what would change without committing
//
// Token: $GITHUB_TOKEN, else the Operit env_preferences.xml entry.
import { readFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = { noop: false, force: false };
const pos = [];
const dels = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--noop') opt.noop = true;
  else if (a === '--force') opt.force = true;
  else if (a === '--delete') dels.push(args[++i]);
  else pos.push(a);
}
const [owner, repo, branch, root, message, ...files] = pos;
if (!owner || !repo || !branch || !root || !message || (files.length === 0 && dels.length === 0)) {
  console.error('usage: ghpush <owner> <repo> <branch> <local_root> <message> <file...> [--delete path] [--noop]');
  process.exit(2);
}

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  const xml = '/data/data/com.ai.assistance.operit.kong/shared_prefs/env_preferences.xml';
  if (existsSync(xml)) {
    const m = readFileSync(xml, 'utf8').match(/name="GITHUB_TOKEN">([^<]+)</);
    if (m) return m[1].trim();
  }
  return null;
}

const TOKEN = token();
if (!TOKEN) { console.error('no GITHUB_TOKEN'); process.exit(2); }
const API = 'https://api.github.com';
const H = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'ghpush',
  'Content-Type': 'application/json',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = 'GET', body } = {}) {
  const retryable = new Set([429, 502, 503, 504]);
  let lastErr;
  for (let attempt = 0; attempt <= 4; attempt++) {
    try {
      const res = await fetch(API + path, {
        method,
        headers: H,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (res.ok) return text ? JSON.parse(text) : null;
      const err = new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
      err.status = res.status;
      const ra = Number(res.headers.get('retry-after'));
      err.retryAfter = Number.isFinite(ra) ? Math.min(ra * 1000, 30000) : null;
      throw err;
    } catch (e) {
      lastErr = e;
      const st = e.status || 0;
      const idempotent = method === 'GET';
      const canRetry = idempotent ? st === 0 || retryable.has(st) || st >= 500 : retryable.has(st);
      if (!canRetry || attempt === 4) throw e;
      await sleep(e.retryAfter ?? Math.min(1000 * 2 ** attempt, 16000));
    }
  }
  throw lastErr;
}

const enc = encodeURIComponent;
const repoPath = `/repos/${enc(owner)}/${enc(repo)}`;

const ref = await api(`${repoPath}/git/ref/heads/${enc(branch)}`);
const baseSha = ref.object.sha;
const baseCommit = await api(`${repoPath}/git/commits/${baseSha}`);
console.log(`base  ${branch} ${baseSha.slice(0, 8)}`);

const tree = [];
for (const rel of files) {
  const abs = rel.startsWith('/') ? rel : `${root.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}`;
  if (!existsSync(abs)) { console.error(`missing ${abs}`); process.exit(1); }
  const buf = readFileSync(abs);
  const binary = buf.subarray(0, 8000).includes(0);
  const blob = await api(`${repoPath}/git/blobs`, {
    method: 'POST',
    body: binary
      ? { content: buf.toString('base64'), encoding: 'base64' }
      : { content: buf.toString('utf8'), encoding: 'utf-8' },
  });
  tree.push({ path: rel.replace(/^\/+/, ''), mode: '100644', type: 'blob', sha: blob.sha });
  console.log(`blob  ${rel.padEnd(36)} ${blob.sha.slice(0, 8)} ${binary ? 'bin' : 'txt'}`);
}
for (const p of dels) {
  tree.push({ path: p, mode: '100644', type: 'blob', sha: null });
  console.log(`del   ${p}`);
}

const newTree = await api(`${repoPath}/git/trees`, {
  method: 'POST',
  body: { base_tree: baseCommit.tree.sha, tree },
});
if (newTree.sha === baseCommit.tree.sha) {
  console.log('changed false — nothing to commit');
  process.exit(0);
}
if (opt.noop) {
  console.log(`changed true  tree ${newTree.sha.slice(0, 8)} (--noop, not committed)`);
  process.exit(0);
}

const commit = await api(`${repoPath}/git/commits`, {
  method: 'POST',
  body: { message, tree: newTree.sha, parents: [baseSha] },
});
await api(`${repoPath}/git/refs/heads/${enc(branch)}`, {
  method: 'PATCH',
  body: { sha: commit.sha, force: opt.force },
});
console.log(`commit ${commit.sha}`);
console.log(`https://github.com/${owner}/${repo}/commit/${commit.sha}`);
