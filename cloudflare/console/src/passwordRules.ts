// The console's one password guards every shop's plan, so it is held to more than a shop's.
// The shop's own rules (spaces at the ends, byte limit, leaked list) still apply before these.
// It asks for no kinds of character: long, not common, no shop or own name, no character four times
// in a row, and six different ones or more.
export const CONSOLE_MIN_PASSWORD_LENGTH = 14

const SHOP_NAMES = ['flexos', 'leang', 'khshop', 'bmshop']
const REPEATED = /(.)\1{3}/u
const MIN_DIFFERENT = 6

// The words common passwords are made of.
const COMMON_WORDS = [
  'password', 'passwd', 'passw', 'psswrd', 'pssw', 'qwerty', 'asdfgh', 'zxcvbn', 'administrator', 'admin', 'owner',
  'welcome', 'letmein', 'iloveyou', 'changeme', 'secret', 'cambodia', 'phnompenh', 'angkor', 'samsung', 'iphone',
  'plans', 'console', 'shop', 'cosmetics', 'login', 'abc', 'monkey', 'dragon', 'football', 'sunshine', 'princess',
  // The keyboard's columns.
  'qaz', 'wsx', 'edc', 'rfv', 'tgb', 'yhn', 'ujm',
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

// Common: common words or keyboard runs with a few letters and any digits and signs around
// them, or nothing but digits that count along, as 12345678901234 does.
function isCommon(lower: string): boolean {
  const all = lower.replace(/[^\p{L}]/gu, '')
  if (!all) {
    const digits = [...lower.replace(/\D/g, '')]
    return digits.length >= 8 && digits.every((digit, i) => !i || (Number(digit) + 10 - Number(digits[i - 1])) % 10 === 1)
  }
  let letters = withoutRuns(lower.replace(/[^\p{L}]/gu, ''))
  for (const word of COMMON_WORDS) letters = letters.split(word).join('')
  return letters.length < all.length && [...letters].length <= MAX_LEFTOVER_LETTERS
}

export function consolePasswordProblem(password: string, username: string): 'password_too_short' | 'password_known_leaked' | null {
  if (password.length < CONSOLE_MIN_PASSWORD_LENGTH) return 'password_too_short'
  const lower = password.toLowerCase()
  const name = [username.toLowerCase(), ...SHOP_NAMES].some((word) => lower.includes(word))
  // A Set of a string holds code points.
  if (REPEATED.test(lower) || name || isCommon(lower) || new Set(lower).size < MIN_DIFFERENT) return 'password_known_leaked'
  return null
}
