# DevEco Code Subagent MCP

`deveco-code-subagent-mcp` 是一个本地 stdio MCP server，同时按 Agent Plugins 1.0 格式打包。它向任意支持 MCP 工具的 Agent 暴露 `subagent_deveco`，把一次性、自包含的编码或仓库检查任务交给本机 DevEco Code。

它不是某个 Agent 的专用扩展：ChatGPT、Codex、其他支持 stdio MCP 的 Agent，以及面向这些宿主开发的插件，都可以接入同一个服务。每次调用都会启动独立的 DevEco Code 进程与 ACP 会话，不继承父对话历史。

```text
Agent host / plugin
        │  MCP over stdio
        ▼
subagent_deveco
        │  Agent Client Protocol over stdio
        ▼
deveco acp
```

## 特性

- 标准 MCP 工具 `subagent_deveco`，传输层只使用本地 stdio
- Agent Plugins 1.0 清单，可直接作为插件运行入口
- 每次调用使用新的 DevEco Code 进程和 ACP 会话
- 支持显式 `cwd`；省略时回退到单个 MCP filesystem root 或服务进程工作目录
- 只返回 DevEco 累积的助手文本，不返回中间推理、工具调用流量或 stderr
- 空助手文本按错误处理，避免把没有结果的调用报告为成功
- 取消任务时清理子进程组，避免遗留 DevEco Code 进程
- 启动 DevEco 前清除父进程中的常见凭据变量及 `DSH_*` 变量
- 构建产物可独立运行，部署插件时不需要复制 `node_modules`

## 环境要求

- Node.js 22 或更新版本
- 已安装 DevEco Code，并完成登录
- `deveco` 可执行文件位于 `$HOME/.npm-global/bin/deveco`，或通过 `SUBAGENT_DEVECO_COMMAND` 指定
- 修改源码时需要 pnpm；运行 `dist/server.mjs` 不需要 pnpm

运行发布产物不需要另装 DeepSeek Harness。DeepSeek Harness 的 ACP provider 已打包进 `dist/server.mjs`，只在构建阶段作为上游依赖使用。

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

`pnpm test` 会重新构建并运行 3 组 MCP 测试，覆盖正常调用、错误处理、权限响应、环境变量清理、取消后的进程回收、无 `package.json` 的隔离插件缓存启动，以及 MCP roots 解析。

本机 DevEco Code 已登录时，可以运行真实端到端烟测：

```bash
pnpm test:real
```

该测试会在临时目录中请求 DevEco Code 读取随机探针文本；它需要可用的模型与网络，并向模型提供者发送探针内容。

## 接入不同 Agent

### Agent Plugins 1.0 宿主

仓库包含 `plugin.json`、`mcp.json`、技能说明和打包后的 `dist/server.mjs`。部署到 ChatGPT 或其他兼容 Agent Plugins 1.0 的宿主时，需要以下文件：

```text
deveco-code-subagent-mcp/
├── assets/icon.svg
├── dist/server.mjs
├── mcp.json
├── plugin.json
└── skills/deveco-subagent/SKILL.md
```

`mcp.json` 使用 `node` 启动入口。如果宿主 GUI 不继承终端的 `PATH`，把 `command` 改为宿主可执行的 Node 绝对路径，例如 macOS 上的 `/opt/homebrew/bin/node`。也可在打包前确认宿主能解析 `node` 命令。

### 其他 MCP 宿主

任何能启动 stdio MCP server 并调用工具的宿主，都可以使用等价的服务器配置。将路径替换为本机的真实绝对路径：

```json
{
  "mcpServers": {
    "deveco": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/deveco-code-subagent-mcp/dist/server.mjs"
      ]
    }
  }
}
```

宿主应支持 MCP `tools/list` 和 `tools/call`。MCP roots 是可选的；如果宿主提供多个 roots，请每次显式传入 `cwd`。仓库内的自动化测试使用 MCP SDK stdio client；其他具体宿主是否可用，仍取决于该宿主对 stdio MCP 的支持。

## 工具契约

`subagent_deveco` 接受：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 完整、自包含的任务说明；DevEco 不会收到父对话历史 |
| `cwd` | 否 | 目标工作区的绝对路径 |
| `name` | 否 | 给调用方使用的短任务标签，不发送给 DevEco |
| `description` | 否 | 给调用方使用的简短备注，不发送给 DevEco |

工作目录按以下顺序决定：

1. 调用参数中的绝对路径 `cwd`
2. Host 通过 MCP roots 提供的唯一目录
3. MCP server 自身的进程工作目录

