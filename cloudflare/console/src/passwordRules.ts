// The console's one password guards every shop's plan, so it is held to more than a shop's.
// The shop's own rules (spaces at the ends, byte limit, leaked list) still apply before these.
export const CONSOLE_MIN_PASSWORD_LENGTH = 14
const MIN_DISTINCT_CHARACTERS = 5

// A password made of these words with little but digits and signs around them is among the first guessed.
const COMMON_WORDS = [
  'password', 'passwd', 'passw', 'psswrd', 'pssw', 'qwerty', 'asdfgh', 'zxcvbn', 'administrator', 'admin', 'owner',
  'welcome', 'letmein', 'iloveyou', 'changeme', 'secret', 'cambodia', 'flexos', 'plans', 'console', 'shop',
  'login', 'abc', 'monkey', 'dragon', 'football', 'sunshine', 'princess',
  // Shop names, and the keyboard's columns.
  'leangcosmetics', 'leang', 'cosmetics', 'khshop', 'qaz', 'wsx', 'edc', 'rfv', 'tgb', 'yhn', 'ujm',
].sort((a, b) => b.length - a.length)

const MAX_LEFTOVER_LETTERS = 3
const KEY_RUNS = ['abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm']
  .flatMap((run) => [run, [...run].reverse().join('')])

// Drops every stretch of four or more letters that runs along the alphabet or a keyboard row.
function withoutRuns(letters: string): string {
  let kept = ''
  for (let at = 0; at < letters.length;) {
    let end = at
    while (end < letters.length && KEY_RUNS.some((run) => run.includes(letters.slice(at, end + 1)))) end += 1
    if (end - at >= 4) at = end
    else kept += letters[at++]
  }
  return kept
}

export function consolePasswordProblem(password: string, username: string): 'password_too_short' | 'password_known_leaked' | null {
  if (password.length < CONSOLE_MIN_PASSWORD_LENGTH) return 'password_too_short'
  const lower = password.toLowerCase()
  if (lower.includes(username.toLowerCase())) return 'password_known_leaked'
  if (new Set(lower).size < MIN_DISTINCT_CHARACTERS) return 'password_known_leaked'
  let letters = withoutRuns(lower.replace(/[^\p{L}]/gu, ''))
  for (const word of COMMON_WORDS) letters = letters.split(word).join('')
  return [...letters].length <= MAX_LEFTOVER_LETTERS ? 'password_known_leaked' : null
}
