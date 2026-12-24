<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg" />
    <img alt="Oh My Agy Logo" src="assets/logo-dark.svg" width="84" />
  </picture>

  <h1>Oh My Agy (<code>oma</code>)</h1>

  <p>
    基于 <a href="https://github.com/stencil-hq/tern-sdk">Tern Surface Protocol (TSP)</a> 与 Google Antigravity 官方 <code>agy acp</code> 构建的独立终端前端 CLI
  </p>
</div>

**Oh My Agy (`oma`)** 采用与 Tern 官方 Agent `omp` 同源的外挂进程架构：在 Tern 窗格中提供原生渲染的聊天界面、原生编辑器（中文 IME / 软换行 / 选区 / 撤销）、多阶段实时 Todo HUD 清单、Orchestrator 三段式编排胶囊、实时思考流、压缩前历史折叠、可点击全屏 Git Diff / Commit 面板、原生多步交互问答卡片、蜂群实时看板（含 Overview 概览与像素小蜜蜂动效）、带对话预览的 `/resume` 会话选择器以及本地系统通知；在非 Tern 终端环境下自动回退，并支持通过普通 SSH 或 Tern Remote 在远端服务器使用。

## 快速安装

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/liansishen/oh-my-agy/main/scripts/install.ps1 | iex
```

默认安装到 `%LOCALAPPDATA%\Programs\oma\oma.exe` 并自动加入用户 `PATH`；若检测到本机已安装 `tern`，将一并安装配套的 `oma-reopen` 会话自动恢复插件。

### Linux / macOS

```sh
curl -fsSL https://raw.githubusercontent.com/liansishen/oh-my-agy/main/scripts/install.sh | sh
```

默认安装到 `~/.local/bin/oma`（以 `root` 运行且存在 `/usr/local/bin` 时自动创建 `/usr/local/bin/oma` 软链接）；若检测到 `tern`，自动安装 `oma-reopen` 插件。

> **安装脚本可选环境变量**：
> - `OMA_VERSION`：指定版本（如 `v0.6.0`，默认 `latest`）
> - `OMA_INSTALL_DIR`：自定义安装目录
> - `OMA_SKIP_PLUGIN=1`：跳过自动安装 `oma-reopen` Tern 插件
> - `OMA_REPO`：自定义 GitHub 仓库（默认 `liansishen/oh-my-agy`）

## 更新 (`oma update`)

```sh
# 检查并更新到最新 GitHub Release（自动校验 SHA256）
oma update

# 仅检查是否有新版本
oma update --check

