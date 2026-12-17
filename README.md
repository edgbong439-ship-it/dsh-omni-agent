# dsh-omni-agent

`dsh-omni-agent` 是一个面向 DeepSeek Harness（DSH）的**单一聚合插件（Meta-Plugin）**：一次安装，集中提供自主运行所需的 7 组能力——静默命令执行、精细文件编辑与大纲/PDF、本地浏览器自动化、持久定时调度、技能检索/联网搜索/项目记忆、命令护栏，以及多 Agent 消息、Worktree 与并行任务编排。

- 一个 Cordis 插件包：`src/index.ts` → 构建产物 `lib/index.js`
- 一条配置行：`cordis.patch.yml` 内的 `omni-agent`
- 默认**零配置自动适配浏览器**：启动时自动探测本机 `ego-browser`（已安装则自动启用 `ego_skill` / `ego_run` 共 **20 个工具**；未安装则自动回退到内置 Playwright 驱动共 **23 个工具**），也可按 `features` 手动指定
- 自动跟随 DSH 会话工作目录（`workingDirectory` 服务），桌面端跨项目切换无需手动改 `allowedRoots`
- 仓库自带预编译 `lib/`，支持 GitHub 直接零编译秒装
- 零 DSH 私有运行时依赖：工具以标准 ToolDefinition 注册，已通过真实 Cordis + DSH `ToolsService` + `NativeToolRegistry` 加载冒烟

> **提示**：安装到新 profile 时建议先用独立测试 profile 验证，确认权限与工作区根目录后再切到日常主会话。

---

## 安装

### 方式 A：直接从 GitHub 安装（推荐）

仓库已预打包 `lib/` 构建产物，**无需本机编译环境**（即使包管理器带 `--omit=dev` 也能直接安装）：

```powershell
dsh plugin --profile <profile> add github:edgbong439-ship-it/dsh-omni-agent
```

### 方式 B：本地克隆 / 本地目录安装

```powershell
git clone https://github.com/edgbong439-ship-it/dsh-omni-agent.git
cd dsh-omni-agent
npm install
npm run build
dsh plugin --profile <profile> add <path-to-dsh-omni-agent>
```

或通过 DSH 桌面/Web 的 **Plugins → Add plugin** 选择本地目录。`package.json` 已声明：

```json
"dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "listedByDefault": false }
```

同时提供了 `"prepare": "npm run build"`，从 Git 安装时会自动生成 `lib/` 构建产物。

### 方式 C：手动合并配置行

将 [`cordis.patch.example.yml`](cordis.patch.example.yml) 的配置行合并到目标 profile 的 `cordis.patch.yml`，按需调整 `features`、路径与超时。请保持 `name` 可被 DSH 的 Node 解析器解析（使用 bundle 安装由 `dsh plugin` 自动写入 `node_modules`；手动模式可使用 `file:` 依赖或绝对路径）。

`!!js` 表达式是 DSH patch 支持的标准写法，例如 `workspaceRoot: !!js process.cwd()`。若运行环境需要固定路径，直接写字符串即可。

---

## 配置说明

