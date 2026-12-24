# DevEco Code Subagent MCP

一个宿主无关的本地 stdio MCP Server，通过 ACP 协议把一次性、自包含的任务委派给本机 DevEco Code。它只提供一个工具 `subagent_deveco`，可用于 Codex、Claude Code、OpenCode、Pi、DeepSeek Harness 以及其他支持 stdio MCP 的 Agent。

## 调用架构

```text
Codex / Claude Code / OpenCode / Pi / DeepSeek Harness / 其他 MCP 宿主
                              │ MCP over stdio
                              ▼
                        bin/deveco-mcp
                              │ ACP over stdio
                              ▼
                         deveco acp
```

- MCP Server 名称：`deveco`
- MCP 工具名称：`subagent_deveco`
- 每次调用都会创建独立的 DevEco Code 进程与 ACP 会话，不携带宿主对话历史
- `bin/deveco-mcp` 是统一启动入口，会定位 Node.js 与 `dist/server.mjs`，支持符号链接、带空格和中文的路径
- `dist/server.mjs` 是单文件构建产物，运行时不需要 `node_modules` 或 `package.json`
- stdout 仅用于 MCP 协议通信，诊断日志只写入 stderr

## 前置条件

- Node.js 22 或更新版本。wrapper 会自动搜索 PATH、npm 全局目录、Homebrew、nvm、Volta、fnm、Bun、asdf、mise、nodenv 及常见用户安装目录
- 已安装 DevEco Code 并完成登录，`deveco --version` 与 `deveco acp --help` 可用
- 默认使用 OpenCode Go 的 `opencode-go/deepseek-v4.1-flash`，认证沿用 DevEco Code 自身的登录与本地凭据，不要求在 MCP 配置中重复填写 API Key 或令牌
- 从源码构建或运行测试需要 pnpm；直接运行仓库中已构建的 `dist/server.mjs` 不需要 pnpm

## 快速安装

### 1. 获取代码并自检

```bash
git clone https://github.com/SourceAn/deveco-code-subagent-mcp.git
cd deveco-code-subagent-mcp
./bin/deveco-mcp doctor
```

`doctor` 会检查 Node.js、配置、DevEco Code、版本、ACP 支持、构建产物与权限、manifest 以及 MCP Server 启动。结果只输出到 stderr，不打印敏感信息。仓库已包含可独立运行的 `dist/server.mjs`，仅在需要重新构建或测试时执行：

```bash
pnpm install --frozen-lockfile
pnpm build
```

### 2. 注册到本机 Agent

仓库提供幂等管理命令，当前支持 `codex`、`claude`、`opencode`：

```bash
node scripts/manage.mjs install --host codex
node scripts/manage.mjs install --host claude
node scripts/manage.mjs install --host opencode
```

管理命令只修改名为 `deveco` 的 MCP 条目，不会覆盖其他 MCP 配置。若同名条目指向其他命令，安装默认拒绝覆盖；确认要替换时使用 `--replace`，或执行 `update`。Pi 与 DeepSeek Harness 使用下文的原生配置。

### 3. 更新与卸载

```bash
git pull --ff-only
./bin/deveco-mcp doctor
node scripts/manage.mjs update --host codex

node scripts/manage.mjs uninstall --host codex
```

`update` 会确保对应条目使用当前仓库的启动入口；`uninstall` 仅移除名为 `deveco` 的条目。未安装时重复卸载不会修改其他配置。

## Agent 配置示例

下文用 `/absolute/path/to/deveco-code-subagent-mcp` 表示仓库绝对路径。所有宿主共用同一个 `bin/deveco-mcp`，不需要传额外参数。

### Codex

```bash
codex mcp add deveco -- /absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp
```

也可使用 `node scripts/manage.mjs install --host codex` 或 `update --host codex` 管理，二者调用 Codex 原生 MCP CLI。

### Claude Code

```bash
claude mcp add --scope user deveco -- /absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp
```

也可使用 `node scripts/manage.mjs install --host claude` 或 `update --host claude` 管理。管理命令只操作 `user` scope。

### OpenCode

