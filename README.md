[![Galantis Engine for Payload](https://raw.githubusercontent.com/GalantisHQ/galantis-engine-payload/main/.github/cover.png)](https://www.galantis.com/engine/payload)

# Galantis Engine for Payload

[![npm version](https://img.shields.io/npm/v/@galantis/engine-payload?label=npm&color=143cff)](https://www.npmjs.com/package/@galantis/engine-payload) [![License: MIT](https://img.shields.io/badge/license-MIT-143cff)](LICENSE)

[Guide for Payload](https://www.galantis.com/engine/payload) · [Documentation](https://www.galantis.com/engine/docs) · [Get an API key](https://console.engine.galantis.com/sign-up)

The Payload email adapter of [Galantis Engine](https://www.galantis.com/engine): password resets, verifications, form notices and your own emails leave Payload through one email API. For Payload 3, on Node 22.12 and later.

- **It goes over HTTPS**, so it works where a host blocks the ports of SMTP.
- **A refusal is an error** with the reason, the way out and the page that explains it.
- **Sent once.** An email that carries your key is not sent a second time when a job runs again.
- **No other package comes with it.** It calls our API with the `fetch` of Node.

[Galantis Engine](https://www.galantis.com/engine) is one API for email and WhatsApp. [Plans and prices](https://www.galantis.com/engine/pricing)

## Install

```bash
pnpm add @galantis/engine-payload
```

Make a key in the [console](https://console.engine.galantis.com) and put it in `.env`. With a sandbox key you write to our test addresses, such as `delivered@test.galantisemail.com`, in `cc` and `bcc` too, and nothing leaves. Another address is refused with `magic_recipient_required`.

```bash
GALANTIS_API_KEY=gk_...
```

```ts
import { galantisAdapter } from '@galantis/engine-payload'
import { buildConfig } from 'payload'

export default buildConfig({
  // your collections, your database
  serverURL: 'https://yourshop.com',
  email: galantisAdapter({
    apiKey: process.env.GALANTIS_API_KEY,
    defaultFromAddress: 'hello@news.yourshop.com',
    defaultFromName: 'Your Shop',
  }),
})
```

`serverURL` is an option of Payload: the address of your app. A new project has none, and then the link in a password reset or a verification is `/admin/reset/...` with no host, and opens nothing.

| Option | What it is |
| --- | --- |
| `apiKey` | The key of your project. Without one the app starts with a warning, and each email is an error. So a machine that only builds your app needs no key |
| `defaultFromAddress`, `defaultFromName` | Who an email is from where it does not say so. The domain is one you verified with us |
| `category` | What your emails are for: `transactional` if you leave it out. The others are `authentication` and `marketing` |
| `overrideRecipientAddress` | Every email goes to this address, and its copies to nobody |
| `timeout` | Milliseconds for one attempt. 30,000 if you leave it out |
| `maxRetries` | How often a call is made again when the connection or our API fails. Twice if you leave it out |
| `baseUrl` | Another address of the API, for a test |

## Test it on your own machine

```bash
npx mocksend run -- npm run dev
```

Put your own start command behind the two dashes. You need no key. Each email that this adapter sends lands in [Mocksend by Galantis Engine](https://github.com/GalantisHQ/galantis-engine-mocksend), and nobody gets it. You read it at http://127.0.0.1:4800, with its links.

An app in a container, or in Bun or Deno, doesn't take part in this. It sends for real until you [set its address](https://github.com/GalantisHQ/galantis-engine-mocksend/blob/main/docs/connect-your-app.md).

## Send an email of your own

```ts
import { readFile } from 'node:fs/promises'
import type { GalantisSendResult } from '@galantis/engine-payload'

const sent = (await payload.sendEmail({
  to: 'ada@example.com',
  replyTo: 'help@yourshop.com',
  subject: 'Your invoice for order 1001',
  html: '<p>Thank you, Ada. Your invoice is with this email.</p>',
  attachments: [{ filename: 'invoice.pdf', content: await readFile('invoice.pdf') }],
})) as GalantisSendResult
```

`sent.id` is the id of the message. Your webhooks and the console know it by this.

## What goes through

| In Payload | What happens |
| --- | --- |
| `to` | One person. Two are an error: call `payload.sendEmail` once for each. The API takes the address, so a name before it doesn't travel |
| `cc`, `bcc` | Go as plain addresses, at most 10 together. Each copy counts as an email of its own. If one address is refused, nobody gets the email, and the error says which one |
| A form of the form builder | One person in **Email To**. With two the form is saved, the visitor sees no error and nobody gets the notice: your log says so |
| `from`, `replyTo` | One address each, with or without a name |
| `attachments` | `content` as a Buffer or a text, with `encoding: 'base64'` where it is base64. Up to 20 files, 10 MB together |
| A `path` in `attachments` | An error: we take the file and no address of it. Read it first with `readFile` |
| `cid` | A picture in your html: `<img src="cid:logo">` |
| `headers` | Names that start with `X-`, with one value each |
| `inReplyTo`, `references`, `priority` | Go as the headers `In-Reply-To`, `References` and `Importance` |
| Another field of Nodemailer, such as `icalEvent` | An error that names it |

Nothing is left out in silence: an email goes as you wrote it, or it doesn't go and says why.

Three headers are for us, and the person who gets the email doesn't see them:

| Header | What it does |
| --- | --- |
| `X-Galantis-Idempotency-Key` | Names this email, in 8 to 128 signs. We send it once in 24 hours |
| `X-Galantis-Category` | What this one email is for, such as `authentication` for a sign-in code |
| `X-Galantis-Tag-<name>` | A label you find the email by |

## In a job that can run again

Give the email a key, and stop when we refused it. A connection that broke is worth another run. `JobCancelledError` is in Payload 3.80 and not in 3.60: there, throw the error as it is. Run `payload generate:types` after you add the task to `jobs.tasks`: before that TypeScript doesn't know its input.

```ts
import type { GalantisErrorData } from '@galantis/engine-payload'
import { APIError, JobCancelledError, type TaskConfig } from 'payload'

export const orderShipped: TaskConfig<'orderShipped'> = {
  slug: 'orderShipped',
  retries: 3,
  inputSchema: [
    { name: 'to', type: 'email', required: true },
    { name: 'order', type: 'text', required: true },
  ],
  handler: async ({ input, req }) => {
    try {
      await req.payload.sendEmail({
        to: input.to,
        subject: `Your order ${input.order} is on its way`,
        text: 'It left our shop today.',
        headers: { 'X-Galantis-Idempotency-Key': `order-${input.order}-shipped` },
      })
    } catch (error) {
      if (!(error instanceof APIError)) throw error
      const { retryable } = error.data as GalantisErrorData
      throw retryable ? error : new JobCancelledError(error.message)
    }
    return { output: {} }
  },
}
```

## When an email does not go

The adapter throws an `APIError` of Payload. Its message stands in your log:

```text
Email not sent. recipient_suppressed: These e-mails to this address are stopped. Stop sending them: trying again does not change that. https://www.galantis.com/engine/messaging/errors/recipient_suppressed.md
```

`error.data` holds `code`, `fix`, `docsUrl`, `id` and `retryable`. A visitor of your site gets "Something went wrong." and not the reason, unless `debug` is on. If the email of a new account doesn't go, SQLite keeps the account all the same: ask that person to use another address, or send it again from your code.

After you did what the line says, use a new key. The old one gives the same answer for 24 hours.

## On staging

`NODE_ENV` is `production` on staging too, so use a variable of your own:

```ts
overrideRecipientAddress:
  process.env.APP_STAGE === 'live' ? undefined : 'delivered@test.galantisemail.com',
```

That address plays a delivery, and nobody gets anything. `bounced@test.galantisemail.com` plays a bounce.

## Why not SMTP?

Payload's own `@payloadcms/email-nodemailer` sends over SMTP. This adapter sends over HTTPS. So your email also leaves from a host that blocks the mail ports, and your code can read why an email was refused.

## Work on the package

`npm install`, then `npm test`. The tests run against a server on your own machine.

## Documentation and help

- [Galantis Engine for Payload](https://www.galantis.com/engine/payload): how it works, with examples
- [Documentation](https://www.galantis.com/engine/docs) and [every error with its fix](https://www.galantis.com/engine/messaging/errors)
- For AI assistants and coding agents: [llms.txt](https://www.galantis.com/engine/llms.txt). Every page of the documentation is also there as Markdown: add `.md` to its address
- Questions: support@galantis.com, or [an issue on GitHub](https://github.com/GalantisHQ/galantis-engine-payload/issues)

## License

[MIT](LICENSE). Galantis is a trade name of DigiFist BV, Antwerp, Belgium. Payload is a trademark of its owner. This package is made by Galantis, not by Payload.
