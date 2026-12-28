import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { APIError, type SendEmailOptions } from 'payload'
import { galantisAdapter, type GalantisAdapterArgs, type GalantisErrorData } from '../dist/index.js'
import { error, standIn } from './stand-in.ts'

let api: Awaited<ReturnType<typeof standIn>>
let warned: string[] = []
before(async () => {
  api = await standIn('payload')
})
after(() => api.close())
beforeEach(() => {
  api.calls.length = 0
  api.next.length = 0
  warned = []
})

const payload = { logger: { warn: (text: string) => void warned.push(text) } } as never
const adapter = (args: Partial<GalantisAdapterArgs> = {}) =>
  galantisAdapter({
    apiKey: 'gk_test',
    defaultFromAddress: 'hello@news.yourshop.com',
    defaultFromName: 'Your Shop',
    baseUrl: api.baseUrl,
    ...args,
  })({ payload })
const reset: SendEmailOptions = {
  to: 'ada@example.com',
  subject: 'Choose a new password',
  html: '<p>Choose a new password.</p>',
}
const send = (more: SendEmailOptions = {}, args: Partial<GalantisAdapterArgs> = {}) =>
  adapter(args).sendEmail({ ...reset, ...more })
const body = () => api.calls[0]?.body

const isError = (status: number, code: string, words: RegExp) => (thrown: unknown) => {
  assert.ok(thrown instanceof APIError, String(thrown))
  assert.match(thrown.message, words)
  assert.equal(thrown.status, status)
  assert.equal((thrown.data as GalantisErrorData).code, code)
  // A visitor of the site reads "Something went wrong", and your log the reason.
  assert.equal(thrown.isPublic, false)
  return true
}

test('an email of Payload goes with the default sender, and gives its id', async () => {
  const { id } = await send()
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(body(), {
    channel: 'email',
    to: 'ada@example.com',
    from: 'Your Shop <hello@news.yourshop.com>',
    subject: 'Choose a new password',
    html: '<p>Choose a new password.</p>',
    category: 'transactional',
  })
})

test('the adapter says its name and its sender to Payload', () => {
  const { name, defaultFromAddress, defaultFromName } = adapter()
  assert.deepEqual([name, defaultFromAddress, defaultFromName], ['galantis', 'hello@news.yourshop.com', 'Your Shop'])
})

describe('without a key', () => {
  test('the app starts and says so, and an email is an error', async () => {
    const one = adapter({ apiKey: undefined })
    assert.match(warned[0] ?? '', /GALANTIS_API_KEY/)
    await assert.rejects(one.sendEmail(reset), isError(500, 'key_missing', /GALANTIS_API_KEY/))
    assert.equal(api.calls.length, 0)
  })
})

