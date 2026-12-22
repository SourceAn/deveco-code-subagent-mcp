import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'

import { apply } from '@deepseek-ai/dsh-subagent-acp'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const SERVER_NAME = 'deveco-code-subagent-mcp'
const SERVER_VERSION = '0.2.1'
const DEFAULT_DEVECO = path.join(os.homedir(), '.npm-global', 'bin', 'deveco')
const DEFAULT_MODEL_CONFIG = '{"model":"opencode-go/deepseek-v4.1-flash"}'
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i

function parseJsonArrayEnv(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(`${name} must be a JSON array of strings`)
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${name} must be a JSON array of strings`)
  }
  return value
}

function resolvePermission() {
  const value = process.env.SUBAGENT_DEVECO_PERMISSION || 'reject'
  if (value !== 'reject' && value !== 'allow') {
    throw new Error('SUBAGENT_DEVECO_PERMISSION must be "reject" or "allow"')
  }
  return value
}

function childPath(command) {
  const preferred = [
    process.execPath ? path.dirname(process.execPath) : '',
    '/opt/homebrew/bin',
    path.dirname(command),
    '/usr/local/bin',
    '/opt/local/bin',
    '/usr/bin',
    '/bin',
  ]
  const existing = (process.env.PATH || '').split(path.delimiter)
  const seen = new Set()
  return [...preferred, ...existing]
    .filter(Boolean)
    .filter((entry) => {
      if (seen.has(entry)) return false
      seen.add(entry)
      return true
    })
    .join(path.delimiter)
}

function scrubbedParentEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_PATTERN.test(key) || key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

function spawnHandle(spec) {
  if (!Array.isArray(spec.argv) || spec.argv.length === 0) {
    throw new Error('invalid subprocess argv')
  }
  const [command, ...args] = spec.argv
  const stdinMode = spec.stdio.stdin === 'pipe' ? 'pipe' : 'ignore'
  const stdoutMode = spec.stdio.stdout === 'pipe' ? 'pipe' : 'inherit'
  const stderrMode = spec.stdio.stderr === 'pipe' ? 'pipe' : 'inherit'
  const env = { ...scrubbedParentEnv(), ...(spec.env || {}) }
  const child = spawn(command, args, {
    cwd: spec.cwd,
    env,
    stdio: [stdinMode, stdoutMode, stderrMode],
    detached: process.platform !== 'win32',
  })

  let exited = false
  let terminating = false
  let killTimer

  const killManagedGroup = (signal) => {
    if (child.pid === undefined) return
    try {
      if (process.platform === 'win32') child.kill(signal)
      else process.kill(-child.pid, signal)
    } catch {
      // The process or its managed group may already be gone.
    }
  }

  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (exitCode, signal) => {
      exited = true
      if (killTimer !== undefined) clearTimeout(killTimer)
      resolve({ exitCode, signal })
    })
  })
  done.catch(() => {})

  function terminate() {
    if (exited || terminating) return
    terminating = true
    killManagedGroup('SIGTERM')
    killTimer = setTimeout(() => {
      if (!exited) killManagedGroup('SIGKILL')
    }, Math.max(1, Math.ceil(spec.graceMs || 3000)))
    killTimer.unref?.()
  }

  function waitForExit(signal) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = () => finish(false)
      if (exited) return finish(true)
      if (signal?.aborted) return finish(false)
      signal?.addEventListener('abort', onAbort, { once: true })
      done.then(
        () => finish(true),
        () => finish(true),
      )
    })
  }

  return {
    stdin: child.stdin ?? undefined,
    stdout: child.stdout ?? undefined,
    stderr: child.stderr ?? undefined,
    control: undefined,
    collected: {},
    done,
    terminate,
    waitForExit,
  }
}

function createProvider() {
  const command = process.env.SUBAGENT_DEVECO_COMMAND || DEFAULT_DEVECO
  const args = parseJsonArrayEnv('SUBAGENT_DEVECO_ARGS_JSON', ['acp'])
  const permission = resolvePermission()
  const modelConfig = process.env.DEVECO_CONFIG_CONTENT || DEFAULT_MODEL_CONFIG

  const config = {
    providerName: 'deveco',
    command,
    args,
    permission,
    env: {
      PATH: childPath(command),
      DEVECO_CONFIG_CONTENT: modelConfig,
    },
    disposeEofGraceMs: 6000,
    disposeGraceMs: 3000,
  }

  let provider
  const ctx = {
    logger: {
      warn: (...parts) => process.stderr.write(`[${SERVER_NAME}] ${format(...parts)}\n`),
    },
    subagents: {
      registerProvider(value) {
        provider = value
      },
    },
    subprocess: {
      spawn: spawnHandle,
    },
  }

  apply(ctx, config)
  if (!provider) throw new Error('ACP provider did not register')
  return provider
}

function conciseMessage(error) {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/\s+/g, ' ').trim().slice(0, 2000) || 'unknown error'
}

class WorkspaceError extends Error {}

async function validateDirectory(candidate, label = 'cwd') {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new WorkspaceError(`${label} must be a non-empty absolute directory path`)
  }
  if (!path.isAbsolute(candidate)) {
    throw new WorkspaceError(`${label} must be an absolute directory path`)
  }
  let canonical
  try {
    canonical = await fs.realpath(candidate)
  } catch {
    throw new WorkspaceError(`${label} does not exist or cannot be accessed: ${candidate}`)
  }
  let info
  try {
    info = await fs.stat(canonical)
  } catch {
    throw new WorkspaceError(`${label} cannot be accessed: ${candidate}`)
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError(`${label} is not a directory: ${candidate}`)
  }
  return canonical
}

async function rootsDirectory(mcpServer, signal) {
  const capabilities = mcpServer.server.getClientCapabilities()
  if (!capabilities?.roots) return undefined

  let response
  try {
    response = await mcpServer.server.listRoots({}, { signal })
  } catch {
    return undefined
  }
  const directories = []
  for (const root of response.roots || []) {
    if (!root || typeof root.uri !== 'string' || !root.uri.startsWith('file:')) continue
    try {
      const directory = await validateDirectory(fileURLToPath(root.uri), 'MCP root')
      if (!directories.includes(directory)) directories.push(directory)
    } catch {
      // Ignore unusable root entries and fall back to the remaining roots/process cwd.
    }
  }
  if (directories.length > 1) {
    throw new WorkspaceError('multiple MCP roots are available; pass the absolute workspace path in cwd')
  }
  return directories[0]
}

async function resolveWorkspace(args, mcpServer, signal) {
  if (args.cwd !== undefined) return validateDirectory(args.cwd)
  const fromRoots = await rootsDirectory(mcpServer, signal)
  if (fromRoots !== undefined) return fromRoots
  return validateDirectory(process.cwd(), 'process cwd')
}

function errorResult(text) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
  }
}

function outputText(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

async function runOneShot(provider, args, cwd, signal) {
  let run
  try {
    run = await provider.start({
      prompt: [{ type: 'text', text: args.prompt }],
      cwd,
      signal,
    })
  } catch (error) {
    if (signal.aborted) return errorResult('DevEco subagent was cancelled before it started.')
    return errorResult(`DevEco subagent could not start: ${conciseMessage(error)}`)
  }

  let result
  let resultError
  try {
    result = await run.result
  } catch (error) {
    resultError = error
  }

  let disposeError
  try {
    await run.dispose()
  } catch (error) {
    disposeError = error
  }

  if (resultError || disposeError) {
    const failures = [resultError, disposeError].filter(Boolean).map(conciseMessage)
    return errorResult(`DevEco subagent failed: ${[...new Set(failures)].join('; ')}`)
  }
  if (signal.aborted || result.stopReason === 'aborted') {
    return errorResult('DevEco subagent was cancelled.')
  }
  if (result.stopReason !== 'completed') {
    const diagnostic = result.diagnostic ? ` Diagnostic: ${String(result.diagnostic).slice(0, 1000)}` : ''
    return errorResult(`DevEco subagent did not complete (stop reason: ${result.stopReason}).${diagnostic}`)
  }

  const text = outputText(result.output)
  if (text.trim() === '') {
    return errorResult(
      'DevEco completed without returning assistant text. Check DevEco Code sign-in, model availability, and network access.',
    )
  }
  return {
    content: [{ type: 'text', text }],
  }
}

async function main() {
  const provider = createProvider()
  const mcpServer = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })
  const shutdownController = new AbortController()
  const activeTasks = new Set()
  let shuttingDown = false

  mcpServer.registerTool(
    'subagent_deveco',
    {
      title: 'Run a one-shot DevEco Code subagent task',
      description:
        'Delegate one self-contained task to a fresh local DevEco Code ACP process. Pass an absolute cwd for the target workspace whenever possible. Returns only the subagent final assistant text; file changes persist.',
      inputSchema: {
        prompt: z.string().min(1).describe('Complete, self-contained task for DevEco Code.'),
        cwd: z
          .string()
          .optional()
          .describe(
            'Absolute target workspace directory. If omitted, the server uses a single MCP filesystem root or its own working directory.',
          ),
        name: z.string().optional().describe('Short caller-side label; not sent to DevEco.'),
        description: z.string().optional().describe('Brief caller-side note; not sent to DevEco.'),
      },
    },
    async (args, extra) => {
      if (shuttingDown) return errorResult('DevEco subagent server is shutting down.')
      const task = (async () => {
        const signal = AbortSignal.any([extra.signal, shutdownController.signal])
        if (signal.aborted) return errorResult('DevEco subagent was cancelled before it started.')

        let cwd
        try {
          cwd = await resolveWorkspace(args, mcpServer, signal)
        } catch (error) {
          return errorResult(conciseMessage(error))
        }
        if (signal.aborted) return errorResult('DevEco subagent was cancelled before it started.')
        return runOneShot(provider, args, cwd, signal)
      })()

      activeTasks.add(task)
      try {
        return await task
      } finally {
        activeTasks.delete(task)
      }
    },
  )

  const transport = new StdioServerTransport()
  await mcpServer.connect(transport)

  const beginShutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    shutdownController.abort()
    void Promise.allSettled([...activeTasks])
      .then(() => mcpServer.close())
      .catch(() => {})
      .finally(() => process.exit(0))
  }

  process.stdin.once('end', beginShutdown)
  process.once('SIGTERM', beginShutdown)
  process.once('SIGINT', beginShutdown)
}

main().catch((error) => {
  process.stderr.write(`[${SERVER_NAME}] fatal: ${conciseMessage(error)}\n`)
  process.exit(1)
})
