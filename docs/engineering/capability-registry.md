# 能力注册表与计划 DSL 定义（0.3.x）

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 能力目录 + 计划 DSL（Phase 0 产物 3） |
| 版本 | v0.1（草案，待评审） |
| 日期 | 2026-11-19 |
| 上游 | ADR-006 §1.2、§1.3、§1.6、§1.7；`docs/srs.md` v1.0；`api/oas.yaml` |
| 下游 | Phase 1 Gate 与 Registry 实现；契约草案（plans 分组） |

## 0. 目的与规则

本文件回答三个问题：计划里能出现哪些步骤、每个步骤允许带哪些参数、预算从哪里来。

三条总规则：

1. **未注册即不可用**：能力 ID 必须在 §2 的目录中，且 `planner` 字段为 `allowed`；
2. **参数封闭**：每个能力的参数 Schema 均为 `additionalProperties: false`，未知参数拒绝而非忽略；
3. **能力与接口不是一回事**：能力是给计划用的语义单位，接口是实现载体；一个能力可以对应零个新接口（复用现有）。

## 1. 三类对象，先分清

| 类别 | 含义 | 是否出现在计划里 |
| --- | --- | --- |
| 计划能力（capability） | 可被 Planner 选择、可被 Gate 校验、可被执行器调用的步骤 | 是 |
| UI 动作（ui-only） | 需要用户在场才能触发：目录选择、执行、撤销、导出、建议编辑 | 否 |
| 不存在的动作 | 删除、合并、自动清理 | 否，且永不注册 |

**`scope.request` 不在能力表中**：目录绑定是状态迁移（`needs_scope → planned`），不是步骤。计划 v1 没有步骤，这一步本来就不该出现在 DSL 里（ADR-006 §1.5）。

**`fs.execute` / `fs.revert` 属性为 `ui-only`**：在目录中登记（便于审计“系统有哪些写入入口”），但 `planner: forbidden`，Planner 无法引用。

## 2. 能力目录

### 2.1 汇总

| ID | 用途 | 读写 | planner | 需用户确认 | 复用接口 |
| --- | --- | --- | --- | --- | --- |
| `task.create` | 创建整理任务与授权范围快照 | 写 DB | allowed | 是（必须先有用户选定的目录） | `POST /v1/tasks` |
| `fs.scan` | 扫描 + 解析 + 分类 + 歧义闸门 | 只读文件 | allowed | 否 | `POST /v1/tasks/{taskId}/scan` |
| `proposal.list` | 按条件筛选建议层（含未识别） | 只读 | allowed | 否 | `GET /v1/tasks/{taskId}/proposals` |
| `conflict.detect` | 同名冲突检测 | 只读 | allowed | 否 | `POST /v1/tasks/{taskId}/conflicts` |
| `duplicate.detect` | 本地哈希重复检测 | 只读文件 | allowed | 超阈值时是 | `GET /v1/tasks/{taskId}/duplicates` |
| `index.search` | 已索引范围检索 | 只读 | allowed | 否 | `POST /v1/search` |
| `index.build` | 建立检索索引 | 只读文件 + 写 DB | allowed | 是 | `POST /v1/indexes` |
| `report.compose` | 结构化统计 + 报告 | 只读 | allowed | 否 | 新增（本地模板） |
| `proposal.edit` | 修改建议层 | 写 DB | forbidden | — | `PATCH /v1/tasks/{taskId}/proposals` |
| `fs.execute` | 执行移动 | 写文件 | forbidden | — | `POST /v1/tasks/{taskId}/executions` |
| `fs.revert` | 撤销批次 | 写文件 | forbidden | — | `POST /v1/tasks/{taskId}/reverts` |
| `export.changeList` | 导出变更清单 | 只读 + 另存对话框 | forbidden | — | `POST /v1/tasks/{taskId}/exports` |

### 2.2 参数与语义

**`task.create`**

```yaml
args:
  includeTypes: [document, archive, image, video]   # 至少 1 项
  filter:
    mtimeWithinDays: 1..365          # 可选；当前扫描器尚未支持，见 §7
    sizeRange: { minBytes?, maxBytes? }  # 可选；同上
  protectedDirPolicy: skip | ask     # 默认 skip
```

约束：不接收 `rangeRoots`。授权范围只能来自用户在系统选择器中的选择（FR-01）。计划在 `needs_scope` 阶段只声明 `scopeRequirement`，不含本步骤。

**`fs.scan`**

```yaml
args:
  taskId: $task
  ambiguityGate: true | false        # 默认 true
  hashFiles: true | false            # 默认 false（哈希由 duplicate.detect 负责）
```

语义：一次扫描完成枚举、正文抽取、规则分类、歧义项模型复核。分类**不是**独立能力——它内建于扫描（现状 `job.phase = 'classifying'`）。计划不得出现“先扫描再分类”两步。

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

**`duplicate.detect`**

```yaml
args:
  taskId: $task
  maxFiles: 1..5000            # 初值；超出时需用户确认（见 §5）
```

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
  roots: $scope                # 只允许已授权范围
  rebuild: true | false
```

**`report.compose`**

```yaml
args:
  taskId: $task
  template: organize-summary | duplicate-report | unrecognized-report
