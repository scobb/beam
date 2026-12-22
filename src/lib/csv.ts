/**
 * One CSV cell. Visitors control most exported text (/api/collect accepts any
 * path or referrer), and spreadsheets run a cell starting with one of these
 * characters as a formula, so such text gets a leading apostrophe, which
 * spreadsheets treat as "this is text". Numbers are left alone.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value == null) return ''
  if (typeof value === 'number') return String(value)
  const text = /^\s*[=+\-@]|^[\t\r\n]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
