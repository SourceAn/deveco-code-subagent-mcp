import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'

import { apply } from '@deepseek-ai/dsh-subagent-acp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const SERVER_NAME = 'deveco'
const SERVER_VERSION = '0.3.1'
const DEFAULT_MODEL = 'opencode-go/deepseek-v4.1-flash'
const DEFAULT_MODEL_CONFIG = JSON.stringify({ model: DEFAULT_MODEL })
const MIN_NODE_MAJOR = 22
const MAX_TIMER_MS = 2_147_483_647
const MAX_CONCURRENCY = 1_000
const MAX_STDERR_MEMORY = 8_192
const MAX_STDERR_LOG_BYTES = 65_536
const DOCTOR_CHECK_TIMEOUT_MS = 12_000

const DEFAULTS = Object.freeze({
  startupTimeoutMs: 30_000,
  taskTimeoutMs: 600_000,
  maxConcurrency: 3,
  maxOutputBytes: 1_048_576,
})

const SENSITIVE_ENV_PATTERN =
  /KEY|PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|CREDENTIAL|AUTH|COOKIE|PRIVATE/i
const INTERNAL_ENV_PATTERN = /^(?:DSH_|CODEX_|CLAUDE_|OPENCODE_|SUBAGENT_)/i
const SENSITIVE_EXACT_ENV = new Set([
  'SSH_AUTH_SOCK',
  'GPG_AGENT_INFO',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'KUBECONFIG',
  'DOCKER_CONFIG',
])

class ConfigError extends Error {}
class WorkspaceError extends Error {}
class DiscoveryError extends Error {}

function logLine(message, secrets) {
  const safe = redactText(stripTerminalControls(String(message)), secrets)
    .replace(/\s+/g, ' ')
    .trim()
  if (safe) process.stderr.write(`[${SERVER_NAME}] ${safe.slice(0, 2_000)}\n`)
}

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2))
  }
  return value
}

function displayPath(value) {
  const home = os.homedir()
  if (!home) return value
  if (value === home) return '~'
  if (value.startsWith(`${home}${path.sep}`)) return `~${path.sep}${value.slice(home.length + 1)}`
  return value
}

function parsePositiveIntEnv(name, fallback, max = MAX_TIMER_MS) {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  if (!/^\d+$/.test(raw.trim())) {
    throw new ConfigError(`${name} must be a positive integer`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`${name} must be an integer between 1 and ${max}`)
  }
  return value
}

function parseJsonArrayEnv(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ConfigError(`${name} must be a JSON array of strings`)
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || item.includes('\u0000'))
  ) {
    throw new ConfigError(`${name} must be a JSON array of strings`)
  }
  return value
}

function parseModelConfig() {
  const raw = process.env.DEVECO_CONFIG_CONTENT
  if (raw === undefined || raw.trim() === '') return DEFAULT_MODEL_CONFIG
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ConfigError('DEVECO_CONFIG_CONTENT must be a JSON object')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError('DEVECO_CONFIG_CONTENT must be a JSON object')
  }
  return raw
}

function resolvePermission() {
  const value = process.env.SUBAGENT_DEVECO_PERMISSION || 'reject'
  if (value !== 'reject' && value !== 'allow') {
    throw new ConfigError('SUBAGENT_DEVECO_PERMISSION must be "reject" or "allow"')
  }
  return value
}

function loadConfig() {
  const allowedRoots = parseJsonArrayEnv('SUBAGENT_DEVECO_ALLOWED_ROOTS', []).map((entry) => {
    const expanded = expandHome(entry.trim())
    if (expanded === '' || !path.isAbsolute(expanded)) {
      throw new ConfigError('SUBAGENT_DEVECO_ALLOWED_ROOTS must contain absolute directory paths')
    }
    return path.normalize(expanded)
  })

  return {
    args: parseJsonArrayEnv('SUBAGENT_DEVECO_ARGS_JSON', ['acp']),
    permission: resolvePermission(),
    modelConfig: parseModelConfig(),
    startupTimeoutMs: parsePositiveIntEnv('SUBAGENT_DEVECO_STARTUP_TIMEOUT_MS', DEFAULTS.startupTimeoutMs),
    taskTimeoutMs: parsePositiveIntEnv('SUBAGENT_DEVECO_TASK_TIMEOUT_MS', DEFAULTS.taskTimeoutMs),
    maxConcurrency: parsePositiveIntEnv(
      'SUBAGENT_DEVECO_MAX_CONCURRENCY',
      DEFAULTS.maxConcurrency,
      MAX_CONCURRENCY,
    ),
    maxOutputBytes: parsePositiveIntEnv(
      'SUBAGENT_DEVECO_MAX_OUTPUT_BYTES',
      DEFAULTS.maxOutputBytes,
      Number.MAX_SAFE_INTEGER,
    ),
    allowedRoots,
  }
}

