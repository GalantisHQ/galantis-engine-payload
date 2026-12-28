import { readFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

/*
 * A server on this machine that answers `POST /messages` as the API description of Galantis Engine says.
 * It keeps what it was asked, holds each Idempotency-Key to its first body, and sends nothing.
 */

type Body = Record<string, unknown>
export type Call = { headers: IncomingHttpHeaders; body: Body }
type Answer = { status: number; body: unknown; headers?: Record<string, string> }

const FIELDS = [
  'to', 'channel', 'channel_account_id', 'category', 'text', 'subject', 'html', 'from', 'reply_to',
  'headers', 'tags', 'attachments', 'cc', 'bcc', 'media', 'template', 'content_item_version',
  'variables', 'fallback', 'scheduled_at', 'consent_basis',
]
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const ID = '018f3b1e-7c2a-7f10-9a5e-3c1d2b4a5f60'
const page = (word: string) => `https://www.galantis.com/engine/messaging/errors/${word}.md`

export function error(status: number, code: string, rule: string, fix: string, pointer = ''): Answer {
  return {
    status,
    body: {
      error: {
        code,
        message: 'The request was refused.',
        retryable: status === 429 || status >= 500 || rule === 'idempotency_in_flight',
        documentation_key: `errors.${code}`,
        fix,
        docs_url: page(rule),
        plan_url: null,
        details: [{ pointer, rule, message: fix }],
      },
    },
  }
}

const decided = (body: Body, reason: string | null, gate = '', fix = '', more: Body = {}): Answer => {
  const channel = body.channel ?? 'email'
  return {
    status: 202,
    body: {
      id: ID,
      status: reason === null ? 'queued' : 'refused',
      channel,
      channel_account_id: null,
      channel_choice: { picked: reason === null ? channel : null, reason: 'named', skipped: [] },
      decision: {
        admitted: reason === null,
        gate: reason === null ? null : gate,
        reason,
        fix: reason === null ? null : fix,
        docs_url: reason === null ? null : page(reason),
        plan_url: null,
      },
      idempotency: { applied: true, honoured_until: '2027-01-02T10:00:00Z', fix: null },
      magic_recipient: null,
      ...more,
    },
  }
}

function answerTo(body: Body): Answer {
  const other = Object.keys(body).find((name) => !FIELDS.includes(name))
  if (other !== undefined)
    return error(422, 'validation_failed', 'unknown_member', `Leave \`${other}\` out.`, `/${other}`)
  const { to, category, template, html, text, cc, bcc } = body
  if (typeof to !== 'string')
    return error(422, 'validation_failed', 'recipient_single', 'Name one person in `to`.', '/to')
  const copies = [cc ?? [], bcc ?? []].flat()
  if (copies.length > 10)
    return error(422, 'validation_failed', 'copies_too_many', 'Name at most 10 people in `cc` and `bcc`.', '/cc')
  if (category === undefined)
    return error(422, 'validation_failed', 'category_required', 'Say what the message is for.', '/category')
  const email = to.includes('@')
  if (!email && !/^\+\d{8,15}$/.test(to))
    return error(
      422,
      'validation_failed',
      'recipient_invalid',
      'Write the number with a plus sign and its country code, such as +31612345678.',
      '/to',
    )
  if (email ? html === undefined && text === undefined : template === undefined)
    return error(422, 'validation_failed', 'content_choice', 'Say what the message holds.')
  if (to === 'suppressed@test.galantisemail.com')
    return decided(body, 'recipient_suppressed', 'suppression', 'Stop sending to this address.')
  if ([bcc ?? []].flat()[0] === 'suppressed@example.com')
    return decided(body, 'recipient_suppressed', 'suppression', 'Stop sending to this address.', { refused_recipient: '/bcc/0' })
  if (to === 'approval@example.com')
    return decided(body, null, '', '', { status: 'waiting_for_approval' })
  if (to === '+31600000000')
    return decided(body, 'consent_missing', 'consent', 'Ask the person to send START to your number.')
  return decided(body, null)
}

export async function standIn(client: string) {
  const calls: Call[] = []
  const kept = new Map<string, { sent: string; answer: Answer }>()
  /** Answers to give first, one a call. `cut` breaks the connection after the call was carried out. */
  const next: (Answer | 'cut')[] = []

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const sent = Buffer.concat(chunks).toString()
    const body = JSON.parse(sent) as Body
    calls.push({ headers: request.headers, body })
    const key = String(request.headers['idempotency-key'] ?? '')
    const early = next.shift()

    let answer: Answer
    let replayed = false
    if (early !== undefined && early !== 'cut') answer = early
    else if (request.url !== '/api/v1/messages' || request.method !== 'POST')
      answer = error(404, 'not_found', 'not_found', 'Check the address.')
    else if (request.headers.authorization !== 'Bearer gk_test')
      answer = error(401, 'unauthenticated', 'unauthenticated', 'Copy the key again, whole.')
    // The API takes a call without a name. Here it is a fault: our logs could not tell this package apart.
    else if (request.headers['galantis-client'] !== `${client}/${version}`)
      answer = error(400, 'client_unnamed', 'client_unnamed', `Say Galantis-Client: ${client}/${version}.`)
    else if (key.length < 8 || key.length > 128)
      answer = error(422, 'validation_failed', 'idempotency_key_invalid', 'A key has 8 to 128 characters.')
    else {
      const known = kept.get(key)
      replayed = known?.sent === sent
      if (known !== undefined && !replayed)
        answer = error(409, 'conflict', 'idempotency_key_reused', 'Use a new key for a changed request.')
      else answer = known?.answer ?? answerTo(body)
      if (known === undefined && answer.status < 300) kept.set(key, { sent, answer })
    }
    if (early === 'cut') return void request.socket.destroy()
    response.writeHead(answer.status, {
      'Content-Type': 'application/json',
      ...(replayed ? { 'Idempotent-Replayed': 'true' } : {}),
      ...answer.headers,
    })
    response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    next,
    /** How many messages would have left. */
    sent: () => [...kept.values()].filter(({ answer }) => JSON.stringify(answer.body).includes('"queued"')).length,
    close: () => {
      server.closeAllConnections()
      return new Promise((done) => server.close(done))
    },
  }
}
