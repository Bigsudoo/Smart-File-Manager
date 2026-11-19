# ADR-006 计划编排边界：模型有规划权，无执行权

| 项目 | 内容 |
| --- | --- |
| 编号 | ADR-006 |
| 状态 | Proposed（待评审；评审通过后改为 Accepted） |
| 日期 | 2026-11-19 |
| 决策者 | 项目负责人 |
| 依据 | `docs/srs.md` v1.0（FR-01、FR-05、FR-06、FR-13、BR-01~BR-11、PM-03、PM-05、NFR-S-01~S-08、NFR-R-01~R-08）；ADR-002、ADR-003、ADR-005 |
| 影响范围 | 新增 plans 域与能力注册表；SRS v1.1 新增 FR-21~FR-25、BR-12~BR-14、DC-08~DC-10；`api/oas.yaml` 新增 plans 分组与 5 个新增 ErrorCode（另复用现有 `E_TASK_BUSY`）；0.3.x 版本定位 |

> 本文只回答"规划权归谁、计划如何被冻结、执行边界在哪、什么时候推翻"。
> 计划 DSL 字段、能力参数 Schema、接口字段分别由 `docs/engineering/capability-registry.md` 与契约草案定义。

## 0. 背景

### 0.1 现状

0.2.x 已闭环：授权 → 扫描 → 建议 → 预览 → 执行 → 撤销，执行层具备 Journal 事务、路径校验、撤销窗口与启动恢复。AI 只出现在分类建议与歧义复核中，属于单次调用、无工具权限（ADR-005 §1.2）。

### 0.2 缺口

三条缺口都位于规划层，不属于执行层：

1. SRS v1.0 的 FR-01~FR-20 中没有任何一条要求"理解用户目标并编排任务"；FR-13 只覆盖自然语言**查找**。因此 0.2.x 不是功能退化，而是规划层从未进入需求基线。
2. 用户可审阅的最小单位是单条 Proposal（一个文件去哪里），无法审阅"系统打算怎么做"。目标理解与方案审阅这两件事，现有界面无处表达。
3. 若把执行权限开放给模型，ADR-005 依赖的安全前提（BR-01、BR-03、BR-07、BR-08）会同时失效，且无法用现有测试体系验证。

### 0.3 目标

在不改变执行层语义的前提下，增加一层**可审阅、可编辑、可冻结**的计划：模型把自然语言目标翻译成计划，计划经本地网关校验、经用户确认后冻结，再驱动既有的确定性能力。

对外交付名称使用 **"可审阅计划版本"**（0.3.x）；不使用"Agent 架构落地"这类无法验收的表述。

## 1. 决策

### 1.1 角色与数据流

```
用户目标（自然语言）
   │
   ▼
Planner（模型，单次调用，输出计划 v1：只有 scopeRequirement，无步骤）
   │
   ▼
Gate（纯函数：schema → 能力白名单 → 预算）
   │
   ▼
Plan Store（v1 落库，状态 needs_scope）
   │
   ▼
Scope Binding（本地流程，不是能力）：用户选择目录 → realpath / 授权范围 / 保护目录校验 → 创建 Task
   │
   ▼
Planner 生成 v2（步骤只引用 $task / $scope 与本地 ID）→ Gate（含绑定校验）
   │
   ▼
用户审阅（删步骤 / 改参数）→ 重过 Gate → 确认（冻结）
   │
   ▼
Plan 执行（只执行无文件副作用能力，结果写本地库）
   │
   ▼
Proposal（待确认）→ 用户确认 → 既有 execute() / revert()（Planner 无此权限）
```

角色规则：

- Planner 只产出计划，不调用任何能力，也看不到能力执行结果；
- Planner **不创建 Task**：目录、文件类型与排除项由用户在 Scope Binding 中选择（FR-01~FR-03），模型不参与；
- Gate 是纯函数，不依赖 Electron、`fs`、数据库，可独立单元测试；
- Capability Registry 是白名单，未注册能力一律不可用；
- 执行入口（`execute` / `revert`）只属于 UI，不在 Planner 的可选能力集合中。

### 1.2 计划是一等对象

