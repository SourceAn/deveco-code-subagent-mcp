import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

import { makeSandbox, run, wrapperEntry } from './test-helpers.mjs'

test('wrapper reports missing and unsupported Node.js with actionable errors', async () => {
  const sandbox = await makeSandbox('deveco-wrapper-node-')
  const missing = path.join(sandbox, 'no-such-node')
  const missingResult = run(wrapperEntry, ['doctor'], {
    env: {
      ...process.env,
      SUBAGENT_NODE_COMMAND: missing,
    },
  })
  assert.equal(missingResult.status, 127)
  assert.equal(missingResult.stdout, '')
  assert.match(missingResult.stderr, /SUBAGENT_NODE_COMMAND is not an executable file/i)
  assert.match(missingResult.stderr, /no-such-node/)

  const lowNode = path.join(sandbox, 'node 20 with spaces')
  await fs.writeFile(lowNode, '#!/bin/sh\necho 20.11.1\n', 'utf8')
  await fs.chmod(lowNode, 0o755)
  const lowResult = run(wrapperEntry, ['doctor'], {
    env: {
      ...process.env,
      SUBAGENT_NODE_COMMAND: lowNode,
    },
  })
  assert.equal(lowResult.status, 127)
  assert.equal(lowResult.stdout, '')
  assert.match(lowResult.stderr, /Node\.js 22 or newer is required/i)
  assert.match(lowResult.stderr, /v20\.11\.1/)
  assert.match(lowResult.stderr, /node 20 with spaces/)

  await fs.rm(sandbox, { recursive: true, force: true })
})
