# DevEco Code Subagent MCP

`deveco-code-subagent-mcp` 是一个本地 stdio MCP server，同时按 Agent Plugins 1.0 打包。它向任何支持 MCP 工具的 Agent 或插件暴露 `subagent_deveco`，把一次性、自包含的编码或仓库检查任务交给本机 DevEco Code。

它不绑定某个 Agent 宿主：ChatGPT、Codex、其他支持 stdio MCP 的 Agent，以及面向多个 Agent 开发插件的项目，都可以复用同一个服务。每次调用会启动独立的 DevEco Code 进程和 ACP 会话，不携带父对话历史。

```text
Agent 宿主 / 插件
        │  MCP over stdio
        ▼
subagent_deveco
        │  Agent Client Protocol over stdio
        ▼
deveco acp
```

## 环境要求

- Node.js 22 或更新版本
- 已安装 DevEco Code，并完成登录
- `deveco` 位于 `$HOME/.npm-global/bin/deveco`，或通过 `SUBAGENT_DEVECO_COMMAND` 指定
- 运行 `dist/server.mjs` 不需要 pnpm，也不需要另装 DeepSeek Harness；修改源码时需要 pnpm

## 接入

### Agent Plugins 1.0 宿主

插件运行所需的仓库文件：

```text
plugin.json
mcp.json
bin/deveco-mcp
dist/server.mjs
assets/icon.svg
skills/deveco-subagent/SKILL.md
```

`mcp.json` 通过插件内可执行 wrapper `./bin/deveco-mcp` 启动 `${PLUGIN_ROOT}/dist/server.mjs`。wrapper 优先使用 `PATH` 中的 `node`，找不到时依次检查 `$HOME/.npm-global/bin/node`、`$HOME/.local/bin/node`、`/opt/homebrew/bin/node`、`/usr/local/bin/node` 和 `/usr/bin/node`，因此兼容 Codex Desktop 的受限 `PATH`，也不需要把 `command` 写成绝对路径。

### 其他 MCP 宿主

把路径换成本机真实绝对路径，并在宿主中注册 stdio MCP server：

```json
{
  "mcpServers": {
    "deveco": {
      "command": "/absolute/path/to/deveco-code-subagent-mcp/bin/deveco-mcp",
      "args": ["/absolute/path/to/deveco-code-subagent-mcp/dist/server.mjs"]
    }
  }
}
```

## 工具契约

工具名：`subagent_deveco`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 完整、自包含的任务说明 |
| `cwd` | 否 | 目标工作区的绝对路径 |
| `name` | 否 | 给调用方使用的短标签，不发送给 DevEco |
| `description` | 否 | 给调用方使用的简短备注，不发送给 DevEco |

工作目录按顺序解析：

1. 调用参数中的绝对路径 `cwd`
2. 宿主通过 MCP roots 提供的唯一目录
3. MCP server 自身的进程工作目录

如果宿主提供多个 MCP roots，请显式传入 `cwd`。

每次调用都是新进程、新会话，不支持追加输入、续聊、恢复、调用级模型覆盖、结构化输出或嵌套深度控制。工具只返回 DevEco 的助手文本；文件修改会保留在工作区，需要时请读回文件核验。空助手文本按错误处理。任务取消或服务退出时会清理子进程组。

## 配置

