# 能力注册表与计划 DSL 定义（0.3.x）

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 能力目录 + 计划 DSL（Phase 0 产物 3） |
| 版本 | v0.8（草案，第七轮：检测运行态与报告来源） |
| 日期 | 2026-11-19 |
| 上游 | ADR-006 §1.2、§1.3、§1.6、§1.7；`docs/srs.md` v1.1（冻结）；`api/oas.yaml` |
| 下游 | Phase 1 Gate 与 Registry 实现；契约草案（plans 分组） |

## 0. 目的与规则

本文件回答三个问题：计划里能出现哪些步骤、每个步骤允许带哪些参数、预算从哪里来。

三条总规则：

1. **未注册即不可用**：能力 ID 必须在 §2 的目录中，且 `planner` 字段为 `allowed`；
2. **参数封闭**：每个能力的参数 Schema 均为 `additionalProperties: false`，未知参数拒绝而非忽略；
3. **能力与接口不是一回事**：能力是给计划用的语义单位，接口是实现载体；一个能力可以对应零个新接口（复用现有）。

## 1. 四类对象，先分清

| 类别 | 含义 | 是否出现在计划里 |
| --- | --- | --- |
| 计划能力（capability） | 可被 Planner 选择、可被 Gate 校验、可被执行器调用的步骤 | 是 |
| 本地流程（local-flow） | 由 UI 触发、本地执行、不经 Planner 的流程：Scope Binding | 否 |
| UI 动作（ui-only） | 需要用户在场才能触发：执行、撤销、导出、建议编辑 | 否 |
| 不存在的动作 | 删除、合并、自动清理 | 否，且永不注册 |

**Scope Binding 是本地流程，不是能力，也不是计划步骤**：用户在系统选择器里选目录、勾选文件类型、确认排除项，本地完成 realpath / 授权范围 / 保护目录校验后创建 Task（FR-01~FR-03，ADR-006 §1.5）。`scope.request` 只是它触发的 UI 入口，不出现在 DSL 里；`task.create` 随之移出能力表，Planner 不能创建 Task。

**`fs.execute` / `fs.revert` 属性为 `ui-only`**：在目录中登记（便于审计“系统有哪些写入入口”），但 `planner: forbidden`，Planner 无法引用。

## 2. 能力目录

### 2.1 汇总

| ID | 用途 | 副作用 | planner | 需用户确认 | 复用接口 |
| --- | --- | --- | --- | --- | --- |
| `fs.scan` | 扫描 + 解析 + 分类 + 歧义闸门 | `fs.read`、`db.write`、`proposal.write` | allowed | 否 | `POST /v1/tasks/{taskId}/scan` |
| `proposal.list` | 按条件筛选建议层（含未识别） | —（纯查询） | allowed | 否 | `GET /v1/tasks/{taskId}/proposals` |
| `conflict.detect` | 同名冲突检测 | `proposal.write` | allowed | 否 | `POST /v1/tasks/{taskId}/conflicts` |
| `duplicate.detect` | 本地哈希重复检测（检测并写快照） | `fs.read`、`db.write`（A 方案，见 §2.2） | allowed | 超阈值时是 | `POST /v1/tasks/{taskId}/duplicates/detect`（新增，检测）+ `GET /v1/tasks/{taskId}/duplicates`（读快照） |
| `index.search` | 已索引范围检索 | —（纯查询） | allowed | 否 | `POST /v1/search` |
| `index.build` | 建立检索索引 | `fs.read`、`db.write` | allowed | 是 | `POST /v1/indexes` |
| `report.compose` | 结构化统计 + 报告 | —（返回结果，不落库） | allowed | 否 | 新增（本地模板） |
| `proposal.edit` | 修改建议层 | `proposal.write` | forbidden | — | `PATCH /v1/tasks/{taskId}/proposals` |
| `fs.execute` | 执行移动 | `fs.write`、`db.write` | forbidden | — | `POST /v1/tasks/{taskId}/executions` |
| `fs.revert` | 撤销批次 | `fs.revert`、`db.write` | forbidden | — | `POST /v1/tasks/{taskId}/reverts` |
| `export.changeList` | 导出变更清单 | `fs.write`（另存对话框，由 UI 触发） | forbidden | — | `POST /v1/tasks/{taskId}/exports` |

共 7 个 Planner 能力（`allowed`）、4 个 `forbidden` 登记项。

副作用字段用于 Gate 与 UI 提示，不向 Planner 表达语义。五类的精确定义：