async function validateConfiguredRoots(allowedRoots) {
  const resolved = []
  for (const root of allowedRoots) {
    let canonical
    try {
      canonical = await fs.realpath(root)
    } catch {
      throw new ConfigError(`SUBAGENT_DEVECO_ALLOWED_ROOTS entry does not exist or cannot be accessed: ${displayPath(root)}`)
    }
    let info
    try {
      info = await fs.stat(canonical)
      await fs.access(canonical, fsConstants.R_OK | fsConstants.X_OK)
    } catch {
      throw new ConfigError(`SUBAGENT_DEVECO_ALLOWED_ROOTS entry is not an accessible directory: ${displayPath(root)}`)
    }
    if (!info.isDirectory()) {
      throw new ConfigError(`SUBAGENT_DEVECO_ALLOWED_ROOTS entry is not a directory: ${displayPath(root)}`)
    }
    if (!resolved.includes(canonical)) resolved.push(canonical)
  }
  return resolved
}

function assertNodeVersion() {
  const major = Number(process.versions.node.split('.')[0])
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new ConfigError(
      `Node.js ${MIN_NODE_MAJOR} or newer is required; current version is ${process.versions.node}`,
    )
  }
}

function collectSecretValues(env) {
  const values = new Set()
  const add = (candidate) => {
    if (typeof candidate === 'string' && candidate.length >= 4) values.add(candidate)
  }
  const collectJson = (value) => {
    if (typeof value === 'string') {
      add(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collectJson(item)
      return
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) collectJson(item)
    }
  }

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (
      SENSITIVE_ENV_PATTERN.test(key) ||
      SENSITIVE_EXACT_ENV.has(key) ||
      INTERNAL_ENV_PATTERN.test(key)
    ) {
      add(value)
    }
    if (key === 'DEVECO_CONFIG_CONTENT') {
      try {
        collectJson(JSON.parse(value))
      } catch {
        add(value)
      }
    }
  }
  return [...values].sort((left, right) => right.length - left.length)
}

function stripTerminalControls(text) {
  return String(text)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
}

function redactText(text, secrets = []) {
  let safe = stripTerminalControls(text)
  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join('[REDACTED]')
  }
  safe = safe
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie|credential)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[REDACTED]@')
  return safe
}

function conciseMessage(error, secrets) {
  const raw = error instanceof Error ? error.message : String(error)
  return redactText(raw, secrets).replace(/\s+/g, ' ').trim().slice(0, 2_000) || 'unknown error'
}

function scrubbedParentEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (
      SENSITIVE_ENV_PATTERN.test(key) ||
      SENSITIVE_EXACT_ENV.has(key) ||
      INTERNAL_ENV_PATTERN.test(key)
    ) {
      continue
    }
    env[key] = value
  }
  return env
}

function environmentPath() {
  if (typeof process.env.PATH === 'string') return process.env.PATH
  if (typeof process.env.Path === 'string') return process.env.Path
  return ''
}

function pathEntries(raw = environmentPath()) {
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

function commandNames(name) {
  if (process.platform !== 'win32') return [name]
  const extensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
  return [name, ...extensions.map((extension) => `${name}${extension.toLowerCase()}`)]
}

async function isExecutable(candidate) {
  try {
    const info = await fs.stat(candidate)
    if (!info.isFile()) return false
    await fs.access(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

async function findOnPath(name, directories = pathEntries()) {
  for (const directory of directories) {
    for (const fileName of commandNames(name)) {
      const candidate = path.resolve(directory, fileName)
      if (await isExecutable(candidate)) return candidate
    }
  }
  return undefined
}

async function resolveExplicitCommand(raw, label) {
  const expanded = expandHome(raw.trim())
  const hasSeparator = expanded.includes('/') || expanded.includes('\\')
  const candidate = hasSeparator ? path.resolve(expanded) : await findOnPath(expanded)
  if (!candidate || !(await isExecutable(candidate))) {
    throw new DiscoveryError(`${label} was not found or is not executable`)
  }
  return candidate
}

function childPath(command, extraDirectories = []) {
  const preferred = [
    process.execPath ? path.dirname(process.execPath) : '',
    command ? path.dirname(command) : '',
    ...extraDirectories,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/opt/local/bin',
    '/usr/bin',
    '/bin',
  ]
  const seen = new Set()
  return [...preferred, ...pathEntries()]
    .filter(Boolean)
    .filter((entry) => {
      if (seen.has(entry)) return false
      seen.add(entry)
      return true
    })
    .join(path.delimiter)
}

async function readNpmrcPrefixes() {
  const files = new Set([
    process.env.NPM_CONFIG_USERCONFIG,
    path.join(os.homedir(), '.npmrc'),
  ])
  if (process.platform === 'win32' && process.env.USERPROFILE) {
    files.add(path.join(process.env.USERPROFILE, '.npmrc'))
  }
  const prefixes = []
  for (const file of files) {
    if (!file) continue
    let text
    try {
      text = await fs.readFile(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*prefix\s*=\s*(.+?)\s*$/i)
      if (!match) continue
      const expanded = expandHome(
        match[1]
          .replace(/^["']|["']$/g, '')
          .replace(/\$\{HOME\}/g, os.homedir())
          .replace(/\$HOME\b/g, os.homedir()),
      )
      if (path.isAbsolute(expanded)) prefixes.push(path.normalize(expanded))
    }
  }
  return prefixes
}

function killProcessGroup(child, signal) {
  if (!child.pid) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch {
    // The process or its managed group may already be gone.
  }
}

function captureCommand(
  command,
  args,
  {
    timeoutMs = 10_000,
    maxBytes = 65_536,
    env = scrubbedParentEnv(),
    cwd = process.cwd(),
  } = {},
) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killTimer
    const append = (current, chunk) => {
      if (Buffer.byteLength(current, 'utf8') >= maxBytes) return current
      return `${current}${chunk.toString('utf8')}`.slice(0, maxBytes)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killProcessGroup(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        killProcessGroup(child, 'SIGKILL')
      }, 1_000)
      killTimer.unref?.()
    }, timeoutMs)

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve(result)
    }

    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    child.once('error', (error) => {
      finish({ code: null, signal: null, stdout, stderr, timedOut, error })
    })
    child.once('close', (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut })
    })
  })
}