计划不是聊天记录，是数据库对象，具备版本、状态、完整性证明与绑定关系。

| 实体 | 关键字段 | 说明 |
| --- | --- | --- |
| PlanRecord | id、goal、version、status、scopeRequirement、createdAt、confirmedAt | 计划根对象；`goal` 为展示与审计保留的用户原文，不参与执行 |
| PlanStep | id、planId、seq、capability、args、dependsOn、status、startedAt、finishedAt、errorCode | 一步一个能力；`args` 只允许枚举、数字、受限字符串与占位符引用 |
| PlanBinding | planId、taskId、scopeId、scopeRevision | 不可变；`needs_scope` 阶段为空 |
| PlanIntegrity | planId、contentHash、bindingHash、confirmedSummary | 见 §1.4 |

约束：

- 一个 Plan 至多绑定一个 Task（BR-12）；一个 Task 同一时刻至多由一个 `confirmed`/`running` 状态的 Plan 控制，违反时返回 `E_TASK_BUSY`（复用现有错误码，不新增）。
- Plan 可以没有 Task：`needs_scope` 阶段不创建 Task。
- Plan 取消不删除 Task；Plan 失败不触发 Journal 回滚（见 §1.9）。

### 1.3 计划不承载路径（G-0）

原始目标文本与结构化计划分开对待：

- **`goal`** 是用户输入的数据，允许包含用户提到的路径文本（例如"整理 D:\下载 里的文件"）；它只用于展示、审计与完整性计算，**永不作为授权依据、永不解析为执行参数**；
- **`steps` / `args` 及任何结构化字段**：不得出现文件系统路径、命令行、URL；只允许三类引用——本地 ID（`taskId` / `scopeId` / `proposalId` 等）、占位符（`$task` / `$scope`，由本地在执行时注入）、受限过滤条件（类型枚举、时间窗口、关键词、大小区间）。

不采用"模型先输出路径、再由网关校验"的做法：结构化字段的 schema 中根本不存在 path 字段，使这类错误在类型层面不存在。该规则固化为 BR-13。

**唯一授权来源是 Scope Binding**：目录只能由用户在系统选择器中选择，并经 realpath、授权范围、保护目录校验。模型即使从 `goal` 中看到了路径，也不能把它变成任何执行参数。

### 1.4 冻结与完整性：两个 hash，各管一件事

| 字段 | 覆盖内容 | 失效原因 | 处置 |
| --- | --- | --- | --- |
| contentHash | 规范化后的 `schemaVersion` + `goal` + `scopeRequirement` + `steps`（占位符形式） | 计划内容被修改 | 重新审阅 + 重新确认 |
| bindingHash | `taskId` + `scopeId` + `scopeRevision` | 授权范围变化 | 重新验证 + 重新确认 |

规则：

1. **规范化规则固定**：键名排序、数字不带尾零、省略 `null` 与空数组、占位符保持字面量形式。实现必须覆盖"同一计划两次序列化得到相同 hash"的单元测试。
2. **`needs_scope` 阶段（v1）**：仅计算 `contentHash`，`bindingHash` 为 `null`。v1 没有步骤，但 `scopeRequirement` 必须参与 `contentHash`——否则把"需要 1 个目录"改成"需要 2 个目录"不会触发内容变化。不得为了计算 hash 而提前创建 Task。
3. **范围绑定后（v2）**：写入完整 `PlanBinding` 并计算 `bindingHash`；此后任何范围变化都不得沿用该绑定（DC-08）。`scopeRevision` 当前恒为 1：现有实现没有修改授权范围的接口，它是前瞻性绑定字段。未来任何范围修改接口必须先递增 `scopeRevision`，并使该 Task 下所有未完成计划失效。
4. **确认摘要**：确认时记录 `confirmedSummary`（步骤数、能力列表、预计影响文件数 `estimatedFiles`、估算口径 `estimateSource`、是否触达预算上限），用于事后回答"用户当时看到的是什么"。`estimatedFiles` 只能来自本地浅层枚举，不得来自模型；`estimateSource` 取 `shallow-enum` / `actual-scan` / `capped`，摘要中必须标明这是估算值。`confirmedBy: "user"` 在单用户单机模型下（PM-06）不具审计价值，不采用。
5. **校验时机**：确认时重算两个 hash；执行开始前再校验一次；执行期间使用内存中的计划快照，不重复读库，避免"边执行边改库"。
6. **定位**：`PlanIntegrity` 是防篡改**检测**，不是防篡改机制。其价值在于发现数据库被外部修改、恢复过程中计划被误改，不构成对本地攻击者的防御承诺。