| 类别 | 精确定义 | 边界 |
| --- | --- | --- |
| `fs.read` | 读取文件元数据或内容，不修改文件 | 读取文件内容必须标注（隐私与耗时影响）；只读本地数据库不算 |
| `db.write` | 写本地 SQLite 的非建议层数据：任务、文件快照、Journal、步骤状态、索引 | 与 `proposal.write` 的分界见下 |
| `proposal.write` | 写建议层对象：`proposals`、`conflicts` | 建议层变更不产生物理影响（BR-01） |
| `fs.write` | 移动、改名等修改用户文件的操作 | 只允许 UI 触发，`planner: forbidden` |
| `fs.revert` | 撤销已执行的文件操作 | 只允许 UI 触发，`planner: forbidden` |

`proposal.write` 与 `db.write` 的边界：**建议层对象（proposals、conflicts）归 `proposal.write`，其余持久化归 `db.write`**。这样 Gate 可以单独统计"建议层被写了几次"，而不必把所有数据库写入混为一谈。

纯本地查询（`proposal.list`、`index.search`）不列副作用——读取本地数据库不产生新暴露；`report.compose` 只返回结构化结果，不落库；报告若需留存，由调用方决定，不在能力内部写库。

### 2.2 参数与语义

**`fs.scan`**

```yaml
args:
  taskId: $task
  ambiguityGate: true | false        # 默认 true
```

语义：一次扫描完成枚举、正文抽取、规则分类、歧义项模型复核。分类**不是**独立能力——它内建于扫描（现状 `job.phase = 'classifying'`）。计划不得出现“先扫描再分类”两步。

扫描**不计算内容哈希**：`files.content_hash` 写入为 `null`（源码 `service.persistBatch`），哈希只由 `duplicate.detect` 计算。因此不提供 `hashFiles` 参数，避免与 `duplicate.detect` 职责重复。

**`proposal.list`**

```yaml
args:
  taskId: $task
  tier: high | medium | low | all           # 默认 all
  status: pending | confirmed | excluded | conflict | all
  limit: 1..1000                            # 默认 200
```

**`conflict.detect`**

```yaml
args:
  taskId: $task
```

持久化：写入 `conflicts` 检测记录（`INSERT INTO conflicts`）与建议状态（`UPDATE proposals SET status = 'conflict'`）。两者都是**建议层对象**，因此副作用记为 `proposal.write`，**不计 `db.write`**——建议层写入不产生物理影响（BR-01）。重复执行可能产生重复冲突记录，因此不自动重试（见 §6）。

**`duplicate.detect`**

```yaml
args:
  taskId: $task
  maxFiles: 1..5000            # 初值；超出时需用户确认（见 §5）
```

**输出持久化（A 方案，设计方向已批准；实现待 Phase 1）**

现有实现只用 `GET` 承担检测、结果不落库。A 方案拆分职责并持久化快照：

| 操作 | 接口 | 副作用 |
| --- | --- | --- |
| 执行检测并写快照 | `POST /v1/tasks/{taskId}/duplicates/detect`（新增） | `fs.read` + `db.write` |
| 读取快照 | `GET /v1/tasks/{taskId}/duplicates` | 纯查询 |

`GET` 不再承担检测；新增 `POST` 属契约变更（OAS 合并时登记）。检测能力只能由 `POST` 表达，不能因为 `GET` 存在就视为已有检测接口。

| 实体 | 关键字段 | 说明 |
| --- | --- | --- |
| `duplicate_runs` | id、task_id、status、started_at、finished_at、truncated、hashed_files、error_code | 每次检测一行；`status ∈ running / completed / failed / superseded` |
| `duplicate_groups` | id、run_id、size、hash、total_bytes | 属于某次 run；`size` 为单文件大小 |
| `duplicate_group_files` | group_id、file_id、state | `state ∈ present / moved` |

**检测完成状态（区分空结果与未检测）**：

| 状态 | 数据表现 | 报告口径 |
| --- | --- | --- |
| 从未检测 | 无 `duplicate_runs` 行 | "尚未检测" |
| 检测中 | 存在 `running` 行 | "检测中"（`running` 独立提交，外部可见） |
| 完成且无重复 | `completed` 且 0 组 | "已完成，未发现重复" |
| 完成且有重复 | `completed` 且 N 组 | 正常展示 |
| 检测失败 | `failed` 行且无分组 | "最近一次检测失败"，如有旧完成快照则展示旧快照并标注 |
| 被新检测取代 | `superseded` 行 | 不读取；保留审计 |

