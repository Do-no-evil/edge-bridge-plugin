# ChatGPT 网页版 ↔ AionUi Agent 任务中转桥

一个本地桥接工具：ChatGPT 负责研究与复核，本机 AionUi Agent 负责执行，双方通过
「任务 / 结果 / 人工输入」通信，不共享聊天上下文，也不重新实现 Agent。

```
ChatGPT 网页版
   │  MCP（插件/连接器 → OpenAI Secure MCP Tunnel → 本机 MCP 服务）或本地 CLI（手动模式）
   ▼
chatgpt-aion-bridge  ── 任务队列 / 状态 / 防重 / 产物读取
   │ Codex：AionUi desktopPairing 原生会话创建 / 发送 / 进度确认
   │ 其他注册 Agent：AionCore conversation create + session send-message
   ▼
AionUi Agent 会话 ── 真实消息、运行状态、文件产出 ──▶ AionUi 桌面历史
   └─ 备用：backend=codex_cli → 原 codex exec / resume
```

---

## 1. 先看结论：A / B / C 三个层次

| 层次 | 含义 | 本工具的状态 |
| --- | --- | --- |
| **A** | ChatGPT 能发任务、读结果，但下一轮需要人手动触发 | **✅ 现在就能用**：`node bridge.mjs relay` 把每轮压缩成「复制任务 → 跑一条命令 → Cmd+V 粘回结果」 |
| **B** | ChatGPT 在一次持续运行的任务里自动完成多轮 | **桥接侧已端到端验证通过**：用官方 `tunnel-client dev proxy` 模拟控制面，ChatGPT 实际会走的那条链路（隧道入口 → MCP → Codex）跑完了两轮 + 人工暂停/恢复。**剩下只差真实隧道凭据与 ChatGPT 侧的插件入口，这两步只有你的账号能做。** |
| **C** | 网页会话结束后，外部事件自动唤醒它继续 | **官方无此能力，未实现、也不声称实现。** 网页版没有面向外部事件的入站 webhook。 |

> 诚实说明：A 不是 B。桥接工具把 B 需要的「可等待、可多轮、可暂停恢复」都做出来了。
> 2026-11-12 又按官方 **Secure MCP Tunnel** 路径把「隧道入口 → MCP → Codex」整条链路跑通了
> （用 `tunnel-client dev proxy` 的本地控制面代替 Platform，不碰任何账号凭据）。
> 但**真实隧道需要 Platform 的 Tunnels 权限 + Runtime API Key，ChatGPT 侧需要「插件 / 连接器」入口**——
> 这两步超出本机可控范围，只能由你的账号完成。在你确认之前，请按 A 使用，不要期待它自动多轮。

**为什么你截图里只有「开发者 / 插件」和「开发者模式 / 浏览器」：**
那是 ChatGPT 的**浏览器 agent 自动化**开关（里面只有「完成验证码验证」一项），
和「自定义 MCP 连接器」不是同一个功能。连接器通常位于 **设置 → 连接器 / 应用 → 高级**。
如果设置列表里完全没有「连接器 / Connectors / 应用」这一项，说明你的账号当前没有该能力，
B 就无法通过官方通道实现——这不是本工具能绕过的。

**想先确认闭环是否成立？** 第 6.5 节的 MCP 流程会把两轮任务发进同一个 AionUi Codex 会话，并把摘要与文件返回 ChatGPT。

---

## 2. 本机环境调查结果（实测）

### 2.1 AionUi

| 项目 | 实测值 |
| --- | --- |
| 版本 | **AionUi 2.2.2**（`CFBundleShortVersionString`，Electron 37.10.3） |
| 运行方式 | `/Applications/AionUi.app` + 内置后端 `aioncore --data-dir ~/.aionui --identity-mode aionpro` |
| 后端监听 | `127.0.0.1:64450`（API）、`127.0.0.1:64479/64480`（Team MCP 等） |
| WebUI | `*:25808`（当前开启了远程访问，**建议在 设置 → WebUI 中确认是否需要**） |
| 数据目录 | `~/Library/Application Support/AionUi/aionui`（`~/.aionui` 是它的软链） |
| Codex Agent | 内置 `Codex CLI`（id `8e1acf31`），模型 `gpt-6-luna`；权限由 AionUi 按会话管理，Bridge 不设置或推断有效 permission mode |
| 当前可用 Agent | `aionrs`（Aion CLI）、`claude`（Claude Code）、`codex`（Codex CLI）；运行时以 `list_agents` 结果为准 |

**实际接口与可行性**

AionUi 2.2.2 随包提供稳定的 Agent-facing AionCore CLI：

```text
aioncore conversation create                  # 创建原生会话
aioncore session send-message                 # 持久化消息并派发到另一个会话
aioncore diagnose conversations get           # 读取会话/实际运行状态
aioncore diagnose conversations messages      # 读取真实消息
aioncore team capabilities                    # 原生 Team CLI 协议与权限清单
aioncore team context / members               # 当前对话的 Team 与成员状态
aioncore team task list                       # 原生 Team 任务板
aioncore team spawn-agent                     # Lead 向已有 Team 添加真实 Teammate
```

这套 Team 能力与 `submit_task.agent` 路由到一个普通 Agent 会话不同：原生 Team 使用当前
`AIONUI_CONVERSATION_ID` 关联团队上下文，暴露成员角色/状态、消息邮箱、任务板以及 Lead-only
`team_spawn_agent`。本机 CLI 没有创建空 Team 的命令；`spawn-agent` 只能向当前已存在的 Team 添加成员。
Bridge 的状态/成员/任务板接口只读当前对话，不读消息邮箱；成员创建是单独的手动工具，要求用户先明确批准，
并由 AionCore 再校验 Team 身份与 Lead 权限。没有 AionUi 运行时身份时，AionCore 只有 `team capabilities` 可用；Bridge 的 runtime diagnostics 仅检查本进程环境状态，不调用该 CLI。

`aionui_team_runtime_diagnostics` 只报告缺失的 runtime 变量名；当 runtime 可用时，只调用 `team context` 并返回 role/Lead 判断，不返回会话或团队 ID。AionUi desktopPairing 与 AionCore runtime 是两条独立通路。

已安装 AionUi 桌面包的 Teams 页面提供 `New Team`。其打包前端通过认证 `POST /api/teams` 创建 Team，提交 `name`、`agents`，并可提交 `workspace`。该 UI 路径不等于 `aioncore team` CLI 创建命令，也没有证据表明它会把 runtime 上下文交给独立 Bridge；因此 Bridge 不代调此 API。需要先在 AionUi Teams UI 创建或打开 Team，再由 AionUi 管理的原生 Team 工具确认 Lead。当前 Bridge 缺少受支持的 runtime 注入方式时，不会宣称已关联或已取得 Lead 身份。

