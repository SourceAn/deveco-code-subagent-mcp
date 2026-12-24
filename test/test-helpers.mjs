import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

export const root = fileURLToPath(new URL('..', import.meta.url))
export const serverEntry = path.join(root, 'dist', 'server.mjs')
export const wrapperEntry = path.join(root, 'bin', 'deveco-mcp')
export const fakeAcpServer = path.join(root, 'test', 'fake-acp-server.mjs')
export const SERVER_VERSION = '0.3.1'

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

export async function waitFor(predicate, timeoutMs = 5_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

export function textOf(result) {
  return (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

export async function readPid(file, timeoutMs = 3_000) {
  await waitFor(async () => {
    try {
      return (await fs.readFile(file, 'utf8')).trim() !== ''
    } catch {
      return false
    }
  }, timeoutMs)
  return Number((await fs.readFile(file, 'utf8')).trim())
}

export async function harness({
  cwd,
  roots,
  env = {},
  capabilities,
  entryPoint = serverEntry,
  command = process.execPath,
  args = [entryPoint],
} = {}) {
  const mergedEnv = {
    ...getDefaultEnvironment(),
    SUBAGENT_DEVECO_COMMAND: process.execPath,
    SUBAGENT_DEVECO_ARGS_JSON: JSON.stringify([fakeAcpServer]),
    OPENAI_API_KEY: 'MUST-NOT-LEAK',
    ANTHROPIC_API_KEY: 'MUST-NOT-LEAK-EITHER',
    MY_PASSWORD: 'MUST-NOT-LEAK-PASSWORD',
    DSH_PRIVATE_VALUE: 'MUST-NOT-LEAK-DSH',
    CODEX_INTERNAL_TOKEN: 'MUST-NOT-LEAK-CODEX',
    CLAUDE_CONFIG_DIR: '/private/claude-config',
    SUBAGENT_INTERNAL_VALUE: 'MUST-NOT-LEAK-SUBAGENT',
    FAKE_SAFE_VALUE: 'safe-value-visible',
    ...env,
  }
  for (const [key, value] of Object.entries(mergedEnv)) {
    if (value === undefined) delete mergedEnv[key]
  }

  const transport = new StdioClientTransport({
    command,
    args,
    cwd,
    env: mergedEnv,
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString()
  })

  const client = new Client(
    { name: 'deveco-code-subagent-mcp-test', version: SERVER_VERSION },
    { capabilities: capabilities ?? {} },
  )
  if (roots) {
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: roots.map((directory) => ({
        uri: pathToFileURL(directory).href,
        name: path.basename(directory),
      })),
    }))
  }

  await client.connect(transport)
  const serverPid = transport.pid

  return {
    client,
    pid: serverPid,
    get stderr() {
      return stderr
    },
    async close() {
      await client.close().catch(() => {})
      if (serverPid) {
        await waitFor(() => !isAlive(serverPid), 7_000)
        assert.equal(isAlive(serverPid), false, `MCP server process ${serverPid} is still alive`)
      }
    },
  }
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 2_000_000,
    timeout: 30_000,
    ...options,
  })
}

export async function makeSandbox(label = 'deveco-mcp-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), label))
}

export async function copyInstalledPackage(destination, { wrapper = false } = {}) {
  await fs.mkdir(path.join(destination, 'bin'), { recursive: true })
  await fs.mkdir(path.join(destination, 'dist'), { recursive: true })
  await fs.copyFile(serverEntry, path.join(destination, 'dist', 'server.mjs'))
  await fs.chmod(path.join(destination, 'dist', 'server.mjs'), 0o755)
  await fs.copyFile(path.join(root, 'plugin.json'), path.join(destination, 'plugin.json'))
  await fs.copyFile(path.join(root, 'mcp.json'), path.join(destination, 'mcp.json'))
  if (wrapper) {
    const target = path.join(destination, 'bin', 'deveco-mcp')
    await fs.copyFile(wrapperEntry, target)
    await fs.chmod(target, 0o755)
  }
  return destination
}