所有字段均可省略（`resolveConfig` 会补齐默认值）。`config` 整块会替换默认值，而不是深合并，因此未写的嵌套字段使用各自内置默认值。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `process.cwd()` | 项目根目录；相对 `dataDir`/`allowedRoots` 的基准 |
| `dataDir` | `<workspaceRoot>/.dsh-omni` | 插件数据目录（调度持久化、ego 脚本、浏览器沙箱、输出溢出文件） |
| `allowedRoots` | `[workspaceRoot]` | 读写工具的额外允许根目录；插件已自动跟随 DSH 当前会话工作目录，一般无需手填（亦支持环境变量 `OMNI_ALLOWED_ROOTS`） |
| `maxToolOutputBytes` | `8192` | 单个工具输出超过该字节数时溢出到文件并返回首尾摘要 |
| `maxToolOutputLines` | `200` | 单个工具输出超过该行数时同样溢出 |
| `features.shell` | `true` | `run_silent_command` / `manage_task` |
| `features.fsPro` | `true` | `apply_edits` / `quick_outline` / `read_media_info` |
| `features.browser` | 自动探测 | 内置 Playwright 驱动：`browser_open/snapshot/act/screenshot/close`（未指定时，未检测到 `ego-browser` 自动开启） |
| `features.egoBrowser` | 自动探测 | 本机 `ego-browser` 驱动（保留登录态与 TaskSpace）：`ego_skill` / `ego_run`（检测到 `ego-browser` 时自动开启） |
| `features.scheduler` | `true` | `schedule_task` / `list_schedules` / `cancel_schedule` |
| `features.skills` | `true` | `skill_list` / `skill_read` / `search_web` / `memory_log` / `memory_query` |
| `features.guardrails` | `true` | 命令三级分类 + 内置命令护栏 + 静默执行校验 |
| `features.orchestrator` | `true` | 消息邮箱、Worktree、并行任务 |
| `shell.defaultWaitMs` | `8000` | 等待前台输出的默认时长（被限制在 min/max 之间） |
| `shell.minWaitMs` / `maxWaitMs` | `500` / `30000` | 同步等待时长范围 |
| `shell.maxRingBufferLines` | `2000` | 每任务输出环形缓冲行数 |
| `shell.env` | `{}` | 追加子进程环境变量 |
| `shell.persistDroppedOutput` | `false` | 环形缓冲丢弃行时是否落盘到任务日志 |
| `shell.extraSafePatterns` | `[]` | 追加允许直放的命令正则字符串（**永不绕过 `blocked` 规则**） |
| `egoBrowser.executable` | `'ego-browser'` | `ego-browser` 可执行文件路径（亦读 `OMNI_EGO_EXECUTABLE`） |
| `egoBrowser.defaultTimeoutMs` | `60000` | `ego_skill` / `ego_run` 默认执行超时 |
| `egoBrowser.maxTimeoutMs` | `300000` | `ego_skill` / `ego_run` 最大超时上限 |
| `egoBrowser.scriptsDir` | `<dataDir>/ego-scripts` | `ego_run` 持久化的 UTF-8 `.mjs` 轮次脚本目录 |
| `browser.headless` | `true` | 内置 Playwright 驱动无窗口启动（`features.browser: true` 时生效） |
| `browser.idleTimeoutMs` | `600000` | 共享浏览器空闲自动关闭时间 |
| `browser.maxPages` | `5` | 最大并发页面数，超出按 LRU 关闭最旧页面 |
| `browser.executablePath` | 自动探测 | Chrome/Edge 路径；也可用环境变量 `OMNI_BROWSER_EXECUTABLE` |
| `browser.userDataDir` | 临时隔离目录 | 浏览器 profile 目录 |
| `skills.dirs` | `[]` | 追加技能目录；默认扫描 `~/.dsh/skills` 与 `<workspaceRoot>/.dsh/skills` |

数值会被归一化：整数下限为 1（浏览器空闲下限 50 ms），非法类型回退默认值。

### 环境变量

| 变量 | 用途 |
| --- | --- |
| `TAVILY_API_KEY` / `SERPER_API_KEY` / `BRAVE_API_KEY` | `search_web` 优先使用的搜索后端（按此顺序） |
| `OMNI_ALLOWED_ROOTS` | 追加允许访问的根目录列表（Windows 用 `;`、macOS/Linux 用 `:` 分隔） |
| `OMNI_EGO_EXECUTABLE` | 指定 `ego-browser` 可执行文件 |
| `OMNI_BROWSER_EXECUTABLE` | 指定内置 Playwright 驱动的 Chrome/Edge 可执行文件 |
| `DSH_INSTALL_ROOT` | 仅冒烟测试/脚本使用：已安装 DSH 的 `resources/app/dsh` 路径 |

未配置搜索 Key 时，`search_web` 自动回退 DuckDuckGo HTML/Lite 解析。

---

## 工具清单（默认 20 个，含内置 Playwright 最多 25 个）