Codex 默认走 AionUi desktopPairing 原生接口创建、发送并确认会话进度，不依赖 AionCore 注入的运行时上下文。其他显式选择的已注册 Agent 走 AionCore CLI；桥接进程需要继承 AionUi 提供的运行时上下文，CLI 不读取或写入 AionUi 数据库，也不记录令牌。AionCore 路径通过 `conversation create` 的 `assistant_id` 指定助手、用 `session send-message` 触发执行，并用 `diagnose` 读取会话状态和消息。只有显式指定 `backend=codex_cli` 时才启动独立 `codex exec`。

桌面配对路径也可续接原生 Codex 会话。`bridge_info` 会分别报告 `aioncore_runtime` 与 `desktop_pairing_native` 可用性，`aionui.available` 表示至少一条路径可用，`helper_available` 只表示 AionCore helper 文件存在。若 AionCore Agent 注册表不可读但桌面配对验证成功，`list_agents` 会返回 `registry_complete=false`，并只报告可验证的 `codex` 原生会话能力。

AionUi 前端使用 `POST /api/conversations` 创建会话、`POST /api/conversations/{id}/messages` 发送消息，并通过 WebSocket 接收 `message.stream`、`turn.completed` 等事件。当前版本的 Agent CLI 已封装会话创建、跨会话发送和只读诊断；因此桥接复用它，而不是自行模拟 REST/WebSocket 协议。

**兼容边界：** `session send-message` 是跨会话操作，目标不能是 CLI 当前的发送会话（会返回 `target_is_self`）。新建的任务会话及其他已有 Codex 会话可正常作为目标。若必须向桥接进程所属的同一个当前会话发送，需要 AionCore 增加受支持的“当前会话发送”命令，或提供可供外部本地服务调用的稳定授权接口；本桥接不会绕过该限制或伪装成已执行。

### 2.2 Codex CLI

| 项目 | 实测值 |
| --- | --- |
| 版本 | `codex-cli 0.166.0`（`/opt/homebrew/bin/codex`） |
| 配置 | `~/.codex/config.toml`，自定义 provider（`wire_api = "responses"`）、模型 `gpt-6-luna`、`model_reasoning_effort = "high"` |
| 非交互执行 | `codex exec` ✓ |
| 线程续接 | `codex exec resume <thread_id>` ✓（不支持 `-s`，需用 `-c sandbox_mode="workspace-write"` 覆盖；并且要先 `cd` 到工作目录） |
| 输出 | `--json` 输出 JSONL 事件；`-o FILE` 写出最后一条消息（用作执行摘要） |

实测噪音（不影响结果）：Codex 会提示 `disable_response_storage` 是已弃用配置；结束时偶发
`rmcp ... https://chatgpt.com/backend-api/ps/mcp` 连接错误。两者都不影响任务完成。

### 2.3 ChatGPT 网页版

本机网络无法打开 `help.openai.com` / `platform.openai.com` / `learn.chatgpt.com`（403 或超时），
因此**无法在此环境核实你账号的具体套餐开关**。可以确定的产品机制是：

- ChatGPT 通过「自定义连接器（MCP）」调用外部工具；连接器要求**公网可达的 HTTPS 地址**，不接受 localhost。
- 鉴权方式通常有无鉴权 / API Key / OAuth；具体到 Plus 是否开放「开发者模式」与自定义连接器，
  需要你在 `设置 → 连接器 → 高级` 里确认（见第 6 节）。
- 连接器工具是**会话内由模型调用**的，不存在「外部事件唤醒已结束会话」的官方机制 → C 不可行。
- GitHub 连接器对仓库内容基本是只读的，无法承担「ChatGPT 写任务、Agent 写结果」的双向队列；
  且把研究文件推到 GitHub 违反你的数据边界，因此未采用。

---

## 3. 架构与目录

```
chatgpt-aion-bridge/
├── bridge.mjs                 # CLI 入口（serve / submit / wait / answer / ...）
├── src/
│   ├── config.mjs             # 配置加载、工作目录白名单
│   ├── store.mjs              # 任务持久化（data/tasks/*.json）
│   ├── tasks.mjs              # 状态机、队列、防重、超时、人工输入
│   ├── codex.mjs              # 调用 codex exec / resume，解析 JSONL
│   ├── aionui.mjs             # 调用 AionCore 原生会话与诊断 CLI
│   ├── aionui-team.mjs        # AionCore 原生 Team 能力发现、监控与手动成员创建
│   ├── prompts.mjs            # 注入给 Agent 的执行协议（含 NEEDS_INPUT 约定）
│   ├── artifacts.mjs          # 产物收集、NEEDS_INPUT 提取
│   ├── mcp.mjs                # MCP 工具定义与 JSON-RPC 处理
│   └── http.mjs               # 本地 HTTP（MCP + REST），默认只监听 127.0.0.1
├── scripts/
│   ├── start.sh / stop.sh     # 后台启停（PID 文件）
│   └── tunnel.sh              # cloudflared 隧道，供 ChatGPT 连接器访问
├── test/mcp-client.mjs        # 无 ChatGPT 时的 MCP 端到端测试客户端
├── workspaces/demo-research/  # 虚构样例研究目录（测试用）
├── data/                      # 任务状态、事件日志、摘要（运行时生成）
└── docs/
    ├── ARCHITECTURE.md        # 接口与状态机细节
    └── TEST-REPORT.md         # 两轮 + 人工暂停的实测记录
```

### 任务状态机

```
queued ──▶ running ──┬──▶ completed
                     ├──▶ failed
                     ├──▶ timeout
                     ├──▶ needs_input ──(provide_input)──▶ queued ──▶ running ...
                     └──▶ cancelled
```

- **任务 ID**：`task_20261111T113449_ab12cd`，持久化在 `data/tasks/`。
- **同会话续接**：默认第一轮创建原生 AionUi 会话并返回 `conversation_id`；下一轮带上它继续。备用 `codex_cli` 后端使用 `thread_id`。
- **防重**：`idempotency_key` 相同只执行一次，重复提交返回已有任务（`duplicate: true`）。
- **超时**：默认 1800 秒，可配到 7200 秒；到时杀掉整个 Codex 进程组。
- **人工暂停**：Agent 被要求把问题写入工作目录 `.bridge/NEEDS_INPUT.md` 后立即结束；桥接工具把文件收走、
  状态置为 `needs_input`，调用方用 `provide_input` 答复后在同一线程继续。