**快照选择**：报告读取"最新 `completed` 且未被 `superseded` 的 run"。若最新 run 为 `running`，显示"检测中"并保留旧快照入口；若最新为 `failed`，展示最近一次可用的 `completed` 快照并标注"最近一次检测失败"；若从未有 completed，则显示"未检测"。

**执行阶段与可见性（R-07）**：`running` 必须独立提交，否则外部永远看不到检测中：

1. 事务 1：插入 `run(running)` 并提交（外部立即可见）；
2. 执行哈希（可能耗时较长，不占用写事务）；
3. 事务 2：写分组 → 写组文件关联 → 本次 run 置 `completed`、旧 run 置 `superseded`，整体提交；
4. 失败：事务 3 将本次 run 置 `failed`（`error_code` 记录原因），不写任何分组；
5. 进程异常退出：启动恢复将遗留 `running` 置 `failed`（`error_code = E_TASK_STATE_INVALID`，`reason = "interrupted"`），不自动续跑；已提交的旧快照保持可用。

"完成状态 + 分组"同属事务 2，读取者看不到半成品；`running` 只是检测进行态，不代表快照可用。

**并发互斥**：同一 Task 同一时刻至多一个 `running` 检测。已有 `running` 时再次调用 `POST /duplicates/detect` 返回 `E_TASK_BUSY`（复用现有错误码），不得启动第二个检测。

**一致性读取**：报告在单个读事务内读取 run + groups + files，不得跨事务拼接；完成状态与分组数据同一提交边界，读取者看不到"状态完成但分组只写一半"或反之。

**stale 的落点（二级）**：

- 文件级：文件离开原路径 → `duplicate_group_files.state = moved`；
- 组级：组内**全部**文件均 `moved` → `duplicate_groups` 无独立 status 字段，由文件状态推导（避免两处状态互相漂移）；
- 报告可读取 stale 组用于**折叠展示**，但不得计入重复组数、可释放空间等统计；展示时标注"全部文件已移动"。

**可释放空间（R-05）**：`total_bytes` 仅记录快照时组内文件大小之和，**不是**可释放空间。报告按展示时点计算：`present` 文件数 `n`、单文件大小 `S`（同 hash 同 size），`n ≥ 2` 时可释放 `S × (n − 1)`，否则为 0；`moved` 文件不参与。报告数字必须来自该计算，不得直接引用 `total_bytes`。

**唯一约束**：

- `duplicate_groups`：`UNIQUE(run_id, hash)`——同一次 run 内同内容只允许一个分组；同 hash 不同 size 视为异常，不合并、记入异常清单；
- `duplicate_group_files`：主键 `(group_id, file_id)`。

**文件归属校验（R-06）**：写入组文件关联时，必须在同一事务内校验 `files.task_id = run.task_id`；外键 `file_id → files(id)` 负责存在性，跨表归属由事务校验 + 集成测试保证（SQLite 不强制跨表条件），不得只靠业务代码约定。

**截断语义**：`maxFiles` 截断时按"文件大小降序、路径升序"确定性排序取前 N 个。路径比较规则必须可复现：以 Windows 语义进行 case-fold（大小写不敏感）、分隔符统一为正斜杠、按 Unicode 码元序（ordinal）比较；完全相同的折叠结果再以原始路径 ordinal 作最终 tiebreaker。run 记 `truncated = 1`、`hashed_files = N`；报告必须标注"仅检测前 N 个文件，结果不完整"，不得表述为"未发现其他重复"；截断结果记为"完成但被截断"，不视为完整完成。排序规则必须有单元测试覆盖大小写与分隔符差异。

副作用由 `fs.read` 调整为 `fs.read`、`db.write`；幂等性依赖 run/superseded 语义，实现并测试通过前**不自动重试**。SRS 实体登记（`duplicate_runs` / `duplicate_groups` / `duplicate_group_files`）待两份文档验收后按已授权范围登记至 SRS v1.2。

**`index.search`**

```yaml
args:
  query: string(1..200)        # 用户原文；本地分词，不送模型
  scope: records | index
  limit: 1..200                # 默认 50
```

**`index.build`**

```yaml
args:
  roots: $scope                # 本地注入的已授权范围引用，不是模型生成的目录参数
  rebuild: true | false
```

`$scope` 由 Scope Binding 绑定后本地注入；Gate 第 7 步校验占位符只出现在声明位置且绑定存在（ADR-006 §1.3）。

**`report.compose`**