每次调用都是新进程、新会话，不支持追加输入、续聊、恢复、调用级模型覆盖、结构化输出或嵌套深度控制。任务结束后只返回助手文本；DevEco 对工作区的文件修改会保留，需要时请让调用方读回文件核验。

## 配置

环境变量由启动 MCP server 的宿主进程传入：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SUBAGENT_DEVECO_COMMAND` | `$HOME/.npm-global/bin/deveco` | DevEco CLI 可执行文件路径 |
| `SUBAGENT_DEVECO_ARGS_JSON` | `["acp"]` | DevEco 启动参数的 JSON 字符串数组 |
| `SUBAGENT_DEVECO_PERMISSION` | `reject` | ACP 权限请求策略：`reject` 或 `allow` |
| `DEVECO_CONFIG_CONTENT` | `{"model":"opencode-go/deepseek-v4.1-flash"}` | 传给 DevEco 子进程的配置，默认值是本项目实测使用的模型 |

不同区域的账号可用模型可能不同。如果默认模型不可用，请先用 `deveco models` 查看当前账号可用的模型，再通过 `DEVECO_CONFIG_CONTENT` 覆盖。不要在公开配置中写入账号令牌。

## DSH 版本与依赖格式

本项目的版本遵循 SemVer，并固定在 `0.2.0`。上游 DeepSeek Harness 包同样使用 SemVer，目前常见的发布候选格式为：

```text
MAJOR.MINOR.PATCH-rc.N
例如 0.3.0-rc.2
```

本仓库刻意精确锁定并打包 `@deepseek-ai/dsh-subagent-acp@0.3.0-rc.2`，`pnpm-lock.yaml` 也锁定其对应的 DSH 传递依赖。2026-12-21 查询 npm 时，`@deepseek-ai/dsh` 的 `latest` 和 `next` 均指向 `0.3.0-rc.4`；`@deepseek-ai/dsh-subagent-acp` 的 `next` 指向 `0.3.0-rc.4`，但其 `latest` 标签仍指向较早的 `0.0.1-rc.1`。因此升级时应明确指定版本、重新构建并运行测试，不要依赖模糊范围或盲目使用 `@latest`。

`@deepseek-ai/dsh@0.3.0-rc.4` 自身声明 Node.js `^24.22.3 || >=26.13.1`。本仓库不运行 `@deepseek-ai/dsh` 命令，而是执行 esbuild 打包后的 ACP provider，构建目标为 Node.js 22。不要把上游 CLI 的 Node.js engines 范围与本插件的运行要求混为一谈。

## 安全边界

- `permission: reject` 只拒绝对应 ACP `session/request_permission` 的请求，不是文件系统沙箱，也不是只读模式。DevEco 自己的规则可能预先允许读取、编辑或执行命令。
- `permission: allow` 会自动接受 ACP 权限选项，风险更高。
- 启动子进程前，会移除父环境变量中名称匹配 `KEY`、`PASSWORD`、`SECRET`、`TOKEN` 的项，以及所有 `DSH_*` 项。该过滤不读取或改写 DevEco 自身的配置文件与登录凭据，也不会清理 prompt、命令行参数、工作区文件或 DevEco 日志。
- 任务内容会交给本机 DevEco Code，并可能继续发送给其配置的模型提供者。不要在 `prompt` 中粘贴 API key、密码、私钥、访问令牌或其他不应离开本机的数据。
- 只在允许 DevEco 修改和执行命令的工作区中使用。重要目录应先备份或使用版本控制，并在任务后检查实际变更。

本仓库不包含 DevEco 登录凭据、模型 API key、个人主目录路径、私有日志或 `node_modules`。测试中的可疑凭据值均为明显占位符或运行时生成的探针文本。

## 目录结构

```text
.
├── assets/icon.svg
├── dist/server.mjs
├── mcp.json
├── plugin.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── scripts/build.mjs
├── skills/deveco-subagent/SKILL.md
├── src/server.mjs
└── test/
    ├── fake-acp-server.mjs
    ├── mcp-smoke.test.mjs
    └── real-deveco-smoke.mjs
```

`dist/server.mjs` 是 esbuild 生成的单文件运行入口。构建脚本把 `@deepseek-ai/dsh-llm` 构建时读取的版本号内联，并拒绝残留 `createRequire(import.meta.url)` 运行时查找，使插件在只有清单与构建产物的缓存布局中也能启动。

## 许可证

[MIT](./LICENSE)
