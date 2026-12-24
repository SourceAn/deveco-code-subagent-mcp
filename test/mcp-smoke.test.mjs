import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import {
  SERVER_VERSION,
  copyInstalledPackage,
  fakeAcpServer,
  harness,
  isAlive,
  makeSandbox,
  readPid,
  root,
  run,
  serverEntry,
  sleep,
  textOf,
  waitFor,
  wrapperEntry,
} from './test-helpers.mjs'

test('MCP initialize, tools/list, tools/call and environment contract', { timeout: 30_000 }, async () => {
  const sandbox = await makeSandbox('deveco-mcp-contract-')
  const fallbackDir = path.join(sandbox, 'fallback')
  const explicitDir = path.join(sandbox, '工作 区 with spaces')
  await fs.mkdir(fallbackDir)
  await fs.mkdir(explicitDir)

  const h = await harness({ cwd: fallbackDir })
  try {
    assert.deepEqual(h.client.getServerVersion(), {
      name: 'deveco',
      version: SERVER_VERSION,
    })

    const listed = await h.client.listTools()
    assert.equal(listed.tools.length, 1)
    assert.equal(listed.tools[0].name, 'subagent_deveco')
    assert.deepEqual(Object.keys(listed.tools[0].inputSchema.properties).sort(), [
      'cwd',
      'description',
      'name',
      'prompt',
    ])
    assert.deepEqual(listed.tools[0].inputSchema.required, ['prompt'])

    const progress = []
    const ok = await h.client.callTool(
      {
        name: 'subagent_deveco',
        arguments: {
          prompt: 'Say the answer',
          cwd: explicitDir,
          name: 'contract-task',
          description: 'caller-side note',
        },
      },
      undefined,
      { onprogress: (event) => progress.push(event) },
    )
    assert.notEqual(ok.isError, true)
    assert.equal(textOf(ok), 'FAKE-ANSWER')
    assert.ok(progress.length >= 4)
    assert.equal(progress.at(-1).message, 'Completed')
    assert.equal(progress.at(-1).total, 4)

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

    const fileCwd = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: path.join(explicitDir, 'not-a-directory') },
    })
    assert.equal(fileCwd.isError, true)
    await fs.writeFile(path.join(explicitDir, 'not-a-directory'), 'file')
    const notDirectory = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: path.join(explicitDir, 'not-a-directory') },
    })
    assert.equal(notDirectory.isError, true)
    assert.match(textOf(notDirectory), /not a directory/i)

    const envDump = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'ENVDUMP', cwd: explicitDir },
    })
    const facts = JSON.parse(textOf(envDump).slice(4))
    assert.equal(facts.openaiKey, 'undefined')
    assert.equal(facts.anthropicKey, 'undefined')
    assert.equal(facts.password, 'undefined')
    assert.equal(facts.dshPrivate, 'undefined')
    assert.equal(facts.codexInternal, 'undefined')
    assert.equal(facts.claudeInternal, 'undefined')
    assert.equal(facts.subagentInternal, 'undefined')
    assert.equal(facts.safeValue, 'safe-value-visible')
    assert.equal(facts.modelConfig, '{"model":"opencode-go/deepseek-v4.1-flash"}')
    assert.match(facts.path, /\/opt\/homebrew\/bin/)

    const rejected = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'PERMISSION', cwd: explicitDir },
    })
    assert.match(textOf(rejected), /cancelled/)
  } finally {
    await h.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('configuration overrides, allowed roots, symlink escape, redaction, permissions and output limit', { timeout: 30_000 }, async () => {
  const sandbox = await makeSandbox('deveco-mcp-security-')
  const allowed = path.join(sandbox, 'allowed 工作区')
  const outside = path.join(sandbox, 'outside')
  const escape = path.join(allowed, 'escape-link')
  const secretPrompt = 'SUPER-SECRET-PROMPT'
  await fs.mkdir(allowed)
  await fs.mkdir(outside)
  await fs.symlink(outside, escape)

  const h = await harness({
    cwd: allowed,
    env: {
      DEVECO_CONFIG_CONTENT: '{"model":"user/override-model"}',
      SUBAGENT_DEVECO_ALLOWED_ROOTS: JSON.stringify([allowed]),
      SUBAGENT_DEVECO_PERMISSION: 'allow',
      SUBAGENT_DEVECO_MAX_OUTPUT_BYTES: '2000',
      UNRELATED_SECRET_VALUE: 'DO-NOT-EXPOSE',
    },
  })
  try {
    const inside = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'ENVDUMP', cwd: allowed },
    })
    const facts = JSON.parse(textOf(inside).slice(4))
    assert.equal(facts.modelConfig, '{"model":"user/override-model"}')
    assert.match(facts.path, new RegExp(path.dirname(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const escaped = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: escape },
    })
    assert.equal(escaped.isError, true)
    assert.match(textOf(escaped), /outside SUBAGENT_DEVECO_ALLOWED_ROOTS/i)

    const explicitOutside = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: outside },
    })
    assert.equal(explicitOutside.isError, true)

    const logged = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: `LOGSTDERR ${secretPrompt}`, cwd: allowed },
    })
    assert.equal(textOf(logged), 'LOGGED')
    assert.match(h.stderr, /\[REDACTED\]/)
    assert.doesNotMatch(h.stderr, /SUPER-SECRET-12345|ABC123456789/)

    const oversized = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'BIG:5000', cwd: allowed },
    })
    assert.equal(oversized.isError, true)
    assert.match(textOf(oversized), /exceeded.*2000 bytes.*5000 bytes received/i)

    const permission = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'PERMISSION', cwd: allowed },
    })
    assert.notEqual(permission.isError, true)
    assert.match(textOf(permission), /selected/)
    assert.match(textOf(permission), /allow-once/)
  } finally {
    await h.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('startup timeout, task timeout and active MCP cancellation clean up process groups', { timeout: 40_000 }, async () => {
  const sandbox = await makeSandbox('deveco-mcp-timeouts-')
  const workspace = path.join(sandbox, 'workspace')
  await fs.mkdir(workspace)

  const startupPidFile = path.join(sandbox, 'startup.pid')
  const startup = await harness({
    cwd: workspace,
    env: {
      FAKE_ACP_STARTUP_DELAY_MS: '5000',
      FAKE_ACP_PID_FILE: startupPidFile,
      SUBAGENT_DEVECO_STARTUP_TIMEOUT_MS: '300',
    },
  })
  try {
    const result = await startup.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'never starts', cwd: workspace },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /startup timed out after 300 ms/i)
    const pid = await readPid(startupPidFile)
    assert.equal(await waitFor(() => !isAlive(pid), 5_000), true, `startup child ${pid} survived`)
  } finally {
    await startup.close()
  }

  const timeoutPidFile = path.join(sandbox, 'timeout.pid')
  const grandchildPidFile = path.join(sandbox, 'grandchild.pid')
  const timed = await harness({
    cwd: workspace,
    env: {
      FAKE_ACP_PID_FILE: timeoutPidFile,
      FAKE_ACP_GRANDCHILD_PID_FILE: grandchildPidFile,
      SUBAGENT_DEVECO_TASK_TIMEOUT_MS: '400',
    },
  })
  try {
    const result = await timed.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'HANG for timeout', cwd: workspace },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /timed out after 400 ms/i)
    const [leader, grandchild] = await Promise.all([
      readPid(timeoutPidFile),
      readPid(grandchildPidFile),
    ])
    assert.equal(await waitFor(() => !isAlive(leader) && !isAlive(grandchild), 6_000), true)
  } finally {
    await timed.close()
  }

  const cancelPidFile = path.join(sandbox, 'cancel.pid')
  const cancelGrandchildPidFile = path.join(sandbox, 'cancel-grandchild.pid')
  const cancelled = await harness({
    cwd: workspace,
    env: {
      FAKE_ACP_PID_FILE: cancelPidFile,
      FAKE_ACP_GRANDCHILD_PID_FILE: cancelGrandchildPidFile,
    },
  })
  try {
    const pending = cancelled.client.callTool(
      {
        name: 'subagent_deveco',
        arguments: { prompt: 'HANG until cancelled', cwd: workspace },
      },
      undefined,
      { signal: AbortSignal.timeout(300) },
    )
    await assert.rejects(pending)
    const [leader, grandchild] = await Promise.all([
      readPid(cancelPidFile),
      readPid(cancelGrandchildPidFile),
    ])
    assert.equal(await waitFor(() => !isAlive(leader) && !isAlive(grandchild), 6_000), true)

    const afterCancel = await cancelled.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'normal answer', cwd: workspace },
    })
    assert.notEqual(afterCancel.isError, true)
    assert.equal(textOf(afterCancel), 'FAKE-ANSWER')
  } finally {
    await cancelled.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('maximum concurrency rejects excess work and client disconnect reaps the child', { timeout: 40_000 }, async () => {
  const sandbox = await makeSandbox('deveco-mcp-concurrency-')
  const workspace = path.join(sandbox, 'workspace')
  await fs.mkdir(workspace)
  const pidFile = path.join(sandbox, 'concurrent.pid')

  const limited = await harness({
    cwd: workspace,
    env: {
      FAKE_ACP_PID_FILE: pidFile,
      SUBAGENT_DEVECO_MAX_CONCURRENCY: '1',
    },
  })
  try {
    const controller = new AbortController()
    const first = limited.client
      .callTool(
        {
          name: 'subagent_deveco',
          arguments: { prompt: 'HANG concurrency', cwd: workspace },
        },
        undefined,
        { signal: controller.signal },
      )
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    const pid = await readPid(pidFile)

    const second = await limited.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'normal', cwd: workspace },
    })
    assert.equal(second.isError, true)
    assert.match(textOf(second), /concurrency limit reached \(1\)/i)

    controller.abort()
    await first
    assert.equal(await waitFor(() => !isAlive(pid), 6_000), true)

    let recovered
    await waitFor(
      async () => {
        recovered = await limited.client.callTool({
          name: 'subagent_deveco',
          arguments: { prompt: 'normal after concurrency', cwd: workspace },
        })
        return recovered.isError !== true
      },
      5_000,
      100,
    )
    assert.notEqual(recovered.isError, true)
  } finally {
    await limited.close()
  }

  const disconnectPidFile = path.join(sandbox, 'disconnect.pid')
  const disconnectGrandchildFile = path.join(sandbox, 'disconnect-grandchild.pid')
  const disconnected = await harness({
    cwd: workspace,
    env: {
      FAKE_ACP_PID_FILE: disconnectPidFile,
      FAKE_ACP_GRANDCHILD_PID_FILE: disconnectGrandchildFile,
    },
  })
  try {
    const pending = disconnected.client
      .callTool({
        name: 'subagent_deveco',
        arguments: { prompt: 'HANG disconnect', cwd: workspace },
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    const [leader, grandchild] = await Promise.all([
      readPid(disconnectPidFile),
      readPid(disconnectGrandchildFile),
    ])
    assert.equal(isAlive(disconnected.pid), true)
    await disconnected.close()
    await pending
    assert.equal(await waitFor(() => !isAlive(leader) && !isAlive(grandchild), 6_000), true)
  } finally {
    await disconnected.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('repeated calls and cancellations leave no surviving subprocesses', { timeout: 45_000 }, async () => {
  const sandbox = await makeSandbox('deveco-mcp-recycle-')
  const workspace = path.join(sandbox, 'workspace')
  const pidLog = path.join(sandbox, 'children.log')
  await fs.mkdir(workspace)

  const h = await harness({
    cwd: workspace,
    env: { FAKE_ACP_PID_LOG: pidLog },
  })
  try {
    for (let index = 0; index < 6; index += 1) {
      const result = await h.client.callTool({
        name: 'subagent_deveco',
        arguments: { prompt: `normal ${index}`, cwd: workspace },
      })
      assert.equal(textOf(result), 'FAKE-ANSWER')
    }
    for (let index = 0; index < 2; index += 1) {
      const pending = h.client
        .callTool(
          {
            name: 'subagent_deveco',
            arguments: { prompt: `WAIT:5000 cancel-${index}`, cwd: workspace },
          },
          undefined,
          { signal: AbortSignal.timeout(200) },
        )
        .then(
          (value) => value,
          (error) => error,
        )
      await pending
    }

    const final = await h.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'final health check', cwd: workspace },
    })
    assert.equal(textOf(final), 'FAKE-ANSWER')

    const pids = [
      ...new Set(
        (await fs.readFile(pidLog, 'utf8'))
          .split(/\r?\n/)
          .map(Number)
          .filter(Number.isInteger),
      ),
    ]
    assert.ok(pids.length >= 9)
    assert.equal(
      await waitFor(() => pids.every((pid) => !isAlive(pid)), 8_000),
      true,
      `surviving child PIDs: ${pids.filter(isAlive).join(', ')}`,
    )
  } finally {
    await h.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('missing DevEco, incomplete PATH discovery and MCP roots are handled explicitly', { timeout: 30_000 }, async () => {
  const sandbox = await makeSandbox('deveco-mcp-discovery-')
  const workspace = path.join(sandbox, 'workspace')
  await fs.mkdir(workspace)

  const missing = await harness({
    cwd: workspace,
    env: { SUBAGENT_DEVECO_COMMAND: path.join(sandbox, 'missing-deveco') },
  })
  try {
    const result = await missing.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: workspace },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /DevEco Code executable was not found or is not executable/i)
  } finally {
    await missing.close()
  }

  const home = path.join(sandbox, 'home with spaces 中文')
  const binDir = path.join(home, '.npm-global', 'bin')
  await fs.mkdir(binDir, { recursive: true })
  const fakeDeveco = path.join(binDir, 'deveco')
  await fs.writeFile(
    fakeDeveco,
    `#!/bin/sh\nexec "${process.execPath}" "${fakeAcpServer}" "$@"\n`,
    'utf8',
  )
  await fs.chmod(fakeDeveco, 0o755)

  const discovered = await harness({
    cwd: workspace,
    command: wrapperEntry,
    args: [],
    env: {
      PATH: '/nonexistent',
      HOME: home,
      SUBAGENT_NODE_COMMAND: process.execPath,
      SUBAGENT_DEVECO_COMMAND: undefined,
      SUBAGENT_DEVECO_ARGS_JSON: undefined,
    },
  })
  try {
    const result = await discovered.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD', cwd: workspace },
    })
    assert.notEqual(result.isError, true)
    assert.equal(textOf(result), await fs.realpath(workspace))
  } finally {
    await discovered.close()
  }

  const first = path.join(sandbox, 'first root')
  const second = path.join(sandbox, 'second root')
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

test('standalone package starts without package.json and through a symlink', { timeout: 30_000 }, async () => {
  const mcpConfig = JSON.parse(await fs.readFile(path.join(root, 'mcp.json'), 'utf8'))
  const pluginManifest = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'))
  assert.equal(mcpConfig.mcpServers.deveco.command, './bin/deveco-mcp')
  assert.equal((await fs.stat(wrapperEntry)).mode & 0o777, 0o755)
  assert.equal((await fs.stat(serverEntry)).mode & 0o777, 0o755)
  assert.equal(pluginManifest.version, SERVER_VERSION)

  const sandbox = await makeSandbox('deveco-installed-')
  const installedRoot = path.join(sandbox, 'installed 插件 with spaces', '0.3.2')
  const workdir = path.join(sandbox, '工作目录 with spaces')
  await fs.mkdir(workdir, { recursive: true })
  await copyInstalledPackage(installedRoot, { wrapper: true })
  const installedWrapper = path.join(installedRoot, 'bin', 'deveco-mcp')

  const env = {
    PATH: '/nonexistent',
    HOME: path.join(sandbox, 'unused home'),
    SUBAGENT_NODE_COMMAND: process.execPath,
  }
  const installed = await harness({
    cwd: workdir,
    command: installedWrapper,
    args: [],
    env,
  })
  try {
    assert.deepEqual(installed.client.getServerVersion(), {
      name: 'deveco',
      version: SERVER_VERSION,
    })
    const listed = await installed.client.listTools()
    assert.equal(listed.tools.length, 1)
    assert.equal(listed.tools[0].name, 'subagent_deveco')
    const result = await installed.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.equal(textOf(result), await fs.realpath(workdir))
  } finally {
    await installed.close()
  }

  const links = path.join(sandbox, 'links with spaces')
  const linkedWrapper = path.join(links, 'deveco-mcp-alias')
  await fs.mkdir(links)
  await fs.symlink(installedWrapper, linkedWrapper)
  const linked = await harness({
    cwd: workdir,
    command: linkedWrapper,
    args: [],
    env,
  })
  try {
    const result = await linked.client.callTool({
      name: 'subagent_deveco',
      arguments: { prompt: 'CWD' },
    })
    assert.equal(textOf(result), await fs.realpath(workdir))
  } finally {
    await linked.close()
    await fs.rm(sandbox, { recursive: true, force: true })
  }
})

test('doctor validates runtime, ACP, MCP startup, artifacts and redacts secrets', { timeout: 30_000 }, async () => {
  const sandbox = await makeSandbox('deveco-doctor-')
  const fakeCli = path.join(sandbox, 'fake-deveco')
  await fs.writeFile(
    fakeCli,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "fake-deveco 0.3.2"; exit 0; fi',
      'if [ "$1" = "acp" ] && [ "$2" = "--help" ]; then echo "ACP Agent Client Protocol"; exit 0; fi',
      'exit 2',
      '',
    ].join('\n'),
    'utf8',
  )
  await fs.chmod(fakeCli, 0o755)

  const result = run(wrapperEntry, ['doctor'], {
    cwd: sandbox,
    env: {
      ...process.env,
      SUBAGENT_DEVECO_COMMAND: fakeCli,
      SUBAGENT_DEVECO_ARGS_JSON: '["acp"]',
      OPENAI_API_KEY: 'doctor-secret-value-12345',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /\[PASS\] Node\.js:/)
  assert.match(result.stderr, /\[PASS\] Configuration:/)
  assert.match(result.stderr, /\[PASS\] DevEco Code:/)
  assert.match(result.stderr, /\[PASS\] ACP support:/)
  assert.match(result.stderr, /\[PASS\] MCP Server startup:/)
  assert.match(result.stderr, /\[PASS\] Build artifacts and permissions:/)
  assert.doesNotMatch(result.stderr, /doctor-secret-value-12345/)

  const invalid = run(wrapperEntry, ['doctor'], {
    cwd: sandbox,
    env: {
      ...process.env,
      SUBAGENT_DEVECO_COMMAND: fakeCli,
      SUBAGENT_DEVECO_MAX_CONCURRENCY: '0',
    },
  })
  assert.notEqual(invalid.status, 0)
  assert.equal(invalid.stdout, '')
  assert.match(invalid.stderr, /\[FAIL\] Configuration: SUBAGENT_DEVECO_MAX_CONCURRENCY/)

  await fs.rm(sandbox, { recursive: true, force: true })
})
