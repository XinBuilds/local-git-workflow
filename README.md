# local-git-workflow

[English](README.en.md) | [English quick start](docs/quickstart.md)

可移植的本地 Git 工作流工具：先只读盘点改动，再由策略决定哪些 tracked 改动可以经过门禁提交、何时允许接收（默认快进，或显式合并一次）与快进推送。它不执行项目待办、不写业务代码，也不调用 AI 模型。

## 组成

- `bin/git-workflow.mjs`：通用 CLI，提供 `triage`、`sync`、`push`、`receive`、`status`、`manifest`、`doctor`；
- `src/`：零运行时依赖的通用核心；
- `skills/triaging-local-git-changes/`：唯一公开 Skill，写 Agent 的判断与恢复规则；与 CLI 同版本发布；
- `examples/`：单仓库与多仓库配置示例。
- `scripts/install.mjs`：通用安装器与 `--check` 环境诊断。
- `docs/quickstart.md`：英文首次使用步骤；中文步骤见下方「首次使用」。

## 要求

- Node.js 20+
- Git
- 支持平台：macOS、Linux。Windows 10/11 + Git for Windows 是未实测的目标平台，不声明支持；GitHub Actions 的 `windows-latest` × Node 20/22 已通过 Product tests 与安装 smoke，但不等同于 Windows 10/11 实机验证。

## 安装

```bash
node scripts/install.mjs
```

先检查环境与当前安装状态（只读，不写入）：

```bash
node scripts/install.mjs --check
```

默认创建：

- POSIX：`~/.local/bin/git-workflow` 软链到 `bin/git-workflow.mjs`，`~/.agents/skills/triaging-local-git-changes` 软链到 Skill 目录；
- Windows（目标平台，尚未完成真机验证）：`%USERPROFILE%\.local\bin\git-workflow.cmd` shim 与 `%USERPROFILE%\.agents\skills\triaging-local-git-changes` 目录 junction；不要求管理员权限创建文件软链。

可用 `--bin-dir <dir>`、`--skills-dir <dir>`、`--no-bin`、`--no-skill`、`--json` 调整；`node scripts/install.mjs --help` 列出全部选项。安装器先完整预检，再一次性写入；如果目标已是普通文件或非受管目录，它会拒绝覆盖，报告 `Problem`、`Changed: nothing`、`Next`，你移动或备份该路径后重跑即可。安装完成后把 bin 目录加入 `PATH`（或按输出提示操作），再运行诊断。

## 环境诊断

```bash
git-workflow --version
git-workflow doctor [--policy git-workflow.config.json] [--json]
```

`--version` 显示 CLI 版本，`--version --json` 返回 `{ command: "version", version }`；该版本与 `package.json` 和随包 Skill 的 `metadata.version` 一致，由测试守卫。`doctor` 是只读检查：验证 Node.js 20+、Git、当前平台状态；传入 `--policy`（或当前目录存在 `git-workflow.config.json`）时也验证策略文件。Windows 显示为目标支持、尚未完成 Windows 10/11 实机验证；`windows-latest` CI 通过不改变不支持 Windows 的公开口径。

## 首次使用与失败恢复

先为目标仓库准备策略文件：把 `examples/single-repo.config.json` 复制到仓库根并命名为 `git-workflow.config.json`，按自己的仓库键、远程与门禁修改；下面的命令以示例里的 `app` 为例。也可以把策略放在其他路径并用 `--policy <path>` 指定。

```bash
# 1. 安装并确认版本与环境
node scripts/install.mjs
git-workflow --version
node scripts/install.mjs --check
git-workflow doctor
git-workflow doctor --policy git-workflow.config.json

# 2. 只读预览：不写 Git、状态、锁或远端
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --plan --json

# 3. 读过 diff、门禁与阻塞后，显式提交
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --reviewed --json

# 4. 只有确实需要推送时才显式传入 --push
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --reviewed --push --json
```

普通非 JSON CLI 命令（含 `triage`）失败时会打印三段：`Error` 说明发生了什么，`Changed` 说明实际改动或无法证明未改动，`Next` 给出下一步；`doctor` 与 `install --check` 则以只读检查项、`Changed: nothing` 和 `Next` 报告环境；`--json` 模式保留结构化结果。非零退出或阻塞状态都不算完成。

恢复时先做只读检查，再决定是否重跑：

