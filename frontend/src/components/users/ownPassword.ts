// A change that hands over an administrator account needs the password of the administrator who makes it (the Worker's
// routes/users.ts refuseWithoutOwnPassword). The page does not repeat that rule: it sends the change as it is, and only when
// the Worker answers current_password_required does it ask and send the same change again. A refused change saved nothing.
type Tr = (key: string, fallback: string) => string
type Send<T> = (own: { currentPassword?: string }) => Promise<T>
type Attempt = (password: string) => Promise<string | null>

const codeOf = (value: unknown) => (value && typeof value === 'object' ? (value as { code?: unknown }).code : null)

const REFUSALS: Record<string, string> = {
  current_password_required: 'Enter your current password to confirm. No data was changed.',
  incorrect_password: 'The current password is not correct. No data was changed.',
  current_password_rate_limited: 'Too many tries. Wait 15 minutes.',
}

/** The sentence for a refused password, or null when the answer is about something else. */
export function ownPasswordRefusal(value: unknown, tr: Tr): string | null {
  const code = codeOf(value)
  return typeof code === 'string' && Object.hasOwn(REFUSALS, code) ? tr(code, REFUSALS[code]) : null
}

/** Answers null when the person closed the question: nothing was saved. Every other failure is thrown or returned as before. */
export async function sendWithOwnPassword<T>(send: Send<T>, ask: (attempt: Attempt) => Promise<boolean>, tr: Tr): Promise<T | null> {
  let answer: T | null = null
  try {
    answer = await send({})
    if (codeOf(answer) !== 'current_password_required') return answer
  } catch (error) {
    if (codeOf(error) !== 'current_password_required') throw error
  }
  let failure: unknown = null
  const answered = await ask(async (currentPassword) => {
    try {
      answer = await send({ currentPassword })
      return ownPasswordRefusal(answer, tr)
    } catch (error) {
      const refusal = ownPasswordRefusal(error, tr)
      if (!refusal) failure = error
      return refusal
    }
  })
  if (!answered) return null
  if (failure) throw failure
  return answer
}