使用 `node scripts/manage.mjs install --host opencode` 会写入 OpenCode 用户配置，默认路径为 `~/.config/opencode/opencode.json`，可通过 `OPENCODE_CONFIG` 或 `XDG_CONFIG_HOME` 定位。对应配置结构为：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "deveco": {
        "type": "local",
        "command": ["/absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp"]
      }
    }
  }
}
```

### Pi

Pi 已内置 MCP 支持。用户级配置位于 `~/.pi/agent/mcp.json`，项目级配置位于 `.pi/mcp.json`：

```json
{
  "mcpServers": {
    "deveco": {
      "command": "/absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp",
      "args": [],
      "exposure": "direct"
    }
  }
}
```

也可使用 CLI：

```bash
pi mcp add deveco --exposure direct -- /absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp
```

Pi 的 `timeout` 单位为秒，默认 60 秒；MCP progress notification 会续期。如果显式设置 `timeout`，应保证大于任务执行超时，例如不小于 `660` 秒。

### DeepSeek Harness

在 profile YAML 中加入：

```yaml
- id: mcp-deveco
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: deveco
    transport: stdio
    command: /absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp
    args: []
    toolCallTimeoutMs: 660000
```

DSH 中的工具名为 `mcp__deveco__subagent_deveco`。`@deepseek-ai/dsh-mcp-client` 默认 `toolCallTimeoutMs` 为 `60000`，长任务必须在配置中调高，建议至少 `660000`，以覆盖默认 600 秒任务超时与 30 秒启动超时。

### 其他 stdio MCP 宿主

将启动命令设为 `bin/deveco-mcp` 的绝对路径，`args` 留空即可。只要宿主支持标准 stdio MCP，就能完成 initialize、tools/list 与 tools/call；实际兼容性仍取决于宿主自身。

## 工具契约

工具名固定为 `subagent_deveco`，调用参数保持向后兼容：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 完整、自包含的任务说明 |
| `cwd` | 否 | 目标工作区绝对路径 |
| `name` | 否 | 调用方侧短标签，不发送给 DevEco |
| `description` | 否 | 调用方侧备注，不发送给 DevEco |

`cwd` 的解析顺序为：参数中的绝对路径、宿主通过 MCP roots 提供的唯一目录、MCP Server 自身工作目录。存在多个 MCP roots 时必须显式传入 `cwd`。

每次调用都会启动新的 DevEco Code 进程与 ACP 会话，不支持续聊、恢复、结构化输出或嵌套深度控制。工具只返回 DevEco 的最终助手文本，文件修改会保留在工作区。空助手文本按错误处理；任务取消或客户端断开时会清理受管子进程组。

## 实际调用示例

宿主调用工具时可传入：

```json
{
  "prompt": "检查当前仓库的测试配置，只报告发现，不要修改任何文件。",
  "cwd": "/absolute/path/to/your-workspace",
  "name": "inspect-tests",
  "description": "检查测试配置"
}
```

在支持 MCP progress notification 的宿主中，服务会发送任务阶段进度。示例自检命令：

```bash
./bin/deveco-mcp doctor
```

## 环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SUBAGENT_NODE_COMMAND` | 未设置 | 显式指定 Node.js 可执行文件；未设置时自动发现。不存在的路径、不可执行文件或低于 22 的版本会明确报错 |
| `SUBAGENT_DEVECO_COMMAND` | 未设置 | 显式指定 DevEco Code 可执行文件；未设置时自动发现 PATH、npm 全局目录、Homebrew、常见用户目录及桌面应用目录 |
| `SUBAGENT_DEVECO_ARGS_JSON` | `["acp"]` | DevEco 启动参数的 JSON 字符串数组 |
| `DEVECO_CONFIG_CONTENT` | `{"model":"opencode-go/deepseek-v4.1-flash"}` | 传给 DevEco 的 JSON 对象配置；未设置或为空白时使用默认模型，显式设置时整体覆盖默认配置 |
| `SUBAGENT_DEVECO_PERMISSION` | `reject` | ACP 权限请求策略：`reject` 或 `allow` |
| `SUBAGENT_DEVECO_ALLOWED_ROOTS` | `[]` | 工作目录白名单，JSON 字符串数组，元素必须是绝对目录路径；支持 `~` 展开。空数组表示不启用白名单过滤。校验前会对条目与 `cwd` 执行 `realpath` |
| `SUBAGENT_DEVECO_STARTUP_TIMEOUT_MS` | `30000` | ACP 启动超时，正整数毫秒 |
| `SUBAGENT_DEVECO_TASK_TIMEOUT_MS` | `600000` | 单次任务执行超时，正整数毫秒 |
| `SUBAGENT_DEVECO_MAX_CONCURRENCY` | `3` | 单个 MCP Server 进程允许的最大并发任务数，范围 1 到 1000 |
| `SUBAGENT_DEVECO_MAX_OUTPUT_BYTES` | `1048576` | 返回的助手文本最大 UTF-8 字节数 |

