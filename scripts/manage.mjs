#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const wrapper = path.join(root, 'bin', 'deveco-mcp')
const SERVER_NAME = 'deveco'
const HOSTS = new Set(['codex', 'claude', 'opencode'])
const ACTIONS = new Set(['install', 'update', 'uninstall'])

function usage() {
  return [
    'Usage:',
    '  ./bin/deveco-mcp doctor',
    '  node scripts/manage.mjs install --host <codex|claude|opencode> [--replace]',
    '  node scripts/manage.mjs update --host <codex|claude|opencode>',
    '  node scripts/manage.mjs uninstall --host <codex|claude|opencode>',
    '',
    'Only the MCP entry named "deveco" is changed. Other MCP servers and config fields are preserved.',
    'Pi and DeepSeek Harness currently use their own documented config formats; see README.md.',
  ].join('\n')
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    return { help: true }
  }
  const action = argv[0]
  if (!ACTIONS.has(action)) {
    throw new Error(`Unknown action: ${action}`)
  }
  let host
  let replace = false
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--replace') {
      replace = true
      continue
    }
    if (token === '--host') {
      const value = argv[index + 1]
      if (!value) throw new Error('--host requires a value')
      host = value
      index += 1
      continue
    }
    if (token.startsWith('--host=')) {
      host = token.slice('--host='.length)
      continue
    }
    throw new Error(`Unknown option: ${token}`)
  }
  if (!host || !HOSTS.has(host)) {
    throw new Error('Specify --host codex, --host claude, or --host opencode')
  }
  if (action === 'uninstall' && replace) {
    throw new Error('--replace is only valid for install or update')
  }
  return { help: false, action, host, replace }
}

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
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

async function findHostCommand(name) {
  const home = os.homedir()
  const directories = [
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.npm-packages', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.opencode', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean)
  const seen = new Set()
  for (const directory of directories) {
    if (seen.has(directory)) continue
    seen.add(directory)
    const candidate = path.resolve(directory, name)
    if (await isExecutable(candidate)) return candidate
  }
  throw new Error(
    `${name} was not found on PATH or in common installation directories. Install it first, or add it to PATH.`,
  )
}

function runCommand(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 1_048_576,
    timeout: 20_000,
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFailure) {
    const detail = `${result.stderr || result.stdout || ''}`.trim().slice(0, 1_000)
    throw new Error(
      `${path.basename(command)} ${args.join(' ')} failed with status ${result.status ?? 'null'}${detail ? `: ${detail}` : ''}`,
    )
  }
  return result
}

function assertNoUnexpectedGetFailure(result, name) {
  if (result.status === 0) return
  const detail = `${result.stderr || result.stdout || ''}`.trim()
  if (!new RegExp(`No MCP server named ['"]?${name}['"]?`, 'i').test(detail)) {
    throw new Error(`Unable to inspect existing ${name} configuration: ${detail.slice(0, 1_000)}`)
  }
}

async function ensureWrapper() {
  if (!(await isExecutable(wrapper))) {
    throw new Error(`Wrapper is missing or not executable: ${wrapper}`)
  }
}

async function inspectCodex(command) {
  const result = runCommand(command, ['mcp', 'get', SERVER_NAME, '--json'], { allowFailure: true })
  assertNoUnexpectedGetFailure(result, SERVER_NAME)
  if (result.status !== 0) return { exists: false, commandPath: undefined }

  let existing
  try {
    existing = JSON.parse(result.stdout)
  } catch {
    throw new Error('Codex returned invalid JSON while inspecting the deveco MCP entry')
  }
  const commandPath = existing?.transport?.command
  const args = existing?.transport?.args
  const matches =
    existing?.transport?.type === 'stdio' &&
    commandPath === wrapper &&
    (args === undefined || (Array.isArray(args) && args.length === 0))
  return {
    exists: true,
    commandPath: typeof commandPath === 'string' ? commandPath : undefined,
    matches,
  }
}

async function prepareCodexHome(action) {
  if (!process.env.CODEX_HOME) return { missing: false }
  const codexHome = path.resolve(expandHome(process.env.CODEX_HOME))
  if (action !== 'uninstall') {
    await fs.mkdir(codexHome, { recursive: true })
    return { missing: false }
  }
  try {
    const info = await fs.stat(codexHome)
    if (!info.isDirectory()) {
      throw new Error(`CODEX_HOME is not a directory: ${codexHome}`)
    }
    return { missing: false }
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true }
    throw error
  }
}

