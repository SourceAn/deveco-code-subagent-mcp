import fs from 'node:fs'
import readline from 'node:readline'

let nextServerId = 1000
const pendingClientReplies = new Map()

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
      setInterval(() => {}, 1000)
      return
    }
    if (prompt.includes('EXIT7')) {
      process.exit(7)
    }
    if (prompt.includes('EMPTY')) {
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
          dshPrivate: typeof process.env.DSH_PRIVATE_VALUE,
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
