# FolioMind（智序文件管家）

本地优先、可控式的语义文件整理工具，面向 Windows 桌面端。

> **先预览建议，确认后才移动或改名。默认跳过同名冲突，执行有记录，符合条件的操作可撤销。**

文件整理最怕的不是「分错类」，而是「分错之后文件没了」。FolioMind 把「整理文件」拆成一条可控链路：授权范围 → 扫描建议 → 用户确认 → 事务化移动 → 可核查记录 → 条件性撤销，模型只负责语义建议，移动、路径校验、冲突处理全部由本地确定性代码完成。

## 功能概览

| 能力 | 状态 |
| --- | --- |
| 授权目录与排除项（目录/关键词/后缀，任务级 + 长期级） | ✅ |
| 扫描（暂停 / 继续 / 取消，10 万文件上限与截断提示） | ✅ |
| 语义分类建议（默认本地规则，可选本机模型，输出经过结构和路径校验） | ✅ |
| 可编辑预览（两级目录树 / 主题视图、分页、批量改目标、排除） | ✅ |
| 「依据」内打开文件（使用系统默认应用，校验文件类型、授权范围和符号链接） | ✅ |
| 「依据」内手动重命名（保留扩展名，重新确认并执行后才生效） | ✅ |
| 同名冲突（默认跳过 / 保留两份，绝不静默覆盖） | ✅ |
| 执行（按批上限拆批，Journal 事务 + 跨卷 copy→verify→delete） | ✅ |
| 结果（失败重试、定位目录、错误码人话解释） | ✅ |
| 撤销（默认 24 小时，可设窗口；检查哈希与文件占用） | ✅ |
| 记录、变更清单、CSV / JSONL 导出 | ✅ |
| 删除本次整理（仅清除未执行的建议与记录，保留用户文件） | ✅ |
| 查找（已整理记录 / 已授权索引目录，关键词搜索或智能查找） | ✅ |
| 重复检测（本地哈希，仅出建议） | ✅ |
| 规则与设置、托盘通知、日志保留清理、崩溃恢复 | ✅ |
| 语义检索、根据正文自动生成批量改名建议 | 🚧 暂未接入 |

## 整理与本机模型

1. 在「整理」选择授权目录、文件类型和排除项，然后扫描。文件名用途明确时直接用规则，可跳过正文提取。
2. 启用本机模型后，证据不足的文件可由模型根据文件名、相对路径、文件类型及可用片段给出建议。程序再汇总用途，只从固定白名单归纳大类，并可复用同一授权目录下已确认的白名单分类。「其他资料」和「未归类」各自独立，进入「未归类」的建议标为需复核。
3. 在预览点「依据」查看使用的关键词和正文片段、打开普通文件或填写新文件名。可以调整目标目录或排除文件，确认执行后才在磁盘上移动或改名。
4. 在「规则」点击「批量改名保留同名文件」，可给待确认任务中的同名建议添加序号，并开启后续自动改名。改名后的建议仍需确认。

默认「本地规则」可离线运行。接入 Ollama 或 LM Studio 时，先运行本机模型服务，在「设置」选择「本地模型」，可用「检测本机模型」填入端点和模型。点击「保存模型配置」，再「测试连接」。例如，Ollama 的 Base URL 为 `http://127.0.0.1:11434/v1`，模型名填本机已下载的名称。API Key 可按本机服务要求填写。云端模型接入当前暂停。

### 正文提取和大文件

| 文件格式 | 当前处理方式 |
| --- | --- |
| `.docx` | 按包内索引读取样式和有限正文。先取标题或目录线索，再用正文段落补充。可对超过 2 MB 的文件取样，仍受单文件读取、解压、耗时和片段长度限制。 |
| `.doc`、`.xls`、`.xlsx`、`.pptx` | 单文件正文提取上限为 2 MB（2,000,000 字节）。旧版 `.doc`、`.xls` 需要本机解析组件。 |
| PDF | 正文提取上限为 64 MiB，按有限页数读取文字层。文字层缺失或乱码时，可尝试 Windows 本机抽页 OCR。 |
| 纯文本 | 按片段读取，提取结果用于分类和依据预览。 |

超过正文提取预算、文件加密或解析超时时，仍可使用文件名等线索生成分类建议。正文为空，文件名和相对路径只有编号或通用占位词的文档会保留为「需复核」。

## 技术栈

- **Electron 38.8.6**：主进程 + 渲染进程，托盘与系统通知
- **TypeScript 5.9**（严格模式）+ 原生 HTML/CSS/JavaScript（无前端框架）
- **SQLite**（Node 内置 `node:sqlite`）：WAL、单写者、连接级 `synchronous=FULL`，schema v5
- **worker_threads 与独立解析进程**：哈希、正文提取和有限页 OCR。解析失败时保留现有分类线索
- **node:test**：单进程测试运行器，当前 **274 个用例**全通过
- **OpenAPI 3.0.3**：43 个 operation，契约即唯一真源

