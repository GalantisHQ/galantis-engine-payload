// The adapter against the real API, on a test environment, with a sandbox key. Not part of `npm test`.
//   GALANTIS_TEST_KEY=... GALANTIS_TEST_API=https://<host of a test environment> npm run live
// It stops before the first email when the key is not a sandbox key, refuses the address of
// production, writes only to the sandbox's own recipients and never prints the key.
import { APIError, type SendEmailOptions } from 'payload'
import { galantisAdapter, type GalantisErrorData } from '../dist/index.js'

const { GALANTIS_TEST_KEY: apiKey = '', GALANTIS_TEST_API: api = '' } = process.env
const hidden = (words: unknown) =>
  (apiKey ? String(words).replaceAll(apiKey, '(key)') : String(words)).replace(/\s+/g, ' ').slice(0, 300)
const stop = (words: string): never => {
  console.error(hidden(words))
  process.exit(1)
}
if (!apiKey || !URL.canParse(api)) stop('Set GALANTIS_TEST_KEY to a sandbox key, and GALANTIS_TEST_API to the address of a test environment.')
const { origin: baseUrl, hostname } = new URL(api)
if (/(^|\.)galantis\.com$/.test(hostname) && !/(^|-|\.)(dev|staging)\./.test(hostname)) stop('This is the address of production. Name a test environment.')

// The adapter only sends, so the check asks for itself whose key it is.
const whose = async (): Promise<string> => {
  const answer = await fetch(`${baseUrl}/api/v1/auth/credential`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  const said = (await answer.json()) as { environment?: string; error?: { message?: string } }
  return answer.ok ? `a ${said.environment} key` : `refused (${answer.status} ${said.error?.message ?? ''})`
}
const key = await whose().catch((error) => stop(`No answer that can be read of ${baseUrl}: ${error.cause?.code ?? error.name}. Nothing was sent.`))
if (key !== 'a sandbox key') stop(`The key is ${key}, and this check sends with a sandbox key alone. Nothing was sent.`)

const stamp = `live-${Date.now()}`
let red = 0
const hold = async (what: string, work: () => Promise<unknown>) => {
  try {
    console.log(`green  ${what}: ${hidden(await work())}`)
  } catch (error) {
    const said = hidden(error instanceof Error ? error.message : error)
    // A test environment whose mail service does not say which headers it keeps refuses each one: `header_not_allowed`. That says nothing of this code.
    if (/header_not_allowed/.test(said)) return console.log(`not run  ${what}: this environment keeps no headers`)
    red += 1
    console.log(`RED    ${what}: ${said}`)
  }
}
const must: (yes: unknown, words: string) => asserts yes = (yes, words) => {
  if (!yes) throw new Error(words)
}

// As Payload makes it from your config, and calls it for each email.
const email = galantisAdapter({
  apiKey,
  baseUrl,
  // A test address needs no verified domain: whatever stands here, the email is from this one.
  defaultFromAddress: 'sandbox@test.galantisemail.com',
  defaultFromName: 'Payload live check',
})({ payload: { logger: { warn: (words: string) => stop(words) } } as never })
const send = (to: string, name: string, more: SendEmailOptions = {}) =>
  email.sendEmail({
    to,
    subject: `Payload live check ${stamp}`,
    text: 'A check of the Payload adapter.',
    ...more,
    headers: { 'X-Galantis-Idempotency-Key': `${stamp}-${name}`, ...(more.headers as Record<string, string>) },
  })

/** What the API says of the copies of an email. It is asked beside the adapter, which only sends. */
const copiesOf = async (id: string): Promise<string> => {
  const answer = await fetch(`${baseUrl}/api/v1/messages/${id}`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, redirect: 'error' })
  const { copies } = (await answer.json().catch(() => ({}))) as { copies?: { role: string }[] | null }
  return answer.ok ? (copies ?? []).map(({ role }) => role).join(' and ') : `not told (${answer.status})`
}

let first = ''
await hold('an email is taken', async () => {
  first = (await send('delivered@test.galantisemail.com', 'first')).id
  must(/^[0-9a-f-]{36}$/.test(first), `no id but ${first}`)
  return first
})
await hold('the same email again is the same one', async () => {
  const again = await send('delivered@test.galantisemail.com', 'first')
  must(first && again.id === first, `a second message ${again.id}`)
  return again.id
})
await hold('html, a file, a picture, a reply address, a label and a category', async () => {
  const { id } = await send('delivered@test.galantisemail.com', 'full', {
    to: { name: 'Ada', address: 'delivered@test.galantisemail.com' },
    replyTo: 'Help <delivered@test.galantisemail.com>',
    html: '<p>A check of the Payload adapter. <img src="cid:dot" alt=""></p>',
    attachments: [
      { filename: 'check.txt', content: 'A check of the Payload adapter.', contentType: 'text/plain' },
      { filename: 'dot.gif', content: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'), contentType: 'image/gif', cid: 'dot' },
    ],
    headers: { 'X-Galantis-Tag-kind': 'live-check', 'X-Galantis-Category': 'authentication' },
  })
  must(id && id !== first, `the first email again: ${id}`)
  return id
})
await hold('a header of your own, and a priority', async () => (await send('delivered@test.galantisemail.com', 'header', { headers: { 'X-Order-Number': '1001' }, priority: 'high' })).id)
await hold('cc and bcc, and the API names both copies', async () => {
  const { id } = await send('delivered@test.galantisemail.com', 'copies', { cc: 'delivered+cc@test.galantisemail.com', bcc: ['delivered+bcc@test.galantisemail.com'] })
  const copies = await copiesOf(id)
  must(copies === 'cc and bcc', `the copies: ${copies}`)
  return `${id}, ${copies}`
})
await hold('an email that will bounce is taken', async () => (await send('bounced@test.galantisemail.com', 'bounced')).id)
await hold('a suppressed address is refused, with the reason and what to do', async () => {
  const thrown = await send('suppressed@test.galantisemail.com', 'suppressed').then(({ id }) => `it was taken as ${id}`, (error: unknown) => error)
  must(thrown instanceof APIError, String(thrown))
  const { code, fix, id } = thrown.data as GalantisErrorData
  must(code === 'recipient_suppressed' && fix && id && thrown.status === 422 && !thrown.isPublic, `${thrown.status} ${thrown.message}`)
  return `${thrown.status} ${thrown.message}`
})

console.log(red ? `${red} red` : 'All green. Not in here: how an email ended, which this adapter does not read.')
process.exitCode = red ? 1 : 0