- **产物**：自动收集本轮新增/修改的文件（mtime + Codex 的 `file_change` 事件 + 可选的
  `.bridge/ARTIFACTS.json`），记录大小与 SHA-256。

---

## 4. 安装与启动

要求：macOS（已验证）、Node.js ≥ 20（本机 v26）、已登录的 Codex CLI。

```bash
cd /Users/sirius/chatgpt-aion-bridge

node bridge.mjs init       # 生成 bridge.config.json（含随机 token，权限 600）
node bridge.mjs doctor     # 自检 Codex、配置、工作目录

./scripts/start.sh         # 后台启动，默认 http://127.0.0.1:8765
./scripts/stop.sh          # 停止（会终止正在运行的 Codex 子进程）
```

日志：`data/serve.log`；每个任务的事件流：`data/tasks/<task_id>/events_1.jsonl`。

### 配置 `bridge.config.json`

```jsonc
{
  "host": "127.0.0.1",              // 不要改成 0.0.0.0
  "port": 8765,
  "defaultWorkspace": "workspaces/demo-research",
  "allowedWorkspaceRoots": ["workspaces"],   // 允许 Agent 执行的目录白名单
  "auth": {
    "token": "……",                  // 本地 API / Bearer 鉴权
    "secretPath": "……",             // 无鉴权连接器使用的不可猜路径
    "allowNoAuth": false
  },
  "codex": {
    "sandbox": "danger-full-access", // read-only | workspace-write | danger-full-access
    "autoApprove": true,              // 不询问 Codex 命令审批；所选 sandbox 仍生效
    "networkAccess": true,          // workspace-write 下是否允许联网
    "model": null                   // null = 用 ~/.codex/config.toml
  },
  "execution": { "backend": "aionui", "timeoutSeconds": 1800, "maxTimeoutSeconds": 7200 }
}
```

`backend` 默认是 `aionui`。桥接服务需要在 AionUi 注入运行时上下文的进程中启动；`node bridge.mjs doctor` 会检查可用性，不显示运行时令牌。`backend=codex_cli` 只对 Bridge 启动的独立 Codex 子进程使用 `-a never`；所选 `sandbox` 仍限制命令能力。把 `codex.autoApprove` 设为 `false` 可恢复该独立子进程的 Codex 审批。此配置不修改 AionUi 原生 ACP/Codex 对话的权限。

**AionUi 原生会话权限：**创建会话时 Bridge 只提交已验证的原生会话字段，不设置 permission mode。`~/.codex/config.toml` 与 `backend=codex_cli` 的 `danger-full-access` / 自动审批参数不能证明或覆盖 AionUi 会话的有效权限；请在对应 AionUi 对话自身检查权限设置。`aionui_permission_diagnostics` 会如实返回 `permission_mode=not_observed`，不把未读取状态说成已授权。

**官方版本信息：**AionCore v0.2.2 发布说明提到新增 Agent 驱动的 `conversation create`，没有记录创建时初始化 ACP permission mode 的参数。AionUi Issue #4018 讨论外部 Agent 配置管理（先覆盖 OpenCode），不是已支持的 Codex 权限设置 API；关于新会话未保留预设权限模式的报告在 Issue #3714。上述材料说明权限偏好存在会话边界，但没有给 Bridge 提供可安全调用的权限初始化接口。

Bridge 的飞书 MCP 工具保持只读；另有一个需本机显式调用的 Docx 发布脚本，流程和权限边界见[飞书 Docx 发布说明](docs/FEISHU_DOCX_PUBLISH_20261117.md)。该脚本不属于 MCP 写入工具，也不会调用 AionUi 确认 POST、代用户批准或改变沙箱。预检摘要只绑定输入，不代表授权。AionUi 对脚本调用的确认次数由原生权限策略决定；Bridge 没有已验证的精确范围授权 API。`danger-full-access` 下的子进程仍以 Bridge 用户身份执行命令，因此可调用本机其他程序；提示词和 MCP 工具列表不能隔离子进程访问飞书凭据或服务。

把真实研究目录加入白名单（示例）：

```jsonc
"allowedWorkspaceRoots": ["workspaces", "/Users/sirius/Research"]
```

---

## 5. 推荐用法：网页版接力 `relay`（Level A，现在就能跑）

一条命令完成「读剪贴板 → 执行 → 结果写回剪贴板」，每轮你只做两次按键。

### 5.1 每轮三步

1. 在 ChatGPT 里让它给出任务（或你自己写），**选中并 Cmd+C**。
2. 回到终端，执行：

   ```bash
   cd /Users/sirius/chatgpt-aion-bridge && node bridge.mjs relay
   ```

   它会：读取剪贴板 → 自动续接上一轮的独立 Codex CLI 线程（首次自动新开）→ 等待完成 → 把结果块写回剪贴板。
3. 回到 ChatGPT 输入框，**Cmd+V 粘贴**，让它复核并给出下一轮。

需要让它直接看到文件正文（不必再 cat）：

```bash
node bridge.mjs relay --with-files        # 每个文件最多附 20000 字符
```

### 5.2 建议加一个 shell 别名

```bash
# 加到 ~/.zshrc
alias relay='cd /Users/sirius/chatgpt-aion-bridge && node bridge.mjs relay'
```

之后每轮只需 `relay` + `Cmd+V`。

### 5.3 暂停与恢复

任务需要人工数据时，`relay` 会输出 `[BRIDGE NEEDS INPUT]` 并列出问题：

```bash
node bridge.mjs relay --answer "2025 年 Q3 毛利率 24.5%（人工补充的虚构数据）"
```

答复提交后，Agent 在**同一 Codex 线程**继续，结果同样自动进剪贴板。

### 5.4 会话管理

`relay` 把当前线程记在 `data/session.json`，所以第二轮不用手动传 `thread_id`。

```bash
node bridge.mjs relay --new        # 放弃当前线程，开一个新的研究线程
node bridge.mjs list               # 看历史任务
node bridge.mjs cat <task_id> research_summary.md   # 单独取某个文件
```

### 5.5 为什么要用剪贴板

ChatGPT 网页版运行在 OpenAI 的服务器上，**不能访问你本机的 127.0.0.1**；浏览器也不会把剪贴板内容
自动传给模型。官方允许的桥只有「自定义 MCP 连接器 + 公网 HTTPS」，而这一入口在你的账号里未出现。
剪贴板接力是当前唯一不违反规则、不碰 Cookie、不需要外传数据的通道。

