import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

/* What a run inside a real app showed (Payload 3.97.0, 28 December 2026): without `serverURL` the link in a reset has no host. */
test('the config of the README says where the links in the emails of Payload go', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const config = /```ts\n(import \{ galantisAdapter \}[^]*?)```/.exec(readme)?.[1] ?? ''
  assert.match(config, /buildConfig\(\{[^]*serverURL: 'https:\/\/[^]*email: galantisAdapter\(/)
})