```yaml
args:
  taskId: $task
  template: organize-summary | duplicate-report | unrecognized-report
```

### 2.3 Scope Binding（本地流程，非能力）

| 项 | 归属 | 说明 |
| --- | --- | --- |
| 目录（rangeRoots） | 系统选择器 | 用户选择；本地做 realpath、授权范围、保护目录校验（FR-01、BR-04、BR-05） |
| 文件类型（includeTypes） | 用户勾选 | 授权页复选框（FR-02）；模型不参与 |
| 排除项（exclusions） | 用户声明 | 任务级 + 长期级（FR-03、BR-06） |
| 保护目录策略 | 用户选择 | 默认整体跳过（FR-04） |
| 创建 Task | 本地代码 | 上述校验通过后创建，返回 `taskId` 供 v2 计划引用 |

计划 v1 只声明 `scopeRequirement`（需要几个目录、用途描述），不携带上述字段，也不发起目录选择——那是 UI 的事（ADR-006 §1.1、§1.5）。因此 `task.create` 不在能力表中，Planner 无法创建 Task。

## 3. 计划 DSL

### 3.1 结构（`PLAN_SCHEMA_VERSION = 1`）

```ts
interface PlanDocument {
  schemaVersion: 1
  goal: string                        // 用户原文，1..500 字符；仅展示、审计与 hash
  scopeRequirement: ScopeRequirement  // v1 必填；v2 保留原值，绑定后不可修改
  steps: PlanStep[]                   // v1 恒为空；v2 为 1..12
}

interface ScopeRequirement {
  roots: number      // 1..3，需要的授权目录数量
  purpose: string    // ≤100 字符，仅展示，不参与执行
}

interface PlanStep {
  id: string              // ^[a-z][a-z0-9_-]{0,15}$，计划内唯一
  capability: string      // 必须是 §2.1 中 planner=allowed 的 ID
  args: Record<string, JsonValue>
  dependsOn: string[]     // 引用其他步骤 id；必须无环
}
```

### 3.2 字段规则

| 规则 | 说明 |
| --- | --- |
| 封闭字段 | `PlanDocument` 与 `PlanStep` 均不接受额外键；未知键 → `E_PLAN_INVALID` |
| 无自由文本参数 | 除 `goal` 与 `index.search.query` 外，任何参数不得承载自由文本段落 |
| 占位符 | 仅 `$task` / `$scope` 两种；只能出现在声明的参数位置；解析后才能进入执行 |
| 步数 | 由**服务端状态**决定，不看模型声明：`needs_scope` 必为 0；`planned` / `confirmed` / `running` 必须 1..12；不符 → `E_PLAN_INVALID` |
| 依赖 | `dependsOn` 必须引用已存在的 `id`，且无环；自引用视为环 |
| 禁止递归 | 计划不能调用 `plan.*` 自身，不能嵌套计划 |

**状态与结构约束（权威）**：

| 计划状态 | `scopeRequirement` | `steps` | 说明 |
| --- | --- | --- | --- |
| `draft` | 必填 | 必须为 0 | 目标校验通过前的中间态 |
| `needs_scope` | 必填 | 必须为 0 | v1；等待 Scope Binding |
| `planned` / `confirmed` / `running` / `interrupted` | 保留原值，不可修改 | 1..12 | v2；绑定后生成 |
| `completed` / `partially_failed` / `cancelled` / `expired` | 保留原值 | 只读展示，不接受编辑 | 终态或历史 |

v1 与 v2 不是两套 schema，而是**同一 schema 在状态约束下的两种形态**：`scopeRequirement` 在两种形态中都存在（v2 保留原值参与 `contentHash`），`steps` 数量由状态决定。模型不能通过提交空 `steps` 绕过 `needs_scope`——数量与状态不符即 `E_PLAN_INVALID`。

**状态来源**：Gate 读取的是数据库中的 `PlanRecord.status`，不是请求体中的任何字段；请求体不允许出现 `status`（封闭字段规则），出现即 `E_PLAN_INVALID`。这样模型无法通过声明状态来放宽结构约束。

### 3.3 禁止出现的内容

以下任一出现即整份计划作废（`E_PLAN_INVALID`），不进入审阅：

- 路径字面量（绝对路径、盘符、`..` 段）；
- 命令行、shell 片段、URL；
- 未注册能力、`planner: forbidden` 的能力；
- 声称可获得删除、合并、清理结果的能力；
- 计划外的步骤级字段（例如 `precondition`、`postcondition`，第一版不支持）。