| 模块 | 工具 | 说明 |
| --- | --- | --- |
| Shell | `run_silent_command` | 跨平台静默执行（Windows PowerShell 隐藏窗口）；按 `safe / approval / blocked` 分级，`approval` 返回 `NEED_APPROVAL`，`blocked` 返回 `BLOCKED`；支持 `shell.extraSafePatterns` 追加直放正则；`waitMsBeforeAsync` 内未结束则转后台并返回 `taskId` 与部分输出 |
| Shell | `manage_task` | `action: list / status / send_input / kill`；环形缓冲、ANSI 清洗、进程树终止、可选丢弃日志 |
| FS-Pro | `apply_edits` | 批量精确编辑：`createContent`（新建/覆盖）或唯一匹配 `hunks`（`replaceAll` 可选）；先全量校验后临时文件+重命名写入，失败回滚；支持 `dryRun` |
| FS-Pro | `quick_outline` | TS/JS、Python、Java、Go、Markdown、JSON 轻量大纲（类/函数/方法/接口/标题/顶层键 + 起止行） |
| FS-Pro | `read_media_info` | PNG/JPEG/GIF/WebP 尺寸与类型；PDF 文本 + 页码范围 + 截断/溢出；图片可选小体积预览 |
| Ego-Browser | `ego_skill` | 调用本机 `ego-browser skill` 获取最新官方 API 指南（默认启用；首次调用或压缩上下文后必看） |
| Ego-Browser | `ego_run` | 将脚本落盘为 UTF-8 `.mjs` 并通过 `ego-browser nodejs` 静默执行（绕开 Windows 引号与中文乱码坑，复用本机登录态与 TaskSpace，不抢物理鼠标） |
| Browser *(可选)* | `browser_open` / `snapshot` / `act` / `screenshot` / `close` | 内置 Playwright 驱动（默认关闭，设 `features.browser: true` 启用）；返回精简页面文本 + 稳定短编号，遇 CAPTCHA/支付/强登录返回 `NEED_HUMAN` |
| Scheduler | `schedule_task` | `durationSeconds`（一次性）或 `cronExpression`（周期）二选一；`timerCondition: any / <sender-or-recipient>` 提前触发；捕获调用方 `sessionId`（`exec.agent.session.id ?? exec.sessionId`）；持久化到 `<dataDir>/scheduler/schedules.json`，重启恢复；触发时通过原生 `agent.followup()` 唤醒目标 Session |
| Scheduler | `list_schedules` | 活动与历史任务、下次触发时间、触发次数 |
| Scheduler | `cancel_schedule` | 取消活动任务并持久化 |
| Skills | `skill_list` | 扫描技能目录，仅解析 `SKILL.md` frontmatter 的 `name/description`，不读正文 |
| Skills | `skill_read` | 名称校验后读取完整技能正文并返回附属文件/脚本列表 |
| Skills | `search_web` | 可插拔搜索：Tavily → Serper → Brave → DuckDuckGo；可限制域名 |
| Skills | `memory_log` | 追加结构化事件到 `<workspaceRoot>/.agent-mem/events.jsonl` 并重建 `summary.md`；`supersedes` 隐藏旧事件，`fix` 关闭对应 issue |
| Skills | `memory_query` | 查询最近有效事件（过滤被替代项），按关键字/类型筛选并返回摘要路径 |
| Orchestrator | `agent_send_message` | 向指定 Agent 的进程内邮箱投递消息，发送 `agent.message` 事件并原生唤醒目标 Session（不可用时降级为 `omni/event` + 本地 EventBus + `onNotify`）；默认 `from=anonymous` |
| Orchestrator | `pull_messages` | 拉取并确认（ack）未读消息，不重复投递 |
| Orchestrator | `worktree_create` | 在 `<workspaceRoot>/.dsh-worktrees/<taskId>` 创建隔离 Git Worktree，默认分支 `omni/<taskId>`，可指定 `baseRef` |
| Orchestrator | `worktree_cleanup` | `git worktree remove --force` 清理，可选删除分支 |
| Orchestrator | `run_parallel_tasks` | 并发执行任务（默认 4，限制 1..16），保持输入顺序返回 `Pass / Fail / 错误` 与失败输出切片，统一走无窗口执行器 |

