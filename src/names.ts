/**
 * A name fit for the page: as the bank or the household wrote it, less anything that could be part
 * of an account number (a masked ending such as "***1234" or "xx1234", or four or more digits in a row),
 * and less the "#" such a number leaves behind at the end.
 */
export function plainName(name: string, otherwise = "Unnamed"): string {
  const clean = name.replace(/[*•…]+\s?\d+/g, " ").replace(/(^|[^a-z])x+\d{4,}/gi, "$1").replace(/\d{4,}/g, " ").replace(/\s+/g, " ").trim().replace(/ #$/, "");
  return /[^\s#*\-–.,:()]/.test(clean) ? clean : otherwise;
}