### 1.5 生命周期与状态机

```
draft
  │ 目标校验（非空、长度受限、不构成指令）
  ▼
needs_scope ──用户选定目录 + 本地校验 + 创建 Task──► planned
                                                      │ 确认（重算双 hash）
                                                      ▼
                                                   confirmed
                                                      │ 用户开始
                                                      ▼
                                                    running
                                          ┌───────────┼───────────┐
                                          ▼           ▼           ▼
                                      completed  partially_failed  interrupted
```

主线之外：任意非终态可 `cancelled` / `expired`；编辑已确认的计划须先撤销确认、升版并重新确认；`interrupted` 由用户选择"继续剩余无文件副作用步骤"可回到 `running`。

迁移表（权威定义，测试以此为准）：

| 当前状态 | 允许迁移 | 触发条件 |
| --- | --- | --- |
| `draft` | `needs_scope` / `cancelled` | 目标校验通过（非空、长度受限、不构成指令） |
| `needs_scope` | `planned` / `cancelled` / `expired` | 用户选定目录、本地校验通过、Task 创建成功、v2 计划过 Gate |
| `planned` | `confirmed` / `cancelled` / `planned`(version+1) / `expired` | 用户确认；用户编辑后升版并重过 Gate |
| `confirmed` | `running` / `cancelled` / `planned`(version+1) / `expired` | 用户开始执行；用户撤销确认后编辑 |
| `running` | `completed` / `partially_failed` / `interrupted` / `cancelled`(仅无文件副作用步骤) | 执行结束；进程崩溃；无文件副作用步骤取消（见 §1.8） |
| `interrupted` | `running`(仅剩余无文件副作用步骤) / `cancelled` | 用户选择继续或放弃；继续前重新过 Gate |
| `completed` / `partially_failed` / `cancelled` / `expired` | 终态 | — |

规则：

- **v1 不含步骤**：`draft` / `needs_scope` 的 Plan 只有 `scopeRequirement`（需要几个目录、用途描述），`steps: []`。用户在选择器中选定目录后，本地完成 realpath 解析、授权范围校验、保护目录判定并创建 Task（文件类型与排除项同样由用户在绑定流程中选择，FR-02/FR-03，模型不参与），随后生成 v2 完整计划。模型在任何阶段都不输出目录或路径，也不创建 Task。
- **确认后冻结**：任何内容变化（含用户编辑）都产生新 `version`，必须重新过 Gate 并重新确认；禁止对已 `confirmed` 的 Plan 原地修改。
- **编辑必须重过 Gate**：删步骤、改参数、换能力后，重算 `contentHash` → 重跑 schema / 白名单 / 预算 / 绑定校验 → 状态回 `planned` → 用户再次确认。禁止"编辑后直接确认"。
- **`expired` 触发条件**：绑定失效（`scopeRevision` 变化），或超过保留期（默认 7 天，初值待 SRS v1.1 确认）。`expired` 为终态，不可复活，只能重新生成。
- **`reverted` 不属于计划状态**：撤销是 Task 层动作（BR-09），Plan 仅指向对应 Task。

### 1.6 权限网关 G-0 ~ G-4

| 编号 | 规则 | 落地方式 |
| --- | --- | --- |
| G-0 | 计划 schema 中不存在路径字段 | JSON Schema `additionalProperties: false`；出现 `path` / `cwd` / `cmd` / `url` 类键一律 `E_PLAN_INVALID` |
| G-1 | 参数只允许枚举、数字、受限字符串、占位符引用 | 每个能力声明参数 Schema；未知参数拒绝而非忽略 |
| G-2 | 预算：单计划 ≤ 12 步、模型调用 ≤ 3 次、扫描 ≤ 10 万文件；预计耗时超阈值须先展示 | 静态预算由 Gate 查表；动态预算由本地枚举得出（初值为 Phase 1 校准起点） |
| G-3 | 确认后冻结；执行期不重规划、不增删步骤 | 执行前校验 `contentHash`；运行期只读内存快照 |
| G-4 | 无文件副作用能力可按计划自动执行；任何文件写入只产 `pending` Proposal，必须回到用户确认流程 | 能力声明副作用类别（§1.7）与 `requiresUserConfirm`；文件写入与撤销能力不进入 Planner 可选集 |