---

## 5bis. 备用：本地命令（不经过 ChatGPT）

```bash
# 第一轮（原生 AionUi 会话默认后端；这里显式选 CLI 备用后端）
node bridge.mjs submit --backend codex_cli --prompt "请检查指定研究目录，生成一份简单的研究摘要，保存为 research_summary.md。" --wait 240

# 第二轮（带 thread_id 续接独立 Codex CLI 备用线程）
node bridge.mjs submit --backend codex_cli --thread <thread_id> --round 2 \
  --prompt "请在研究摘要中新增一个“待验证问题”章节，保存修改结果。" --wait 240

# 人工介入
node bridge.mjs status <task_id>        # status=needs_input，列出 questions
node bridge.mjs answer <task_id> --text "补充数据：……"
node bridge.mjs wait <task_id> --timeout 240
```

---

## 6. 方式二：OpenAI Secure MCP Tunnel（官方通道，目标 Level B）

这一版按 ChatGPT 给的官方路径重做：**不重建桥接工具、不改 AionUi**，只把本地 MCP 服务挂到
OpenAI 的 Secure MCP Tunnel 上，再由 ChatGPT 网页版的插件/连接器调用。

### 6.0 现在到哪一步了

| 环节 | 状态 |
| --- | --- |
| 桥接工具的 MCP 服务 | ✅ 已实现，18 个工具（含原生 Team 能力与二进制产物读取） |
| MCP 握手 / 工具发现 / 调用 | ✅ 运行中服务返回 14 项（含 `get_artifact_binary`）；本次新增的 4 个 Team 工具要在 Bridge 安全重启后生效，再重扫 ChatGPT 连接器并开新对话 |
| 两轮任务 + 同一线程续接 | ✅ 已通过隧道入口验证（`thread_id=01a1cd9a-…`，文件 1341 → 2219 字节） |
| `get_artifact` 返回正文 | ✅ 已通过隧道入口验证（返回完整 Markdown，非仅路径） |
| 人工暂停 → `provide_input` → 恢复 | ✅ 已通过隧道入口验证（`needs_input` → `completed`，attempts 1→2） |
| `tunnel-client` 安装 / profile 生成 / doctor 配置校验 | ✅ 0.0.20，配置校验通过 |
| **真实隧道（Platform `tunnel_id` + Runtime API Key）** | ⛔ **缺凭据，只能你做** |
| **ChatGPT 网页版创建并安装插件** | ⛔ **取决于账号是否有该入口** |

> 上面 5 个 ✅ 用的是 `tunnel-client dev proxy`：它在本机起一个**内存版控制面**，
> 不连 OpenAI、不需要任何 API Key，但隧道入口、MCP 转发、响应超时这些行为与真实隧道一致。
> 因此「桥接侧有没有问题」已经被排除了；剩下的全是账号权限问题。

### 6.1 安装 tunnel-client

```bash
brew tap openai/tools
brew install openai/tools/tunnel-client
tunnel-client --version    # 实测 0.0.20
```

### 6.2 在 Platform 创建 Tunnel 与运行时密钥（只有你能做）

1. 先确认组织有 Tunnels 权限：<https://platform.openai.com/settings/organization/tunnels>
   （官方文档目前把自定义 MCP / Tunnels 列在 **Business / Enterprise / Edu**）。
2. 创建一个 Tunnel，记下 `tunnel_id`（形如 `tunnel_<32 位小写字母数字>`）。
   注意：格式不对时 `init` 会直接拒绝，实测报错
   `invalid tunnel ID ... must match tunnel_<32 lowercase letters or digits>`。
3. 创建 **Runtime API Key**（Tunnels 的 Read + Use 权限）：<https://platform.openai.com/settings/organization/api-keys>
4. 只在当前终端里读入，不落 shell 历史、不写进文件：

```bash
read -rs CONTROL_PLANE_API_KEY && export CONTROL_PLANE_API_KEY
```

### 6.3 生成并检查 profile

```bash
read -r TUNNEL_ID
tunnel-client init \
  --sample sample_mcp_remote_no_auth \
  --profile aion-bridge \
  --tunnel-id "$TUNNEL_ID" \
  --mcp-server-url "http://127.0.0.1:8765/mcp/<secretPath>"

tunnel-client doctor --profile aion-bridge --explain
```

**为什么 MCP URL 用 `/mcp/<secretPath>` 而不是 `/mcp`：**
`tunnel-client` 的 profile **不支持**给上游 MCP 加自定义请求头（实测 `mcp.server_urls[].headers`
会报 `field headers not found`），所以没法带 `Authorization: Bearer`。桥接工具因此提供
「不可猜测路径即凭据」的模式：`/mcp/<secretPath>` 在未带 token 时也接受请求，而 `/mcp` 仍然返回 401。
`secretPath` 在 `bridge.config.json` 的 `auth.secretPath`，也可用 `node bridge.mjs mcp-url` 直接打印。

> 这条路仍然只监听 `127.0.0.1`，并且 `secretPath` 是 32 位随机串。
> **不要**为了省事把 `auth.allowNoAuth` 改成 `true`，也不要另开无认证公网端口——那等于把本机 Agent 交给任何人。

`doctor` 全绿后启动：

```bash
tunnel-client run --profile aion-bridge
```

保持它运行。ChatGPT 的**每一次**工具调用都要经过它，关掉就断。
本机管理面：`http://127.0.0.1:8080/ui`，就绪探针 `/readyz`。

### 6.4 在 ChatGPT 网页版创建插件

1. 打开 <https://chatgpt.com/#settings/Connectors>（`tunnel-client doctor` 也会打印这个地址）。
   **`tunnel-client run` 必须在运行状态**，否则创建/发现会失败。
2. 新建插件：名称 `AionUi Research Bridge`，连接方式 **Tunnel**，填 `tunnel_id`，
   鉴权按你 MCP 服务端实际情况选（本工具走 secretPath，选「无鉴权 / None」即可，因为路径本身是凭据）。
3. 创建 → **安装（Install）**。
4. 新开一个 **ChatGPT Work** 会话，在输入框用 `@` 选中该插件。

### 6.5 让 ChatGPT 自动跑多轮（关键提示词）

