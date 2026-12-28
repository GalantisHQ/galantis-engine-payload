import { randomUUID } from 'node:crypto'

import { CLIENT } from './client.ts'

/*
 * One call to Galantis Engine: `POST /messages`. The attempts of a call share one Idempotency-Key, so a
 * connection that breaks in between never sends a message twice.
 */

const API = 'https://api.engine.galantis.com'
const PATH = '/api/v1/messages'

const FIRST_PAUSE = 500
const LONGEST_PAUSE = 8_000
/** The most seconds a call waits because the API asks it to. */
const LONGEST_ASKED = 30

/** The hosts that are this machine. Your key goes over plain http to no other. */
const THIS_MACHINE = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/

export type EngineSettings = {
  /** The key of your project. */
  apiKey: string
  /** Another address of the API, for a test: a scheme, a host and perhaps a port. */
  baseUrl?: string | undefined
  /** How long one attempt may take, in milliseconds. 30,000 where you do not say it. */
  timeout?: number | undefined
  /** How often a call is made again after a failure that can pass. Twice where you do not say it. */
  maxRetries?: number | undefined
}

export type Sent = {
  id: string
  /** True where the API had this call already, so nothing was sent a second time. */
  replayed: boolean
}

/** Why a message did not go, and what to do about it. */
export class EngineError extends Error {
  override readonly name = 'EngineError'
  /** The word to branch on, such as `recipient_suppressed`. */
  readonly code: string
  /** What to do, as a sentence. */
  readonly fix: string
  /** The page that explains it. */
  readonly docsUrl: string | null
  /** The status of the answer, or null where there was none. */
  readonly status: number | null
  /** The message that was refused, where it has an id. */
  readonly id: string | null
  /** Whether the same call can come through later. */
  readonly retryable: boolean