**预算来源规则**：Planner 输出不得包含预算字段。模型无法预估 10 万文件的耗时，允许其声明预算等于让被约束方书写约束条款。静态预算来自 Gate 配置，动态预算来自本地浅层枚举（扫描前 `readdir` 两层估算数量）。实际超出预估时暂停并请求用户重新确认，禁止 Agent 自行扩大预算。

### 1.7 能力注册表

每个能力必须声明四项：参数 Schema、副作用类别、`requiresUserConfirm`、预算成本。未注册能力一律不可调用。

副作用分五类（分类原则在此确定，具体字段由 `capability-registry.md` 定义）：

| 类别 | 含义 | 计划可驱动 | 需用户确认 |
| --- | --- | --- | --- |
| `fs.read` | 读取文件元数据或内容（扫描枚举、哈希、检索） | 是 | 否 |
| `db.write` | 写本地数据库（扫描结果、分类结果、步骤状态、报告） | 是（受控） | 否 |
| `proposal.write` | 生成或更新待确认建议 | 是 | 否 |
| `fs.write` | 修改用户文件（移动、改名） | 否 | 是，只能由 UI 触发 |
| `fs.revert` | 撤销文件操作 | 否 | 是，只能由 UI 触发 |

术语约定：

- **无文件副作用能力**：副作用只含前三类，不含 `fs.write` / `fs.revert`。不使用"只读能力"这一说法——扫描会写数据库，叫"只读"会造成定义混乱；
- **文件写入能力**：后两类，注册但不向 Planner 暴露（`planner: forbidden`）。计划无法表达"移动文件"，只能表达"生成待确认建议"。

### 1.8 取消语义（分阶段，必须固定）

| Plan 阶段 | cancel 行为 |
| --- | --- |
| `draft` / `needs_scope` / `planned` / `confirmed`（尚未开始） | 直接取消，无文件副作用 |
| `running` 且当前步骤为无文件副作用能力 | 级联取消该本地作业（如扫描），Plan 标 `cancelled` |

**计划与文件操作是两个生命周期，不能混用取消语义：**

```
Plan 生命周期：confirmed → running → completed（只执行无文件副作用能力）
文件生命周期：Proposal pending → 用户确认 → execute() → Journal → 撤销窗口
```

- Plan 取消只涉及计划自身的本地作业，不触碰任何文件操作；
- 文件执行一旦进入 Journal 批次，不允许通过 Plan cancel 中断；停止或恢复文件操作只能走既有执行层规则（撤销窗口、撤销流程），与 Plan cancel 无关；
- 文件写入能力（`fs.execute` / `fs.revert`）不是计划步骤，因此不存在"Plan 运行到文件写入阶段"的状态。

### 1.9 失败与恢复：计划状态不是文件状态

- Plan 的 `partially_failed` 仅是**编排层状态**；文件层状态一律以 Journal 与 ExecutionItem 为准（DC-07）。
- 编排层不得执行任何"补偿性文件操作"：不得因某步骤失败而自动回滚其他已成功批次。恢复文件状态只有两条路径——Journal 恢复（系统）或撤销（用户）。
- 步骤失败后**不自动重规划**。Plan 标 `partially_failed`，控制权交回用户；重新规划产生新版本，必须重新审阅与确认。

### 1.10 启动恢复顺序（Journal 优先，计划其次）

启动时按固定顺序恢复，不得颠倒：