```
你担任研究规划与验收方。执行方是本机的 Codex，通过 AionUi Research Bridge 插件调用。
工作目录：/Users/sirius/chatgpt-aion-bridge/workspaces/demo-chatgpt

工作循环（严格按此执行）：
1. submit_task 下发一轮任务，backend 用 `aionui`（默认），wait_seconds 用 0。prompt 写明任务与产出文件名。
2. 立刻用 wait_task 轮询，timeout_seconds 用 15。只要返回 terminal=false 或 status 仍是
   queued/running，就**马上再调一次 wait_task**，不要停下来向我汇报“还在运行”。
3. status=needs_input：把 questions 原样告诉我，等我答复后用 provide_input 继续同一任务。
4. status=completed：读 summary、conversation_id 与 artifacts；文本用 get_artifact，图片/二进制文件用 get_artifact_binary 取回真实字节。
5. 你自行复核质量：不达标 → 再 submit_task，并传相同 `project_key` 自动复用项目会话，或传上一轮的 `conversation_id` 显式续接；达标 → 结束并输出报告。
6. 任何工具返回错误，先读 error 字段再决定是否重试；同一轮重试请复用同一个 idempotency_key。

开始第 1 轮：请检查工作目录，生成一份简单的研究摘要，保存为 research_summary.md。
```

### 6.5.1 交付物链接索引（日 / 周报引用）

Bridge 将明确登记的成果保存在 `data/deliverables.json`。ChatGPT 可在生成日报或周报前调用
`list_deliverables`，按项目和日期取回标题、状态与真实 Feishu URL，再在报告中引用返回的 URL：

```json
{"project":"ruijie-research","date_from":"2026-11-13","date_to":"2026-11-13","status":"completed","limit":20}
```

周报把日期换成当周起止日即可，例如 `date_from=2026-11-09`、`date_to=2026-11-15`。日期范围包含首尾两天；未设置 `status` 时会返回所有状态。工具只读本地索引，不访问或抓取飞书文档。

当 ChatGPT 已确认文档的真实标题和完整 URL 后，可显式登记：

```json
{
  "project":"ruijie-research",
  "title":"锐捷交换机行业研究周报",
  "title_verified":true,
  "status":"completed",
  "feishu_url":"<粘贴用户确认的真实完整飞书文档 URL>",
  "source":"task_20261113092459_94b4bb"
}
```

`feishu_url` 示例值是待替换占位符；调用时必须粘贴用户确认的真实 HTTPS Feishu/Lark `docx`、`docs`、`wiki`、`sheets` 或 `base` 文档链接。Bridge 校验域名和路径格式，但不会访问飞书确认文档是否存在。未发布或无法确认 URL 时省略该字段，可用 `local_ref` 登记未绑定的本地成果。标题未经核实时请用 `title_verified=false`（默认值）。对已有 URL 再次登记会更新同项目下的同一文档；更新时省略 `status` 可保留原状态。

Bridge 只会为**经 `submit_task` 执行、最终任务状态为 `completed` 且明确指定索引项目**的 AionUi 或 `codex_cli` 任务尝试自动登记。AionUi 使用 `project_key`；`codex_cli` 保持原有不支持会话项目绑定的行为，可另传 `deliverable_project` 作为索引分组。任务最终摘要必须包含专用结构化标记，例如：

```text
DELIVERABLE_JSON: {"title":"锐捷交换机行业研究周报","title_verified":true,"status":"completed","feishu_url":"<粘贴用户确认的真实完整飞书文档 URL>"}
```

也支持摘要 JSON 的顶层 `deliverables` 数组，或任务产物清单中的 `DELIVERABLES.json`。普通正文里出现的飞书链接、研究引用、URL 或文件名都不会自动登记；不带 `project_key`、不成功完成或没有明确结构化字段的任务也不会登记。任务自动登记的 `source` 固定为 Bridge task ID。**ChatGPT Web 中没有经过 Bridge 的对话不会被本项目监听或自动同步**；ChatGPT 必须在已知最终 URL 后显式调用 `register_deliverable`。

三个必须遵守的约束：

- **`wait_task` 单次最多 15 秒**，因为隧道网关对单次工具调用有约 30 秒响应上限，长阻塞会直接
  `HTTP 504: timed out waiting for tunnel-client response`（实测踩过）。工具已把上限硬编码为 15 秒，
  并在未到终态时返回 `next_action` 提示继续轮询。
- **产物要按类型读取**：文本用 `get_artifact` 的 `content`；图片/二进制用 `get_artifact_binary` 并解码 Base64。`get_task` 的 size/SHA 只是任务元数据，不代替实际字节校验。
- **多轮任务请保持同一个 `project_key` 与 `workspace`**，Bridge 会复用该项目、该 Agent 的 AionUi 会话；也可显式传 `conversation_id`。不传两者时仍会创建独立会话。
- 已在 AionUi 中授权的会话可先用 `aionui_project_session_bind` 绑定到项目。用户需明确确认 `conversation_id` 与 `project_key` 对应关系，并传 `approval_confirmed=true`；工具只验证会话与白名单工作目录、写入 Bridge 本地映射，不发送任务、不调用模型、不修改权限。之后 `submit_task` 传相同 `project_key`、`workspace`、`backend=aionui`、`agent=codex`，省略 `conversation_id` 即稳定复用该会话。
- 首次自动创建会话后，Bridge 也会为带 `project_key` 的任务持久化映射。省略 `project_key` 时仍保持每次创建独立会话的原行为；不同项目不可绑定到同 workspace 下的同一个 Codex 会话。

### 6.6 验收清单

| # | 检查项 | 期望 |
| --- | --- | --- |
| 1 | ChatGPT 能列出工具 | 看到交付物索引、原生会话权限诊断、项目会话绑定、原生 Team 工具、`get_artifact_binary` 及含可选 `project_key` 的 `submit_task` 等 30 个 |
| 2 | 第一轮 | 返回 `completed`；AionUi 桌面出现真实 Codex 会话和消息；`research_summary.md` 存在且非空 |
| 3 | 第二轮 | 传第一轮的 `conversation_id`；消息和结果继续出现在同一个 AionUi 会话 |
| 4 | 读正文 | `get_artifact` 返回 Markdown 正文，而不是只有路径 |
| 5 | 历史恢复 | 关闭并重新打开 AionUi，第一轮和第二轮历史仍可查看 |
| 6 | 备用后端 | `backend=codex_cli` + `thread_id` 仍能直接调用 Codex CLI |

### 6.7 如果被套餐权限挡住

若创建插件或调用写入类工具时提示**套餐权限不足**，就**停在这里**，不要用无认证公网端口绕过。
这不是桥接工具的问题，而是账号能力边界。此时退回第 5 节的 `relay`——它是可用的 Level A，
只是需要人手动触发下一轮。