以下环境变量由启动 MCP server 的宿主进程传入：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SUBAGENT_DEVECO_COMMAND` | `$HOME/.npm-global/bin/deveco` | DevEco CLI 可执行文件路径 |
| `SUBAGENT_DEVECO_ARGS_JSON` | `["acp"]` | DevEco 启动参数的 JSON 字符串数组 |
| `SUBAGENT_DEVECO_PERMISSION` | `reject` | ACP 权限请求策略：`reject` 或 `allow` |
| `DEVECO_CONFIG_CONTENT` | `{"model":"opencode-go/deepseek-v4.1-flash"}` | 传给 DevEco 子进程的配置 |

不同账号可用模型可能不同。如果默认模型不可用，先用 `deveco models` 查看当前账号可用模型，再通过 `DEVECO_CONFIG_CONTENT` 覆盖。不要把账号令牌写进公开配置。

## DeepSeek Harness 版本与格式

以下版本于 2026-12-22 实时核对。版本遵循 SemVer，常见发布候选格式为 `0.3.0-rc.4`。

- 本插件版本：`0.2.1`
- 本仓库锁定并打包的上游 provider：`@deepseek-ai/dsh-subagent-acp@0.3.0-rc.2`
- npm 上 `@deepseek-ai/dsh`：`latest` 与 `next` 均为 `0.3.0-rc.4`，`alpha` 为 `0.3.0-alpha.1`
- npm 上 `@deepseek-ai/dsh-subagent-acp`：`latest` 为 `0.0.1-rc.1`，`next` 为 `0.3.0-rc.4`
- `@deepseek-ai/dsh@0.3.0-rc.4` 声明的 Node.js engines：`^24.22.3 || >=26.13.1`
- 本机全局 `dsh --version`：`0.1.5-rc.1`
- 本机 DeepSeek Harness 桌面应用版本：`0.3.0-rc.4`

这些对象不是同一个版本号：本插件不运行 `@deepseek-ai/dsh` 命令，而是用 esbuild 把 `@deepseek-ai/dsh-subagent-acp` 及其依赖打成单文件，构建目标为 Node.js 22。上游 CLI 的 Node.js engines 范围不等于本插件的运行要求。升级 provider 时应显式指定版本、重新构建并运行测试，不要依赖模糊范围或盲目使用 `@latest`。

DSH 自身的 profile 格式由 `package.json` 和 `cordis.patch.yml` 组成，其中 `package.json` 保存树外插件依赖、有序的 `dsh.profile.bundles` 列表和 `patchReload` 设置，可通过 `dsh plugin --profile <name> add <package>` 管理。本仓库不是 DSH profile bundle，而是通用的 Agent Plugins 1.0 清单加 stdio MCP server；它可以被多个 Agent 宿主加载，也可以被面向多 Agent 的插件项目作为子智能体服务复用。

## 安全边界

- `SUBAGENT_DEVECO_PERMISSION=reject` 只拒绝 ACP 权限请求，不是文件系统沙箱，也不是只读模式。DevEco 自己的规则可能预先允许读取、编辑或执行命令。
- `allow` 会自动接受 ACP 权限选项，风险更高。
- 启动 DevEco 前，会移除父环境中名称匹配 `KEY`、`PASSWORD`、`SECRET`、`TOKEN` 的变量以及所有 `DSH_*` 变量。该过滤不会清理 `prompt`、命令行参数、工作区文件或 DevEco 日志，也不会读取或改写 DevEco 自身配置。
- `prompt` 会交给本机 DevEco Code，并可能继续发送给其配置的模型提供者。不要粘贴 API key、密码、私钥或访问令牌。
- 任务中的文件修改会保留。只在允许 DevEco 修改和执行命令的工作区中使用，并在任务后检查实际变更。

## 开发与测试

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

`pnpm test` 会重新构建并运行 4 组 MCP 测试，覆盖工具调用、错误处理、权限响应、环境变量清理、取消后的进程回收、无 `package.json` 的隔离插件缓存启动、受限 `PATH` 下从带空格路径启动 wrapper，以及 MCP roots 解析。

本机 DevEco 已登录时可运行真实端到端烟测：

```bash
pnpm test:real
```

该测试会在临时目录请求 DevEco 读取随机探针文本，需要可用的模型与网络，并向模型提供者发送探针内容。构建脚本 `scripts/build.mjs` 会把 `@deepseek-ai/dsh-llm` 运行时读取的版本号在构建期内联，并拒绝残留的 `createRequire(import.meta.url)` 查找，避免隔离插件缓存缺少 `../package.json` 时启动失败。

## 许可证

[MIT](./LICENSE)
