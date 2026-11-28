# 上游同步机制

本仓库是 [zfr-core](https://github.com/wayne091106-hash/zfr-core) 的**移植**，不是 fork。
上游是 Rust，我们是纯 JS；两棵树零共享文件，`git merge` 拿不到 base，只会把 `.rs` 原样堆进来。
所以同步走**语义层三方比对**，而不是行级合并。

## 三层分区

| 层 | 路径 | 谁写 | 同步器能碰吗 |
|---|---|---|---|
| 生成层 | `src/upstream/` | `scripts/upstream-sync.mjs` | ✅ 只能写这里 |
| 状态 | `.upstream.json`、`upstream/`、`.sync-pending.json` | 同步器 | ✅ |
| 补丁层 | `src/patches/` | 人 | ❌ 硬拒绝 |
| 本地层 | `src/local/` | 人 | ❌ 硬拒绝 |

`src/catalog.mjs` 是合成器，只做 `[...UPSTREAM_ROWS, ...ONESEARCH_ROWS]`，本身不持有一行数据。

## 归属裁决：upstream-ledger.json

每条语义键一个 owner，四种取值：

| owner | 上游变了之后 |
|---|---|
| `adopt-upstream` | 直接采纳，写生成层 |
| `keep-ours` | 只在报告里提示，**一个字节都不写** |
| `keep-ours-plus-upstream` | 新增项合入，`preserve[]` 里列的部分锁死 |
| `local-only` | 同步器连读都不读 |

`emit` 字段决定落盘方式：
- `catalog-rows` → 渲染 `src/upstream/catalog-rows.mjs`
- 其它（`advisory`）→ **只进报告**，因为那些文件是手工移植实现，机器改写只会毁掉它们

## 日常操作

```sh
npm run upstream      # 只比对 sha，看有没有更新
npm run sync:dry      # 完整跑一遍，出报告，不写任何文件
npm run sync          # 真同步
npm run parity        # 门禁：生成层未被手改 / 本地层完整 / 未串层
npm run gate          # check + test + parity 全套
```

离线/网络受限时直接喂源码：

```sh
node scripts/upstream-sync.mjs --offline path/to/catalog.rs --dry-run
```

## 四道锁

1. **白名单守卫**（`scripts/lib/guard.mjs`）：只放行 `src/upstream/` 与状态文件；
   `src/local/`、`src/patches/`、`src/catalog.mjs` 一律抛 `GuardViolation`。
2. **owner 判定**：`keep-ours` / `local-only` 在 `differ.mjs` 里 `continue`，物理上不产生写入。
3. **lane 剔除**：`local-only` 的 lane 从上游语义面整体移除，兜底键抢不走 ONESEARCH。
4. **门禁锁**（`scripts/verify-parity.mjs`）：指纹对账 + 串层检查 + 运行时实测，
   任何一条不满足就让 CI 变红。

## 基线推进的规则

`adopt-upstream` 项自动写；`advisory` 项机器改不了，**基线就不推进** ——
否则这次变更会被永久标记成"已同步"，以后再也检测不到。
这类项会落到 `.sync-pending.json`，门禁盯着它，清空后基线才前进。

首次同步（无 base MANIFEST）例外：只建基线，不对历史差异开待办，否则会死锁。

## 首次落地步骤

```sh
# 1. 建立基线（这一步会把上游当前 sha 的语义快照落到 upstream/MANIFEST.base.json）
GITHUB_TOKEN=<token> node scripts/upstream-sync.mjs --dry-run   # 先看一眼
GITHUB_TOKEN=<token> node scripts/upstream-sync.mjs             # 确认无误再跑

# 2. 门禁
npm run gate

# 3. 提交生成层与状态文件（src/local/ 与 src/patches/ 不该有 diff）
git add src/upstream upstream .upstream.json src/catalog.mjs src/local package.json
git commit -m "chore(upstream): 建立同步基线 a8f6cd"
```

## GitHub Actions

`.github/workflows/upstream-watch.yml` 每天 03:17 跑一次，也可手动触发（带 `dry_run` 开关）。

**必须配 `SYNC_PAT`**：`GITHUB_TOKEN` 开的 PR 不会触发其它 workflow，
CI 不会跟着跑。建一个 fine-grained PAT，只给本仓库 `Contents: RW` + `Pull requests: RW`，
存进 `secrets.SYNC_PAT`。

没配也能工作，PR 照开，只是 CI 要手动点一下。

## 待办项怎么清

同步后如果出现 `.sync-pending.json`：

```sh
cat .sync-pending.json     # 看哪几项上游变了、该改哪个文件
```

逐条改对应的手工文件（`src/constants.mjs` 的 UA 串、`src/router.mjs` 的重试语义…），
改完删掉 `.sync-pending.json`，重跑 `npm run sync` —— 基线才会推进。