配置值非法时，Server 会在启动阶段报错；`./bin/deveco-mcp doctor` 会在不输出敏感信息的前提下报告具体配置问题。

## 模型与认证

本插件默认把 `{"model":"opencode-go/deepseek-v4.1-flash"}` 作为 `DEVECO_CONFIG_CONTENT` 传给 DevEco Code，让子代理默认走 OpenCode Go 的 `opencode-go/deepseek-v4.1-flash`。插件本身不保存任何模型提供方的 API Key、Token 或账号凭据，认证仍由 DevEco Code 使用自身已登录账号和本地配置完成。

如需切换模型，在宿主对应 MCP 条目的环境变量中显式设置 `DEVECO_CONFIG_CONTENT`：

```bash
DEVECO_CONFIG_CONTENT='{"model":"<model-id>"}'
```

`DEVECO_CONFIG_CONTENT` 必须是 JSON 对象；显式值会整体替换默认配置，不再与默认值合并，因此请同时保留你需要的其他字段。删除该变量或设为空字符串即可恢复默认的 `opencode-go/deepseek-v4.1-flash`。不要把账号令牌写入公开配置或 README。

如果 DevEco 正常结束却没有返回助手文本，或提示模型不可用，常见原因是当前账号无该模型权限、OpenCode Go 余额或额度不足、网络失败或 DevEco Code 未登录。先确认 DevEco Code 的登录与网络正常，再用 `deveco models` 查看当前可用模型，并按需覆盖默认模型。

## 安全边界

- `cwd` 校验与 `SUBAGENT_DEVECO_ALLOWED_ROOTS` 是工作目录访问控制，不是文件系统沙箱。DevEco Code 启动后仍可按自身能力访问文件系统
- `SUBAGENT_DEVECO_PERMISSION=reject` 只拒绝 ACP 权限请求，不能阻止 DevEco 自身规则预先授权的读取、编辑或命令执行；`allow` 会自动接受权限选项，风险更高
- 启动 DevEco 前会移除名称匹配 `KEY`、`PASSWORD`、`PASSWD`、`PASSPHRASE`、`SECRET`、`TOKEN`、`CREDENTIAL`、`AUTH`、`COOKIE`、`PRIVATE` 的父环境变量，以及 `DSH_`、`CODEX_`、`CLAUDE_`、`OPENCODE_`、`SUBAGENT_` 前缀变量和 `SSH_AUTH_SOCK`、`GPG_AGENT_INFO`、`GIT_ASKPASS`、`SSH_ASKPASS`、`KUBECONFIG`、`DOCKER_CONFIG`
- 环境变量过滤不会保护 `prompt`、命令行参数、工作区文件或 DevEco Code 生成的日志；不要向任务描述放入 API Key、密码、私钥或访问令牌
- 最大输出限制只能在累计接收助手文本后检查并终止本次任务，不能阻止模型提供方已经产生的推理、调用或计费，也不会中断已接收完毕的上游流
- 进程组清理仅覆盖由本插件启动并仍留在受管进程组中的进程；主动调用 `setsid` 脱离进程组的子进程无法保证清理
- 并发限制按每个 MCP Server 进程独立计算，多个宿主或多个 Server 实例之间不共享配额
- `prompt` 会交给本机 DevEco Code，并可能发送给其配置的模型提供者；文件修改会保留在工作区，只在允许 DevEco 操作的工作区中使用

