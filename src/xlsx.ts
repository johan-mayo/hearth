// Reads the cells of an Excel .xlsx file as text, with nothing but Node's own zlib. An .xlsx is a
// zip of XML files; only what is needed to get rows of cell values out is understood here.
// Formatting is ignored, so a date stored as a number comes out as that number (see excelDate).
import { inflateRawSync } from "node:zlib";

const MAX_ENTRY_BYTES = 30 * 1024 * 1024; // refuses a file that unpacks to something absurd
const MAX_ROWS = 50_000;

export const looksLikeXlsx = (file: Buffer) => file.length > 4 && file.readUInt32LE(0) === 0x04034b50;

/** The files inside the zip, unpacked on demand. */
function unzip(file: Buffer): Map<string, () => Buffer> {
  // The directory of entries sits at the end of the file, in front of a short trailer.
  let end = -1;
  for (let i = file.length - 22; i >= Math.max(0, file.length - 22 - 65_535); i--) {
    if (file.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("it is not a readable .xlsx file");
  const count = file.readUInt16LE(end + 10);
  let at = file.readUInt32LE(end + 16);
  const entries = new Map<string, () => Buffer>();
  for (let n = 0; n < count; n++) {
    if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw new Error("it is damaged");
    const method = file.readUInt16LE(at + 10);
    const packed = file.readUInt32LE(at + 20);
    const size = file.readUInt32LE(at + 24);
    const nameLength = file.readUInt16LE(at + 28);
    const local = file.readUInt32LE(at + 42);
    const name = file.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
    entries.set(name, () => {
      if (size > MAX_ENTRY_BYTES || packed === 0xffffffff) throw new Error("it is too large");
      const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
      const data = file.subarray(start, start + packed);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
      throw new Error("it is packed in a way that isn't supported");
    });
  }
  return entries;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) =>
  code[0] === "#" ? String.fromCodePoint(code[1]!.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1))) : (ENTITIES[code] ?? whole));
/** The text of a string item: every <t> inside it, joined (rich text splits one string across several). */
const textOf = (xml: string) => [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1]!)).join("");
const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

/** "C7" is the third column. */
function columnOf(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    if (ch < "A" || ch > "Z") break;
    n = n * 26 + ch.charCodeAt(0) - 64;
  }
  return n - 1;
}

/** Every sheet in the workbook as rows of cell text. Empty cells are empty strings. */
export function readXlsx(file: Buffer): { name: string; rows: string[][] }[] {
  const zip = unzip(file);
  const xml = (path: string) => zip.get(path)?.().toString("utf8");
  const workbook = xml("xl/workbook.xml");
  if (!workbook) throw new Error("it is not an Excel workbook");

  const strings = [...(xml("xl/sharedStrings.xml") ?? "").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]!));
  const targets = new Map([...(xml("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], "Id"), attr(m[0], "Target")]));

  return [...workbook.matchAll(/<sheet\b[^>]*>/g)].flatMap((m) => {
    const target = targets.get(attr(m[0], "r:id"));
    const sheet = target && xml(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    if (!sheet) return [];
    const rows: string[][] = [];
    for (const row of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= MAX_ROWS) break;
      const cells: string[] = [];
      for (const cell of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = attr(cell[1]!, "t");
        const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cell[2] ?? "")?.[1];
        const value = type === "inlineStr" ? textOf(cell[2] ?? "") : raw === undefined ? "" : type === "s" ? (strings[Number(raw)] ?? "") : decode(raw);
        const ref = attr(cell[1]!, "r");
        cells[ref ? columnOf(ref) : cells.length] = value.trim();
      }
      rows.push(Array.from(cells, (c) => c ?? ""));
    }
    return [{ name: decode(attr(m[0], "name") ?? ""), rows }];
  });
}

/** Excel keeps a date as a count of days. Returns YYYY-MM-DD for a number in the range of plausible dates. */
export function excelDate(value: string): string | null {
  const days = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || days < 20_000 || days > 80_000) return null; // 1954 to 2119
  return new Date(Date.UTC(1899, 11, 30) + Math.floor(days) * 86_400_000).toISOString().slice(0, 10);
}