### 6.8 备用：cloudflared（不推荐，且不作为绕过套餐的手段）

`./scripts/tunnel.sh` 仍保留，用于在账号**确有**自定义连接器、只是没有 Tunnel 权限时临时暴露。
它会把端口映射到公网，虽然默认要求 Bearer 或 secretPath，但暴露面明显大于 Secure MCP Tunnel。
只在明确知情、且使用虚构工作目录时临时启用，用完立即 `./scripts/stop.sh`。

---

## 6.9 Mika 在另一台机器上：跨机器互派任务与互传文件

如果 mika 目标（Multica 里的 agent）**不在 Bridge 所在的 Mac 上**运行，它就读不到 Bridge 工作目录里的文件，Bridge 也收不到它在自己机器上写出的文件。下面三项让两边在不共享磁盘的情况下也能完整协同。配置都在 `bridge.config.json` 的 `multica` 段，默认全部开启。

| 方向 | 机制 | 配置 |
| --- | --- | --- |
| ChatGPT → Mika，传文件 | 派发评论把 `input_files` 作为**评论附件**上传，正文里提示执行方用 `multica attachment download` 下载 | `uploadInputFiles`（默认 `true`） |
| Mika → ChatGPT，传文件 | run 结束后，Bridge 读取派发评论下 agent 的回复，把附件下载到 `<工作目录>/mika-results/<任务ID>/`，按本轮产物登记并回传 | `downloadResultFiles`、`maxResultFiles`（20）、`maxResultFileBytes`（100 MB） |
| Mika → ChatGPT，主动发起 | Bridge 每 15 秒读一次已绑定 issue 的新评论。agent 发的、以 `[→ChatGPT]` 开头的评论会被登记为一条已完成的 mika 任务（ID 为 `mikamsg_<评论ID>`），经浏览器扩展投递进绑定的 ChatGPT 对话；评论上的附件一并下载、登记为产物。ChatGPT 照常用 `submit_task`（`parent_id` 填这条任务）回复 | `agentInitiated.enabled`、`pollIntervalMs`、`marker`、`maxPerHour`（6） |

防死循环：只认 agent 发的、带标记的评论（Bridge 自己发的派发评论作者是成员，永远不算）；每条 ChatGPT 对话每小时最多投递 `maxPerHour` 条，超出的记为跳过、不补发；只看绑定建立之后的评论。读取游标与已处理记录在 `data/mika-inbox.json`。

执行方的约定已经写进派发提示词（第 6、7 条）：交付文件要挂在**本轮结果评论**（回复在派发评论下）上；主动找 ChatGPT 时，在 issue 上发 `[→ChatGPT]` 开头的评论。

要把一个远端 Multica agent 绑定为目标，`multica.workspaceId` 填它所在的工作区，`multica.targetDefaults.assigneeId` 填它的 agent ID，`multica.profile` 用一个能登录该服务器、且是该工作区成员的 CLI profile。

### 6.10 隐藏定时任务的固定路由

`dispatch_fixed_task` 按本机 `task_key` 路由，不读取调用方的 ChatGPT 会话上下文，也不接受调用方传入的 Agent、issue 或工作目录。持久注册表位于 `<dataDir>/task-routes.json`；结构样例在 [`docs/task-routes.sample.json`](docs/task-routes.sample.json)，其中日报、周报、月报均为 `enabled:false`、`authorized:false`，占位值不可用于生产。

每条登记固定 `generation`、Mika `agent.id/runtime_id`、Bridge `binding.id/revision`、Multica `issue_id/workspace_id/project_id` 和授权工作目录。每次调用带当前 `generation` 与稳定的 `idempotency_key`。Bridge 在提交前复核本地授权标记、当前绑定代际、issue/工作区/项目和 agent/runtime；随后在每条 Mika run 观察中核对执行端返回的 `agent_id/runtime_id`。任一身份字段缺失或不一致就拒绝派发或拒绝接受结果。已有 Mika 绑定里的 `agent_id:null` 不作为执行者身份凭据。

当前 Multica 部署版 CLI 的 JSON 身份字段合同未锁定到可验证版本。适配器保留 `agent list` 的 `runtime_id`，但 `issueAssigneeId/runAgentId/agentRuntimeId` 能力标记仍关闭，真实固定路由在派发前 fail closed。后续本机 pinning 需在指定 Mac 上经受支持的只读身份来源核实 `agent_id + runtime_id`，再由本机管理员在预检里同时确认 issue 归属、工作区/项目、Bridge binding revision 与路由 generation；这组确认值只写入关闭状态的 task route，不从旧 `identity.agent_id:null` 推断身份。每次派发仍须返回相同的 agent/runtime 对，任一项缺失即拒绝。通过 mock adapter 的测试覆盖注册表、代际、授权、绑定漂移和幂等路径；测试不会调用 Multica、发卡片或写飞书。固定路由只增加 MCP 入口，不创建或启用定时器，也不改动现有 ChatGPT 日报或 HAW 定时任务、绑定。

日报、周报、月报的后续产品流程采用正式飞书机器人可编辑卡片：用户在卡片里修改正文并点“确认定稿”，Bridge 保留便于复制的最终正文，由用户手动粘贴飞书原生“汇报”。不自动填写或提交“汇报”，不创建云文档审阅载体。

卡片实现见 `src/report-card.mjs`，MCP 入口为 `send_report_card` / `get_report_card` / `list_report_cards`：

- 卡片是三栏 `multiline_text` 表单（工作内容 / 下一周期计划 / 可选需要协调），点「确认定稿」经 `card.action.trigger` 回传具名 `form_value`；Bridge 保存正文后按 `message_id` 原位改写同一张卡，保留可复制终稿。
- `<dataDir>/report-cards.json` 以 0600 写入卡片 ID、消息 ID、generation、revision、有效期、操作者与回调事件审计；不存回调 token 或凭据。回调按操作者、已登记消息、event id、有效期和 revision 校验后再解析输入；重复、并发、旧版表单及超长字段拒绝或幂等返回。
- 送卡结果未知时持久化为 `uncertain` 并阻止重发；明确失败才回滚预留。最终文本留在卡片和本机台账，不自动填报；读取正文与列表也要求显式 Bridge 凭据。
- 回调复用审批通知唯一的 `card.action.trigger` 消费连接（同一 EventKey 只允许一个 consumer），按 `value.t === 'report'` 分流，审批卡继续走同一个 listener 的原逻辑。

## 7. 接口说明

