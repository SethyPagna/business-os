// A phone typed on a Khmer keyboard stays in the box, in 0-9, with the caret after the same digit.
import assert from 'node:assert/strict'
import { formatPhoneInputEdit, formatPhoneInputValue } from '../src/utils/phoneInput.ts'

assert.equal(formatPhoneInputValue('០១២ ៣៤៥ ៦៧៨'), '012 345 678')
assert.equal(formatPhoneInputValue('០១២ 345 678'), '012 345 678')
assert.equal(formatPhoneInputValue('+៨៥៥ 12 345 678'), '+855 12 345 678')
assert.equal(formatPhoneInputEdit('០១២៣', 4).selectionStart, 5)
console.log('PASS Khmer digits stay in the phone box')