async function npmGlobalPrefix() {
  const npmDirectories = [
    process.execPath ? path.dirname(process.execPath) : '',
    ...pathEntries(),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ].filter(Boolean)
  const npm = await findOnPath('npm', npmDirectories)
  if (!npm) return undefined
  const result = await captureCommand(npm, ['prefix', '-g'], {
    timeoutMs: 3_000,
    maxBytes: 4_096,
  })
  if (result.code !== 0 || result.timedOut) return undefined
  const prefix = result.stdout.trim().split(/\r?\n/).at(-1)
  return prefix && path.isAbsolute(prefix) ? path.normalize(prefix) : undefined
}

async function sortedNodeVersionDirectories(base, ...segments) {
  let entries
  try {
    entries = await fs.readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
    .map((name) => path.join(base, name, ...segments))
}

async function discoverDevEco() {
  const explicit = process.env.SUBAGENT_DEVECO_COMMAND
  if (explicit !== undefined && explicit.trim() !== '') {
    const command = await resolveExplicitCommand(explicit, 'DevEco Code executable')
    let realPath = command
    try {
      realPath = await fs.realpath(command)
    } catch {
      // Executable access was already verified.
    }
    return { command, realPath, source: 'SUBAGENT_DEVECO_COMMAND' }
  }

  const candidates = new Map()
  const add = (candidate, source) => {
    if (!candidate || !path.isAbsolute(candidate)) return
    const normalized = path.resolve(candidate)
    if (!candidates.has(normalized)) candidates.set(normalized, source)
  }
  const addBin = (directory, source) => {
    if (!directory) return
    for (const fileName of commandNames('deveco')) {
      add(path.join(directory, fileName), source)
    }
  }

  for (const directory of pathEntries()) addBin(directory, 'PATH')

  const home = os.homedir()
  const prefixDirectories = [
    process.env.NPM_CONFIG_PREFIX,
    process.env.npm_config_prefix,
    process.env.PNPM_HOME,
    process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, 'bin') : '',
    process.env.NVM_BIN,
    process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, 'bin') : '',
    process.execPath ? path.dirname(process.execPath) : '',
  ].filter(Boolean)
  for (const directory of prefixDirectories) addBin(directory, 'environment')

  for (const prefix of [...(await readNpmrcPrefixes()), await npmGlobalPrefix()].filter(Boolean)) {
    addBin(process.platform === 'win32' ? prefix : path.join(prefix, 'bin'), 'npm global')
  }

  if (home) {
    for (const suffix of [
      '.npm-global/bin',
      '.npm-packages/bin',
      '.local/bin',
      '.local/share/npm/bin',
      'Library/pnpm',
      '.local/share/pnpm',
      '.pnpm-global/bin',
      '.volta/bin',
      '.bun/bin',
      '.deveco/bin',
      '.local/share/deveco/bin',
      '.config/deveco/bin',
      '.nvm/current/bin',
      '.local/share/fnm/aliases/default/bin',
      '.fnm/aliases/default/bin',
      '.asdf/shims',
      '.local/share/mise/shims',
      '.nodenv/shims',
      'Applications/DevecoCode.app/Contents/Resources/deveco/bin',
      'Applications/DevecoCode.app/Contents/Resources/bin',
      'Applications/DevecoCode.app/Contents/MacOS',
      'Applications/DevEco Code.app/Contents/Resources/deveco/bin',
      'Applications/DevEco Code.app/Contents/Resources/bin',
      'Applications/DevEco Code.app/Contents/MacOS',
    ]) {
      addBin(path.join(home, suffix), 'user installation')
    }
    for (const directory of await sortedNodeVersionDirectories(
      path.join(home, '.nvm', 'versions', 'node'),
      'bin',
    )) {
      addBin(directory, 'nvm')
    }
    for (const directory of await sortedNodeVersionDirectories(
      path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'),
      'installation',
      'bin',
    )) {
      addBin(directory, 'fnm')
    }
    for (const directory of await sortedNodeVersionDirectories(
      path.join(home, '.local', 'share', 'fnm', 'node-versions'),
      'installation',
      'bin',
    )) {
      addBin(directory, 'fnm')
    }
  }

  for (const directory of [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/opt/local/bin',
    '/Applications/DevecoCode.app/Contents/Resources/deveco/bin',
    '/Applications/DevecoCode.app/Contents/Resources/bin',
    '/Applications/DevecoCode.app/Contents/MacOS',
    '/Applications/DevEco Code.app/Contents/Resources/deveco/bin',
    '/Applications/DevEco Code.app/Contents/Resources/bin',
    '/Applications/DevEco Code.app/Contents/MacOS',
    '/usr/bin',
    '/bin',
  ]) {
    addBin(directory, 'system installation')
  }

  for (const [candidate, source] of candidates) {
    if (!(await isExecutable(candidate))) continue
    let realPath = candidate
    try {
      realPath = await fs.realpath(candidate)
    } catch {
      // Executable access was already verified.
    }
    return { command: candidate, realPath, source }
  }

  throw new DiscoveryError(
    'DevEco Code executable was not found. Install DevEco Code, add deveco to PATH, or set SUBAGENT_DEVECO_COMMAND.',
  )
}