## 快速开始

源码运行使用 Windows x64、Node.js 22.16+ 和 pnpm。最近一次全量验收使用 Node.js 22.20.0。

```powershell
pnpm install
pnpm fetch:electron   # 自建 Electron 下载（pnpm 布局下官方安装脚本不可用）
pnpm build
pnpm start
```

源码构建如需 PDF、旧版 Word 或旧版 Excel 解析，可在 `pnpm build` 之前执行 `pnpm fetch:pdf` 和 `pnpm fetch:legacy-office`。脚本将解析组件放到 `D:\tools`。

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

**下载已发布的快照**：[FolioMind-0.2.2-demo-win32-x64.zip（约 133 MB）](https://github.com/Bigsudoo/Smart-File-Manager/releases/download/v0.2.2-demo/FolioMind-0.2.2-demo-win32-x64.zip)。解压后双击 **`FolioMind.exe`**，按 Windows UAC 提示授权启动。程序免安装，数据保存在程序目录的 `userdata`。上面的功能介绍以 `master` 为准，体验预览中手动改名等发布标签之后的功能，请从当前源码构建。 [Demo 发布说明](https://github.com/Bigsudoo/Smart-File-Manager/releases/tag/v0.2.2-demo)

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
- **模型只做语义**：默认 `rules` 无网络请求；`local` 只允许本机回环端点；当前暂停 `cloud`。模型输出经过结构校验，失败时根据已有分类线索降级。模型调用统一经 `ModelSupervisor`。
- **缓存不存正文**：分类缓存键 = 模型输入摘要（prompt 版本 + 模型身份 + 文件名/相对路径/类型/片段），只保存已校验的分类结果。
- **约束由门禁守**：`scripts/verify-arch.mjs` 把行数上限、SQL 写入口归属和只减不增基线变成 `pnpm test` 的一部分，不依赖人记。

## 已验证

- 类型检查、架构门禁及构建通过。全量回归 **274 / 274** 通过，覆盖本机大类白名单、同名冲突批量改名、大 DOCX 正文取样、增量扫描、任务级清除、手动改名、执行、撤销与目录联接拦截。
- 崩溃注入：50 次强杀，0 半移动、0 丢失（见 `docs/engineering/性能基线.md`）。
- 扫描 1000 个文件约 0.75 s；执行约 59 文件/秒，**尚未达到 NFR-P-07 的 200 文件/秒**，优化必须保持事务语义。

## 已知限制

- 暂无安装包；干净机器上的严格模式启动未复测。
- 「打开文件」仅覆盖文档 / 图片 / 音视频 / 压缩包白名单，其余扩展名不支持；Office 临时锁文件（`~$*`）当前仍会被扫描成普通文件。
- 跨卷移动仅有单测覆盖（实际任务的授权根内不可达）。
- 10 万文件量级未做压测。
- 「搜索」按关键词匹配。「智能查找」可使用已配置的本地模型解析主题词和筛选条件，应用在本机匹配并排序。模型不可用时自动切回关键词查找。
- 「全局彻底清除数据」与索引片段脱敏仍在规划中。
- 冲突策略 `ask` 和 `skip` 都把新冲突留在冲突清单中，由用户据情况处理。

**Windows 权限提示**：发布版启动器会请求管理员权限，实际移动仍受授权目录、排除项和 Windows 权限约束。若执行报 `E_PERMISSION_DENIED`，可查看执行记录中的路径和错误详情。启动自检将进程完整性级别写入 `userdata/startup.log`，检测到 Low 时会提醒。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 工程约束与禁止清单（先读） |
| [`docs/srs.md`](docs/srs.md) | 需求基线 v1.3（FR/BR/NFR/DC 编号即契约） |
| [`api/oas.yaml`](api/oas.yaml) | 接口契约（43 个 operation） |
| [`docs/adr/`](docs/adr/) | 架构决策：Electron、事务协议、路径校验、模型接入、AI 边界、Agent 规划边界 |
| [`docs/engineering/性能基线.md`](docs/engineering/性能基线.md) | 扫描 / 执行 / 撤销 / 哈希的实测数据与崩溃注入结果 |
| [`docs/engineering/发行说明-0.2.2-demo.md`](docs/engineering/发行说明-0.2.2-demo.md) | 当前 Demo 版本说明、运行方式、构建基准与已知限制 |

## 许可证

[MIT](LICENSE)。