> `run_silent_command` 的典型 `safe` 示例：`git status/log/diff/branch`、`ls/dir`、`cat/type`、`rg`、`npm test`、`pnpm test`、`vitest`、`tsc`、`node --version`、`echo`。写操作/安装/推送等进入 `approval`；破坏性命令（递归删根、`format`、`diskpart`、关机重启、注册表删除等）为 `blocked`。递归强删仅在目标为盘符根（`C:\`、`C:\*`）、系统关键目录（`C:\Windows`、`C:\Program Files`、`C:\ProgramData` 及其子目录）或用户根（`C:\Users`、`C:\Users\*`、`C:\Users\<name>`、`$HOME`、`$env:USERPROFILE` 本身）时判为 `blocked`；删除工作区/普通子目录（如 `Remove-Item -Recurse -Force D:\workspace\demo-app\tmp`、`.\dist`、`rm -rf ./tmp`）为 `approval`。需要审批的写操作请使用 DSH 自带带审批的命令工具。
>
> 若启用了 `features.orchestrator` 但关闭 `features.shell`，编排器会创建共享的内部命令管理器（不暴露 shell 工具），并由插件统一释放。

---

## 权限边界与行为约束

- **路径围栏**：所有文件/媒体读取与编辑都经过 `assertWithinRoots`；解析符号链接与 Windows 短路径/大小写，阻止 `..`、绝对路径、junction/符号链接逃逸。
- **敏感写入屏蔽**：即使某个敏感目录被加入 `allowedRoots`，写入工具仍拒绝 `.ssh/.aws/.gnupg/.kube`、`.git/config`、`id_rsa/id_ed25519`、`.npmrc`、`.env` 等凭据位置。
- **原子写入**：`apply_edits` 先在内存完成全部 hunk 匹配；任一失败则不落盘。写入阶段使用同目录临时文件 + rename，并在异常时回滚已替换文件、清理新建文件。
- **输出保护**：所有自研工具输出统一经过 `spillIfNeeded`：超限时写入完整日志，返回“前 40 行 + 省略说明/完整路径 + 后 40 行”，保证上下文可控且证据可追溯。
- **Shell 进程**：Windows 使用隐藏窗口 + UTF-8 输出包装；POSIX 使用独立进程组以便整棵树终止；stdout/stderr 合并捕获并清洗 ANSI；后台任务在插件卸载时终止。
- **浏览器**：仅允许 `http/https` URL；禁止 OS 级鼠标/键盘；上传/下载/截图均限定在 `<dataDir>/browser_sandbox/`；遇到 CAPTCHA、支付确认、强登录页返回 `NEED_HUMAN` 并交由人工，不做绕过；共享浏览器空闲自动回收。
- **调度器**：写入采用临时文件 + 原子重命名；损坏的 `schedules.json` 会被隔离并重新开始，不阻塞插件加载；超长一次性定时器分段等待；重启后错过的任务补触发一次。
- **编排器**：`taskId` 严格校验（禁止路径穿越与 `-` 开头分支名）；Worktree 固定在 `<workspaceRoot>/.dsh-worktrees/` 下；并发任务可设置总超时。
- **原生 Session 唤醒**：`DshAdapter` 在事件携带 `sessionId` 且宿主存在 `agents` 服务、`agents.get(sessionId)` 找到未结束的活跃 `Agent`（`status` 为 `idle`/`running` 或缺失）时，构造与 DSH `createUserMessage` 同构的冻结 user message（唯一 `id`、`role:'user'`、`content:[{type:'text',text}]`、`source`：`schedule.trigger` 用 `{kind:'schedule'}`，其余用 `{kind:'omni-agent',eventKind}`），调用 `agent.followup(message)` 开启新 turn，并 best-effort 调用 `sessions.flush(agent.session)` 持久化。`schedule.trigger`、后台异步任务完成 `task.complete` 与 `agent.message` 统一格式化唤醒文本（含事件类型、任务/调度/发件人 ID、摘要与详情）。只有 `run_silent_command` 超时转入后台（返回 `running_in_background`）的任务在完成时才触发原生唤醒；同步退出的命令结果已在当前 tool result 中返回，只经 `adapter.forward()` 发送 `omni/event` + `onNotify`，不会调用 `agent.followup()` 追加多余回合。宿主无 `agents` 服务、会话未加载、`sessionId` 缺失或 Agent 已结束/不支持 `followup` 时，不抛异常，自动降级为 Cordis `omni/event` + 本地 EventBus + `onNotify` 回调。`adapter.detect().wakeMode` 返回 `'native-agent-followup' | 'cordis-event+local' | 'local-fallback'`，`adapter.getStats()` 提供 `nativeFollowups / fallbackReasons / flushesAcknowledged` 等观测计数。

---

## 运行时数据位置

| 路径 | 内容 |
| --- | --- |
| `<dataDir>/scheduler/schedules.json` | 调度任务持久化 |
| `<dataDir>/ego-scripts/` | `ego_run` 落盘的 UTF-8 `.mjs` 轮次脚本 |
| `<dataDir>/browser_sandbox/{screenshots,uploads,downloads}` | 内置浏览器沙箱文件（启用 `features.browser` 时） |
| `<dataDir>/spill/` | 工具/命令输出溢出文件 |
| `<dataDir>/task-logs/` | 可选的任务丢弃输出持久化 |
| `<workspaceRoot>/.agent-mem/events.jsonl`、`summary.md` | 项目记忆事件流与摘要 |
| `<workspaceRoot>/.dsh-worktrees/<taskId>` | 隔离 Git Worktree |
| `~/.dsh/skills`、`<workspaceRoot>/.dsh/skills` | 默认技能目录（若存在） |

---

## 开发与验证

```powershell
npm install
npm run typecheck   # tsc --noEmit
npm run test        # vitest run（单元 + 真实本地 HTTP/Chromium + 真实 Cordis 冒烟）
npm run build       # 生成 lib/*.js 与 .d.ts
npm run smoke       # 用构建产物加载到真实 Cordis + DSH ToolsService
npm run verify      # typecheck + test + build + smoke
```

- 真实浏览器测试会探测本机 Chrome/Edge，可通过 `OMNI_BROWSER_EXECUTABLE` 指定；找不到时相关用例显式跳过。
- `tests/dsh-load-smoke.test.ts` 与 `scripts/smoke-load.mjs` 使用已安装 DSH 的 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-tool-registry-native`；可用 `DSH_INSTALL_ROOT` 指向其他安装位置。