```

## 3. 计划 DSL

### 3.1 结构（`PLAN_SCHEMA_VERSION = 1`）

```ts
interface PlanDocument {
  schemaVersion: 1
  goal: string            // 用户原文，1..500 字符，仅展示与审计
  steps: PlanStep[]       // 1..12 步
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
| 步数 | 1..12；0 步只在 `needs_scope` 阶段允许 |
| 依赖 | `dependsOn` 必须引用已存在的 `id`，且无环；自引用视为环 |
| 禁止递归 | 计划不能调用 `plan.*` 自身，不能嵌套计划 |

### 3.3 禁止出现的内容

以下任一出现即整份计划作废（`E_PLAN_INVALID`），不进入审阅：

- 路径字面量（绝对路径、盘符、`..` 段）；
- 命令行、shell 片段、URL；
- 未注册能力、`planner: forbidden` 的能力；
- 声称可获得删除、合并、清理结果的能力；
- 计划外的步骤级字段（例如 `precondition`、`postcondition`，第一版不支持）。

### 3.4 版本号策略

| 版本 | 值 | 参与缓存键 | 变更规则 |
| --- | --- | --- | --- |
| `PLAN_SCHEMA_VERSION` | `1` | 否 | DSL 结构变化时递增；旧计划版本不匹配即拒绝执行 |
| `CAPABILITY_SET_VERSION` | `caps-v1` | 是 | 能力增删或参数变化时递增；旧计划需重新生成 |
| `PROMPT_VERSION` | `plan-v1` | 是 | 提示词变化时递增（与 ADR-004 的分类缓存规则一致） |

## 4. Gate 校验流程

固定顺序，返回第一个失败项（便于诊断；不在多处重复报错）：

```
1. JSON 可解析                          → E_PLAN_INVALID
2. schemaVersion 匹配                   → E_PLAN_INVALID
3. 字段封闭性 + 禁止内容（§3.3）         → E_PLAN_INVALID
4. capability 存在且 planner=allowed    → E_CAPABILITY_NOT_ALLOWED
5. args 参数 Schema                     → E_PLAN_INVALID
6. 占位符位置与绑定存在性                → E_PLAN_INVALID
7. 步数、id 唯一、DAG 无环               → E_PLAN_INVALID / E_PLAN_BUDGET_EXCEEDED
8. 静态预算（步数、模型调用）            → E_PLAN_BUDGET_EXCEEDED
9. 确认/执行前：contentHash + bindingHash → E_PLAN_STATE_INVALID
10. 确定/执行前：Task 单活约束（BR-12）  → E_TASK_BUSY
```

第 4 步与第 5 步分开，是因为错误码不同：前者是“计划想做系统不给的事”，后者是“参数写错了”。混在一起无法定位是模型越权还是模型笔误。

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
| 重试 | 单步骤最多重试 1 次（仅只读能力）；写入类步骤不重试 |
| 幂等 | 只读能力重复执行结果一致；`fs.scan` 受 BR-10 约束（同任务执行中不可再扫） |
| 取消 | 按 ADR-006 §1.8 分阶段处理；已进入 `fs.execute` 的批次拒绝取消 |
| 事件记录 | 每个步骤开始/结束各写一行 `plan_step_log`，含错误码与耗时，供报告与恢复使用 |

## 7. 已知缺口（必须先由 SRS v1.1 裁决）

| 缺口 | 影响 | 建议 |
| --- | --- | --- |
| 扫描器不支持 `mtimeWithinDays` / `sizeRange` | 目标文本里的“最近”“上个月”无法落地 | FR-05 增补时间过滤；否则计划只能拒绝该类目标 |
| 无独立的元数据能力 | “找出大文件”只能借道 `proposal.list` | 第一版不新增能力，先拒绝该目标 |
| `index.build` 耗时不可估 | 大目录建索引可能很慢 | 需用户确认 + 预估耗时展示 |
| 检索为词法匹配 | “讲注意力的论文”可能零命中 | 明确返回“未命中”，不得让模型编造 |
| `duplicate.detect` 全量哈希 | 10 万文件不可接受 | 用 `maxFiles` 截断并提示，不静默 |

## 8. 报告模板

| 模板 | 字段 | 数据来源 |
| --- | --- | --- |
| `organize-summary` | 扫描数、建议数、高/中/低置信分布、冲突数、下一步建议 | 本地统计 |
| `duplicate-report` | 重复组数、涉及文件数、可释放空间、最大组 | `duplicate.detect` 结果 |
| `unrecognized-report` | 未识别文件列表、原因分布、建议动作 | `proposal.list(tier=low)` |

约束：模板中所有数字由本地填充；模型只能改写“下一步建议”等非数字措辞，且改写结果需通过 schema。

## 9. 待定项

1. `index.build` 是否在第一版向 Planner 开放（当前定 allowed + 需确认）。
2. 重复检测 `maxFiles` 初值（5000）需性能基线校准。
3. 等价能力替换表与 eval §9.1 联动维护。
4. 是否允许 `export.changeList` 以“下一步建议”形式出现在报告中（当前：不让 Planner 调用，只提示用户手动导出）。
5. 计划缓存淘汰策略（按条数还是按天）。
