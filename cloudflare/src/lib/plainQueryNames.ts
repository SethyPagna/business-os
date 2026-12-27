import type { Context, Next } from 'hono'

// One address, one reading. The router looks a parameter up by its plain name first and only then by its decoded name, while a list
// of all parameters is always decoded: `?id=1&%69d=2` could be two different things to a check and to the code behind it. Nothing
// real writes a name that needs decoding (test-one-reading-of-an-address-pure.cjs lists who calls), so such an address is refused.
export function hasEncodedQueryName(url: string): boolean {
  const start = url.indexOf('?')
  if (start < 0) return false
  return url.slice(start + 1).split('&').some((part) => /[%+]/.test(part.split('=', 1)[0]))
}

export async function plainQueryNames(c: Context, next: Next) {
  if (hasEncodedQueryName(c.req.url)) return c.json({ error: 'This address is not valid.', code: 'query_name_refused' }, 400)
  return next()
}