### 7.1 MCP 工具（ChatGPT 连接器使用）

| 工具 | 作用 |
| --- | --- |
| `feishu_read_doc` | 通过 Bridge 当前用户身份读取飞书 Docx 全文或大纲 |
| `feishu_docx_insert_preflight` | 只读预检固定白名单现有 Docx 的文末 Markdown 增量插入，核对 revision、重复标题并 dry-run |
| `feishu_docx_insert` | 用户明确授权后，以 CAS revision 和幂等账本向同一白名单 Docx 追加章节并回读验证 |
| `feishu_docx_preflight` / `feishu_docx_publish` | 预检并在用户授权后创建新 Docx；不用于修改现有文档 |
| `feishu_docx_delegation_status` | 只读查看本机分别授权的创建、追加、原位编辑、删除与重排开关 |
| `feishu_docx_delegated_edit` / `feishu_docx_aion_edit_status` | 按独立本机委托策略，把一个精确段落/纯文本章节操作派发给既有 Aion 会话；回读与非目标资源检查通过前不报告成功 |
| `register_deliverable` | 写入或更新本地交付物索引：`project`、`title`、`status`，可选真实 `feishu_url`、`source`、`local_ref`；同项目同文档 URL 去重，更新时省略状态可保留原值 |
| `list_deliverables` | 只读查询本地交付物：可按 `project`、`date_from`、`date_to`、`status` 筛选，`limit` 为 1–100 |
| `bridge_info` | 默认执行后端、AionCore runtime 与 desktopPairing 原生会话可用性、默认工作目录与运行中任务 |
| `list_agents` | 当前 AionUi Agent 注册清单、名称、类型、状态、安装情况和实际可用性 |
| `aionui_permission_diagnostics` | 只读报告 Bridge 能否观察权限模式；有效 AionUi 权限未被 Bridge 读取时返回 `not_observed`，不触碰权限设置 |
| `aionui_project_session_bind` | 用户明确确认后，把已存在的原生 Codex `conversation_id` 绑定到 `project_key`；只验证并写本地映射，不发消息或调用模型 |
| `dispatch_fixed_task` | 隐藏定时任务入口：按已授权 `task_key` 和 `generation` 派发；不接受对话 ID/Agent/issue 参数，路由身份不足时 fail closed |
| `send_report_card` | 发一张可编辑日报/周报/月报卡片（Card 2.0 表单，三栏多行输入）；用户在飞书里改完点「确认定稿」后保存正文并原地改写为可复制的定稿正文。不写「汇报」、不建云文档；要求显式凭据 |
| `get_report_card` / `list_report_cards` | 只读查询本机日报卡片台账的状态、正文与定稿时间；不访问飞书 |
| `submit_task` | 提交任务：`prompt`（必填）、`backend`（默认 `aionui`）、`agent`（精确使用 `list_agents` 返回值）、`project_key`（可选；AionUi 同项目、工作目录和 Agent 自动复用）、`deliverable_project`（可选；只为交付物索引分组，不用于会话复用，适用于 `codex_cli`）、`conversation_id`（显式续接并绑定项目会话）、`workspace`、`thread_id`（备用 CLI）、`round`、`idempotency_key`、`timeout_seconds`、`wait_seconds`（≤15） |
| `wait_task` | 短轮询等待：`task_id`、`timeout_seconds`（≤15；未到终态返回 `next_action`，需再次调用） |
| `get_task` | 查询状态、摘要、产物清单、问题（不阻塞） |
| `list_tasks` | 最近任务 |
| `provide_input` | 回答 `needs_input` 的问题并继续：`task_id`、`answer` |
| `cancel_task` | 取消排队任务或备用 CLI 进程；AionUi 执行中的回合需从 AionUi 停止 |
| `aionui_team_capabilities` | 读取安装版 AionCore 的原生 Team 命令、Schema 与 lead-only 权限（runtime-free） |
| `aionui_team_runtime_diagnostics` | 检查 Bridge 的 Team runtime 注入状态；runtime 可用时只读确认当前 role/Lead 身份，不回传身份值或 ID |
| `aionui_team_status` | 只读查询当前 AionUi 对话的 Team context、成员与任务板；不读消息、不调用模型 |
| `aionui_team_list_assistants` | 读取原生 Team 可创建成员的 assistant_id 清单 |
| `aionui_team_spawn_agent` | 手动向已有 Team 添加真实 Teammate；需先获用户明确批准并提供 `approval_confirmed=true`，AionCore 会校验 Lead 权限 |
| `aionui_native_team_list` | 只读列出当前 desktopPairing 用户所属的 AionUi 原生 Team |
| `aionui_native_team_detail` | 只读查询本人 Team 的安全元数据和 run-state 摘要，不返回消息正文或 workspace 路径 |
| `aionui_native_team_overview` | 只读汇总本人 Team 的 Lead 绑定、成员工作状态和任务状态；`active_run` 不代表 runtime ready |
| `aionui_native_team_tasks` | 只读查询本人 Team 的任务板，可选择读取任务标题；不执行任务 |
| `aionui_native_team_leader_preflight` | 只读核对正式 Leader slot 与 Team conversation 绑定，不证明 runtime 已 ready |
| `aionui_native_team_message_preflight` | 只读诊断发送前置条件；当前固定 blocked，不读取 CSRF、不发消息 |
| `aionui_native_team_progress_watch` | 用户在 AionUi UI 手动启动 Team 后，最多 30 秒观察 run/member/task 状态变化；runtime ready 保持未知，不读消息或 Activity |
| `aionui_native_team_create_preview` | 离线预览原生 Team 编队，不创建 Team 或成员 |
| `get_artifact` | 读取产物文本：`task_id`、`path`、`max_bytes` |
| `get_artifact_binary` | 分块读取已列出的产物原始字节：`task_id`、`path`、`offset_bytes`、`max_bytes`；返回 Base64 与读取长度 |

MCP 端点：`POST /mcp`（JSON-RPC 2.0，Streamable HTTP，无状态）。

### 7.2 本地 REST（CLI / 调试）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查（无需鉴权） |
| GET | `/api/info` | 配置概览 |
| POST | `/api/tasks` | 提交任务（字段同上） |
| GET | `/api/tasks?limit=` | 任务列表 |
| GET | `/api/tasks/:id` | 任务详情 |
| GET | `/api/tasks/:id/wait?timeout=50` | 长轮询等待 |
| POST | `/api/tasks/:id/input` | `{answer}` |
| POST | `/api/tasks/:id/cancel` | 取消 |
| GET | `/api/tasks/:id/artifact?path=` | 读取产物 |

