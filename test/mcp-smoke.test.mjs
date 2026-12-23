import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const serverEntry = path.join(root, 'dist', 'server.mjs')
const fakeServer = path.join(root, 'test', 'fake-acp-server.mjs')

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

function textOf(result) {
  return (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

async function harness({
  cwd,
  roots,
  env = {},
  capabilities,
  entryPoint = serverEntry,
  command = process.execPath,
  args = [entryPoint],
} = {}) {
  const transport = new StdioClientTransport({
    command,
    args,
    cwd,
    env: {
      ...getDefaultEnvironment(),
      SUBAGENT_DEVECO_COMMAND: process.execPath,
      SUBAGENT_DEVECO_ARGS_JSON: JSON.stringify([fakeServer]),
      OPENAI_API_KEY: 'MUST-NOT-LEAK',
      DSH_PRIVATE_VALUE: 'MUST-NOT-LEAK-EITHER',
      ...env,
    },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString()
  })

  const client = new Client(
    { name: 'deveco-code-subagent-mcp-smoke', version: '0.2.2' },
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
    get stderr() {
      return stderr
    },
    async close() {
      await client.close()
      await waitFor(() => !isAlive(serverPid), 5000)
      assert.equal(isAlive(serverPid), false, `MCP server process ${serverPid} is still alive`)
    },
  }
}

test('stdio MCP server exposes and executes subagent_deveco', { timeout: 20000 }, async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'deveco-mcp-smoke-'))
  const fallbackDir = path.join(sandbox, 'fallback')
  const explicitDir = path.join(sandbox, 'explicit')
  await fs.mkdir(fallbackDir)
  await fs.mkdir(explicitDir)

  const h = await harness({ cwd: fallbackDir })
  try {
    const listed = await h.client.listTools()
    assert.equal(listed.tools.length, 1)
    assert.equal(listed.tools[0].name, 'subagent_deveco')
    const keys = Object.keys(listed.tools[0].inputSchema.properties).sort()
    assert.deepEqual(keys, ['cwd', 'description', 'name', 'prompt'])
    assert.deepEqual(listed.tools[0].inputSchema.required, ['prompt'])

    const ok = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'Say the answer', cwd: explicitDir, name: 'ok-task' },
    })
    assert.notEqual(ok.isError, true)
    assert.equal(textOf(ok), 'FAKE-ANSWER')

    const explicitCwd = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: explicitDir },
    })
    assert.equal(textOf(explicitCwd), await fs.realpath(explicitDir))

    const fallbackCwd = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.equal(textOf(fallbackCwd), await fs.realpath(fallbackDir))

    const empty = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'EMPTY', cwd: explicitDir },
    })
    assert.equal(empty.isError, true)
    assert.match(textOf(empty), /without returning assistant text/i)

    const failed = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'EXIT7', cwd: explicitDir },
    })
    assert.equal(failed.isError, true)
    assert.match(textOf(failed), /7|process-exit|error/i)

    const badCwd = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: path.join(sandbox, 'missing') },
    })
    assert.equal(badCwd.isError, true)
    assert.match(textOf(badCwd), /does not exist|cannot be accessed/i)

    const envDump = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'ENVDUMP', cwd: explicitDir },
    })
    const envLine = textOf(envDump)
    assert.match(envLine, /^ENV:/)
    const facts = JSON.parse(envLine.slice(4))
    assert.equal(facts.openaiKey, 'undefined')
    assert.equal(facts.dshPrivate, 'undefined')
    assert.equal(facts.modelConfig, '{"model":"opencode-go/deepseek-v4.1-flash"}')
    assert.match(facts.path, /\/opt\/homebrew\/bin/)
    assert.match(facts.path, /\.npm-global\/bin/)

    const rejected = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'PERMISSION', cwd: explicitDir },
    })
    assert.match(textOf(rejected), /"outcome":"cancelled"/)

    const pending = h.client.callTool(
      {
        name: 'subagent_deveco',
        arguments: { prompt: 'HANG until cancelled', cwd: explicitDir },
      },
      undefined,
      { signal: AbortSignal.timeout(250) },
    )
    await assert.rejects(pending)
    const pidFile = path.join(explicitDir, 'fake-hang.pid')
    assert.equal(await waitFor(async () => {
      try {
        return (await fs.readFile(pidFile, 'utf8')).length > 0
      } catch {
        return false
      }
    }, 2000), true, 'fake hanging child never wrote its pid')
    const childPid = Number(await fs.readFile(pidFile, 'utf8'))
    assert.equal(
      await waitFor(() => !isAlive(childPid), 5000),
      true,
      `cancelled DevEco child ${childPid} is still alive`,
    )

    const afterCancel = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'Say the answer again', cwd: explicitDir },
    })
    assert.notEqual(afterCancel.isError, true)
    assert.equal(textOf(afterCancel), 'FAKE-ANSWER')
  } finally {
    await h.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('built server starts from an installed plugin cache without package.json', { timeout: 20000 }, async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'deveco-installed-plugin-'))
  const installedRoot = path.join(sandbox, 'deveco-code-subagent-mcp', '0.2.2')
  const installedEntry = path.join(installedRoot, 'dist', 'server.mjs')
  await fs.mkdir(path.dirname(installedEntry), { recursive: true })
  await fs.copyFile(serverEntry, installedEntry)
  await fs.copyFile(path.join(root, 'plugin.json'), path.join(installedRoot, 'plugin.json'))
  await fs.copyFile(path.join(root, 'mcp.json'), path.join(installedRoot, 'mcp.json'))

  let h
  try {
    h = await harness({ cwd: sandbox, entryPoint: installedEntry })
    const listed = await h.client.listTools()
    assert.equal(listed.tools.length, 1)
    assert.equal(listed.tools[0].name, 'subagent_deveco')

    const result = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'Say the answer', cwd: sandbox },
    })
    assert.notEqual(result.isError, true)
    assert.equal(textOf(result), 'FAKE-ANSWER')
  } finally {
    await h?.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('plugin mcp.json launches through the contained wrapper from any cwd', { timeout: 20000 }, async () => {
  const pluginManifest = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'))
  const mcpConfig = JSON.parse(await fs.readFile(path.join(root, 'mcp.json'), 'utf8'))
  const server = mcpConfig.mcpServers.deveco

  assert.equal(mcpConfig.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json')
  assert.equal(server.type, 'stdio')
  assert.equal(server.command, './bin/deveco-mcp')
  assert.equal(path.isAbsolute(server.command), false)
  assert.match(server.command, /^(?:node|\.\/)/)
  assert.equal(server.command.split('/').includes('..'), false)
  assert.equal(server.args, undefined)

  const wrapperSource = path.join(root, 'bin', 'deveco-mcp')
  const sourceMode = (await fs.stat(wrapperSource)).mode & 0o777
  assert.equal(sourceMode, 0o755)

  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'deveco plugin wrapper '))
  const installedRoot = path.join(sandbox, 'installed plugin with spaces')
  const workdir = path.join(sandbox, 'arbitrary cwd with spaces')
  const wrapper = path.resolve(installedRoot, server.command)
  const installedEntry = path.join(installedRoot, 'dist', 'server.mjs')
  await fs.mkdir(workdir, { recursive: true })
  await fs.mkdir(path.dirname(wrapper), { recursive: true })
  await fs.mkdir(path.dirname(installedEntry), { recursive: true })
  await fs.copyFile(serverEntry, installedEntry)
  await fs.copyFile(wrapperSource, wrapper)
  await fs.chmod(wrapper, sourceMode)
  await fs.copyFile(path.join(root, 'plugin.json'), path.join(installedRoot, 'plugin.json'))
  await fs.copyFile(path.join(root, 'mcp.json'), path.join(installedRoot, 'mcp.json'))

  let h
  try {
    h = await harness({
      cwd: workdir,
      command: wrapper,
      args: [],
      env: {
        PATH: '/nonexistent',
        HOME: path.join(sandbox, 'unused home with spaces'),
      },
    })
    assert.deepEqual(h.client.getServerVersion(), {
      name: 'deveco-code-subagent-mcp',
      version: pluginManifest.version,
    })

    const listed = await h.client.listTools()
    assert.equal(listed.tools.length, 1)
    assert.equal(listed.tools[0].name, 'subagent_deveco')

    const result = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.notEqual(result.isError, true)
    assert.equal(textOf(result), await fs.realpath(workdir))
  } finally {
    await h?.close()
  }

  const symlinkDir = path.join(sandbox, 'path bin with spaces')
  await fs.mkdir(symlinkDir)
  await fs.symlink(wrapper, path.join(symlinkDir, 'deveco-mcp'))
  let linked
  try {
    linked = await harness({
      cwd: workdir,
      command: 'deveco-mcp',
      args: [],
      env: {
        PATH: `${symlinkDir}:/nonexistent`,
        HOME: path.join(sandbox, 'unused home with spaces'),
      },
    })
    const listed = await linked.client.listTools()
    assert.equal(listed.tools.length, 1)
    assert.equal(listed.tools[0].name, 'subagent_deveco')

    const result = await linked.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.notEqual(result.isError, true)
    assert.equal(textOf(result), await fs.realpath(workdir))
  } finally {
    await linked?.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('server resolves a single MCP filesystem root and rejects ambiguous roots', { timeout: 20000 }, async () => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'deveco-mcp-roots-'))
  const first = path.join(sandbox, 'first')
  const second = path.join(sandbox, 'second')
  await fs.mkdir(first)
  await fs.mkdir(second)

  const single = await harness({
    cwd: sandbox,
    roots: [first],
    capabilities: { roots: { listChanged: true } },
  })
  try {
    const result = await single.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.equal(textOf(result), await fs.realpath(first))
  } finally {
    await single.close()
  }

  const multiple = await harness({
    cwd: sandbox,
    roots: [first, second],
    capabilities: { roots: { listChanged: true } },
  })
  try {
    const result = await multiple.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /multiple MCP roots.*cwd/i)
  } finally {
    await multiple.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})
