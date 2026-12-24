---
name: deveco-subagent
description: Use when the user wants to delegate a one-shot coding, repository inspection, or DevEco Code task to the local DevEco Code ACP subagent through subagent_deveco.
---

# DevEco Subagent

Use `subagent_deveco` when the user explicitly wants DevEco Code to handle a task, or when delegating one self-contained coding or repository-inspection job to DevEco is useful.

## Calling the tool

- Pass the active workspace's absolute directory in `cwd` whenever that path is known. If `cwd` is omitted, the server uses the MCP client's single filesystem root or its process working directory.
- Write a complete, self-contained `prompt`. The DevEco subagent does not receive this conversation's history, so include all requirements, constraints, and relevant paths in the prompt.
- Use `name` as a short task label for the caller and `description` for any brief caller-side note. Neither is sent to DevEco.
- Each call starts a fresh DevEco Code process and ACP session. There is no continuation, preset override, structured output, or nested depth control.

## Result and safety

- The tool returns only DevEco's accumulated assistant text. Intermediate reasoning, tool-call traffic, and stderr are not returned.
- File changes persist in the selected workspace. When edits matter, inspect the changed files afterward to verify the outcome instead of relying only on the subagent's text.
- An error reporting no assistant text means DevEco did not produce a usable answer even if ACP ended the turn normally. Check DevEco Code sign-in, model availability, and network access.
- The server defaults to the OpenCode Go model `opencode-go/deepseek-v4.1-flash` by passing `{"model":"opencode-go/deepseek-v4.1-flash"}` as `DEVECO_CONFIG_CONTENT`. Authentication still comes from DevEco Code's own local sign-in and credentials. If the model is unavailable or has no remaining credits, run `deveco models` and set `DEVECO_CONFIG_CONTENT` to a JSON object with a working model in the host's MCP server environment; an explicit value replaces the default model configuration. Do not copy credentials into the prompt or config.
- The default permission setting rejects ACP permission requests, but it is not a filesystem sandbox: DevEco's local rules may pre-authorize reads, edits, or commands without asking the parent. Run tasks only in workspaces where the subagent may safely act.
- Do not promise a read-only operation unless the prompt and workspace constraints make that credible; DevEco may still be able to modify files or run tools allowed by its own configuration.
