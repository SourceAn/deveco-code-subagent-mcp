import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'

let nextServerId = 1000
const pendingClientReplies = new Map()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function appendPid(file, value) {
  if (!file) return
  try {
    fs.appendFileSync(file, `${value}\n`)
  } catch {
    // Test observability is optional.
  }
}

appendPid(process.env.FAKE_ACP_PID_LOG, process.pid)
if (process.env.FAKE_ACP_PID_FILE) {
  fs.writeFileSync(process.env.FAKE_ACP_PID_FILE, `${process.pid}\n`)
}

function write(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function respond(id, result) {
  write({ jsonrpc: '2.0', id, result })
}

function respondError(id, message) {
  write({ jsonrpc: '2.0', id, error: { code: -32603, message } })
}

function requestClient(method, params) {
  const id = nextServerId++
  write({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => pendingClientReplies.set(id, resolve))
}

function update(sessionId, payload) {
  write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: payload,
    },
  })
}

function message(sessionId, text, sessionUpdate = 'agent_message_chunk') {
  update(sessionId, {
    sessionUpdate,
    content: { type: 'text', text },
  })
}

function startHangingGroup() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  })
  if (process.env.FAKE_ACP_GRANDCHILD_PID_FILE) {
    fs.writeFileSync(process.env.FAKE_ACP_GRANDCHILD_PID_FILE, `${child.pid}\n`)
  }
  appendPid(process.env.FAKE_ACP_PID_LOG, child.pid)
}

const input = readline.createInterface({ input: process.stdin })
input.on('line', async (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingClientReplies.get(msg.id)
    if (resolve) {
      pendingClientReplies.delete(msg.id)
      resolve(msg)
    }
    return
  }

  if (msg.method === 'initialize') {
    const delay = Number(process.env.FAKE_ACP_STARTUP_DELAY_MS || 0)
    if (Number.isFinite(delay) && delay > 0) await sleep(delay)
    respond(msg.id, {
      protocolVersion: 1,
      agentInfo: { name: 'Fake ACP', version: '0.0.1' },
      capabilities: {},
      authMethods: [],
    })
    return
  }

  if (msg.method === 'session/new') {
    respond(msg.id, { sessionId: 'fake-session-1', configOptions: [] })
    return
  }

  if (msg.method === 'session/cancel') return

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params?.sessionId ?? 'fake-session-1'
    const prompt = Array.isArray(msg.params?.prompt)
      ? msg.params.prompt
          .filter((block) => block?.type === 'text')
          .map((block) => block.text)
          .join('')
      : ''

    if (prompt.includes('HANG')) {
      fs.writeFileSync('fake-hang.pid', String(process.pid))
      startHangingGroup()
      setInterval(() => {}, 1000)
      return
    }
    if (prompt.includes('WAIT:')) {
      const waitMs = Number(prompt.match(/WAIT:(\d+)/)?.[1] || 1_000)
      await sleep(waitMs)
      message(sessionId, 'WAITED')
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('EXIT7')) {
      process.exit(7)
    }
    if (prompt.includes('EMPTY')) {
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('BIG:')) {
      const bytes = Number(prompt.match(/BIG:(\d+)/)?.[1] || 0)
      message(sessionId, 'X'.repeat(bytes))
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('LOGSTDERR')) {
      process.stderr.write('fake warning password=SUPER-SECRET-12345 api_key=ABC123456789\n')
      message(sessionId, 'LOGGED')
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('PERMISSION')) {
      const reply = await requestClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'fake edit', kind: 'edit' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      })
      message(sessionId, `PERMISSION:${JSON.stringify(reply?.result?.outcome)}`)
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('ENVDUMP')) {
      message(
        sessionId,
        `ENV:${JSON.stringify({
          openaiKey: typeof process.env.OPENAI_API_KEY,
          anthropicKey: typeof process.env.ANTHROPIC_API_KEY,
          password: typeof process.env.MY_PASSWORD,
          dshPrivate: typeof process.env.DSH_PRIVATE_VALUE,
          codexInternal: typeof process.env.CODEX_INTERNAL_TOKEN,
          claudeInternal: typeof process.env.CLAUDE_CONFIG_DIR,
          subagentInternal: typeof process.env.SUBAGENT_INTERNAL_VALUE,
          safeValue: process.env.FAKE_SAFE_VALUE,
          modelConfig: process.env.DEVECO_CONFIG_CONTENT,
          path: process.env.PATH,
        })}`,
      )
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }
    if (prompt.includes('CWD')) {
      message(sessionId, process.cwd())
      respond(msg.id, { stopReason: 'end_turn' })
      return
    }

    message(sessionId, 'HIDDEN-THOUGHT', 'agent_thought_chunk')
    update(sessionId, { sessionUpdate: 'usage_update', used: 1, size: 100 })
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-9',
      title: 'fake tool',
      kind: 'read',
      status: 'pending',
    })
    update(sessionId, {
      sessionUpdate: 'plan',
      entries: [{ content: 'step', priority: 'medium', status: 'in_progress' }],
    })
    message(sessionId, 'FAKE-')
    message(sessionId, 'ANSWER')
    respond(msg.id, { stopReason: 'end_turn' })
    return
  }

  if (msg.id !== undefined && msg.method !== undefined) {
    respondError(msg.id, `fake server does not implement ${msg.method}`)
  }
})

input.on('close', () => {
  setTimeout(() => process.exit(0), 20)
})
process.on('SIGTERM', () => process.exit(143))