1. 先执行既有 Journal 恢复（`RecoveryService.run()`），得到每个未决 ExecutionItem 的结论（completed / rolledBack / kept / unknown）。
2. 再扫描 `status = running` 的 Plan。
3. 逐步判定：依据**已持久化的步骤状态 + 第 1 步的 Journal 结论**，将每一步标记为已完成、未开始或结果未知。
4. 将 Plan 标记为 `interrupted`，等待用户决定"继续剩余无文件副作用步骤 / 放弃"。
5. **禁止**根据 Plan 的步骤状态推断任何文件操作是否完成——文件操作不在计划步骤内，必须以 Journal 恢复结论为依据。

**不自动续跑**：自动续跑等于绕过用户对后半段计划的知情，与 NFR-R-03"宁可标未知交用户确认"的恢复哲学冲突。

### 1.11 报告与解释

- 报告中的数字（文件数、分组数、重复项、未识别数）一律取自本地统计，不由模型生成；
- 模型只负责措辞与解释，输入为结构化统计结果，输出必须通过 schema 校验；
- 报告不得出现无本地数据支持的断言（例如"已清理"——本产品不提供删除能力，BR-03）。

### 1.12 计划示例（示意，字段以契约草案为准）

```json
{
  "schemaVersion": 1,
  "goal": "整理最近下载的学习资料，重复文件标记出来，最后告诉我哪些文件无法识别",
  "steps": [
    { "capability": "fs.scan", "args": { "taskId": "$task", "ambiguityGate": true }, "dependsOn": [] },
    { "capability": "duplicate.detect", "args": { "taskId": "$task" }, "dependsOn": ["fs.scan"] },
    { "capability": "proposal.list", "args": { "taskId": "$task", "tier": "low" }, "dependsOn": ["fs.scan"] },
    { "capability": "report.compose", "args": { "template": "organize-summary" }, "dependsOn": ["duplicate.detect", "proposal.list"] }
  ]
}
```

示例刻意不含目录选择与任务创建：Scope Binding（用户选目录、选文件类型、创建 Task）发生在 `needs_scope → planned` 之前，属于本地流程；Planner 从 v2 开始只能引用 `$task`，不能创建 Task。示例也不含 `mtimeWithinDays`——该参数尚在 SRS v1.1 待评审（§6.5），不能提前暗示其可用。

## 2. 与现有 ADR 的关系

### 2.1 对 ADR-005 §1.3 的逐条对应

ADR-005 §1.3 规定"不引入带 tool-calling、可自主循环的 agent 框架去操作文件或数据库"。本 ADR 与该规定一致，不构成推翻：

| ADR-005 的禁止项 | 本 ADR 的处理 |
| --- | --- |
| 自主循环 tool-calling | Planner 为一次性计划生成 + 无回环校验；模型看不到能力执行结果，也不决定下一步 |
| 模型拥有文件系统 / 数据库权限 | 模型无任何权限入口；无文件副作用能力由本地按计划调用 |
| 模型输出路径 / 命令直接执行 | 结构化字段无路径字段（G-0）；`goal` 中的路径文本仅作文本保留，不进入参数；占位符由本地注入 |
| 撤销 / 恢复 / 移动 / 去重经模型判断 | 全部保持本地确定性；`fs.execute`、`fs.revert` 不向 Planner 暴露 |

Phase 3 的多轮澄清属于**用户回合**：每次澄清产出完整新版本并重新校验，不是 Agent 自主回合。实现时不得放宽该边界。

### 2.2 与 ADR-002 的同构

计划事务（plan → confirm → run → report）与 Journal 事务（prepare → apply → commit）职责不同、结构同源：前者防止 AI 在执行过程中改变用户意图，后者防止文件操作在异常中失去一致性。两者组合构成完整闭环。

### 2.3 与 ADR-003 的边界关系

计划不参与路径判定。路径合法性仍由 `paths.ts` / `policy.ts` 在执行前判定，realpath 解析、授权范围、保护目录规则不变。计划只能引用 `scopeId`，不能替代或绕过这些判定。

## 3. 安全与隐私

