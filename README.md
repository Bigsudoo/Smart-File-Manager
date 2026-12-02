# FolioMind（智序文件管家）

本地优先、可控式的语义文件整理工具，面向 Windows 桌面端。

> **先给建议，确认后才移动；默认不覆盖，每一步都有记录，随时可撤销。**

文件整理最怕的不是「分错类」，而是「分错之后文件没了」。FolioMind 把「整理文件」拆成一条可控链路：授权范围 → 扫描建议 → 用户确认 → 事务化移动 → 可核查记录 → 条件性撤销，模型只负责语义建议，移动、路径校验、冲突处理全部由本地确定性代码完成。

## 功能概览

| 能力 | 状态 |
| --- | --- |
| 授权目录与排除项（目录/关键词/后缀，任务级 + 长期级） | ✅ |
| 扫描（暂停 / 继续 / 取消，10 万文件上限与截断提示） | ✅ |
| 语义分类建议（本地规则默认；本机模型一键探测接入，只送不确定文件，输出必须过 schema） | ✅ |
| 可编辑预览（目录树 / 主题视图、分页、批量改目标、排除） | ✅ |
| 预览内打开文件（扩展名白名单 + 授权范围与符号链接校验，不执行建议） | ✅ |
| 同名冲突（默认跳过 / 保留两份，绝不静默覆盖） | ✅ |
| 执行（按批上限拆批，Journal 事务 + 跨卷 copy→verify→delete） | ✅ |
| 结果（失败重试、定位目录、错误码人话解释） | ✅ |
| 撤销（24h 窗口、哈希与占用校验、仅撤销可恢复项） | ✅ |
| 记录、变更清单、CSV / JSONL 导出 | ✅ |
| 查找（已整理记录 / 已授权索引目录，本地词法检索） | ✅ |
| 重复检测（本地哈希，仅出建议） | ✅ |
| 规则与设置、托盘通知、日志保留清理、崩溃恢复 | ✅ |
| 自然语言查找、智能重命名、冲突 `ask` 策略 | 🚧 计划中 |

## 技术栈

- **Electron 38.8.6**：主进程 + 渲染进程，托盘与系统通知
- **TypeScript 5.9**（严格模式）+ 原生 HTML/CSS/JavaScript（零框架、零运行时依赖）
- **SQLite**（Node 内置 `node:sqlite`）：WAL、单写者、连接级 `synchronous=FULL`，schema v5
- **worker_threads**：哈希与正文解析，失败自动回退主线程
- **node:test**：单进程测试运行器，当前 **255 个用例** 全通过
- **OpenAPI 3.0.3**：41 个 operation，契约即唯一真源

## 快速开始

要求：Windows 10 1909+ / Windows 11 x64，Node.js ≥ 22.6，pnpm。

```powershell
pnpm install
pnpm fetch:electron   # 自建 Electron 下载（pnpm 布局下官方安装脚本不可用）
pnpm build
pnpm start
```

| 命令 | 用途 |
| --- | --- |
| `pnpm start` | 开发模式启动（`--no-sandbox`，本机 Chromium 沙箱不可用的环境妥协） |
| `pnpm start:strict` | 严格模式启动（发布前必须在干净机器验证） |
| `pnpm typecheck` | TypeScript 类型检查（零错误是门槛） |
| `pnpm test` | 全量单元/契约测试（先跑架构门禁，再跑用例） |
| `pnpm verify:arch` | 架构门禁：单文件行数、SQL 写入口归属、只减不增基线 |
| `pnpm build` | 编译主进程/preload，复制 renderer、worker、shared 到 `dist/` |
| `pnpm preflight` | Electron 安装自检 |
| `pnpm bench` | 扫描 / 执行 / 撤销 / 哈希基准 |
| `pnpm crash-test` | 强杀注入与恢复核对（`CRASH_ITERATIONS` 控制轮数） |

## Demo 发行版（便携版）

