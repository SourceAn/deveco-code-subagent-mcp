import assert from 'node:assert/strict'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { makeSandbox, root, run, wrapperEntry } from './test-helpers.mjs'

const manageScript = path.join(root, 'scripts', 'manage.mjs')

async function commandExists(name) {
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
  for (const directory of directories) {
    const candidate = path.join(directory, name)
    try {
      const info = await fs.stat(candidate)
      if (info.isFile()) {
        await fs.access(candidate, fsConstants.X_OK)
        return candidate
      }
    } catch {
      // Continue searching.
    }
  }
  return undefined
}

function manage(args, env, options = {}) {
  return run(process.execPath, [manageScript, ...args], {
    env: { ...process.env, ...env },
    ...options,
  })
}

function host(executable, args, env, options = {}) {
  return run(executable, args, {
    env: { ...process.env, ...env },
    ...options,
  })
}

const codexPath = await commandExists('codex')
const claudePath = await commandExists('claude')

test('Codex manager creates empty CODEX_HOME, protects conflicts and preserves other servers', {
  skip: codexPath ? false : 'codex is not installed',
  timeout: 40_000,
}, async () => {
  const sandbox = await makeSandbox('deveco-manage-codex-')
  const codexHome = path.join(sandbox, 'empty nested', 'codex home')
  const env = { CODEX_HOME: codexHome }
  try {
    const installed = manage(['install', '--host', 'codex'], env)
    assert.equal(installed.status, 0, installed.stderr)
    assert.match(installed.stdout, /Installed Codex MCP entry/)
    assert.equal((await fs.stat(codexHome)).isDirectory(), true)

    const keep = host(codexPath, ['mcp', 'add', 'keep', '--', '/bin/echo', 'keep'], env)
    assert.equal(keep.status, 0, keep.stderr)

    const inspected = host(codexPath, ['mcp', 'get', 'deveco', '--json'], env)
    assert.equal(inspected.status, 0, inspected.stderr)
    const parsed = JSON.parse(inspected.stdout)
    assert.equal(parsed.transport.command, wrapperEntry)
    assert.deepEqual(parsed.transport.args || [], [])

    const updated = manage(['update', '--host', 'codex'], env)
    assert.equal(updated.status, 0, updated.stderr)

    const listed = host(codexPath, ['mcp', 'list'], env)
    assert.equal(listed.status, 0, listed.stderr)
    assert.match(listed.stdout, /keep/)

    const removed = manage(['uninstall', '--host', 'codex'], env)
    assert.equal(removed.status, 0, removed.stderr)
    const missing = host(codexPath, ['mcp', 'get', 'deveco', '--json'], env)
    assert.notEqual(missing.status, 0)
    const kept = host(codexPath, ['mcp', 'get', 'keep', '--json'], env)
    assert.equal(kept.status, 0, kept.stderr)

    const conflict = host(codexPath, ['mcp', 'add', 'deveco', '--', '/bin/echo', 'other'], env)
    assert.equal(conflict.status, 0, conflict.stderr)
    const refused = manage(['install', '--host', 'codex'], env)
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /--replace/)
    const stillConflict = host(codexPath, ['mcp', 'get', 'deveco', '--json'], env)
    assert.equal(JSON.parse(stillConflict.stdout).transport.command, '/bin/echo')

    const replaced = manage(['install', '--host', 'codex', '--replace'], env)
    assert.equal(replaced.status, 0, replaced.stderr)
    const afterReplace = host(codexPath, ['mcp', 'get', 'deveco', '--json'], env)
    assert.equal(JSON.parse(afterReplace.stdout).transport.command, wrapperEntry)

    await fs.rm(codexHome, { recursive: true, force: true })
    const absent = manage(['uninstall', '--host', 'codex'], env)
    assert.equal(absent.status, 0, absent.stderr)
    assert.match(absent.stdout, /not installed; nothing changed/)
    await assert.rejects(fs.stat(codexHome), { code: 'ENOENT' })
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('Claude manager uses user scope, preserves other servers and protects other scopes', {
  skip: claudePath ? false : 'claude is not installed',
  timeout: 40_000,
}, async () => {
  const sandbox = await makeSandbox('deveco-manage-claude-')
  const configDir = path.join(sandbox, 'claude config')
  const projectDir = path.join(sandbox, 'project')
  await fs.mkdir(projectDir)
  const env = { CLAUDE_CONFIG_DIR: configDir }
  try {
    const installed = manage(['install', '--host', 'claude'], env)
    assert.equal(installed.status, 0, installed.stderr)
    assert.match(installed.stdout, /Installed Claude user-scope/)

    const keep = host(
      claudePath,
      ['mcp', 'add', '--scope', 'user', 'keep', '--', '/bin/echo', 'keep'],
      env,
      { cwd: projectDir },
    )
    assert.equal(keep.status, 0, keep.stderr)

    const inspected = host(claudePath, ['mcp', 'get', 'deveco'], env, { cwd: projectDir })
    assert.equal(inspected.status, 0, inspected.stderr)
    assert.match(inspected.stdout, /Scope:\s*User/i)
    assert.match(inspected.stdout, new RegExp(wrapperEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const updated = manage(['update', '--host', 'claude'], env, { cwd: projectDir })
    assert.equal(updated.status, 0, updated.stderr)

    assert.equal(
      host(claudePath, ['mcp', 'remove', '--scope', 'user', 'deveco'], env, { cwd: projectDir }).status,
      0,
    )
    const conflict = host(
      claudePath,
      ['mcp', 'add', '--scope', 'user', 'deveco', '--', '/bin/echo', 'conflict'],
      env,
      { cwd: projectDir },
    )
    assert.equal(conflict.status, 0, conflict.stderr)
    const refused = manage(['install', '--host', 'claude'], env, { cwd: projectDir })
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /--replace/)
    const replaced = manage(['install', '--host', 'claude', '--replace'], env, { cwd: projectDir })
    assert.equal(replaced.status, 0, replaced.stderr)

    const keepStillThere = host(claudePath, ['mcp', 'get', 'keep'], env, { cwd: projectDir })
    assert.equal(keepStillThere.status, 0, keepStillThere.stderr)

    const uninstalled = manage(['uninstall', '--host', 'claude'], env, { cwd: projectDir })
    assert.equal(uninstalled.status, 0, uninstalled.stderr)
    const removed = host(claudePath, ['mcp', 'get', 'deveco'], env, { cwd: projectDir })
    assert.notEqual(removed.status, 0)

    const project = host(
      claudePath,
      ['mcp', 'add', '--scope', 'project', 'deveco', '--', '/bin/echo', 'project'],
      env,
      { cwd: projectDir },
    )
    assert.equal(project.status, 0, project.stderr)
    const outsideUser = manage(['install', '--host', 'claude'], env, { cwd: projectDir })
    assert.notEqual(outsideUser.status, 0)
    assert.match(outsideUser.stderr, /outside user scope/i)
    const untouched = manage(['uninstall', '--host', 'claude'], env, { cwd: projectDir })
    assert.equal(untouched.status, 0, untouched.stderr)
    assert.match(untouched.stdout, /outside user scope; nothing was removed/i)
    await assert.doesNotReject(fs.stat(path.join(projectDir, '.mcp.json')))
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('OpenCode manager preserves config, permissions, symlinks and performs atomic writes', { timeout: 30_000 }, async () => {
  const sandbox = await makeSandbox('deveco-manage-opencode-')
  const binDir = path.join(sandbox, 'bin')
  const configPath = path.join(sandbox, 'config dir', 'opencode.json')
  await fs.mkdir(binDir)
  await fs.mkdir(path.dirname(configPath), { recursive: true })
  const fakeOpenCode = path.join(binDir, 'opencode')
  await fs.writeFile(fakeOpenCode, '#!/bin/sh\nexit 0\n', 'utf8')
  await fs.chmod(fakeOpenCode, 0o755)

  const original = {
    $schema: 'https://opencode.ai/config.json',
    theme: 'dark',
    mcp: {
      servers: {
        keep: { type: 'local', command: ['/bin/echo', 'keep'] },
      },
    },
    custom: { nested: true },
  }
  await fs.writeFile(configPath, `${JSON.stringify(original, null, 2)}\n`, 'utf8')
  await fs.chmod(configPath, 0o660)
  const env = {
    OPENCODE_CONFIG: configPath,
    XDG_CONFIG_HOME: path.join(sandbox, 'xdg'),
    PATH: `${binDir}:${process.env.PATH}`,
  }

  try {
    const installed = manage(['install', '--host', 'opencode'], env)
    assert.equal(installed.status, 0, installed.stderr)
    let config = JSON.parse(await fs.readFile(configPath, 'utf8'))
    assert.equal(config.theme, 'dark')
    assert.deepEqual(config.custom, original.custom)
    assert.deepEqual(config.mcp.servers.keep, original.mcp.servers.keep)
    assert.deepEqual(config.mcp.servers.deveco, {
      type: 'local',
      command: [wrapperEntry],
    })
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o660)
    assert.deepEqual(
      (await fs.readdir(path.dirname(configPath))).filter((name) => name.includes('.tmp')),
      [],
    )

    const again = manage(['install', '--host', 'opencode'], env)
    assert.equal(again.status, 0, again.stderr)
    assert.match(again.stdout, /already up to date/)

    config.mcp.servers.deveco = { type: 'local', command: ['/bin/echo', 'conflict'] }
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
    await fs.chmod(configPath, 0o660)
    const refused = manage(['install', '--host', 'opencode'], env)
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /--replace/)
    const unchanged = JSON.parse(await fs.readFile(configPath, 'utf8'))
    assert.deepEqual(unchanged.mcp.servers.deveco, config.mcp.servers.deveco)

    const replaced = manage(['install', '--host', 'opencode', '--replace'], env)
    assert.equal(replaced.status, 0, replaced.stderr)
    const updated = manage(['update', '--host', 'opencode'], env)
    assert.equal(updated.status, 0, updated.stderr)
    const removed = manage(['uninstall', '--host', 'opencode'], env)
    assert.equal(removed.status, 0, removed.stderr)
    config = JSON.parse(await fs.readFile(configPath, 'utf8'))
    assert.equal(config.mcp.servers.deveco, undefined)
    assert.deepEqual(config.mcp.servers.keep, original.mcp.servers.keep)
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o660)

    await fs.writeFile(configPath, '{broken', 'utf8')
    const invalid = manage(['install', '--host', 'opencode'], env)
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /not valid JSON.*No changes were written/i)
    assert.equal(await fs.readFile(configPath, 'utf8'), '{broken')

    const targetPath = path.join(sandbox, 'real-opencode.json')
    const linkPath = path.join(sandbox, 'linked-opencode.json')
    await fs.writeFile(targetPath, `${JSON.stringify({ mcp: { servers: {} } }, null, 2)}\n`)
    await fs.chmod(targetPath, 0o640)
    await fs.symlink(targetPath, linkPath)
    const linkedEnv = { ...env, OPENCODE_CONFIG: linkPath }
    const linked = manage(['install', '--host', 'opencode'], linkedEnv)
    assert.equal(linked.status, 0, linked.stderr)
    assert.equal((await fs.lstat(linkPath)).isSymbolicLink(), true)
    assert.equal(
      JSON.parse(await fs.readFile(targetPath, 'utf8')).mcp.servers.deveco.command[0],
      wrapperEntry,
    )
    assert.equal((await fs.stat(targetPath)).mode & 0o777, 0o640)
    const linkedRemoved = manage(['uninstall', '--host', 'opencode'], linkedEnv)
    assert.equal(linkedRemoved.status, 0, linkedRemoved.stderr)
    assert.equal((await fs.lstat(linkPath)).isSymbolicLink(), true)
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})
