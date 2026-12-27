/**
 * Type both login boxes and prove BOTH still hold their own value.
 *
 * Login.tsx puts the focus in the username box 150 ms after the form appears. Playwright's fill focuses a box and then
 * types, so when that timer fires in between, the password is typed into the username box. Checking each box right
 * after its own fill passed the username, filled the password again, and sent "cashier_ae2e-password": the Worker
 * answered 401, the next attempt signed in, and the spec failed later on the 401 in its API log.
 */
export type LoginBox = { fill: (value: string) => Promise<unknown>; inputValue: () => Promise<string>; focused: () => Promise<boolean> }

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

export async function typeCredentials(
  username: LoginBox,
  password: LoginBox,
  values: { username: string; password: string },
  limits: { focusMs: number; attempts: number } = { focusMs: 2_000, attempts: 30 },
): Promise<boolean> {
  // The form's own first focus is its prerequisite, like the organization. A form past it is simply typed into.
  for (const until = Date.now() + limits.focusMs; Date.now() < until && !(await username.focused().catch(() => false));) await pause(50)
  for (let attempt = 0; attempt < limits.attempts; attempt += 1) {
    try {
      if ((await username.inputValue()) !== values.username) await username.fill(values.username)
      if ((await password.inputValue()) !== values.password) await password.fill(values.password)
      if ((await username.inputValue()) === values.username && (await password.inputValue()) === values.password) return true
    } catch { /* the form is being replaced; type into the new one */ }
    await pause(200)
  }
  return false
}