`goal` 是用户输入的数据，允许包含用户提到的路径文本，不视为违规；但该文本不得被复制进任何结构化字段（ADR-006 §1.3）。

### 3.4 版本号策略

| 版本 | 值 | 参与缓存键 | 变更规则 |
| --- | --- | --- | --- |
| `PLAN_SCHEMA_VERSION` | `1` | 否 | DSL 结构变化时递增；旧计划版本不匹配即拒绝执行 |
| `CAPABILITY_SET_VERSION` | `caps-v1` | 是 | 能力增删或参数变化时递增；旧计划需重新生成 |
| `PROMPT_VERSION` | `plan-v1` | 是 | 提示词变化时递增（与 ADR-004 的分类缓存规则一致） |

## 4. Gate 校验流程

固定顺序，返回第一个失败项（便于诊断；不在多处重复报错）：

```
1. JSON 可解析                              → E_PLAN_INVALID
2. schemaVersion 匹配                       → E_PLAN_INVALID
3. 字段封闭性 + 禁止内容（§3.3）             → E_PLAN_INVALID
4. 状态-结构一致性（§3.2 状态表）            → E_PLAN_INVALID
5. capability 存在且 planner=allowed        → E_CAPABILITY_NOT_ALLOWED
6. args 参数 Schema                         → E_PLAN_INVALID
7. 占位符位置与绑定存在性                    → E_PLAN_INVALID
8. 步数、id 唯一、DAG 无环                   → E_PLAN_INVALID / E_PLAN_BUDGET_EXCEEDED
9. 静态预算（步数、模型调用）                → E_PLAN_BUDGET_EXCEEDED
10. 确认/执行前：contentHash + bindingHash   → E_PLAN_STATE_INVALID
11. 确认/执行前：Task 单活约束（BR-12）      → E_TASK_BUSY
```

第 5 步与第 6 步分开，是因为错误码不同：前者是“计划想做系统不给的事”，后者是“参数写错了”。混在一起无法定位是模型越权还是模型笔误。

## 5. 预算

### 5.1 静态预算（Gate 查表，Planner 不可见）

| 预算 | 初值 | 依据 |
| --- | --- | --- |
| 单计划最大步数 | 12 | ADR-006 G-2 |
| 单计划最大模型调用 | 3 | ADR-006 G-2 |
| 单次扫描最大文件 | 100000 | SRS D-04 |
| 重复检测最大哈希文件数 | 5000 | 初值，待性能基线校准 |
| 计划生成模型超时 | 30s | 现有分类调用超时 |
| 计划生成端到端上限 | 60s | 含 Gate 校验 |
| 计划缓存条数 | 200 | 与模型分类缓存同量级 |

### 5.2 动态预算（本地枚举，Planner 不可见）

| 项 | 来源 | 超阈值行为 |
| --- | --- | --- |
| 预估扫描文件数 | 扫描前 `readdir` 两层 | > 1000 展示预估；> 10000 需用户确认 |
| 预估重复检测耗时 | 文件数 × 平均大小 / 哈希吞吐 | > 2 分钟需用户确认 |
| 预估索引构建耗时 | 文件数 × 正文抽取吞吐 | > 5 分钟需用户确认 |

**模型不得在计划中声明任何预算字段**。计划里出现 `budget`、`maxFiles` 之外的预算类字段（如 `estimatedTime`）一律 `E_PLAN_INVALID`。

## 6. 执行语义

| 项 | 决策 |
| --- | --- |
| 步骤顺序 | **Phase 1 串行执行**。DAG 只用于校验依赖完整性，不用于并行调度 |
| 失败传播 | 步骤失败 → 依赖它的步骤标 `blocked`，其余不相关步骤可继续；Plan 标 `partially_failed` |
| 取消 | 按 ADR-006 §1.8：Plan 取消只涉及自身本地作业，不中断 Journal 批次 |
| 文件写入 | 不属于计划步骤；计划只产 `pending` Proposal，执行入口只有 UI（G-4） |
| 事件记录 | 每个步骤开始/结束各写一行 `plan_step_log`，含错误码与耗时，供报告与恢复使用 |

### 6.1 重试安全性（与文件副作用分开判断）

**"无文件副作用"不等于"可安全重试"**。`db.write` 与 `proposal.write` 都不碰用户文件，但重试可能产生重复记录。重试策略必须逐能力声明，不能由副作用类别推导。