**下载**：[FolioMind-0.2.2-demo-win32-x64.zip（约 133 MB）](https://github.com/Bigsudoo/Smart-File-Manager/releases/download/v0.2.2-demo/FolioMind-0.2.2-demo-win32-x64.zip)，解压后双击 **`FolioMind.exe`** 即可。免安装，数据保存在程序目录的 `userdata`（不使用 `%APPDATA%`）；发布说明见 [Releases](https://github.com/Bigsudoo/Smart-File-Manager/releases/tag/v0.2.2-demo)。

本地构建（产物不入库）：

```powershell
node scripts/build-release.mjs          # 生成 exe + zip（GUI 冒烟需桌面会话）
node scripts/build-release.mjs --skip-smoke   # 非交互环境：只做结构校验
```

当前版本 `0.2.2-demo`，未做代码签名，SmartScreen 可能提示未知发布者。详见 [`docs/engineering/发行说明-0.2.2-demo.md`](docs/engineering/发行说明-0.2.2-demo.md)（上一版保留在 [`发行说明-0.2.1-demo.md`](docs/engineering/发行说明-0.2.1-demo.md)）。


## 目录结构

```text
.
├─ api/oas.yaml              # 接口契约（唯一真源）
├─ docs/                     # SRS、ADR、设计、研究与工程记录
├─ src/
│  ├─ domain/                # 领域层：不依赖 Electron，可独立单测
│  ├─ main/                  # Electron 主进程：窗口、托盘、IPC 分发、路由
│  ├─ ipc/                   # operationId ↔ OAS 路径映射
│  ├─ renderer/              # 原生 HTML/JS 界面（无 Node 权限）
│  ├─ shared/                # 正文抽取（主线程与 worker 共用）
│  └─ worker/                # 哈希、解析 worker
├─ test/                     # node:test 用例（规则 / 契约 / 故障注入）
├─ scripts/                  # 构建复制、打包、基准、崩溃注入、自检、架构门禁
└─ AGENTS.md                 # 工程约束（分层、事务、禁止清单）
```

## 架构要点

- **渲染层零文件系统权限**：只能通过 preload 暴露的单通道 `window.folio.invoke("METHOD /v1/...")` 调用，动作必须命中主进程白名单。
- **领域层不依赖 Electron**：任务编排、扫描、执行、撤销、恢复、检索都能在 `node:test` 里直接验证。
- **文件写入唯一入口**：所有移动都包在 `MoveTransaction` 里，先写 `prepare` 落盘 → 执行文件操作 → 写 `committed`；失败 `rolledBack`，禁止绕过日志直接 `fs.rename`。事务由工作流入口开启，嵌套 `withTransaction` 直接抛 `E_INTERNAL`。
- **任务状态唯一写入口**：`UPDATE tasks SET` 只允许出现在 `src/domain/task-state.ts`；执行权用条件更新抢占，同一任务并发执行只放一个进入（BR-10）。
- **数据库单写者**：只有主进程持有写连接；worker 只计算、不写库。
- **模型只做语义**：默认 `rules` 模式零网络；`local` 只允许 localhost，`cloud` 必须显式同意且可预览发送片段；输出一律 schema 校验，失败降级为「需复核」。模型调用统一经 `ModelSupervisor` 边界，`new OpenAIClient` 只允许出现在该文件。
- **缓存不存正文**：分类缓存键 = 模型输入摘要（prompt 版本 + 模型身份 + 文件名/相对路径/类型/片段），只保存已校验的分类结果。
- **约束由门禁守**：`scripts/verify-arch.mjs` 把行数上限、SQL 写入口归属和只减不增基线变成 `pnpm test` 的一部分，不依赖人记。

## 已验证

- `pnpm typecheck` 零错误；`pnpm test` **255 / 255** 通过；`pnpm build`、`pnpm preflight` 通过。
- 崩溃注入：50 次强杀，0 半移动、0 丢失（见 `docs/engineering/性能基线.md`）。
- 扫描 1000 个文件约 0.75 s；执行约 59 文件/秒，**尚未达到 NFR-P-07 的 200 文件/秒**，优化必须保持事务语义。

## 已知限制

- 暂无安装包；干净机器上的严格模式启动未复测。
- PDF 支持有限页文本提取，扫描件可选本地 OCR；超过页数/大小上限、加密或超时则回退为「需人工确认」。
- 「打开文件」仅覆盖文档 / 图片 / 音视频 / 压缩包白名单，其余扩展名不支持；Office 临时锁文件（`~$*`）当前仍会被扫描成普通文件。
- 跨卷移动仅有单测覆盖（实际任务的授权根内不可达）。
- 10 万文件量级未做压测。
- 查找为本地词法匹配，不是向量语义检索。
- 「彻底清除数据」与索引片段脱敏尚未实现（规划中）。
- 冲突策略 `ask`、受保护目录 `ask` 当前等同跳过。

**Windows 权限提示**：若执行时所有文件都报 `E_PERMISSION_DENIED`，通常是安全软件把未签名程序降为 Low 完整性。请以管理员身份运行，或在杀毒软件中把程序目录加入信任（关闭「文档保护 / 应用沙箱」）。启动自检会把完整性级别写入 `userdata/startup.log`，并在 Low 时弹窗提醒。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 工程约束与禁止清单（先读） |
| [`docs/srs.md`](docs/srs.md) | 需求基线 v1.0（FR/BR/NFR/DC 编号即契约） |
| [`api/oas.yaml`](api/oas.yaml) | 接口契约（41 个 operation） |
| [`docs/adr/`](docs/adr/) | 架构决策：Electron、事务协议、路径校验、模型接入、AI 边界、Agent 规划边界 |
| [`docs/engineering/性能基线.md`](docs/engineering/性能基线.md) | 扫描 / 执行 / 撤销 / 哈希的实测数据与崩溃注入结果 |
| [`docs/engineering/发行说明-0.2.2-demo.md`](docs/engineering/发行说明-0.2.2-demo.md) | 当前 Demo 版本说明、运行方式、构建基准与已知限制 |

## 许可证

[MIT](LICENSE)。