let cachedDevEco

async function discoverDevEcoCached() {
  if (!cachedDevEco) cachedDevEco = await discoverDevEco()
  return cachedDevEco
}

function createTelemetry() {
  let tail = ''
  return {
    record(text) {
      tail = `${tail}${text}`.slice(-MAX_STDERR_MEMORY)
    },
    get tail() {
      return tail
    },
  }
}

function pipeRedactedStderr(stream, telemetry, secrets) {
  if (!stream) return
  let pending = ''
  let loggedBytes = 0

  const emit = (text) => {
    const safe = redactText(text, secrets)
    if (!safe.trim()) return
    telemetry.record(safe)
    if (loggedBytes >= MAX_STDERR_LOG_BYTES) return
    const remaining = MAX_STDERR_LOG_BYTES - loggedBytes
    const printable = safe.slice(0, remaining)
    process.stderr.write(`[${SERVER_NAME}:child] ${printable.trimEnd()}\n`)
    loggedBytes += Buffer.byteLength(printable, 'utf8')
  }

  const consume = (final) => {
    let newline
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      emit(line)
    }
    if (pending.length > MAX_STDERR_MEMORY) {
      emit(pending.slice(0, 4_096))
      pending = pending.slice(4_096)
    }
    if (final && pending) {
      emit(pending)
      pending = ''
    }
  }

  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    pending += chunk
    consume(false)
  })
  stream.on('end', () => consume(true))
  stream.on('error', () => {})
}

const managedHandles = new Set()

function terminateAllManagedProcesses() {
  for (const handle of managedHandles) {
    try {
      handle.terminate()
    } catch {
      // Best-effort shutdown fallback.
    }
  }
}

