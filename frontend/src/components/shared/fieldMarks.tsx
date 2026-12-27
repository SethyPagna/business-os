/** A needed input that is empty or wrong: a red rectangle on a light red ground, the text still dark and readable (owner, 23 and 24 Dec). */
export const INVALID_INPUT_CLASS = '!border-red-600 !bg-red-50 !text-gray-900 ring-2 ring-red-500 dark:!bg-red-950 dark:!text-red-50'

/** The red asterisk after the name of a needed field (owner, 26 Dec). Screen readers hear aria-required on the input instead. */
export function RequiredMark({ show = true }: { show?: boolean }) {
  return show ? <span aria-hidden="true" data-required-mark="" className="ml-0.5 text-red-600 dark:text-red-400">*</span> : null
}
