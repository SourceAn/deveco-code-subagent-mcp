import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const serverEntry = path.join(root, 'dist', 'server.mjs')
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'deveco-real-mcp-'))
const token = `DEVECO-REAL-${Date.now()}`
await fs.writeFile(path.join(sandbox, 'probe.txt'), `${token}\n`, 'utf8')

const env = Object.fromEntries(
  Object.entries({ ...getDefaultEnvironment(), HOME: os.homedir(), TMPDIR: os.tmpdir() }).filter(
    ([, value]) => typeof value === 'string',
  ),
)
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
  cwd: sandbox,
  env,
  stderr: 'pipe',
})
let stderr = ''
transport.stderr?.on('data', (chunk) => {
  stderr += chunk.toString()
})

const client = new Client(
  { name: 'deveco-code-subagent-mcp-real-smoke', version: '0.2.0' },
  { capabilities: {} },
)

try {
  await client.connect(transport)
  const result = await client.callTool(
    {
      name: 'subagent_deveco',
      arguments: {
        cwd: sandbox,
        name: 'real-read-only-probe',
        prompt:
          'Use read-only operations only. Read probe.txt in the current working directory and reply with its exact contents. Do not modify any files.',
      },
    },
    undefined,
    { timeout: 180000 },
  )
  const text = (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  if (result.isError) {
    throw new Error(`real DevEco call returned isError: ${text}`)
  }
  assert.match(text, new RegExp(token), `real DevEco reply did not contain ${token}: ${text}`)
  console.log(`REAL_DEVECO_SMOKE_OK token=${token}`)
} catch (error) {
  console.error(`REAL_DEVECO_SMOKE_FAILED: ${error.stack || error}`)
  if (stderr) console.error(`server stderr:\n${stderr}`)
  process.exitCode = 1
} finally {
  await client.close().catch(() => {})
  await fs.rm(sandbox, { recursive: true, force: true })
}