# 强制重装或切换到指定版本
oma update --force
oma update --version v0.6.0
```

## 核心特性

- **基于 Tern 原生组件与 `omp` 样式/交互约定构建**：基于 `@stencil-hq/tern`（TypeScript + TSX）与 Bun，原生复用 Tern 预加载 `omp*.css` 及 Reader / Spine / Console 三种 Chat Style：
  - **内置 HTTP MCP Todo 工具与多阶段实时 HUD 清单（`/todo`）**：内嵌本地 HTTP MCP 服务（`oma_todo`，启用 `antigravity/alwaysLoad` 并静默自动放行），在输入框上方实时展示多阶段 `omp.hud.todo` 进度清单与 `1:1` `omp.tool.todo` 工具卡片，支持完成后 60 秒自动收起、`/todo` 命令行管理以及 `/resume` 历史回放重建；
  - **压缩前历史折叠与会话配置持久继承**：提供 `ui.collapse_compacted` 设置（默认开启），自动识别 `CHECKPOINT` / `USER_INPUT` 与自动压缩边界并将较早对话折叠为可交互展开/收起的横幅，同时保留完整历史供 `/copy`、`/export`、`/status` 与 `/context` 使用；`/new` 与 `/resume` 自动延续已选模型、思考档位与权限模式；
  - **按模型真实能力的思考档位与 Orchestrator 三段式胶囊**：`/model`（`Alt+P`）按各模型实际能力精准显示 4 档（Neon / Hydrogen）、3 档（Carbon / Argon / Flash / Claude）或禁用（GPT-OSS / Orchestrator），并将编排变体合并为按 `google` 分类与图标展示的单个 `Orchestrator` 入口；切入 Orchestrator 后底部呈现具备多层极光呼吸与运行态强化动效的 `Orchestrator` + 天蓝色 `Plan`（受限 4 选 1）+ 薄荷绿色 `Exec`（受限 2 选 1）短名胶囊，支持独立点击循环思考强度与弹窗切换，并原子持久化至 `~/.gemini/antigravity-cli/settings.json`；
  - **实时思考流 `/thinking [on|off]` 与智能工具折叠**：对应 `agy` `settings.json` 的 `showThinking`，开启后实时输出完整思考过程并在思考完成后保持展开；支持 `All / Compact / Hidden` 工具显示模式（`Alt+O` / `Ctrl+Shift+O`）与 `Ctrl+O` 展开工具解耦；
  - **一体化 Composer 与底部状态栏遥测**：常驻上下文进度条、语义着色权限模式（点击切换）、可点击 Git 分支与脏态（点击打开全屏 Git UI）、实时滑窗 + `transcript.jsonl` 校准的输出速率（`tok/s`）与累计 Token / 缓存命中率（点击查看 `/context`，并在 `/context` 与 `/model` 中展示 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 自动压缩阈值）；
  - **全屏 Git Diff & Commit 界面（点击底部 Git 状态或 `/git`）**：基于 `omp.app.git` 原生组件实现，支持 `Split / Inline / File` 视图、行折行（`Wrap`）、`Path / Tree` 目录树、Unstaged / Staged 折叠分组、双端点重命名预览、单文件或批量 Stage / Unstage、Amend 与提交，以及干净工作区下按第一父提交基准的 HEAD Commit 浏览；
  - **原生交互式问答卡片（`ask_question` / `elicitation/create`）**：在 `initialize` 握手中完整声明 `elicitation` 能力，自动合并 `agy acp` 的单选/多选 + `Other` 自由输入字段，支持鼠标点选与全键盘导航（`↑/↓`、`1–9`、`Tab`/`Shift+Tab`、`Enter`、`Esc`）；
  - **Fleet Tray 实时任务托盘、树状后台任务行与 Work Tape 工作磁带（`omp.tray` / `omp.hud.jobs` / `omp.overlay.tape`）**：按 `omp` 约定将 `omp.tray` 收口为实时展示并行子代理与蜂群成员卡片及折叠 `[✓ N]` 汇总，并在 `omp.working`（后台阻塞等待时显示 `Waiting for …`）正下方以树状单行 `omp.hud.jobs` 展示最多 2 条实时清洗 ANSI/`\r` 尾行的后台任务及 `+N more` 计数（点击定位至 `/jobs` 对应任务），Work Tape 继续保留完整后台命令泳道；
  - **运行中消息排队与并发插队（Queue & Steer）及蜂群直发**：支持在回合执行期间输入后续指令并展示 `omp.queue` 队列条，默认按 `ui.queued_messages`（`queue` / `steer`，可在 `/settings` Interface 页切换）处理 `Enter`，提供 `Ctrl+Enter` 立即插队、`Ctrl+Q` 入队、`Ctrl+G` 反向提交、`Alt+Up` / `Shift+Up` 或 `Edit` 取回编辑以及队列项 `Now` 立即发出；蜂群运行期间支持直接按 `Enter` 并发向协调者发送消息并保持后台成员继续执行；
  - **原版 `agy` 风格 Swarm Board 蜂群实时看板（含 Overview 概览）与像素小蜜蜂动效**：常驻轻量监听 `swarm.json` / `members.json` / `board.jsonl` / `plan.json`，在高度 ≥ 28 行的终端中于看板顶部实时展示集群目标、完成/阻塞进度与最多 6 个并行工作流状态，蜂群模式下按实际成员数动态环绕飞舞像素小蜜蜂；按 `Alt+S`、点击 `jobs` 左侧小蜜蜂或输入 `/swarm board` 打开；
  - **512k 上下文进度条校准**：将 Antigravity 模型上下文窗口进度条上限精准校准为 `512k`（匹配实际模型上下文容量），保证 `/context` 与底部 Meter 占比读数准确；
  - **`agy 1.5.21–1.5.25` ACP 对齐与大对话稳定性**：支持版本化技能目录、优先通过 `agy usage --json` 获取账户配额、支持标准 ACP `session/fork` 独立分叉会话与活跃会话 `-32002` 恢复、展示 `autoReview` 自动审批与升级原因徽标，并通过有界尾窗流式读取与空输出 `schedule` 收敛保障数 GB 级会话稳定运行；
  - **原生 Plan Review 审阅面板与 `/artifact` 入口（`omp.overlay.planReview`）**：自动捕获单模型与 Orchestrator 在 `plan` 模式下完成落盘的计划制品并在回合结束时弹出审阅面板，内置左侧目录导航、Tern 原生 `<doc>` 双击原地编辑与划词边栏批注、分裂式 `Approve / Refine` 按钮（支持恢复进入 `plan` 前模式与切换执行模型）、`Save` 另存与 `Esc` 草稿保留，并可通过 `/artifact`（`/review`）随时重开或切换多份会话制品；
  - **增强粘贴（OSC 5522）、多模态附件与 `agy 1.5.26–1.5.31` ACP 对齐**：支持 OSC 5522 流式图片传输、跨平台（含 WSL/SSH）多格式剪贴板图片识别、大段粘贴折叠与附件加载胶囊；支持音频、视频与 PDF 多模态提示块；全面适配 `agy 1.5.26–1.5.31`（ACP HTTP MCP、`eagerMcpServers`、`oma_todo` 延迟调用兼容、`usageIndicators` 状态栏指标、按轮次 `messageId` 对话分叉与 `agy login` 认证切换、计数与纯说明配额组、本地 HTML `<agent-embed>` 渲染、`/git` `f:/-f:` 路径筛选、`/copy prompt` / `Alt+C`、自动压缩上限百分比对齐、多市场同名插件区分、服务端取消/中止轮次清理孤儿审批与提问卡片、`/usage` 账号资格验证链接与 CLI 输出净化、跨模型族服务端默认推理强度缓存，以及 Windows 双斜杠 `file://C:/` URI 标准化和 Diff hunk 行号统计修复）；
  - **`agy 1.5.32` 适配与 `Tern / omp` 界面 1:1 对齐（v0.5.4）**：权限模式仅保留在 Composer 顶部标签栏并展示 `Default` 模式；按真实 `512k` 上下文上限展示底部 Meter，并在 1:1 复刻 `omp` 的阈值/压缩/精简图标标记与 `×N` 压缩计数后缀，同时明确提示 `agy acp` 忽略 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 的情况；适配 `agy 1.5.32`（ACP 自动压缩门控、会话列表按工作目录筛选、Admin 托管 MCP 只读策略、软链配置文件保留及登出状态清理）；将 `/jobs` 迁移为原生 Tern 页签布局，并将 `PlanReview` 与 `/git` 界面（中文视图页签、Commit 输入框聚焦排版与 Diff 忽略空白字符开关）与 `omp` 1:1 对齐；
  - **`agy 1.6.0–1.6.2` 全面适配与启动性能优化（v0.5.5）**：移除启动期阻塞版本探测并加固子进程超时清理；适配 `agy 1.6.0`（`<agent-embed>` 本地路径与 URL 安全守卫、MCP 服务名校验、Remote Control 凭证保护与 ACP 能力协商）；适配 `agy 1.6.1`（`tmux` 默认启用 OSC 9;4、OSC 7501 携带标题与 `AGY_CLI_OSC7501_MESSAGES=brief`、纯媒体提示词回放、审批标签与认证净化、多模态 `read_file` 参数展示）；适配 `agy 1.6.2`（`<agent-embed>` 优先渲染同名 `.md` 伴生文件否则展示可点击 `file://` 链接、`default` 模式显示文案改为 `Request review`、插件列表与预览解析并标示 `needs review` 审核状态、OSC 7501 `state=done` 附带去除 Markdown 与代码块的首行纯文本回复预览）；
  - **`agy` P0–P2 全量适配与 `tern` v1.0.3 / `omp` 界面同步（v0.6.0）**：完整对齐 `ANTIGRAVITY_GEMINI_DIR` 目录解析与已保存模型读取、去除 512k 上下文硬上限并跟踪 `cache_write`/`thought` Token 与滚动日志、`additionalDirectories`/转向/AIR fork v1（`/fork` 与 `/rewind`）、结构化通知、多窗口配额与 SQLite 子代理权威状态观测、`mcpCapabilities` 门控、隐藏轨迹过滤、`/cd` 与 `/changelog`（官方更新日志加载与托管 CLI）以及编辑/写入/读取 Diff 预览增强；同步 `@stencil-hq/tern` v1.0.3（`annotate` / `hold` / `links` 特性、`CheckoutEvent` / `RangeEvent`、OSC 5522 剪贴板分包与 `inPlace` 表面），落地子代理与 `/rewind` 原位视图（空闲双击 `Esc` 呼出与撤销 Toast）、`/usage` `omp.usage.*` 视图、`/info`（`omp.overlay.sessionInfo`）、`/mcp add`（`omp.overlay.mcpAdd`）、`omp.overlay.login`、窄屏/触控 `omp.overlay.ask` 与孤立审批 `omp.overlay.permission`、密钥粘贴检测脱敏横幅（`omp.secret-paste.*`）、`omp.reads` / `omp.ask.fold` / `omp.fleet.*` / `omp.irc.*`、窗口化/侧边预览 Picker、`lightDismiss` 与 `--omp-*` 样式令牌；
  - **`omp` 风格双行/逐步骤轮次用量遥测与 `oma update` SOCKS5 代理**：新增 `omp.usage.turn` 与 `omp.turn.usage` 双行轮次耗时/TTFT/TPS 与分步 Token 统计，并为 `oma update` 内置 SOCKS5/SOCKS5h 代理支持；
  - **中英文双语国际化支持（`en` / `zh-CN`）**：支持通过 `ui.locale`（`auto` / `en` / `zh-CN`，默认 `auto`）、`--locale <tag>` 启动参数以及 Tern TSP `locale` 协议事件与系统语言环境（`LC_ALL`/`LC_MESSAGES`/`LANG`）自动检测并实时切换界面语言，全面覆盖 Composer、设置面板、斜杠命令补全与全部浮层弹窗，并同步提供 [oma-reopen](plugins/oma-reopen/plugin.toml) 插件中文元数据；
  - **光标下方 `/` 与 `@` 智能补全 & 全量命令**：支持带空格、逗号与前导 `@` 路径的统一 `@"..."` 文件引用解析，覆盖 `/artifact`（`/review`）、`/todo`、`/resume`、`/fork`、`/rewind`、`/cd`、`/changelog`、`/git`、`/jobs`（`/tasks`）、`/settings`（`/config`）、`/permissions`、`/status`、`/info`、`/context`、`/usage`、`/mcp`、`/plugins`、`/skills`、`/agents`、`/model`、`/thought`、`/thinking`、`/mode`、`/new`、`/export`、`/copy`、`/login`、`/logout`、`/log`、`/compact`、`/help`、`/quit`；
  - **可靠的后台任务收敛、完成门控与终端光标抑制**：精准收敛 Timer、Cron、后台任务与 `manage_task` 状态，将 HUD `jobs` 计数与独立子代理严格解耦；后台执行结束后等待 `transcript.jsonl` 权威 `planner_final` 才发出 `OSC 7501 state=done`；双锁 + 节流重申 `DECTCEM` 消除 Windows ConPTY 下孤立光标。
