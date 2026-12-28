/** One address of an email, with the name that stands before it where there is one. */
export type Address = { address: string; name?: string | undefined }

/**
 * The addresses in what a program writes in `to`, `cc`, `bcc` or `replyTo`: a text such as
 * `Ada <ada@example.com>, sam@example.com`, an object, or a list of both.
 */
export function addressesOf(given: unknown): Address[] {
  if (given === undefined || given === null) return []
  if (Array.isArray(given)) return given.flatMap(addressesOf)
  if (typeof given === 'object') {
    const { address, name } = given as { address?: unknown; name?: unknown }
    return typeof address === 'string' && address.trim() !== ''
      ? [{ address: address.trim(), name: typeof name === 'string' && name !== '' ? name : undefined }]
      : []
  }
  return apart(String(given)).map(read)
}

/** The parts between the commas, but for a comma inside quotes or angle brackets. */
function apart(text: string): string[] {
  const parts = ['']
  let quoted = false
  let bracketed = false
  for (let at = 0; at < text.length; at += 1) {
    const sign = text.charAt(at)
    if (quoted && sign === '\\') {
      parts.push(`${parts.pop()}${sign}${text.charAt(at + 1)}`)
      at += 1
      continue
    }
    if (sign === '"') quoted = !quoted
    else if (!quoted && sign === '<') bracketed = true
    else if (!quoted && sign === '>') bracketed = false
    if ((sign === ',' || sign === ';') && !quoted && !bracketed) parts.push('')
    else parts.push(`${parts.pop()}${sign}`)
  }
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

function read(part: string): Address {
  const found = /^(.*)<([^<>]*)>$/s.exec(part)
  if (found === null) return { address: part }
  const said = (found[1] ?? '').trim()
  const name = /^".*"$/s.test(said) ? said.slice(1, -1).replace(/\\(.)/gs, '$1') : said
  return { address: (found[2] ?? '').trim(), name: name === '' ? undefined : name }
}

/** An address as an email writes it. A name with a sign of its own goes in quotes. */
export function written({ address, name }: Address): string {
  if (name === undefined) return address
  const plain = /^[^"\\(),.:;<>@[\]]+$/.test(name)
  return `${plain ? name : `"${name.replace(/["\\]/g, '\\$&')}"`} <${address}>`
}
