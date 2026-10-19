# ADR-0011: run 级票分支前缀——同一仓库并行 run 的 ref 命名空间隔离

- **Status:** accepted（维护者在 run-scoped-ticket-branches spec D1–D7 确认设计与边界）
- **Date:** 2026-10-19
- **Deciders:** 本包维护者（spec 的 Solution 与 Implementation Decisions）
- **Context tags:** branch-prefix, ref-namespace, concurrent-runs, ledger, backward-compat

给 `init` 加可选旗标 `--branch-prefix <p>`，把「本 run 的票分支」从硬编码的
`refs/heads/ticket-NN` 改成可带 run 级前缀的 `refs/heads/<p>/ticket-NN`，前缀在 init 时
确定并记入事件流、由对账与台账再生从事件流读取。明确不做：改 merge 提交信息的令牌规则、
自动推导前缀（自动取 runtime slug 留待后续 spec）、改 `audit-report/` 的报告文件名、
解决同 run 二次 init 或并发 run 复用同一 runtime 目录。

## Context

触发事故（`qualityagent` 仓库，2026-10-18 16:55）：同一仓库里两个会话并行跑 run，各自
把 `refs/heads/ticket-01` 锚到自己的 headSha；后一个 run 的 `git merge --no-ff ticket-01`
因此错并了另一个特性的提交（`f2b96a8`，事后 revert）。

根因是 **git ref 命名空间**，不是流程逻辑：

- `git worktree` 只隔离工作区；**`refs/heads` 由同一 common dir 的所有 worktree 共享**。
- 本仓库 AGENTS.md 明确允许并常用「一个会话一个 worktree、并行跑多个 run」，于是两个 run
  各自执行 `git branch -f ticket-NN` 时互相覆盖。
- 对账 `check` 也写死 `ticket-NN`（`scripts/ledger-core.js` 的 `reconcile`），所以就地
  改名规避不可行——`check` 会立刻报「票未合并但分支不存在 / 已合并但分支仍存在」。

影响是**数据损坏级且静默**：只有在合并后的 diffstat 里才可能被发现。串行运行不受影响。
若把本包用在多个仓库，前缀必须各自唯一——`.pi/matt-implement/<slug>/` 的 slug 天然
一 run 一值，是本决策推荐的取值。

## Decision

### 1. 前缀在 init 确定，作为 init 载荷的可选键 `branchPrefix`

`--branch-prefix <p>` 的取值经 `FLAG_TO_KEY` 落到载荷键 `branchPrefix`，并登记进
`EVENT_TYPES.init.optional`。它是**纯增量可选键**：不改事件信封格式版本，无该键的
init（含所有历史账本）语义与今天完全一致。

选择记入事件流而不是另存配置：续跑与 compaction 后必须仍能定位同一分支，而事件流是
唯一不会被覆盖、可确定性再生的 run 事实面。

### 2. 形态校验是单一转换点，读写两侧共用

合法形态 = **单个 git ref 路径段**：`^[A-Za-z0-9][A-Za-z0-9._-]*$` 且不含 `..`。
实现为 `ledger-schema.js` 的 `normalizeBranchPrefix()`——`validateInitPayload`（写点）
与 `branchPrefixOf`（读点）共用同一函数，非法值在写点拒绝并给出原因；手改事件流留下的
坏值在读点按「无前缀」处理（不凭空造 ref）。`/` 被拒是关键的一条：前缀是单个路径段，
票分支名整体才是 `<p>/ticket-NN`。

### 3. `TICKET_BRANCH(num, prefix)` + `branchPrefixOf(events)`，消费点只有两处

`prefix` 为空 → 裸 `ticket-NN`；否则 → `<prefix>/ticket-NN`。前缀由
`branchPrefixOf(events)` 从 init 事件读取（无 init / 无该键 → `''`）。票分支名的消费点
全包只有 `reconcile`（分支存在性对账）与 `renderTable` 的数据源 `deriveRows`（台账分支
列），两处都改；改漏一处即对账漂移，故注册自检与测试同时钉住这两处。

### 4. merge 提交信息的令牌保持裸 `ticket-NN`

前缀只加在 ref 上，**不加在令牌上**：`Merge ticket-NN: <title>` 的硬规则不变，
`mergesWithTokens` 的 `/ticket-(\d+)/g` 提取与 `gateAdd` 的令牌交叉核对零改动。
这是本决策里唯一「不跟着前缀走」的面，理由：令牌是 git 历史里的稳定标识，
改它等于同时改历史约定与两个既有校验器。

### 5. 编排器在 Round 0 推荐传前缀

`SKILL.md`（编排器）在 Round 0 说明：同仓库并行跑多个 run 时必传唯一前缀，推荐取该 run
的 runtime 目录 slug；并把全部票分支引用（锚定、review bundle、reviewer 的 `baseRef`、
修复轮的 `git branch -f` 与兜底 fresh coder 的 `baseRef`、merge 的源分支、清理的
`git branch -D`）写成 `<prefix>/ticket-NN`，前缀为空时退化为现状。注册自检新增两条：
init 行必须含 `--branch-prefix`，且 SKILL.md 不再出现裸 `refs/heads/ticket-`。

## Alternatives rejected

- **本地仓库串行锁**（锁文件强制同仓库的 run 排队）：直接牺牲并发这一本包的核心能力，
  还要引入跨 run 的新状态机与锁陈旧处理，且文件锁仍是 advisory、只在配合时才生效。
- **per-run clone**：每个 run 一份独立 clone 确实彻底隔离 ref，但重（完整工作副本 +
  依赖安装），且需要环境供给（node_modules、真实数据路径）——运行时目录与托管 worktree
  的既有模型不支撑，收益不抵成本。
- **就地临时改名**：`check` 写死 `ticket-NN`，改名后对账立刻报差异；这是半改，不是方案。
- **由脚本自动推导前缀（直接用 runtime slug）**：本次做成显式旗标，让 init 载荷保持
  显式、可复现、可审计；自动默认值留给后续 spec，避免在本次同时改动「旗标语义」与
  「默认值推导」两个面。
- **改事件信封格式版本**：`branchPrefix` 是纯增量可选键，旧账本、旧 run 续跑都无需迁移，
  升版反而制造无谓的迁移信号。

## Consequences

- **并发 run 安全**：同仓库不同 run 的票分支落在不同 ref 前缀下，物理上不再同名，静默错并
  的那条路径消失。
- **续跑必须复用 init 前缀**：前缀从事件流读取，因此脚本侧自动一致；编排器侧靠同一 init
  记录，续跑不重记 init（既有 guard），也不会另取新前缀。
- **未传前缀零行为变化**：票分支仍是裸 `ticket-NN`，历史账本再生与在飞旧 run 续跑逐字节
  一致（已用 HEAD 版脚本对照实测 `events.jsonl` / `ledger.md` / 全部 stdout）。
- **merge 令牌面零改动**：`mergesWithTokens` 与 `gateAdd` 的令牌校验不受影响，历史合并
  提交继续可核验。
- 分支名多一段前缀；ref 数量不变（每票仍一条）。`audit-report/` 的 `ticket-NN.html`
  报告文件名不在本决策范围内，保持原样。
- 本决策不解决的问题：同一 run 内二次 init、并发 run 复用同一 runtime 目录——后者本身
  就是配置错误，不靠 ref 命名兜底。