async function manageCodex(action, replace) {
  const codex = await findHostCommand('codex')
  const codexHome = await prepareCodexHome(action)
  if (codexHome.missing) {
    console.log(`Codex MCP entry "${SERVER_NAME}" is not installed; nothing changed.`)
    return
  }
  const existing = await inspectCodex(codex)

  if (action === 'uninstall') {
    if (!existing.exists) {
      console.log(`Codex MCP entry "${SERVER_NAME}" is not installed; nothing changed.`)
      return
    }
    runCommand(codex, ['mcp', 'remove', SERVER_NAME])
    console.log(`Removed Codex MCP entry "${SERVER_NAME}".`)
    return
  }

  const shouldReplace = action === 'update' || replace
  if (existing.exists && existing.matches) {
    console.log(`Codex MCP entry "${SERVER_NAME}" already uses ${wrapper}; nothing changed.`)
    return
  }
  if (existing.exists && !shouldReplace) {
    throw new Error(
      `Codex already has an MCP entry named "${SERVER_NAME}" at ${existing.commandPath || 'an unknown command'}. Re-run with --replace to change only that entry.`,
    )
  }
  if (existing.exists) {
    runCommand(codex, ['mcp', 'remove', SERVER_NAME])
  }
  runCommand(codex, ['mcp', 'add', SERVER_NAME, '--', wrapper])
  const verified = await inspectCodex(codex)
  if (!verified.exists || !verified.matches) {
    throw new Error('Codex reported success, but the deveco MCP entry did not verify')
  }
  console.log(`${existing.exists ? 'Updated' : 'Installed'} Codex MCP entry "${SERVER_NAME}": ${wrapper}`)
}

function parseClaudeEntry(output) {
  const scope = output.match(/^\s*Scope:\s*(.+)$/m)?.[1]?.trim()
  const type = output.match(/^\s*Type:\s*(.+)$/m)?.[1]?.trim()
  const commandPath = output.match(/^\s*Command:\s*(.+)$/m)?.[1]?.trim()
  const args = output.match(/^\s*Args:\s*(.*)$/m)?.[1]?.trim()
  return { scope, type, commandPath, args }
}

async function inspectClaude(command) {
  const result = runCommand(command, ['mcp', 'get', SERVER_NAME], { allowFailure: true })
  assertNoUnexpectedGetFailure(result, SERVER_NAME)
  if (result.status !== 0) return { exists: false }
  const parsed = parseClaudeEntry(result.stdout)
  const isUserScope = /^user\b/i.test(parsed.scope || '')
  const matches =
    isUserScope &&
    /^stdio\b/i.test(parsed.type || '') &&
    parsed.commandPath === wrapper &&
    (!parsed.args || parsed.args === '')
  return { exists: true, ...parsed, isUserScope, matches }
}

async function manageClaude(action, replace) {
  const claude = await findHostCommand('claude')
  const existing = await inspectClaude(claude)

  if (action === 'uninstall') {
    if (!existing.exists || !existing.isUserScope) {
      console.log(
        existing.exists
          ? `Claude MCP entry "${SERVER_NAME}" exists outside user scope; nothing was removed.`
          : `Claude user-scope MCP entry "${SERVER_NAME}" is not installed; nothing changed.`,
      )
      return
    }
    runCommand(claude, ['mcp', 'remove', '--scope', 'user', SERVER_NAME])
    console.log(`Removed Claude user-scope MCP entry "${SERVER_NAME}".`)
    return
  }

  if (existing.exists && !existing.isUserScope) {
    throw new Error(
      `Claude has an MCP entry named "${SERVER_NAME}" outside user scope. Refusing to modify another scope.`,
    )
  }
  const shouldReplace = action === 'update' || replace
  if (existing.exists && existing.matches) {
    console.log(`Claude user-scope MCP entry "${SERVER_NAME}" is already up to date; nothing changed.`)
    return
  }
  if (existing.exists && !shouldReplace) {
    throw new Error(
      `Claude already has a user-scope MCP entry named "${SERVER_NAME}" at ${existing.commandPath || 'an unknown command'}. Re-run with --replace to change only that entry.`,
    )
  }
  if (existing.exists) {
    runCommand(claude, ['mcp', 'remove', '--scope', 'user', SERVER_NAME])
  }
  runCommand(claude, ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', wrapper])
  const verified = await inspectClaude(claude)
  if (!verified.exists || !verified.isUserScope || !verified.matches) {
    throw new Error('Claude reported success, but the user-scope deveco MCP entry did not verify')
  }
  console.log(`${existing.exists ? 'Updated' : 'Installed'} Claude user-scope MCP entry "${SERVER_NAME}": ${wrapper}`)
}

function openCodeConfigPath() {
  if (process.env.OPENCODE_CONFIG) {
    return path.resolve(expandHome(process.env.OPENCODE_CONFIG))
  }
  const configHome = process.env.XDG_CONFIG_HOME
    ? path.resolve(expandHome(process.env.XDG_CONFIG_HOME))
    : path.join(os.homedir(), '.config')
  return path.join(configHome, 'opencode', 'opencode.json')
}

async function resolveConfigTarget(requestedPath) {
  try {
    return await fs.realpath(requestedPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return requestedPath
    throw error
  }
}

async function readOpenCodeConfig(configPath) {
  let raw
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { config: {}, exists: false }
    throw error
  }
  let config
  try {
    config = JSON.parse(raw)
  } catch {
    throw new Error(`OpenCode config is not valid JSON: ${configPath}. No changes were written.`)
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`OpenCode config must contain a JSON object: ${configPath}`)
  }
  return { config, exists: true }
}