describe('who it is for', () => {
  test('a name before the address stays out of `to`, and a comma in it parts nothing', async () => {
    await send({ to: '"Lovelace, Ada" <ada@example.com>' })
    assert.equal(body()?.to, 'ada@example.com')
  })
  test('an object and a list of one are one person', async () => {
    await send({ to: [{ name: 'Ada', address: 'ada@example.com' }] })
    assert.equal(body()?.to, 'ada@example.com')
  })
  test('two people in `to` are an error, and nobody gets it', async () => {
    for (const to of ['ada@example.com, sam@example.com', ['ada@example.com', 'sam@example.com']])
      await assert.rejects(send({ to }), isError(400, 'email_invalid', /2 people in `to`.*once for each person/))
    assert.equal(api.calls.length, 0)
  })
  test('nobody in `to` is an error', async () => {
    await assert.rejects(send({ to: '' }), isError(400, 'email_invalid', /nobody/))
  })
  test('too many copies are an error with the way out', async () => {
    const cc = Array.from({ length: 11 }, (_, at) => `person${at}@example.com`)
    await assert.rejects(send({ cc }), isError(422, 'copies_too_many', /Name at most 10/))
  })
  test('a refused copy is named, and nobody got the email', async () => {
    await assert.rejects(
      send({ bcc: 'suppressed@example.com' }),
      isError(422, 'recipient_suppressed', /Stop sending.*the address in `\/bcc\/0`, and nobody got/),
    )
  })
  test('an email that waits for a yes of the project was taken, and is not an error', async () => {
    const { id } = await send({ to: 'approval@example.com' })
    assert.ok(id)
    assert.equal(api.calls.length, 1)
  })
  test('copies go to the API without their names', async () => {
    await send({ cc: 'Grace <grace@example.com>, sam@example.com', bcc: { name: 'Archive', address: 'archive@example.com' } })
    assert.deepEqual(body()?.cc, ['grace@example.com', 'sam@example.com'])
    assert.deepEqual(body()?.bcc, ['archive@example.com'])
  })
  test('the empty fields of a form notice are no copies', async () => {
    await send({ cc: '', bcc: '', replyTo: '' })
    assert.deepEqual(Object.keys(body() ?? {}).sort(), ['category', 'channel', 'from', 'html', 'subject', 'to'])
  })
  test('on staging every email goes to one address, and its copies to nobody', async () => {
    const only = 'delivered@test.galantisemail.com'
    await send({ cc: 'grace@example.com', bcc: 'sam@example.com' }, { overrideRecipientAddress: only })
    assert.equal(body()?.to, only)
    assert.equal(body()?.cc, undefined)
    assert.equal(body()?.bcc, undefined)
  })
})

describe('who it is from', () => {
  test('the sender and the reply address keep their names', async () => {
    await send({ from: { name: 'Shop, The', address: 'orders@yourshop.com' }, replyTo: 'Help <help@yourshop.com>' })
    assert.equal(body()?.from, '"Shop, The" <orders@yourshop.com>')
    assert.equal(body()?.reply_to, 'Help <help@yourshop.com>')
  })
  test('two reply addresses are an error', async () => {
    await assert.rejects(send({ replyTo: ['a@yourshop.com', 'b@yourshop.com'] }), isError(400, 'email_invalid', /`replyTo`/))
  })
})

describe('files', () => {
  const base64 = (text: string) => Buffer.from(text).toString('base64')

  test('a Buffer, a text and base64 arrive as the bytes they stand for', async () => {
    await send({
      attachments: [
        { filename: 'invoice.pdf', content: Buffer.from('%PDF-1.7'), contentType: 'application/pdf' },
        { filename: 'note.txt', content: 'Hello Ada' },
        { filename: 'logo.png', content: base64('picture'), encoding: 'base64', cid: 'logo' },
      ],
    })
    assert.deepEqual(body()?.attachments, [
      { filename: 'invoice.pdf', content: base64('%PDF-1.7'), content_type: 'application/pdf' },
      { filename: 'note.txt', content: base64('Hello Ada') },
      { filename: 'logo.png', content: base64('picture'), content_id: 'logo' },
    ])
  })
  for (const [what, file, words] of [
    ['a path', { filename: 'a.pdf', path: '/srv/a.pdf' }, /names a `path`.*readFile/],
    ['no name', { content: 'Hello' }, /Attachment 1 has no `filename`/],
    ['nothing in it', { filename: 'a.txt', content: '' }, /no bytes/],
    ['inline without a cid', { filename: 'a.png', content: 'x', contentDisposition: 'inline' }, /cid:/],
    ['raw bytes of a part', { filename: 'a.eml', raw: 'x' }, /`raw`/],
  ] as const)
    test(`${what}: an error, and no email without its file`, async () => {
      await assert.rejects(send({ attachments: [{ ...file }] }), isError(400, 'email_invalid', words))
      assert.equal(api.calls.length, 0)
    })
})