- **跨平台单文件分发**：通过 `bun build --compile` 打包为 Windows / Linux / macOS 独立单可执行文件，零外部运行时依赖。
- **可选 Tern 重启自动恢复**：配套轻量 Host 插件 [plugins/oma-reopen](plugins/oma-reopen/README.md)，在 Tern 守护进程重建或分屏时自动拉起 `oma --resume` 续接会话。
- **合规与后端能力边界**：严格调用官方未修改的 `agy acp` 二进制并走其原生本地认证，不提取/转发 OAuth Token，不触碰任何凭证文件。受限于当前 `agy acp` 协议接口：
  - `/usage` 优先通过官方 `agy usage --json` 获取模型配额与重置时间，并结合当前会话 Token、缓存命中率与输出速率统计展示；
  - `--fork` 在 `agy acp 1.5.23+` 上调用标准 ACP `session/fork` 创建独立分叉会话，在旧版后端上自动回退为加载原会话；
  - `/resume` 搜索基于 ACP `session/list` 与本地预览缓存正文，不做全量磁盘对话全文索引。

## 从源码构建

前置依赖：[Bun](https://bun.sh) 1.4+ 与官方 `agy` CLI。

```powershell
# 安装依赖
bun install

# 类型检查与单元测试
bun run typecheck
bun test

# 编译单文件可执行程序
bun run build:win     # dist/oma.exe
bun run build:linux   # dist/oma

# 或使用 Windows 构建脚本一键完成测试、编译并安装至用户 PATH
.\scripts\build.ps1 -Install -AddToPath
```

如需手动安装 `oma-reopen` Tern Host 插件：

```powershell
tern plugin install .\plugins\oma-reopen
```

## 文档索引

- 详细系统设计与架构规范：[docs/DESIGN.md](docs/DESIGN.md)
- 发布与分支协作规范：[docs/RELEASE.md](docs/RELEASE.md)
- `oma-reopen` 重启自动恢复插件说明：[plugins/oma-reopen/README.md](plugins/oma-reopen/README.md)

## License

[MITNC-1.0](LICENSE) (`LicenseRef-MITNC-1.0`)