function spawnHandleFactory(secrets, telemetry) {
  return function spawnHandle(spec) {
    if (!Array.isArray(spec.argv) || spec.argv.length === 0) {
      throw new Error('invalid subprocess argv')
    }
    const [command, ...args] = spec.argv
    const stdinMode = spec.stdio.stdin === 'pipe' ? 'pipe' : 'ignore'
    const stdoutMode = spec.stdio.stdout === 'pipe' ? 'pipe' : 'inherit'
    const env = { ...scrubbedParentEnv(), ...(spec.env || {}) }
    let child
    try {
      child = spawn(command, args, {
        cwd: spec.cwd,
        env,
        stdio: [stdinMode, stdoutMode, 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      telemetry.record(`spawn failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }

    let finished = false
    let terminating = false
    let leaderClosed = false
    let killTimer
    let hardStopTimer
    let pollTimer
    let closeOutcome = { exitCode: null, signal: null }
    let resolveDone
    let rejectDone

    const done = new Promise((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })
    done.catch(() => {})

    const groupAlive = () => {
      if (!child.pid || process.platform === 'win32') return false
      try {
        process.kill(-child.pid, 0)
        return true
      } catch (error) {
        return error?.code === 'EPERM'
      }
    }

    const clearTimers = () => {
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (hardStopTimer !== undefined) clearTimeout(hardStopTimer)
      if (pollTimer !== undefined) clearInterval(pollTimer)
      killTimer = undefined
      hardStopTimer = undefined
      pollTimer = undefined
    }

    const settle = (outcome = closeOutcome) => {
      if (finished) return
      finished = true
      clearTimers()
      managedHandles.delete(handle)
      resolveDone(outcome)
    }

    const fail = (error) => {
      if (finished) return
      finished = true
      clearTimers()
      managedHandles.delete(handle)
      rejectDone(error)
    }

    let beginTermination
    const checkGroup = () => {
      if (finished || leaderClosed === false) return
      if (process.platform === 'win32' || !groupAlive()) {
        settle()
        return
      }
      beginTermination()
    }

    beginTermination = () => {
      if (finished || terminating) return
      terminating = true
      killProcessGroup(child, 'SIGTERM')
      const grace = Math.max(1, Math.ceil(spec.graceMs || 3_000))
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (!finished) killProcessGroup(child, 'SIGKILL')
      }, grace)
      killTimer.unref?.()

      hardStopTimer = setTimeout(() => {
        if (finished) return
        if (
          !leaderClosed ||
          (process.platform !== 'win32' && groupAlive())
        ) {
          const error = new Error('DevEco process group did not exit after SIGKILL')
          telemetry.record(error.message)
          fail(error)
        }
      }, grace + 5_000)
      hardStopTimer.unref?.()

      if (process.platform !== 'win32' && pollTimer === undefined) {
        pollTimer = setInterval(checkGroup, 25)
        pollTimer.unref?.()
      }
    }

    const terminate = () => {
      if (finished) return
      if (!child.pid) return
      beginTermination()
    }

    const waitForExit = (signal) =>
      new Promise((resolve) => {
        let settled = false
        const finish = (value) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        }
        const onAbort = () => finish(false)
        if (finished) return finish(true)
        if (signal?.aborted) return finish(false)
        signal?.addEventListener('abort', onAbort, { once: true })
        done.then(
          () => finish(true),
          () => finish(true),
        )
      })

    const handle = {
      stdin: child.stdin ?? undefined,
      stdout: child.stdout ?? undefined,
      stderr: child.stderr ?? undefined,
      control: undefined,
      collected: {},
      done,
      terminate,
      waitForExit,
    }
    managedHandles.add(handle)

    pipeRedactedStderr(child.stderr, telemetry, secrets)

    child.once('error', (error) => {
      if (finished) return
      if (child.pid !== undefined) return
      fail(error)
    })
    child.once('exit', () => {
      if (finished) return
      if (process.platform !== 'win32' && groupAlive()) beginTermination()
    })
    child.once('close', (exitCode, signal) => {
      leaderClosed = true
      closeOutcome = { exitCode, signal }
      if (process.platform !== 'win32' && groupAlive()) {
        beginTermination()
        return
      }
      settle(closeOutcome)
    })

    return handle
  }
}

function createProvider(config, discovered, secrets, telemetry) {
  let provider
  const childEnv = {
    PATH: childPath(discovered.command),
  }
  if (config.modelConfig !== undefined) {
    childEnv.DEVECO_CONFIG_CONTENT = config.modelConfig
  }

  const ctx = {
    logger: {
      warn: (...parts) => logLine(format(...parts), secrets),
    },
    subagents: {
      registerProvider(value) {
        provider = value
      },
    },
    subprocess: {
      spawn: spawnHandleFactory(secrets, telemetry),
    },
  }

  apply(ctx, {
    providerName: 'deveco',
    command: discovered.command,
    args: config.args,
    permission: config.permission,
    env: childEnv,
    disposeEofGraceMs: 6_000,
    disposeGraceMs: 3_000,
  })
  if (!provider) throw new Error('ACP provider did not register')
  return provider
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function validateDirectory(candidate, label, allowedRoots) {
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
    throw new WorkspaceError(`${label} cannot be accessed as a directory: ${candidate}`)
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError(`${label} is not a directory: ${candidate}`)
  }
  try {
    await fs.access(canonical, fsConstants.R_OK | fsConstants.X_OK)
  } catch {
    throw new WorkspaceError(`${label} cannot be accessed as a directory: ${candidate}`)
  }
  if (allowedRoots.length > 0 && !allowedRoots.some((root) => isWithin(root, canonical))) {
    throw new WorkspaceError(`${label} is outside SUBAGENT_DEVECO_ALLOWED_ROOTS: ${candidate}`)
  }
  return canonical
}

async function rootsDirectory(mcpServer, signal, allowedRoots) {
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
      const directory = await validateDirectory(fileURLToPath(root.uri), 'MCP root', allowedRoots)
      if (!directories.includes(directory)) directories.push(directory)
    } catch {
      // Ignore unusable roots so the next root or process cwd can still be considered.
    }
  }
  if (directories.length > 1) {
    throw new WorkspaceError('multiple MCP roots are available; pass the absolute workspace path in cwd')
  }
  return directories[0]
}

async function resolveWorkspace(args, mcpServer, signal, allowedRoots) {
  if (args.cwd !== undefined) return validateDirectory(args.cwd, 'cwd', allowedRoots)
  const fromRoots = await rootsDirectory(mcpServer, signal, allowedRoots)
  if (fromRoots !== undefined) return fromRoots
  return validateDirectory(process.cwd(), 'process cwd', allowedRoots)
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

function progressReporter(extra) {
  const progressToken = extra._meta?.progressToken
  if (progressToken === undefined || typeof extra.sendNotification !== 'function') {
    return async () => {}
  }
  let progress = 0
  return async (message) => {
    progress += 1
    try {
      await extra.sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress,
          total: 4,
          message,
        },
      })
    } catch {
      // Progress is advisory and must never fail the task.
    }
  }
}

function classifyFailure(error, telemetry, secrets, startup) {
  const diagnostic = conciseMessage(error, secrets)
  const context = `${diagnostic}\n${telemetry.tail}`.toLowerCase()

  if (/enotfound|eai_again|econnrefused|econnreset|etimedout|fetch failed|socket hang up|network error/.test(context)) {
    return 'Network error while DevEco Code was running. Check network access or proxy settings, then retry.'
  }
  if (/\b401\b|unauthorized|not logged in|login required|sign in|sign-in|authentication required|invalid api key|no credentials/.test(context)) {
    return 'DevEco Code is not signed in or authentication failed. Sign in with DevEco Code locally, then retry.'
  }
  if (/unknown model|model[^\n]*(?:not found|unavailable|unsupported|does not exist)|no available model/.test(context)) {
    return `The configured DevEco model is unavailable. The plugin default is ${DEFAULT_MODEL}; run \`deveco models\` and update DEVECO_CONFIG_CONTENT with an available model.`
  }
  if (/eacces|eperm|permission denied|access denied/.test(context)) {
    return 'Permission was denied while starting or running DevEco Code. Check executable and workspace permissions, or adjust the ACP permission policy.'
  }
  if (/\benoent\b|executable.*not found|spawn .* enoent/.test(context)) {
    return 'DevEco Code could not be started. Check SUBAGENT_DEVECO_COMMAND or verify the DevEco Code installation.'
  }
  if (/stage:\s*(?:initialize|new-session)|acp.*(?:initializ|session)|initialize.*failed/.test(context)) {
    return `DevEco ACP initialization failed. Verify \`deveco acp --help\` works. Details: ${diagnostic}`
  }

  const prefix = startup ? 'DevEco ACP initialization failed' : 'DevEco subagent failed'
  return `${prefix}: ${diagnostic}`
}

function abortReasonResult(reason, config, secrets) {
  if (reason === 'startup-timeout') {
    return errorResult(
      `DevEco ACP startup timed out after ${config.startupTimeoutMs} ms. Check DevEco Code health and ACP support.`,
    )
  }
  if (reason === 'task-timeout') {
    return errorResult(
      `DevEco subagent task timed out after ${config.taskTimeoutMs} ms. Narrow the task or raise SUBAGENT_DEVECO_TASK_TIMEOUT_MS.`,
    )
  }
  if (reason === 'shutdown') {
    return errorResult('DevEco subagent was cancelled because the MCP client disconnected.')
  }
  return errorResult('DevEco subagent was cancelled.')
}

async function runOneShot({ args, cwd, config, secrets, signal, report }) {
  const telemetry = createTelemetry()
  const controller = new AbortController()
  let abortReason
  let startupTimer
  let taskTimer

  const abortRun = (reason) => {
    if (abortReason !== undefined) return
    abortReason = reason
    controller.abort(new Error(reason))
  }
  const onHostAbort = () => abortRun(signal.reason === 'shutdown' ? 'shutdown' : 'cancelled')
  if (signal.aborted) onHostAbort()
  else signal.addEventListener('abort', onHostAbort, { once: true })

  let run
  try {
    if (controller.signal.aborted) return abortReasonResult(abortReason, config, secrets)

    let discovered
    try {
      discovered = await discoverDevEcoCached()
    } catch (error) {
      return errorResult(conciseMessage(error, secrets))
    }
    if (controller.signal.aborted) return abortReasonResult(abortReason, config, secrets)

    await report('Starting DevEco Code ACP session')
    const provider = createProvider(config, discovered, secrets, telemetry)
    startupTimer = setTimeout(() => abortRun('startup-timeout'), config.startupTimeoutMs)

    try {
      run = await provider.start({
        prompt: [{ type: 'text', text: args.prompt }],
        cwd,
        signal: controller.signal,
      })
    } catch (error) {
      if (abortReason !== undefined) return abortReasonResult(abortReason, config, secrets)
      logLine(`ACP startup failed: ${conciseMessage(error, secrets)}`, secrets)
      return errorResult(classifyFailure(error, telemetry, secrets, true))
    } finally {
      clearTimeout(startupTimer)
    }

    if (abortReason !== undefined) {
      try {
        await run.dispose()
      } catch {
        // The abort result is authoritative.
      }
      return abortReasonResult(abortReason, config, secrets)
    }

    await report('DevEco Code session ready')
    taskTimer = setTimeout(() => abortRun('task-timeout'), config.taskTimeoutMs)

    let result
    let resultError
    try {
      result = await run.result
    } catch (error) {
      resultError = error
    } finally {
      clearTimeout(taskTimer)
    }

    let disposeError
    try {
      await run.dispose()
    } catch (error) {
      disposeError = error
    }

    if (abortReason !== undefined) {
      if (disposeError) logLine(`dispose after abort failed: ${conciseMessage(disposeError, secrets)}`, secrets)
      return abortReasonResult(abortReason, config, secrets)
    }

    if (resultError || disposeError) {
      const failure = resultError || disposeError
      logLine(`DevEco task failed: ${conciseMessage(failure, secrets)}`, secrets)
      return errorResult(classifyFailure(failure, telemetry, secrets, false))
    }
    if (result.stopReason === 'aborted' || result.stopReason === 'cancelled') {
      return errorResult('DevEco subagent was cancelled.')
    }
    if (result.stopReason !== 'completed') {
      if (result.stopReason === 'refusal') {
        return errorResult(
          'DevEco declined to complete the task. If this was caused by the ACP permission policy, use a workspace and task that does not require approval.',
        )
      }
      if (result.stopReason === 'max-tokens') {
        return errorResult(
          'DevEco stopped at the model output or token limit. Narrow the task or adjust the model configuration.',
        )
      }
      const diagnostic = result.diagnostic ? ` ${redactText(String(result.diagnostic), secrets)}` : ''
      return errorResult(
        `DevEco subagent did not complete (stop reason: ${result.stopReason}).${diagnostic}`.trim(),
      )
    }

    const text = outputText(result.output)
    if (text.trim() === '') {
      return errorResult(
        `DevEco completed without returning assistant text. The selected model (plugin default: ${DEFAULT_MODEL}) or its provider may have failed before producing output. Check DevEco Code sign-in, model availability, provider quota or billing, and network access; run \`deveco models\` and set DEVECO_CONFIG_CONTENT to a working model if needed.`,
      )
    }
    const outputBytes = Buffer.byteLength(text, 'utf8')
    if (outputBytes > config.maxOutputBytes) {
      return errorResult(
        `DevEco response exceeded the configured output limit of ${config.maxOutputBytes} bytes (${outputBytes} bytes received).`,
      )
    }

    await report('Completed')
    return {
      content: [{ type: 'text', text }],
    }
  } finally {
    clearTimeout(startupTimer)
    clearTimeout(taskTimer)
    signal.removeEventListener('abort', onHostAbort)
  }
}

function doctorEnvironment() {
  const env = { ...getDefaultEnvironment() }
  const forwarded = new Set([
    'DEVECO_CONFIG_CONTENT',
    'NPM_CONFIG_PREFIX',
    'NPM_CONFIG_USERCONFIG',
    'PNPM_HOME',
    'VOLTA_HOME',
    'NVM_BIN',
    'BUN_INSTALL',
    'XDG_CONFIG_HOME',
  ])
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (forwarded.has(key) || key.startsWith('SUBAGENT_')) env[key] = value
  }
  return env
}

async function checkMcpStartup(wrapper, secrets) {
  if (!(await isExecutable(wrapper))) {
    return { ok: false, detail: `wrapper is missing or not executable: ${displayPath(wrapper)}` }
  }
  const transport = new StdioClientTransport({
    command: wrapper,
    args: [],
    cwd: os.tmpdir(),
    env: doctorEnvironment(),
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-MAX_STDERR_MEMORY)
  })
  const client = new Client({ name: 'deveco-mcp-doctor', version: SERVER_VERSION }, { capabilities: {} })
  try {
    await client.connect(transport, { timeout: DOCTOR_CHECK_TIMEOUT_MS })
    const version = client.getServerVersion()
    const listed = await client.listTools(undefined, { timeout: DOCTOR_CHECK_TIMEOUT_MS })
    if (version?.name !== SERVER_NAME || version?.version !== SERVER_VERSION) {
      return { ok: false, detail: `unexpected server identity: ${JSON.stringify(version)}` }
    }
    if (listed.tools.length !== 1 || listed.tools[0]?.name !== 'subagent_deveco') {
      return { ok: false, detail: 'server did not expose exactly one subagent_deveco tool' }
    }
    return { ok: true, detail: 'initialize and tools/list passed' }
  } catch (error) {
    const detail = conciseMessage(error, secrets)
    const safeStderr = redactText(stderr, secrets).trim()
    return {
      ok: false,
      detail: safeStderr ? `${detail}; child stderr: ${safeStderr.slice(-500)}` : detail,
    }
  } finally {
    await client.close().catch(() => {})
  }
}

async function runDoctor() {
  const secrets = collectSecretValues(process.env)
  let failed = false
  const report = (ok, label, detail) => {
    if (!ok) failed = true
    process.stderr.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}: ${detail}\n`)
  }
  const warn = (label, detail) => {
    process.stderr.write(`[WARN] ${label}: ${detail}\n`)
  }

  const nodeMajor = Number(process.versions.node.split('.')[0])
  report(
    Number.isInteger(nodeMajor) && nodeMajor >= MIN_NODE_MAJOR,
    'Node.js',
    `v${process.versions.node} (${displayPath(process.execPath)}; required >=${MIN_NODE_MAJOR})`,
  )

  let config
  let allowedRoots = []
  try {
    config = loadConfig()
    allowedRoots = await validateConfiguredRoots(config.allowedRoots)
    report(
      true,
      'Configuration',
      `valid; permission=${config.permission}, concurrency=${config.maxConcurrency}, startup=${config.startupTimeoutMs}ms, task=${config.taskTimeoutMs}ms, output=${config.maxOutputBytes} bytes, allowedRoots=${allowedRoots.length === 0 ? 'unrestricted' : allowedRoots.length}`,
    )
  } catch (error) {
    report(false, 'Configuration', conciseMessage(error, secrets))
  }

  let discovered
  try {
    discovered = await discoverDevEco()
    report(true, 'DevEco Code', `${displayPath(discovered.command)} (${discovered.source})`)

    const versionResult = await captureCommand(discovered.command, ['--version'], {
      timeoutMs: DOCTOR_CHECK_TIMEOUT_MS,
      env: { ...scrubbedParentEnv(), PATH: childPath(discovered.command) },
    })
    const versionText = redactText(`${versionResult.stdout}\n${versionResult.stderr}`, secrets)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
    if (versionResult.code === 0 && !versionResult.timedOut && versionText) {
      report(true, 'DevEco version', versionText.slice(0, 200))
    } else {
      report(false, 'DevEco version', '`deveco --version` failed or timed out')
    }

    const acpResult = await captureCommand(discovered.command, ['acp', '--help'], {
      timeoutMs: DOCTOR_CHECK_TIMEOUT_MS,
      env: { ...scrubbedParentEnv(), PATH: childPath(discovered.command) },
    })
    const acpText = `${acpResult.stdout}\n${acpResult.stderr}`
    if (
      acpResult.code === 0 &&
      !acpResult.timedOut &&
      /acp|agent client protocol/i.test(acpText)
    ) {
      report(true, 'ACP support', '`deveco acp --help` succeeded')
    } else {
      report(false, 'ACP support', '`deveco acp --help` failed, timed out, or did not mention ACP')
    }
  } catch (error) {
    report(false, 'DevEco Code', conciseMessage(error, secrets))
  }

  const entry = fileURLToPath(import.meta.url)
  const wrapper = path.resolve(path.dirname(entry), '..', 'bin', 'deveco-mcp')
  try {
    const entryInfo = await fs.stat(entry)
    const entrySize = entryInfo.size
    const wrapperInfo = await fs.stat(wrapper)
    const executable = process.platform === 'win32' || (wrapperInfo.mode & 0o111) !== 0
    report(
      entryInfo.isFile() && entrySize > 1_000 && wrapperInfo.isFile() && executable,
      'Build artifacts and permissions',
      `bundled server ${entrySize} bytes; wrapper ${executable ? 'executable' : 'not executable'}`,
    )
  } catch (error) {
    report(false, 'Build artifacts and permissions', conciseMessage(error, secrets))
  }

  for (const manifestName of ['plugin.json', 'mcp.json']) {
    const manifestPath = path.resolve(path.dirname(entry), '..', manifestName)
    try {
      const text = await fs.readFile(manifestPath, 'utf8')
      JSON.parse(text)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        warn(manifestName, 'not present in this installation layout')
      } else {
        report(false, manifestName, 'missing or invalid JSON')
      }
    }
  }

  const startup = await checkMcpStartup(wrapper, secrets)
  report(startup.ok, 'MCP Server startup', startup.detail)

  return !failed
}

async function main() {
  if (process.argv[2] === 'doctor') {
    const ok = await runDoctor()
    process.exitCode = ok ? 0 : 1
    return
  }

  assertNodeVersion()
  const config = loadConfig()
  const allowedRoots = await validateConfiguredRoots(config.allowedRoots)
  const secrets = collectSecretValues(process.env)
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
      if (activeTasks.size >= config.maxConcurrency) {
        return errorResult(
          `DevEco subagent concurrency limit reached (${config.maxConcurrency}). Wait for an active task to finish or raise SUBAGENT_DEVECO_MAX_CONCURRENCY.`,
        )
      }

      const task = (async () => {
        const report = progressReporter(extra)
        const signal = AbortSignal.any([extra.signal, shutdownController.signal])
        await report('Validating workspace')
        if (signal.aborted) {
          return errorResult(
            shuttingDown
              ? 'DevEco subagent was cancelled because the MCP client disconnected.'
              : 'DevEco subagent was cancelled before it started.',
          )
        }

        let cwd
        try {
          cwd = await resolveWorkspace(args, mcpServer, signal, allowedRoots)
        } catch (error) {
          return errorResult(conciseMessage(error, secrets))
        }
        if (signal.aborted) {
          return errorResult(
            shuttingDown
              ? 'DevEco subagent was cancelled because the MCP client disconnected.'
              : 'DevEco subagent was cancelled before it started.',
          )
        }

        try {
          return await runOneShot({ args, cwd, config, secrets, signal, report })
        } catch (error) {
          const safe = conciseMessage(error, secrets)
          logLine(`unexpected task failure: ${safe}`, secrets)
          return errorResult(`DevEco subagent failed: ${safe}`)
        }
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

  const beginShutdown = (reason = 'shutdown') => {
    if (shuttingDown) return
    shuttingDown = true
    shutdownController.abort(reason)

    const forceShutdown = setTimeout(() => {
      terminateAllManagedProcesses()
      setTimeout(() => process.exit(0), 500)
    }, 10_000)
    forceShutdown.unref?.()

    void Promise.allSettled([...activeTasks])
      .then(async () => {
        clearTimeout(forceShutdown)
        terminateAllManagedProcesses()
        await mcpServer.close().catch(() => {})
        process.exit(0)
      })
      .catch(() => process.exit(0))
  }

  process.stdin.once('end', () => beginShutdown('shutdown'))
  process.stdin.once('close', () => beginShutdown('shutdown'))
  process.stdout.on('error', (error) => {
    if (error?.code === 'EPIPE') beginShutdown('shutdown')
  })
  process.once('SIGTERM', () => beginShutdown('shutdown'))
  process.once('SIGINT', () => beginShutdown('shutdown'))
  process.on('uncaughtException', (error) => {
    logLine(`fatal exception: ${conciseMessage(error, secrets)}`, secrets)
    beginShutdown('shutdown')
  })
  process.on('unhandledRejection', (error) => {
    logLine(`unhandled rejection: ${conciseMessage(error, secrets)}`, secrets)
    beginShutdown('shutdown')
  })
}

main().catch((error) => {
  const secrets = collectSecretValues(process.env)
  process.stderr.write(`[${SERVER_NAME}] fatal: ${conciseMessage(error, secrets)}\n`)
  process.exit(1)
})