REST 一律要求 `Authorization: Bearer <token>`（或 `X-Bridge-Token`）。

---

## 8. 已实现 / 需配置 / 无法实现

### 已实现并在本机验证

- 默认 AionUi 后端：用 AionCore `conversation create` 的 `assistant_id` 创建原生 Agent 会话、用 `session send-message` 持久化并派发提示词、用 `diagnose conversations get/messages` 追踪实际状态和结果。
- 项目会话复用：`project_key + workspace + agent` 映射持久化；可显式绑定已存在、用户选定的原生 Codex 会话。绑定只写 Bridge 本地映射，不创建任务、不调用模型；拒绝未确认、白名单外、冲突或状态不明的映射。
- 权限诊断：返回 `not_observed` 与 `bridge_permission_override=none`，明确 Bridge 没有设置或读取 AionUi 有效 permission mode；执行中等待确认时仍通过任务状态报告，不代替用户批准。
- **两轮原生会话**：通过 MCP 调用两轮任务，第二轮使用首轮 `conversation_id`，两轮消息与 Agent 输出均写入同一个 AionUi 会话；文件产物由 `get_artifact` 读取。
- `codex exec` 新任务执行、`resume` 线程续接、文件产出收集、SHA-256，保留为 `backend=codex_cli` 备用模式。
- 任务 ID、状态机、队列、幂等防重、超时杀进程、失败错误回传。
- 人工暂停 / 恢复（`.bridge/NEEDS_INPUT.md` ↔ `provide_input`）。
- **`relay` 剪贴板接力**：读剪贴板 → 自动续接线程 → 执行 → 结果块写回剪贴板，含 `--with-files`
  与 `--answer` 恢复；已跑通「第一轮 → 第二轮 → 暂停 → 恢复」。
- MCP Streamable HTTP 服务（initialize / tools/list / tools/call），用本地 MCP 客户端完整跑通
  `submit_task → wait_task → completed`。
- **Secure MCP Tunnel 链路**：`tunnel-client dev proxy` 起本地控制面，经隧道入口完成
  两轮任务（同一 `thread_id`）、`get_artifact` 取正文、`needs_input → provide_input → completed`。
  OAuth 元数据发现、30 秒网关超时、15 秒短轮询均已适配。
- 本地 REST + CLI；默认只监听 `127.0.0.1`；工作目录白名单；token 鉴权。
- 后台启停脚本、自检命令。

### 需要你配置 / 确认

- **Platform Tunnels 权限**：<https://platform.openai.com/settings/organization/tunnels>。
  官方文档目前把自定义 MCP / Tunnels 列在 Business / Enterprise / Edu。
- **`tunnel_id` 与 Runtime API Key**：只有你的账号能创建；本机不存在这两个凭据。
- **ChatGPT 网页版「插件 / 连接器」入口**：<https://chatgpt.com/#settings/Connectors>。
  你 2026-11-11 的截图里没有这一项；若现在仍没有，B 无法启用 → 用 `relay`。
- **工作目录白名单**：把你的真实研究目录加进 `allowedWorkspaceRoots`。
- **联网检索**：`workspace-write` 下已开启 `network_access=true`；若你的 Codex provider 限制联网，需在
  `~/.codex/config.toml` 侧确认。
- **独立 `codex_cli` 模型/沙箱**：默认 `workspace-write`；需要时可改 Bridge 配置。此设置只作用于 `backend=codex_cli`。
- **AionUi 原生权限审批**：有效 permission mode 由 AionUi 对话自身管理。Bridge 当前创建接口没有权限初始化参数，已验证的检查路径也不读取有效模式；未实现或声称自动提高新会话权限。新建会话可能仍需在 AionUi 中处理原生确认。

### 无法实现（明确说明）

- **在缺少套餐权限时启用 B**：插件创建或写入类工具若被套餐挡住，本工具不会用无认证公网端口绕过。
- **Level C**：ChatGPT 网页版没有官方向外部事件开放的回调/唤醒机制，无法在会话结束后由本地事件自动恢复。
  任何声称做到的方案都需要逆向登录态或模拟账号，本工具不做。
- **浏览器自动化代操作网页版**：技术上可行，但等于用一个模型冒充你的账号去操作网页，违反任务约束，未做。
- **向桥接运行时自身当前会话发消息**：AionCore 2.2.2 的 `session send-message` 明确拒绝 `target_is_self`。
  新建任务会话和其他已有 Codex 会话不受此限制；若必须写入发送方自己的当前会话，需要 AionCore 提供稳定的当前会话发送接口。
- **AionUi 远程停止**：稳定 Agent-facing CLI 暂无停止命令；正在执行的 AionUi 任务请在桌面会话中停止，桥接器不伪报已取消。
- **AionUi 自动提升权限**：当前已验证的原生会话创建/诊断路径未确认支持 full-auto/YOLO 初始化。`codex_cli` 的 `-a never` 等配置只影响独立 CLI，不会改变 AionUi ACP/Codex 会话；Bridge 不升级现存会话或其他对话的权限。
- **Team 创建边界**：当前 AionCore CLI 可以发现 Team、读取状态并由 Lead 向已有 Team 添加成员，但没有创建空 Team 的命令；需先在 AionUi 建立 Team 会话。

---

## 9. 安全与数据边界

- 默认只监听 `127.0.0.1`。`tunnel-client` 是**出站**连接（本机不开放入站端口），推荐用它。
  只有你主动运行 `scripts/tunnel.sh` 才会把端口暴露到公网。
- MCP 的两种凭据：`Authorization: Bearer <token>`，或不可猜测的 `/mcp/<secretPath>`。
  `/mcp` 本身在无 token 时返回 401；不建议打开 `auth.allowNoAuth`。
- `bridge.config.json` 内含 token，权限 600；不要提交到代码仓库。
- 工作目录白名单阻止 Agent 跑到其他目录；`workspace-write` 沙箱进一步限制写入范围。
- 测试全程使用虚构样例（`workspaces/demo-research`），未上传任何企业研究文件。
- 隧道开启期间，请只让连接器访问测试目录；用完 `Ctrl-C` 关闭隧道。
- 观察到 AionUi WebUI 当前监听 `*:25808`；如不需要远程访问，建议在 设置 → WebUI 中关闭。

## 10. 卸载

```bash
./scripts/stop.sh
rm -rf /Users/sirius/chatgpt-aion-bridge
```

不会修改 AionUi、`~/.codex/config.toml` 或任何历史会话。
