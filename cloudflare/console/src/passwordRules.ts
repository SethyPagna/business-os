// The console's one password guards every shop's plan, so it is held to more than a shop's.
// The shop's own rules (spaces at the ends, byte limit, leaked list) still apply before these.
export const CONSOLE_MIN_PASSWORD_LENGTH = 14
const MIN_DISTINCT_CHARACTERS = 5

// A password made of these words with only digits and signs around them is among the first guessed.
const COMMON_WORDS = [
  'password', 'passwd', 'passw', 'qwertyuiop', 'qwerty', 'asdfgh', 'zxcvbn', 'administrator', 'admin', 'owner',
  'welcome', 'letmein', 'iloveyou', 'changeme', 'secret', 'cambodia', 'flexos', 'plans', 'console', 'shop',
  'login', 'abc', 'monkey', 'dragon', 'football', 'sunshine', 'princess',
].sort((a, b) => b.length - a.length)

export function consolePasswordProblem(password: string, username: string): 'password_too_short' | 'password_known_leaked' | null {
  if (password.length < CONSOLE_MIN_PASSWORD_LENGTH) return 'password_too_short'
  const lower = password.toLowerCase()
  if (lower.includes(username.toLowerCase())) return 'password_known_leaked'
  if (new Set(lower).size < MIN_DISTINCT_CHARACTERS) return 'password_known_leaked'
  let letters = lower.replace(/[^\p{L}]/gu, '')
  for (const word of COMMON_WORDS) letters = letters.split(word).join('')
  return letters ? null : 'password_known_leaked'
}