- 先读 `Error` / `Changed` / `Next`，必要时用 `git-workflow doctor`、`node scripts/install.mjs --check`、`git-workflow sync ... --plan --json` 或 `git-workflow triage --json <repo>` 定位；不要清锁、清索引或直接重试写操作。
- `REVIEW_REQUIRED`：先读实际 diff、仓库说明与门禁，确认在本轮授权范围内后再加 `--reviewed`。
- `INDEX_NOT_CLEAN` / `ACTIVE_LOCK` / `LOCKED`：保留已有暂存、锁与操作标记，等待或报告，不擅自清空。
- `FOREIGN_CHANGE_DETECTED` 或同一文件被另一会话改动：停下并报告路径；不猜 hunk，不把他人 WIP 包进自己的 manifest。
- 门禁或 hook 失败：修复根因；不要用 `--no-verify`，也不要改弱测试或门禁来制造通过。
- `blocked_conflict`：按报告判断合并是否已自动中止；若中止失败或 `Changed` 未核验，先检查 Git 操作标记与索引，不要声称工作区干净。
- 远端分叉或网络不可达：保留本地提交并报告；不 force push。只有明确要合并远端历史时才使用 `receive --merge`。
- 未分类错误或 `Changed: not verified`：先检查 Git 状态、暂存区、操作标记与远端，再决定下一步。

## 命令

```bash
# 只读盘点，不 fetch、不暂存、不提交
git-workflow triage --json /path/to/repo

# 只读预览 scope 计划；不写 Git／状态／锁／门禁／远端
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --plan --json

# 显式同步一个 scope；没有 --reviewed 不进入 Git 写路径
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --reviewed [--plan] [--push] [--json]

# 把策略里显式声明的多个 scope 作为一次维护提交；全部组件门禁先通过，再统一暂存与提交
git-workflow sync-bundle --policy git-workflow.config.json \
  --bundle maintenance --owned-manifest session-owned.json --reviewed --json

# 仅从显式路径生成会话归属清单（schema v1）
git-workflow manifest --policy git-workflow.config.json \
  --repo app --scope project --session-id <id> \
  --path <repo-relative-posix-path> [--out session-owned.json] [--json]

# 查看环境诊断（只读）
git-workflow doctor [--policy git-workflow.config.json] [--json]

# scope 混有他会话 WIP 时，只提交本会话 manifest 中且哈希匹配的路径
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --owned-manifest session-owned.json --reviewed [--json]

# 只推送已经提交的分支历史，不暂存、不提交、不碰脏工作区
git-workflow push --policy git-workflow.config.json --repo app --reviewed [--json]

# 快进接收其他设备已提交的历史；不改写、不合并，冲突路径直接停下
git-workflow receive --policy git-workflow.config.json --repo app [--json]

# 历史分叉时显式接收：只创建一次合并提交，不 rebase、不 force；冲突自动中止
git-workflow receive --policy git-workflow.config.json --repo app --merge [--json]

# 查看最近一次成功事件
git-workflow status --policy git-workflow.config.json [--json]

```

## 策略边界

- `schema_version: 2`；
- `state_dir`：必填；相对策略文件的状态目录，锁与状态只写在这里；`state_dir`、仓库 `root`、scope `cwd` 与 manifest 路径统一使用相对 POSIX `/` 路径，盘符和反斜杠会被拒绝；
- `repos`：任意仓库键 → 独立 `root`、`remote`、`push_branches`、可选 `commit_branches`，项目仓库可声明默认 `project`；`commit_branches` 缺省回退 `push_branches`；
- `scopes`：`<repo>-<scope>` 命中路径；项目 scope 默认必须有门禁，可用 `gate_required: false` 显式豁免；
- `gates`：按 scope／project 声明的 argv 命令；cwd 默认仓库根，可用 scope `cwd` 覆盖。
- `bundles`（可选）：命名一次维护提交包含的 `repo` 与 `parts`；每个 part 引用一个现有 scope（project scope 还需 project）。bundle 只负责把多个 scope 合成一个 Git commit，不替代任何组件 scope 的 include／exclude、门禁或归属验证。

行为边界：

