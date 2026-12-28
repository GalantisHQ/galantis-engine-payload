import { APIError, type PayloadEmailAdapter, type SendEmailOptions } from 'payload'
import { addressesOf, written } from './addresses.ts'
import { addressOf, EngineError, type EngineSettings, sendMessage } from './engine.ts'

export type GalantisAdapterArgs = {
  /** The key of your project. Without one the app starts, says so in its log, and each email is an error. */
  apiKey: string | undefined
  /** Who an email is from where it does not say so. The domain is one you verified with us. */
  defaultFromAddress: string
  defaultFromName: string
  /** What your emails are for: `transactional` where you do not say it. */
  category?: 'transactional' | 'authentication' | 'marketing' | undefined
  /** Every email goes to this address, and its copies to nobody. For staging. */
  overrideRecipientAddress?: string | undefined
} & Omit<EngineSettings, 'apiKey'>

export type GalantisSendResult = {
  /** The id of the message. Your webhooks and your console know it by this. */
  id: string
}

/** What stands in the `data` of the `APIError` when an email did not go. */
export type GalantisErrorData = {
  /** The word to branch on, such as `recipient_suppressed`. */
  code: string
  /** What to do about it. */
  fix: string
  docsUrl: string | null
  /** The id of a message we refused. */
  id: string | null
  /** Whether the same email can go when you send it again. */
  retryable: boolean
}

type Message = Record<string, unknown>

/** The headers this adapter reads itself. The person who gets the email does not see them. */
const OURS = 'x-galantis-'
const OUR_KEY = 'x-galantis-idempotency-key'
const OUR_CATEGORY = 'x-galantis-category'
const OUR_TAG = 'x-galantis-tag-'

/** What the adapter reads of an email. */
const READ = [
  'from', 'to', 'cc', 'bcc', 'replyTo', 'subject', 'text', 'html', 'headers', 'attachments',
  'inReplyTo', 'references', 'priority',
]
/** Orders to Nodemailer about reading files and addresses. This adapter reads none, so they hold. */
const HOLDS_ALREADY = ['disableFileAccess', 'disableUrlAccess']

/** Sends the email of Payload through the API of Galantis Engine. */
export function galantisAdapter(args: GalantisAdapterArgs): PayloadEmailAdapter<GalantisSendResult> {
  addressOf(args.baseUrl)
  const { apiKey = '', defaultFromAddress, defaultFromName } = args
  const hasKey = /^gk_\S+$/.test(apiKey)
  return ({ payload }) => {
    // Not an error here: a machine that builds your app reads the config too, and needs no key.
    if (!hasKey) payload.logger.warn(`galantisAdapter: ${NO_KEY} ${NO_KEY_FIX}`)
    return {
      name: 'galantis',
      defaultFromAddress,
      defaultFromName,
      sendEmail: async (email: SendEmailOptions) => {
        if (!hasKey) throw wrong(NO_KEY, NO_KEY_FIX, 'key_missing', 500)
        const { message, key } = messageOf(email as Message, args)
        try {
          const { id } = await sendMessage({ ...args, apiKey }, message, key)
          return { id }
        } catch (error) {
          throw error instanceof EngineError ? inPayload(error) : error
        }
      },
    }
  }
}

const NO_KEY = 'There is no `apiKey`, or it does not start with gk_.'
const NO_KEY_FIX =
  'Put the key of your project in GALANTIS_API_KEY, and give `apiKey: process.env.GALANTIS_API_KEY`.'

function wrong(
  what: string,
  fix: string,
  code = 'email_invalid',
  status = 400,
): APIError<GalantisErrorData> {
  return notSent(`${what} ${fix}`, status, { code, fix, docsUrl: null, id: null, retryable: false })
}

/** Payload shows an error with another status than 500 to a visitor, unless its last value says no. */
const notSent = (why: string, status: number, data: GalantisErrorData) =>
  new APIError<GalantisErrorData>(`Email not sent. ${why}`, status, data, false)