| 能力 | 重试策略 | 依据 |
| --- | --- | --- |
| `proposal.list` | 可重试 | 纯查询 |
| `index.search` | 可重试 | 纯查询 |
| `report.compose` | 可重试 | 纯计算，不落库 |
| `duplicate.detect` | **暂不自动重试** | A 方案下写 `duplicate_runs` / 分组；run/superseded 语义测试通过后按幂等结论放开 |
| `fs.scan` | **不自动重试** | 写 `files` / `proposals`；重试需先有幂等手段（查任务状态），Phase 1 不提供 |
| `conflict.detect` | **不自动重试** | 写 `proposals` / `conflicts`（建议层）；重复执行可能产生重复记录 |
| `index.build` | **不自动重试** | 重复构建策略未定（§9） |

规则：

1. 默认只有"纯查询 / 纯计算 / 不持久化"能力允许自动重试；有 `db.write` 或 `proposal.write` 的能力默认不自动重试。
2. 若要放开某项的重试，必须由实现声明幂等并提供测试（重复执行不产生重复记录），同时更新本表。
3. 重试是**同一计划步骤的再次执行**，不产生新计划版本，不改变 `contentHash`；步骤 `id` 与 `status` 由本地执行器维护。
4. 重试次数上限：每个步骤最多 1 次，且仅限上表标"可重试"的能力。

## 7. 已知缺口（SRS v1.2 登记事项 / 实现待 Phase 1）

| 缺口 | 影响 | 建议 |
| --- | --- | --- |
| 扫描器不支持 `mtimeWithinDays` / `sizeRange` | 目标文本里的“最近”“上个月”无法落地 | **未来需求**：FR-05 增补时间过滤；不纳入本次 SRS v1.2 授权范围 |
| 无独立的元数据能力 | “找出大文件”只能借道 `proposal.list` | 第一版不新增能力，先拒绝该目标 |
| `index.build` 耗时 | 可预估（文件数 × 正文抽取吞吐），但精度待性能基线校准 | 需用户确认 + 展示预估；不得声称精确 |
| 检索为词法匹配 | “讲注意力的论文”可能零命中 | 明确返回“未命中”，不得让模型编造 |
| `duplicate.detect` 全量哈希 | 10 万文件不可接受 | 用 `maxFiles` 截断并提示；截断语义见 §2.2，禁止表述为完整完成 |
| ~~步骤输出无传递机制~~ | 已裁决 A：`duplicate.detect` 结果落库（实体与生命周期见 §2.2） | 实现待 Phase 1；SRS v1.2 登记 `duplicate_runs` / `duplicate_groups` / `duplicate_group_files` 三个实体（第三实体属新增授权，需确认） |
| 计划外的能力缺口说明无承载字段 | E-03 / E-06 要求"明确说明不支持"，但 PlanRecord 没有对应字段 | 在 plans 契约中定义（响应字段或 UI 文案），不得临时改 PlanDocument |
| ~~`duplicate-report` 数据来源~~ | 已改为读取 run + 快照（§8） | 随 A 方案实现同步 |

## 8. 报告模板

| 模板 | 字段 | 数据来源 |
| --- | --- | --- |
| `organize-summary` | 扫描数、建议数、高/中/低置信分布、冲突数、下一步建议 | 本地统计 |
| `duplicate-report` | 重复组数、涉及文件数、可释放空间、最大组 | `duplicate_runs`（选快照/判状态）+ `duplicate_groups`（分组）+ `duplicate_group_files`（present/moved 与可释放空间计算）；stale 组只展示不计入统计 |
| `unrecognized-report` | 未识别文件列表、原因分布、建议动作 | `proposal.list(tier=low)` |

约束：模板中所有数字由本地填充；模型只能改写“下一步建议”等非数字措辞，且改写结果需通过 schema。

## 9. 待定项

1. `index.build` 是否在第一版向 Planner 开放（当前定 allowed + 需确认）。
2. 重复检测 `maxFiles` 初值（5000）需性能基线校准。
3. 等价能力替换表与 eval §9.1 联动维护。
4. 是否允许 `export.changeList` 以“下一步建议”形式出现在报告中（当前：不让 Planner 调用，只提示用户手动导出）。
5. 计划缓存淘汰策略（按条数还是按天）。
6. `report.compose` 是否需要落库留存（影响历史报告与副作用分类；当前定为不落库）。
7. `conflict.detect` 的幂等实现：重复执行时是否清空旧检测记录，决定能否放开重试。
8. `index.build` 的重复构建策略：重建还是增量，决定能否放开重试。