describe('headers', () => {
  test('ours are read and do not travel, yours do', async () => {
    await send({
      headers: {
        'X-Order-Number': '1001',
        'X-Galantis-Idempotency-Key': 'order-1001-shipped',
        'X-Galantis-Category': 'authentication',
        'X-Galantis-Tag-kind': 'order',
      },
      inReplyTo: '<one@yourshop.com>',
      references: ['<one@yourshop.com>', '<two@yourshop.com>'],
      priority: 'high',
    })
    assert.equal(api.calls[0]?.headers['idempotency-key'], 'order-1001-shipped')
    assert.equal(body()?.category, 'authentication')
    assert.deepEqual(body()?.tags, [{ name: 'kind', value: 'order' }])
    assert.deepEqual(body()?.headers, {
      'X-Order-Number': '1001',
      'In-Reply-To': '<one@yourshop.com>',
      References: '<one@yourshop.com> <two@yourshop.com>',
      Importance: 'high',
    })
  })
  test('a list of headers is read too', async () => {
    await send({ headers: [{ key: 'X-Order-Number', value: '1001' }] })
    assert.deepEqual(body()?.headers, { 'X-Order-Number': '1001' })
  })
  for (const [what, headers, words] of [
    ['a wrong name of ours', { 'X-Galantis-Key': 'order-1001' }, /no header of this adapter/],
    ['a key that is too short', { 'X-Galantis-Idempotency-Key': '1001' }, /8 to 128/],
    ['one header with two values', { 'X-Order-Number': ['1', '2'] }, /2 values/],
  ] as const)
    test(`${what}: an error`, async () => {
      await assert.rejects(send({ headers: { ...headers } as never }), isError(400, 'email_invalid', words))
      assert.equal(api.calls.length, 0)
    })
})

test('a field of Nodemailer the API does not have is named, with another way', async () => {
  await assert.rejects(
    send({ icalEvent: { content: 'BEGIN:VCALENDAR' } }),
    isError(400, 'email_invalid', /`icalEvent`.*email-nodemailer/),
  )
  await assert.rejects(send({ html: undefined }), isError(400, 'email_invalid', /no words/))
  assert.equal(api.calls.length, 0)
})

describe('an email that did not go', () => {
  test('a refusal is an error, though the API answers 202', async () => {
    await assert.rejects(
      send({ to: 'suppressed@test.galantisemail.com' }),
      isError(422, 'recipient_suppressed', /Stop sending to this address\. https:\S+recipient_suppressed\.md$/),
    )
    assert.equal(api.calls.length, 1)
  })
  test('a wrong key is said as one', async () => {
    await assert.rejects(send({}, { apiKey: 'gk_other' }), isError(401, 'unauthenticated', /Copy the key again/))
  })
  test('a page in between is no success', async () => {
    api.next.push({ status: 200, body: '<html>Welcome</html>' })
    await assert.rejects(send(), isError(502, 'answer_unreadable', /not one of the API/))
  })
  test('the API out of order is asked three times, and the error says that it can pass', async () => {
    const down = error(503, 'service_unavailable', 'maintenance', 'Try again in a moment.')
    api.next.push(down, down, down)
    await assert.rejects(send(), (thrown: unknown) => {
      isError(503, 'maintenance', /Try again/)(thrown)
      assert.equal((thrown as APIError<GalantisErrorData>).data.retryable, true)
      return true
    })
    assert.equal(api.calls.length, 3)
  })
  test('a connection that breaks after the call sends nothing twice', async () => {
    const before = api.sent()
    api.next.push('cut')
    await send()
    assert.equal(api.calls[0]?.headers['idempotency-key'], api.calls[1]?.headers['idempotency-key'])
    assert.equal(api.sent(), before + 1)
  })
  test('a job that runs again with its own key sends nothing twice', async () => {
    const before = api.sent()
    const headers = { 'X-Galantis-Idempotency-Key': 'order-1002-shipped' }
    const first = await send({ headers })
    assert.deepEqual(await send({ headers }), first)
    assert.equal(api.sent(), before + 1)
  })
})