## 已知边界

- **浏览器自动探测**：启动时自动检测 `ego-browser`；存在则启用 `ego-browser`（`ego_skill` / `ego_run`），不存在则自动回退到内置 Playwright 驱动（复用本机 Chrome/Edge）。如同时显式设置 `features.browser` / `features.egoBrowser`，则严格以配置为准。
- 内置 Playwright 驱动复用本机已安装的 Chromium 内核浏览器（Chrome/Edge），包本身不捆绑下载浏览器二进制。
- 轻量大纲为内置词法扫描器（对注释/字符串中的花括号做跳过处理），不依赖 `web-tree-sitter`；满足常见源码文件快速符号定位，不替代完整 AST/LSP。
- `run_silent_command` 中的“审批”是返回结构化 `NEED_APPROVAL` 而不是自行放行；自动审批交由 DSH 权限系统/上层调用方决定。
- 原生唤醒按本机 DSH 已安装源码（`dsh-schedule` 的 `agent.followup()` + `ctx.sessions.flush(agent.session)` 与 `dsh-llm` 的不可变 user message 约定）以结构化类型对接，不引入任何 `@deepseek-ai/*` 运行时依赖；DSH 升级导致协议变化或目标 Agent 不在当前进程时，仍保留 `omni/event` + 本地 EventBus + `onNotify` 降级链路。

## License

MIT
