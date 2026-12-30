# Architecture

## 分层

```text
Skill (judgment)
  -> generic CLI (policy, gates, commit, receive / explicit merge, fast-forward push)
  -> optional host adapter (host workflow, review, locks) [lives outside this product]
  -> local policy (paths, branches, scopes, gates)
```

公共核心不读取宿主路径、不调用宿主脚本，也不解释宿主专属参数。可选宿主适配器在自己的仓库中导入 `src/index.mjs`，把本地的语义审阅与提交流程映射到通用 `--reviewed`、`--owned-manifest`、`extraLocks`、`stateDir` 和 `commitPrefix`。

`package.json` 是版本来源；`git-workflow --version`、`CHANGELOG.md` 与 `skills/triaging-local-git-changes/SKILL.md` 的 `metadata.version` 必须一致，由 `tests/public-surface.test.mjs` 守卫。人类安装与恢复步骤放在 README／quick start，Agent 判断与安全规则放在 Skill，两者不以互相复制来保持同步。

## 核心不变量

1. 运行时无模型调用；语义判断在进入 `sync` 前完成。
2. 提交前 index 必须干净；默认只暂存 scope 命中的精确路径；传入 owned manifest 时进一步收窄为 `scope ∩ manifest`。
3. 门禁对项目 scope 默认必需，且在无新改动时也运行，防止用 `--push` 绕过。
4. 推送只做 non-force、fast-forward；分叉返回阻塞状态。
5. 接收默认只做 fast-forward；显式 `--merge` 才允许为分叉创建一次普通合并提交（只 merge，不 rebase／force，冲突自动中止）；入站路径与本地脏工作重叠时停下，不覆盖本地工作。
6. 未跟踪文件默认不收。
7. 锁与状态在策略配置的状态目录，不进入工作树。
8. owned manifest 以 `base_head` 祖先关系、基线 blob、工作树 SHA-256、门禁后重校验与 index blob 五层条件证明内容归属；失配返回 `FOREIGN_CHANGE_DETECTED`，不猜 hunk 归属。
9. 单 scope `sync` 保持最小安全原语；需要把跨目录的一次维护变更记为一个 commit 时，使用策略中显式声明的 `bundles` 与 `sync-bundle`。bundle 先证明组件 scope 互不重叠、逐一跑完全部门禁，再统一暂存和提交；它只改变提交分组，不放宽任何 scope 或归属规则。

## 宿主适配器接口（可选，宿主侧）

宿主适配器在自己的仓库中导入本产品 `src/index.mjs`，可调用 `loadPolicy`、`generateOwnedManifest`、`planSync`、`syncRepo`、`pushRepo`、`receiveRepo`、`readState`。

- `syncRepo` 接受 `extraLocks`，供宿主注入自己的协调锁；接受 `ownedManifest`，供宿主透传会话归属清单；接受 `commitPrefix`，供宿主指定提交信息前缀，默认值为 `git-workflow`；
- `receiveRepo` 接受 `extraLocks` 与 `merge`（默认 `false`）；`merge` 为真时分叉可创建合并提交，冲突返回 `blocked_conflict`；
- 策略必须显式声明 `state_dir`；兼容旧宿主策略时，`loadPolicy` 接受 `defaultStateDir`，`generateOwnedManifest`、`planSync`、`commitScoped`、`syncRepo`、`pushRepo`、`receiveRepo` 接受 `stateDir` 并把它传给这一默认值。核心不识别宿主仓库名或路径；
- 适配器保留自己的策略默认路径、审阅证明与错误码映射，不复制核心逻辑。
