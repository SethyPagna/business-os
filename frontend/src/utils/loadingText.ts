export function loadingWithEllipsis(text: string): string {
  return `${text.replace(/[.…\s]+$/, '')}...`
}