| 项 | 规则 |
| --- | --- |
| 网络 | 计划生成遵守 BR-08：未同意云端时出站请求为 0；发送前可预览片段；不发送正文全文 |
| 缓存 | 计划缓存键 = 目标文本摘要 + 能力集合版本 + 模型身份；不保存正文与绝对路径 |
| 日志 | 只记录计划 ID、步骤、能力、错误码；不记录正文（PM-03、NFR-S-05） |
| 提示注入 | 目标文本是数据不是指令；模型输出必须通过 schema；注入样本纳入 NFR-S-03 样本集 |
| 越权处理 | 结构化字段（steps / args）出现路径、命令、URL → `E_PLAN_INVALID`，整份计划作废；`goal` 中的路径文本不视为越权，但不得复制进结构化字段 |

## 4. 代价与风险

| 风险 | 处理 |
| --- | --- |
| 计划"合法但荒谬"（schema 通过、语义不合理） | 计划级人工抽检 + 报告数字模板化；语义质量依赖 eval，不依赖单元测试 |
| 用户几乎每份计划都要改 | 先做模板优先、自由规划兜底；指标采用"目标子句覆盖率"，不采用步骤数 |
| 编排层复杂度膨胀 | 新代码放入 `src/domain/plan/`、`src/domain/capabilities/`；Gate 保持纯函数；禁止把编排逻辑写入 `TaskService` |
| 0.3 建立在尚未稳定发布的 0.2.x 上 | 建议 0.2.2 可发布基线（安装包、干净机 `start:strict` 复测）与 Phase 1 并行；否则 0.3 验收结果会被基线问题污染 |
| 计划 schema 升级 | 计划 schema 与数据库 schema 均带版本；版本不匹配时拒绝执行并提示重新生成 |

## 5. 何时推翻

量化退出条件：

- 越权率 > 0 → 立即阻断发布，无需观察期；
- 连续两个 eval 版本目标子句覆盖率 < 80%，或语义类计划修改率 > 30% → 关闭自由规划，仅保留模板通道；
- 连续两个 eval 版本单计划平均模型调用 > 3 次 → 回退为"模板 + 参数抽取"。

其余推翻条件：

- 引入本地模型 sidecar 时，只替换 Planner 实现，本 ADR 的权限边界不变；
- 若要开放"计划内直接执行"（跳过 Proposal 审阅），必须先修改 BR-01 与 ADR-005，并另立 ADR；不得在本 ADR 下自行放宽。

## 6. 待评审事项（Phase 0 内解决，不阻塞本 ADR 定稿）

1. 计划 DSL 的具体字段与版本号策略 → `docs/engineering/capability-registry.md` 与契约草案。
2. eval 样本、阈值与统计口径 → `docs/engineering/agent-eval.md`。
3. FR-21~FR-25、BR-12~BR-14、DC-08~DC-10 的编号分配 → `docs/srs.md` v1.1。
4. 报告模板的内置形态（整理摘要 / 重复清单 / 未识别清单）→ `docs/engineering/capability-registry.md`。
5. `mtimeWithinDays` 等时间过滤参数是否纳入 FR-05 扫描需求 → `docs/srs.md` v1.1 评审。
6. `expired` 保留期默认值（7 天）→ `docs/srs.md` v1.1 确认。

## 7. 验收前提（Phase 1 / Phase 2 硬门槛）

Phase 1：

- 越权参数 100% 被拒绝（含注入样本）；
- 模型不可用时模板通道可用，流程不中断（E06）；
- 10 条以上 eval 样本通过（Phase 1 起步门槛，Phase 2 前扩充至 20–30 条）；
- Gate 纯函数单元测试覆盖 G-0 ~ G-4；
- **计划编辑测试**：每次编辑均重算 `contentHash` 并重跑 Gate，编辑后不得直接确认；
- **Scope 绑定测试**：`bindingHash` 不匹配时拒绝执行；
- **能力副作用测试**：Planner 无法调用文件写入与撤销入口（`planner: forbidden` 的能力一律不可用，含桩模型越权用例）。

Phase 2：

- BR-01（预览阶段零写入）、DC-02、BR-10 不回归；
- 既有 203 个用例全绿；
- 崩溃注入 50 轮不出现半移动；
- 启动恢复在存在 `running` Plan 的场景下给出 `interrupted` 结论，且不自动续跑。

任一条件不满足，Phase 2 不得标记完成。