- 只暂存当前仓库、当前 scope 的精确路径，不运行 `git add -A`；
- `sync-bundle` 是单 scope `sync` 之上的显式维护入口：同一 repo 的所有组件 scope 先完成候选计算与门禁，任一失败则零暂存、零提交；全部通过后只提交一次，消息为 `<prefix>: <repo> bundle <bundle>`。同一路径命中多个组件 scope 时以 `BUNDLE_SCOPE_OVERLAP` 阻断。`manifest --bundle` 可为一个 bundle 生成 owned manifest；
- 可选 `--owned-manifest <path>` 把候选进一步收窄为 `scope ∩ manifest`；清单记录 `session_id`、`base_head` 和每个路径的前后 SHA-256。控制器在门禁前后校验工作树哈希，暂存后再核对 index blob；任一不符返回 `FOREIGN_CHANGE_DETECTED`，不提交、不改动其他脏文件；
- **单写者**：同一工作树／分支同一时间只让一个写入会话负责；并行 Agent 使用隔离 worktree 或分支。共享 scope 混有他会话 WIP 时，只提交经审阅的本会话 manifest 路径；同一文件有他会话改动就停下并留给他方；
- 清单显式列出的未跟踪新文件允许提交，不需要 `allow_untracked`；清单不列出的未跟踪文件仍保持不动；
- 未传 manifest 时，未跟踪文件默认不收；只有 `include`、`allow_untracked` 同时命中且未被 `exclude` 排除才可加入；
- hooks 与 gates 是目标仓库内的可执行代码，会运行项目脚本；只对可信仓库使用。正常路径必须运行它们，不用 `--no-verify`，也不改弱测试、hooks 或 gates 来制造通过；
- `--plan` 只读：不写 Git、控制器状态、锁或远端，也不运行 gates；只列出候选、延后路径和已知阻塞，不声称 gates 已通过；`--plan --push` 退出 2；
- `sync` 与 `push` 分离：本地提交检查 `commit_branches`，推送只检查 `push_branches`；`--push` 必须显式传入，调用 Skill 或 `sync` 不隐含 push；`push` 只发布已提交历史，不暂存、不修改脏工作区；
- 推送只允许快进；远端领先或分叉返回 `blocked_remote`，push 本身不 merge、rebase、force push；
- 接收默认只允许快进：本地 HEAD 必须是远端提交的祖先；入站路径若与本地已暂存、未提交或未跟踪文件重叠，返回 `blocked_local_changes`，不覆盖本地工作；
- `receive --merge` 才允许在历史分叉时用 `git merge --no-ff --no-edit` 创建一次合并提交；能快进时仍快进（`received`），远端只是落后时返回 `up_to_date`；不 rebase、不改写已有历史。合并前同样检查入站路径与本地未提交／未跟踪 WIP 是否重叠；若产生冲突则自动 `git merge --abort` 并返回 `blocked_conflict`，不自动解冲突、不 force push；
- 锁与状态位于配置的状态目录，绝不写进工作树或提交。

清单格式、错误码与边界由 `tests/manifest.test.mjs` 与 `tests/commit.test.mjs` 钉住。

## 许可证、协作与版本

- **许可证**：**MIT + No Capture License (MITNC-1.1)**，`Copyright (c) 2026 XinBuilds`；完整条款见 [LICENSE](LICENSE)。这是 source-available 许可证，不是 OSI 开源许可证；普通个人与公司仍可按条款使用、修改与商用，具体排除对象与限制以 LICENSE 为准。
- **协作**：欢迎开 issue 报告问题或提出建议；当前不接受代码 pull request，见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **安全**：使用 GitHub 私密漏洞报告，不要公开粘贴凭据或可利用细节，见 [SECURITY.md](SECURITY.md)。
- **版本**：0.x 阶段采用 Semantic Versioning；破坏性变更需同步 [CHANGELOG.md](CHANGELOG.md)；不承诺 LTS，见 [docs/versioning.md](docs/versioning.md)。

## 给人与给 Agent 的入口

- 人类按本 README 与 [quick start](docs/quickstart.md) 完成安装、首次预览、提交、显式推送与失败恢复；
- Agent 读取随包安装的 `skills/triaging-local-git-changes/SKILL.md` 及其按需 `references/`，采用两阶段流程：先只读盘点与分类，再在授权范围内调用通用 CLI。Agent 不会把调用 Skill 或看到 `sync` 当作 push 授权；
- 宿主专属命令、文档报告、锁与状态规则由宿主自己的适配器实现，并调用本产品暴露的核心 API；通用产品不包含任何宿主适配器。

## 测试

```bash
npm test
```

测试只在临时目录创建临时 Git 仓库与裸远端，不访问真实工作区或网络。
