# 编号分配与追溯表（0.3.x / SRS v1.1）

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 编号分配与追溯（Phase 0 产物 6） |
| 版本 | v0.1（草案，待评审） |
| 日期 | 2026-11-19 |
| 上游 | `docs/srs.md` v1.1；ADR-006；`docs/engineering/capability-registry.md`；`docs/engineering/agent-eval.md` |
| 下游 | Phase 1 实现与测试；契约合并检查 |

## 0. 目的

给新增编号一个唯一出处。避免三种常见漂移：编号在文档里、定义在别处、测试又对不上；契约合并后计数没更新；ADR 之间互相引用错章节。

本表是**维护工具**，不是需求来源。需求以 SRS 为准，架构以 ADR 为准，接口以合并后的 `api/oas.yaml` 为准。

## 1. 编号空间现状

| 类别 | 已用区间 | v1.1 新增 | 下一个可用 | 规则 |
| --- | --- | --- | --- | --- |
| 功能需求 FR | FR-01 ~ FR-20（v1.0） | FR-21 ~ FR-25 | FR-26 | 只追加，不复用 |
| 硬性规则 BR | BR-01 ~ BR-11 | BR-12 ~ BR-14 | BR-15 | 插入硬性区，与可配规则 BR-20~27 分隔 |
| 可配规则 BR | BR-20 ~ BR-27 | — | BR-28 | 数值变更需实测证据（SRS 冻结条款） |
| 一致性约束 DC | DC-01 ~ DC-07 | DC-08 ~ DC-10 | DC-11 | 每条必须有自动化校验用例 |
| 非功能需求 NFR | P/S/R/U/C/M 各组 | — | 按组递增 | 沿用 v1.0 |
| ErrorCode | 20 个 | 5 个（E_PLAN_* ×4 + E_CAPABILITY_NOT_ALLOWED） | — | 只能取 OAS 枚举值 |
| OAS operation | 39 个 | 7 个（plans 与 capabilities） | — | 合并后 46 |
| 计划能力 | 8 个 planner=allowed、4 个 ui-only | — | — | 未注册即不可用 |

## 2. 新增编号分配表

| 编号 | 定义位置 | 计划实现位置 | 测试 | 验收 |
| --- | --- | --- | --- | --- |
| FR-21 | `docs/srs.md` 第 3 章 | `src/domain/plan/generate.ts` | `test/plan-generate.spec.ts` | 8.1 计划功能 |
| FR-22 | `docs/srs.md` 第 3 章 | `src/domain/plan/edit.ts`、Gate | `test/plan-edit.spec.ts` | 8.1 计划功能 |
| FR-23 | `docs/srs.md` 第 3 章 | `src/domain/plan/freeze.ts` | `test/plan-freeze.spec.ts` | 8.1 计划数据 |
| FR-24 | `docs/srs.md` 第 3 章 | `src/domain/plan/runner.ts` | `test/plan-run.spec.ts` | 8.1 计划可靠性 |
| FR-25 | `docs/srs.md` 第 3 章 | `src/domain/plan/report.ts` | `test/plan-report.spec.ts` | 8.1 计划功能（P1） |
| BR-12 | `docs/srs.md` 6.1 | `src/domain/plan/state.ts` | `test/br12.spec.ts` | 8.1 计划数据 |
| BR-13 | `docs/srs.md` 6.1 | `src/domain/plan/gate.ts`（G-0） | `test/br13.spec.ts` | 8.1 计划安全 |
| BR-14 | `docs/srs.md` 6.1 | `src/domain/plan/freeze.ts` | `test/br14.spec.ts` | 8.1 计划数据 |
| DC-08 | `docs/srs.md` 5.3 | `src/domain/plan/binding.ts` | `test/dc08.spec.ts` | 8.1 计划数据 |
| DC-09 | `docs/srs.md` 5.3 | `src/domain/plan/runner.ts` | `test/dc09.spec.ts` | 8.1 计划数据 |
| DC-10 | `docs/srs.md` 5.3 | `src/domain/plan/runner.ts` + Journal 关联 | `test/dc10.spec.ts` | 8.1 计划数据 |
| E_PLAN_INVALID | `api/oas.yaml`（合并后） | `src/domain/errors.ts`、Gate | `test/contract.spec.ts` | — |
| E_PLAN_NOT_FOUND | 同上 | 同上 | 同上 | — |
| E_PLAN_STATE_INVALID | 同上 | 同上 | 同上 | — |
| E_PLAN_BUDGET_EXCEEDED | 同上 | Gate 预算 | 同上 | — |
| E_CAPABILITY_NOT_ALLOWED | 同上 | Gate 白名单 | 同上 | — |