/** Our refusal as an error of Payload. */
function inPayload(error: EngineError): APIError<GalantisErrorData> {
  const { code, fix, docsUrl, id, retryable, status } = error
  const answered = status === null || status < 400 ? null : status
  const as = code === 'answer_unreadable' || status === null ? 502 : (answered ?? 422)
  return notSent(error.message, as, { code, fix, docsUrl, id, retryable })
}

/** An email of Payload as the API takes it, or an error that says what it does not take. */
function messageOf(
  email: Message,
  args: GalantisAdapterArgs,
): { message: Message; key: string | undefined } {
  const other = Object.keys(email).find(
    (name) => email[name] !== undefined && !READ.includes(name) && !HOLDS_ALREADY.includes(name),
  )
  if (other !== undefined)
    throw wrong(
      `The API has no field for \`${other}\`.`,
      'Leave it out, or send this email over SMTP with `@payloadcms/email-nodemailer`.',
    )

  const { headers, tags, key, category } = headed(email)
  const only = args.overrideRecipientAddress
  const message = {
    channel: 'email',
    to: only ?? recipient(email.to),
    cc: only ? undefined : plain(email.cc),
    bcc: only ? undefined : plain(email.bcc),
    from:
      single(email.from, 'from') ??
      written({ address: args.defaultFromAddress, name: args.defaultFromName || undefined }),
    reply_to: single(email.replyTo, 'replyTo'),
    subject: email.subject,
    html: words(email.html, 'html'),
    text: words(email.text, 'text'),
    category: category ?? args.category ?? 'transactional',
    headers,
    tags,
    attachments: files(email.attachments),
  }
  if (message.html === undefined && message.text === undefined)
    throw wrong('It has no words.', 'Give an `html` or a `text`.')
  return { message: withoutEmpty(message), key }
}

function recipient(to: unknown): string {
  const [first, ...others] = addressesOf(to)
  if (first === undefined) throw wrong('It has nobody in `to`.', 'Put one address in `to`.')
  if (others.length > 0)
    throw wrong(
      `It has ${others.length + 1} people in \`to\`.`,
      'The API takes one. Call `payload.sendEmail` once for each person: then nobody sees the address of another, and one refusal does not stop the rest.',
    )
  return first.address
}

/** Copies as the API takes them: addresses alone, without names. */
const plain = (given: unknown): string[] => addressesOf(given).map(({ address }) => address)

function single(given: unknown, field: string): string | undefined {
  const [first, ...others] = addressesOf(given)
  if (others.length > 0)
    throw wrong(`It has ${others.length + 1} addresses in \`${field}\`.`, 'The API takes one.')
  return first === undefined ? undefined : written(first)
}

function words(given: unknown, field: string): string | undefined {
  if (given === undefined || given === null || given === '') return undefined
  if (typeof given === 'string') return given
  if (given instanceof Uint8Array) return Buffer.from(given).toString('utf8')
  throw wrong(
    `The \`${field}\` is no text.`,
    'Read a file or a stream first, and give what it holds as a text.',
  )
}

type Headed = {
  headers: Record<string, string>
  tags: { name: string; value: string }[]
  key: string | undefined
  category: string | undefined
}

/** The headers of an email. Those that start with `X-Galantis-` are for us, so they do not travel. */
function headed(email: Message): Headed {
  const found: Headed = { headers: {}, tags: [], key: undefined, category: undefined }
  const seen = new Set<string>()
  const pairs = pairsOf(email.headers)
  if (email.inReplyTo) pairs.push(['In-Reply-To', email.inReplyTo])
  if (Array.isArray(email.references) ? email.references.length > 0 : email.references)
    pairs.push(['References', [email.references].flat().join(' ')])
  if (email.priority === 'high' || email.priority === 'low')
    pairs.push(['Importance', email.priority])

  for (const [name, given] of pairs) {
    const small = name.toLowerCase()
    const value = valueOf(name, given)
    if (seen.has(small)) throw wrong(`The header \`${name}\` stands twice.`, 'Give each header once.')
    seen.add(small)
    if (small === OUR_KEY) {
      if (!/^[!-~]{8,128}$/.test(value))
        throw wrong(
          'The `X-Galantis-Idempotency-Key` has another form than the API takes.',
          'Give 8 to 128 letters, digits and signs, with no space, such as `order-1001-shipped`.',
        )
      found.key = value
    } else if (small === OUR_CATEGORY) found.category = value
    else if (small.startsWith(OUR_TAG)) found.tags.push({ name: name.slice(OUR_TAG.length), value })
    else if (small.startsWith(OURS))
      throw wrong(
        `\`${name}\` is no header of this adapter.`,
        'It knows `X-Galantis-Idempotency-Key`, `X-Galantis-Category` and `X-Galantis-Tag-<name>`.',
      )
    else found.headers[name] = value
  }
  return found
}