  constructor(said: {
    code: string
    fix: string
    docsUrl?: string | null
    status?: number | null
    id?: string | null
    retryable?: boolean
  }) {
    super([`${said.code}: ${said.fix}`, said.docsUrl].filter(Boolean).join(' '))
    this.code = said.code
    this.fix = said.fix
    this.docsUrl = said.docsUrl ?? null
    this.status = said.status ?? null
    this.id = said.id ?? null
    this.retryable = said.retryable ?? false
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textOr = <Other>(value: unknown, other: Other): string | Other =>
  typeof value === 'string' && value !== '' ? value : other

/** The address of the API, or an error where the text is none. */
export function addressOf(baseUrl: string = API): string {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null
  const plain = url?.protocol === 'http:' && THIS_MACHINE.test(url.hostname)
  if (url === null || url.pathname !== '/' || !(plain || url.protocol === 'https:'))
    throw new EngineError({
      code: 'options_invalid',
      fix: 'Leave `baseUrl` out, or give https and a host with no path. Plain http is for this machine alone.',
    })
  return `${url.origin}${PATH}`
}

/** Sends one message and gives its id, or throws an EngineError that says why it did not go. */
export async function sendMessage(
  settings: EngineSettings,
  message: Record<string, unknown>,
  key: string = randomUUID(),
): Promise<Sent> {
  const address = addressOf(settings.baseUrl)
  // Every attempt sends the same bytes: the API compares them under one key.
  const body = JSON.stringify(message)
  const retries = settings.maxRetries ?? 2
  for (let made = 0; ; made += 1) {
    const ended = await attempt(address, settings, body, key)
    if (!('error' in ended)) return ended
    if (ended.pause === null || made >= retries) throw ended.error
    const pause = ended.pause ?? Math.min(LONGEST_PAUSE, FIRST_PAUSE * 2 ** made)
    await new Promise((done) => setTimeout(done, pause))
  }
}

/** `pause` is null where the same call would end the same way, and undefined where the API names no time. */
type Failed = { error: EngineError; pause: number | null | undefined }

async function attempt(
  address: string,
  settings: EngineSettings,
  body: string,
  key: string,
): Promise<Sent | Failed> {
  const timeout = settings.timeout ?? 30_000
  let response: Response
  let text: string
  try {
    response = await fetch(address, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Galantis-Client': CLIENT,
        'Idempotency-Key': key,
      },
      body,
      // Not followed: your key would travel to an address nobody gave.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    })
    text = await response.text()
  } catch (thrown) {
    const late = thrown instanceof Error && thrown.name === 'TimeoutError'
    return {
      error: new EngineError({
        code: late ? 'timed_out' : 'connection_failed',
        fix: `${late ? `The API gave no answer within ${timeout / 1000} seconds.` : 'The API was not reached.'} Send the same message again with the same key: if it did arrive, it is not sent twice.`,
        retryable: true,
      }),
      pause: undefined,
    }
  }

  const answer = parsed(text)
  if (response.ok && isRecord(answer)) return decided(answer, response)
  return failed(answer, response)
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What the API says of a message it took. Any other word but `refused` is not one we know. */
const TAKEN: ReadonlySet<unknown> = new Set(['queued', 'scheduled', 'waiting_for_approval'])

/** An answer that a message was decided. A refused one is a `202` too, so the status alone says nothing. */
function decided(answer: Record<string, unknown>, response: Response): Sent | Failed {
  const { id, status, decision } = answer
  // `waiting_for_approval`: a key that an AI app used waits for a member of the project to say yes. The
  // message goes by itself after that, so a second call would be a second message.
  if (typeof id === 'string' && TAKEN.has(status))
    return { id, replayed: response.headers.get('idempotent-replayed') === 'true' }
  if (status !== 'refused') return unreadable(response)
  const why = isRecord(decision) ? decision : {}
  // With copies nobody gets the email when one address is refused. The answer says which, such as `/bcc/0`.
  const place = textOr(answer.refused_recipient, '/to')
  const about = place === '/to' ? '' : ` It is about the address in \`${place}\`, and nobody got this email.`
  return {
    error: new EngineError({
      code: textOr(why.reason, 'message_refused'),
      fix: textOr(why.fix, 'The message was refused. Look it up in your console: it says why.') + about,
      docsUrl: textOr(why.docs_url, null),
      status: response.status,
      id: textOr(id, null),
    }),
    pause: null,
  }
}

function failed(answer: unknown, response: Response): Failed {
  const { status } = response
  const said = isRecord(answer) && isRecord(answer.error) ? answer.error : null
  if (said === null) return unreadable(response)
  const details = Array.isArray(said.details) ? said.details.filter(isRecord) : []
  const rule = textOr(details[0]?.rule, null)
  const inFlight = status === 409 && rule === 'idempotency_in_flight'
  const retryable = status === 429 || status >= 500 || inFlight
  return {
    error: new EngineError({
      code: rule ?? textOr(said.code, 'answer_unreadable'),
      fix: textOr(said.fix, textOr(said.message, 'The API refused the call.')),
      docsUrl: textOr(said.docs_url, null),
      status,
      retryable,
    }),
    pause: retryable ? asked(response) : null,
  }
}

/** How long the API asks to wait, undefined where it does not say, and null where that is too long here. */
function asked(response: Response): number | null | undefined {
  const seconds = response.headers.get('retry-after') ?? ''
  if (!/^\d{1,9}$/.test(seconds)) return response.status === 429 ? null : undefined
  return Number(seconds) > LONGEST_ASKED ? null : Number(seconds) * 1000
}

function unreadable(response: Response): Failed {
  const retryable = response.status >= 500
  return {
    error: new EngineError({
      code: 'answer_unreadable',
      fix: `The answer ${response.status} is not one of the API. Check \`baseUrl\`, and that nothing in between changes its answers.`,
      status: response.status,
      retryable,
    }),
    pause: retryable ? asked(response) : null,
  }
}