function openCodeServers(config, { create = false } = {}) {
  if (config.mcp === undefined) {
    if (!create) return undefined
    config.mcp = {}
  }
  if (config.mcp === null || typeof config.mcp !== 'object' || Array.isArray(config.mcp)) {
    throw new Error('OpenCode config field "mcp" must be an object')
  }
  if (config.mcp.servers === undefined) {
    if (!create) return undefined
    config.mcp.servers = {}
  }
  if (
    config.mcp.servers === null ||
    typeof config.mcp.servers !== 'object' ||
    Array.isArray(config.mcp.servers)
  ) {
    throw new Error('OpenCode config field "mcp.servers" must be an object')
  }
  return config.mcp.servers
}

function openCodeEntryMatches(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    entry.type === 'local' &&
    Array.isArray(entry.command) &&
    entry.command.length === 1 &&
    entry.command[0] === wrapper
  )
}

async function writeJsonAtomic(configPath, config) {
  const directory = path.dirname(configPath)
  await fs.mkdir(directory, { recursive: true })
  let mode = 0o600
  try {
    const info = await fs.stat(configPath)
    mode = info.mode & 0o777
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const temporary = path.join(
    directory,
    `.${path.basename(configPath)}.${process.pid}.${Date.now()}.tmp`,
  )
  try {
    await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode,
    })
    await fs.chmod(temporary, mode)
    await fs.rename(temporary, configPath)
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
}

async function manageOpenCode(action, replace) {
  await findHostCommand('opencode')
  const requestedPath = openCodeConfigPath()
  const configPath = await resolveConfigTarget(requestedPath)
  const { config } = await readOpenCodeConfig(configPath)
  const servers = openCodeServers(config, { create: action !== 'uninstall' })
  const existing = servers?.[SERVER_NAME]

  if (action === 'uninstall') {
    if (!servers || existing === undefined) {
      console.log(`OpenCode MCP entry "${SERVER_NAME}" is not installed; nothing changed.`)
      return
    }
    delete servers[SERVER_NAME]
    await writeJsonAtomic(configPath, config)
    console.log(`Removed OpenCode MCP entry "${SERVER_NAME}" from ${configPath}.`)
    return
  }

  const shouldReplace = action === 'update' || replace
  if (existing !== undefined && openCodeEntryMatches(existing)) {
    console.log(`OpenCode MCP entry "${SERVER_NAME}" is already up to date; nothing changed.`)
    return
  }
  if (existing !== undefined && !shouldReplace) {
    throw new Error(
      `OpenCode already has an MCP entry named "${SERVER_NAME}". Re-run with --replace to change only that entry.`,
    )
  }
  servers[SERVER_NAME] = {
    type: 'local',
    command: [wrapper],
  }
  await writeJsonAtomic(configPath, config)
  console.log(`${existing !== undefined ? 'Updated' : 'Installed'} OpenCode MCP entry "${SERVER_NAME}" in ${configPath}.`)
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(usage())
    return
  }
  await ensureWrapper()
  if (parsed.host === 'codex') {
    await manageCodex(parsed.action, parsed.replace)
    return
  }
  if (parsed.host === 'claude') {
    await manageClaude(parsed.action, parsed.replace)
    return
  }
  await manageOpenCode(parsed.action, parsed.replace)
}

main().catch((error) => {
  console.error(`deveco-mcp manage: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
