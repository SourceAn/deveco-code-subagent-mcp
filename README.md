# DevEco Code Subagent MCP

一个与 Agent 宿主无关的本地 stdio MCP server。它暴露 `subagent_deveco`，把一次性、自包含的编码或仓库检查任务交给本机 DevEco Code。

```text
Codex / Claude Code / OpenCode / DeepSeek Harness / 其他 MCP 宿主
                         │ MCP over stdio
                         ▼
                 bin/deveco-mcp
                         │ ACP over stdio
                         ▼
                    deveco acp
```

每个宿主都只需要注册同一个可执行文件 `bin/deveco-mcp`，无需传 `args`。wrapper 会解析符号链接、定位同包的 `dist/server.mjs`，并在 `PATH` 找不到 Node.js 时检查常见安装位置。

## 环境要求

- Node.js 22 或更新版本
- 已安装 DevEco Code 并完成登录
- `deveco` 位于 `$HOME/.npm-global/bin/deveco`，或用 `SUBAGENT_DEVECO_COMMAND` 指定
- 从源码构建或测试时需要 pnpm；直接运行已打包的 `dist/server.mjs` 不需要

## 接入宿主

先把仓库放在固定位置，下文把克隆目录记为 `/absolute/path/to/deveco-code-subagent-mcp`。

### Agent Plugins 1.0

支持 Agent Plugins 1.0 的宿主可直接加载本仓库或账户插件包。`mcp.json` 已声明：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "deveco": {
      "type": "stdio",
      "command": "./bin/deveco-mcp"
    }
  }
}
```

工具名固定为 `subagent_deveco`。

### Codex

```bash
codex mcp add deveco -- /absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp
```

### Claude Code

```bash
claude mcp add --scope user deveco -- /absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp
```

### OpenCode

在 `opencode.json` 中注册本地 MCP；当前配置结构为：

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
```

DSH 中的工具名为 `mcp__deveco__subagent_deveco`。

### Pi 与其他宿主

任何支持 stdio MCP 的宿主都只需把启动命令设为上述 wrapper 的绝对路径，`args` 留空。Pi 本体当前没有内置 MCP，需要安装支持 stdio MCP 的 Pi 扩展，再在扩展中注册同一个 wrapper。OpenCode 和 Pi 未在本机安装，本文只按其公开配置格式给出接入方式。

## 工具契约

工具名：`subagent_deveco`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 完整、自包含的任务说明 |
| `cwd` | 否 | 目标工作区的绝对路径 |
| `name` | 否 | 调用方使用的短标签，不发送给 DevEco |
| `description` | 否 | 调用方使用的简短备注，不发送给 DevEco |

`cwd` 的解析顺序：参数中的绝对路径、宿主通过 MCP roots 提供的唯一目录、MCP server 自身工作目录。存在多个 MCP roots 时必须显式传 `cwd`。

每次调用都会启动新的 DevEco Code 进程和 ACP 会话，不携带父对话历史，也不支持续聊、恢复、结构化输出或嵌套深度控制。工具只返回 DevEco 的助手文本；文件修改会保留在工作区，需要时请读回文件核验。空助手文本按错误处理；任务取消或服务退出时会清理子进程组。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SUBAGENT_DEVECO_COMMAND` | `$HOME/.npm-global/bin/deveco` | DevEco CLI 路径 |
| `SUBAGENT_DEVECO_ARGS_JSON` | `["acp"]` | DevEco 启动参数的 JSON 字符串数组 |
| `SUBAGENT_DEVECO_PERMISSION` | `reject` | ACP 权限策略：`reject` 或 `allow` |
| `DEVECO_CONFIG_CONTENT` | `{"model":"opencode-go/deepseek-v4.1-flash"}` | 传给 DevEco 子进程的配置 |

默认模型不可用时，可用 `deveco models` 查看当前账号可用的模型，再覆盖 `DEVECO_CONFIG_CONTENT`。不要把账号令牌写进公开配置。

## DeepSeek Harness 版本与格式

以下版本于 2026-12-22 核对，版本遵循 SemVer，发布候选格式为 `0.3.0-rc.4`：

- 本插件：`0.2.2`
- 构建锁定的 provider：`@deepseek-ai/dsh-subagent-acp@0.3.0-rc.2`
- npm `@deepseek-ai/dsh`：`latest`/`next` 为 `0.3.0-rc.4`，`alpha` 为 `0.3.0-alpha.1`
- npm `@deepseek-ai/dsh-subagent-acp`：`latest` 为 `0.0.1-rc.1`，`next` 为 `0.3.0-rc.4`
- `@deepseek-ai/dsh@0.3.0-rc.4` 声明的 Node.js engines：`^24.22.3 || >=26.13.1`
- 本机 `dsh --version`：`0.1.5-rc.1`；DeepSeek Harness 桌面应用：`0.3.0-rc.4`

这些是不同包的版本，不应混用。本插件不会运行 `@deepseek-ai/dsh`，而是用 esbuild 将 provider 打成单文件，构建目标为 Node.js 22。DSH profile 由 `package.json` 中的 `dsh.profile.bundles` 与 `cordis.patch.yml` 组成，可通过 `dsh plugin --profile <name> add <package>` 管理。本仓库是 Agent Plugins 1.0 包和通用 stdio MCP server，不是 DSH profile bundle。

## 安全边界

- `SUBAGENT_DEVECO_PERMISSION=reject` 只拒绝 ACP 权限请求，不是文件系统沙箱；DevEco 自己的规则仍可能预先允许读取、编辑或执行命令。
- `allow` 会自动接受 ACP 权限选项，风险更高。
- 启动 DevEco 前会移除名称匹配 `KEY`、`PASSWORD`、`SECRET`、`TOKEN` 的父环境变量以及所有 `DSH_*` 变量。该过滤不会清理 `prompt`、命令行参数、工作区文件或 DevEco 日志。
- `prompt` 会交给本机 DevEco Code，并可能发送给其配置的模型提供者。不要放入 API key、密码、私钥或访问令牌。
- 文件修改会保留；只在允许 DevEco 修改和执行命令的工作区中使用。

## 开发与测试

```bash
pnpm install --frozen-lockfile
pnpm test
```

`pnpm test` 会重新构建并运行 4 组测试，覆盖工具调用、错误处理、权限响应、环境变量清理、取消后的进程回收、无 `package.json` 的隔离缓存启动、带空格路径、受限 `PATH`、符号链接调用和 MCP roots 解析。本机已登录 DevEco 时可运行 `pnpm test:real` 做真实端到端烟测。

构建脚本会在打包时内联 `@deepseek-ai/dsh-llm` 读取的版本号，并拒绝残留的 `createRequire(import.meta.url)` 查找，避免隔离插件缓存缺少 `../package.json` 时启动失败。

## 许可证

[MIT](./LICENSE)