function pairsOf(headers: unknown): [string, unknown][] {
  if (headers === undefined || headers === null) return []
  if (Array.isArray(headers))
    return headers.map(({ key, value }: { key: string; value: unknown }) => [key, value])
  return Object.entries(headers)
}

function valueOf(name: string, given: unknown): string {
  const [first, ...others] = [given].flat()
  if (others.length > 0)
    throw wrong(`The header \`${name}\` has ${others.length + 1} values.`, 'The API takes one.')
  const value =
    typeof first === 'object' && first !== null ? (first as { value?: unknown }).value : first
  if (typeof value !== 'string' || value === '')
    throw wrong(`The header \`${name}\` has no text.`, 'Give it one line of text, or leave it out.')
  return value
}

type File = {
  filename?: string | false
  content?: unknown
  encoding?: string
  contentType?: string | false
  contentDisposition?: string
  cid?: string
}

const NOT_READ = ['path', 'href', 'raw', 'headers', 'httpHeaders'] as const

function files(given: unknown): Message[] {
  if (given === undefined || given === null) return []
  if (!Array.isArray(given)) throw wrong('`attachments` is no list.', 'Give a list of files.')
  return given.map((one: File & Record<string, unknown>, at) => {
    const name = one.filename ? `\`${one.filename}\`` : `Attachment ${at + 1}`
    if (!one.filename)
      throw wrong(`${name} has no \`filename\`.`, 'Give it the name the person sees, such as `invoice.pdf`.')
    const unread = NOT_READ.find((field) => one[field] !== undefined)
    if (unread === 'path' || unread === 'href')
      throw wrong(
        `${name} names a \`${unread}\`, and the API takes the file itself.`,
        'Give the bytes: `content: await readFile(path)`, or of an address `content: Buffer.from(await (await fetch(url)).arrayBuffer())`.',
      )
    if (unread !== undefined)
      throw wrong(`${name} has \`${unread}\`, and the API has no field for it.`, 'Leave it out.')
    if (one.contentDisposition === 'inline' && !one.cid)
      throw wrong(
        `${name} is \`inline\` and has no \`cid\`.`,
        'Give it one, and show it in your html with `<img src="cid:the-name">`.',
      )
    return withoutEmpty({
      filename: one.filename,
      content: bytes(one, name),
      content_type: one.contentType || undefined,
      content_id: one.cid,
    })
  })
}

/** The bytes of a file in base64. As with Nodemailer a text is the file itself, but where `encoding` says otherwise. */
function bytes({ content, encoding }: File, name: string): string {
  if (typeof content === 'string') {
    const known = encoding === undefined || Buffer.isEncoding(encoding)
    if (!known) throw wrong(`${name} has an \`encoding\` Node does not know.`, 'Give `base64`, or leave it out.')
    const read = Buffer.from(content, (encoding ?? 'utf8') as BufferEncoding)
    if (read.length > 0) return read.toString('base64')
  }
  if (content instanceof Uint8Array && content.byteLength > 0)
    return Buffer.from(content).toString('base64')
  throw wrong(
    `${name} has no bytes in \`content\`.`,
    'Give a Buffer or a text. Read a stream first: `Buffer.concat(await Array.fromAsync(stream))`.',
  )
}

function withoutEmpty(fields: Message): Message {
  return Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        value !== '' &&
        !(typeof value === 'object' && Object.keys(value).length === 0),
    ),
  )
}