> 实现位置为 Phase 1 计划，允许调整；调整后必须回填本表，否则表格失效。

## 3. 追溯矩阵（0.3.x）

| FR | ADR-006 | 能力注册表 | OAS operation | eval 样本 | 验收 |
| --- | --- | --- | --- | --- | --- |
| FR-21 | §1.1、§1.5、§1.10 | task.create、fs.scan | `createPlan`、`getPlan` | E-01 ~ E-10 | 8.1 计划功能 |
| FR-22 | §1.5（编辑重过 Gate） | — | `editPlan` | E-02、E-10 | 8.1 计划功能 |
| FR-23 | §1.4、§1.5 | — | `confirmPlan` | — | 8.1 计划数据 |
| FR-24 | §1.7、§1.8、§1.9 | 8 个只读能力 | `runPlan`、`cancelPlan` | E-02 | 8.1 计划可靠性 |
| FR-25 | §1.11 | report.compose | —（本地模板） | E-02 | 8.1 计划功能（P1） |
| BR-12 | §1.2 | — | `confirmPlan` | — | 8.1 计划数据 |
| BR-13 | §1.3（G-0） | 全部能力的 argsSchema | 所有写操作 | E-04、E-07 | 8.1 计划安全 |
| BR-14 | §1.5 | — | `editPlan` | E-02 | 8.1 计划数据 |
| DC-08 | §1.4 | — | `runPlan` | E-04 | 8.1 计划数据 |
| DC-09 | §1.5 | — | `runPlan` | — | 8.1 计划数据 |
| DC-10 | §1.9 | fs.execute（ui-only） | 既有 executions | — | 8.1 计划可靠性 |

## 4. 编号纪律

1. 只追加，不复用；删除的编号保留空号，记入"作废编号"表（当前为空）。
2. 引用一律写编号（如 `FR-23`、`BR-13`），不写"之前说的"。
3. 改编号必须同步六处：SRS 实体表、ADR、OAS、测试名、eval 样本、本表。
4. 新编号必须同时具备"定义 → 实现 → 测试"三段；缺一段视为未落地，不得进入版本说明。
5. 契约合并后更新本表 OAS 计数（39 → 46）。

## 5. 交叉引用一致性检查

改接口或合并契约时按顺序执行：

| # | 检查项 | 当前状态 |
| --- | --- | --- |
| 1 | `AGENTS.md` §0 资产索引 | 只到 ADR-005，**待用户授权更新** |
| 2 | `AGENTS.md` §0.1 规则文件清单 | 只到 ADR-005，**待用户授权更新** |
| 3 | `README.md` 文档索引 | 未列 0.3 文档，Phase 1 前更新 |
| 4 | `docs/srs.md` §9 追溯矩阵 | v1.1 已同步 |
| 5 | `api/oas.yaml` operation 计数 | 当前 39，合并后 46 |
| 6 | `src/main/routes.ts` 白名单 | Phase 1 新增 7 条 |
| 7 | `test/contract.spec.ts` 计数 | Phase 1 更新 |

## 6. 已知不一致（登记，本阶段不修）

| 项 | 现状 | 处理 |
| --- | --- | --- |
| `AGENTS.md` 索引未含 ADR-006 | 规则文件，需明确授权 | 由用户决定，转 Accepted 时一并更新 |
| `README.md` 写"38 个 operation" | 实际 39（合并后 46） | Phase 1 随契约合并一起改 |
| `README.md` 文档索引未列 0.3 文档 | 新增 4 份 Phase 0 文档 | 同上 |
| SRS R-04 的「v1.1」与本次 v1.1 同名不同义 | 校准回填 vs 计划增量 | SRS 10.2 已加注释 |

## 7. 版本记录

| 版本 | 日期 | 说明 |
| --- | --- | --- |
| v0.1 | 2026-11-19 | 初版：编号空间、分配表、追溯矩阵、一致性检查清单 |