## 常见问题

**找不到 Node.js 或版本过低**

wrapper 会自动搜索 PATH、npm 全局目录、Homebrew、nvm、Volta、fnm、Bun、asdf、mise、nodenv 等位置。仍无法定位时设置 `SUBAGENT_NODE_COMMAND` 为 Node.js 绝对路径。

**找不到 DevEco Code**

确认 `deveco --version` 可用，或设置 `SUBAGENT_DEVECO_COMMAND` 为可执行文件绝对路径。桌面应用启动的宿主可能只有不完整的 PATH，wrapper 会检查常见桌面应用与包管理器目录。

**DevEco 返回空响应**

先确认 DevEco Code 已登录且网络正常，再运行 `deveco models`。默认模型为 `opencode-go/deepseek-v4.1-flash`；若当前账号不可用或余额不足，用 `DEVECO_CONFIG_CONTENT` 指定其他可用模型。

**存在多个 MCP roots**

调用 `subagent_deveco` 时显式传入目标工作区的绝对路径 `cwd`。

**任务超时**

提高 `SUBAGENT_DEVECO_TASK_TIMEOUT_MS`，同时确保宿主自身的工具超时更大。DSH 需要设置 `toolCallTimeoutMs`，Pi 需要检查 `timeout`。

**并发限制报错**

等待当前任务完成，或提高 `SUBAGENT_DEVECO_MAX_CONCURRENCY`。该限制只作用于当前 MCP Server 进程。

**自检失败**

查看 stderr 中的 `FAIL` 与 `WARN` 行，并按提示修复配置、权限或依赖。不要绕过权限检查。

## 兼容性矩阵

| 目标 | 验证状态 | 说明 |
| --- | --- | --- |
| MCP 核心协议（initialize、tools/list、tools/call、取消、进度） | 模拟测试通过 | 使用假 ACP 进程覆盖协议与异常场景 |
| 真实 DevEco Code ACP 调用 | 已实际验证 | 在独立临时工作区使用默认模型 `opencode-go/deepseek-v4.1-flash` 完成真实烟测 |
| OpenCode v2.6.7 | 已实际验证 | 真实端到端调用成功触发 `tools.deveco.subagent_deveco` |
| Codex CLI 0.180.0 | 已实际验证（仅配置管理） | 真实 CLI 的 install/update/uninstall 验证通过；完整模型对话触发 MCP 尚未验证 |
| Claude Code 2.1.357 | 已实际验证（仅配置管理） | 真实 CLI 的用户级配置管理验证通过；完整模型对话触发 MCP 尚未验证 |
| Pi | 仅配置格式验证 | 核对最新官方 MCP 配置格式；本机未安装，实际运行未验证 |
| DeepSeek Harness | 仅配置格式验证 | 核对 `@deepseek-ai/dsh-mcp-client` 实现与 profile 配置格式；本机命令未安装，实际运行未验证 |
| 其他 stdio MCP 宿主 | 未验证 | 仅提供标准 stdio MCP 入口，具体宿主兼容性需按实际环境验证 |

以上“已实际验证”仅指对应范围，不代表所有模型、操作系统或宿主版本均已覆盖。模拟测试与配置格式验证不应被视为真实宿主端到端兼容验证。

## 开发与测试

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm test:real
./bin/deveco-mcp doctor
```

`pnpm test` 会重新构建并运行自动化测试，覆盖 MCP initialize、tools/list、tools/call、非法工作目录、带空格与中文路径、缺失 Node.js、缺失 DevEco、不完整 PATH、任务超时、主动取消、并发限制、子进程异常退出、客户端断开、敏感环境变量过滤、空响应、独立安装包启动、不含 `package.json` 的插件缓存启动、符号链接启动与长时间运行后的资源回收。其中 ACP 子进程由测试替身模拟。`pnpm test:real` 会在独立临时工作目录中调用本机真实 DevEco Code，不使用真实业务项目。

如需用其他模型执行真实烟测，可在命令前设置 `DEVECO_CONFIG_CONTENT='{"model":"<model-id>"}'`。

## 许可证

[MIT](./LICENSE)
