// Reading the first sheet of an Excel workbook (.xlsx), without a spreadsheet library (PT1, pit ticket files).
//
// An .xlsx file is a ZIP archive of XML files. This reads the archive's directory, inflates the few parts it needs
// (workbook, its relationships, shared strings, styles, the first sheet) with the inflate function it is given (the
// browser's DecompressionStream, or node:zlib on the server, so this file stays pure and runs in both), and returns the
// cell texts row by row, as the spreadsheet shows them: dates as YYYY-MM-DD (with " HH:MM" when the cell has a time),
// times as HH:MM, numbers as written. Formulas give their saved result. Anything it cannot read is an error with a plain
// message; it never guesses.
//
// The XML is read with a forward-only scanner (indexOf), never with lazy regular expressions over the part: a damaged
// or hostile file with unclosed tags is refused in time proportional to its size (security review 2026-11-28).

export type Inflate = (data: Uint8Array) => Promise<Uint8Array>;

export class XlsxError extends Error {}

/** An inflated part larger than this is refused (a "zip bomb" or a huge sheet). The server's inflate uses the same cap. */
export const XLSX_MAX_PART_BYTES = 8 * 1024 * 1024;
/** Rows read from the sheet, counted as they are read (the blank rows kept for row numbers count too). */
export const XLSX_MAX_ROWS = 20000;
const MAX_COLS = 200;

const DAMAGED = "The Excel file is damaged. Save it again in Excel and choose it again.";
const TOO_LARGE = "The spreadsheet is too large to read. Split it into smaller files.";

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** True when the bytes start like a ZIP archive (an .xlsx workbook). */
export function looksLikeXlsx(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

function entries(b: Uint8Array): Map<string, Entry> {
  // End of central directory: the last 0x06054b50 within the final 64 KB.
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new XlsxError("The Excel file is damaged or incomplete. Open it in Excel, save it again and choose it again.");
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  const out = new Map<string, Entry>();
  const dec = new TextDecoder("utf-8");
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || u32(b, p) !== 0x02014b50) throw new XlsxError(DAMAGED);
    const method = u16(b, p + 10);
    const compressedSize = u32(b, p + 20);
    const size = u32(b, p + 24);
    const nameLen = u16(b, p + 28);
    const extraLen = u16(b, p + 30);
    const commentLen = u16(b, p + 32);
    const offset = u32(b, p + 42);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen));
    out.set(name, { name, method, compressedSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function readPart(b: Uint8Array, all: Map<string, Entry>, name: string, inflate: Inflate): Promise<string | null> {
  const e = all.get(name);
  if (!e) return null;
  if (e.size > XLSX_MAX_PART_BYTES) throw new XlsxError(TOO_LARGE);
  const h = e.offset;
  if (u32(b, h) !== 0x04034b50) throw new XlsxError(DAMAGED);
  const start = h + 30 + u16(b, h + 26) + u16(b, h + 28);
  const raw = b.subarray(start, start + e.compressedSize);
  let data: Uint8Array;
  if (e.method === 0) data = raw;
  else if (e.method === 8) data = await inflate(raw);
  else throw new XlsxError("This Excel file uses a format Taviron cannot read. Save it as CSV UTF-8 and choose that file.");
  // The declared size can lie: the inflated size is checked too (and the inflate functions stop at the cap).
  if (data.length > XLSX_MAX_PART_BYTES) throw new XlsxError(TOO_LARGE);
  return new TextDecoder("utf-8").decode(data);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? "";
  });
}

const isNameEnd = (c: number) => c === 62 /* > */ || c === 47 /* / */ || c === 32 || c === 9 || c === 10 || c === 13;

/**
 * Each `<name …>…</name>` or `<name …/>` in xml, in order, scanning forward once (linear time, no backtracking).
 * `attrs` is the text between the name and the end of the start tag; `body` is null for a self-closing element. A start
 * tag or element left open is an error. Elements of the same name are never nested in the parts read here.
 */
export function* xmlElements(xml: string, name: string): Generator<{ attrs: string; body: string | null }> {
  const open = `<${name}`;
  const close = `</${name}>`;
  let i = xml.indexOf(open);
  while (i >= 0) {
    // A longer name (<rowBreaks>, <cols>, <sheetData>) is another element.
    if (!isNameEnd(xml.charCodeAt(i + open.length))) {
      i = xml.indexOf(open, i + open.length);
      continue;
    }
    const gt = xml.indexOf(">", i + open.length);
    if (gt < 0) throw new XlsxError(DAMAGED);
    if (xml.charCodeAt(gt - 1) === 47) {
      yield { attrs: xml.slice(i + open.length, gt - 1), body: null };
      i = xml.indexOf(open, gt + 1);
      continue;
    }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) throw new XlsxError(DAMAGED);
    yield { attrs: xml.slice(i + open.length, gt), body: xml.slice(gt + 1, end) };
    i = xml.indexOf(open, end + close.length);
  }
}

/** The first element's body ("" when self-closing), or undefined when there is none. */
function firstBody(xml: string, name: string): string | undefined {
  for (const e of xmlElements(xml, name)) return e.body ?? "";
  return undefined;
}

/** The text of every <t> inside an element (rich text runs joined), without phonetic hints (<rPh>). */
function textOf(xml: string): string {
  let clean = "";
  let i = 0;
  for (;;) {
    let at = xml.indexOf("<rPh", i);
    while (at >= 0 && !isNameEnd(xml.charCodeAt(at + 4))) at = xml.indexOf("<rPh", at + 4);
    if (at < 0) break;
    const end = xml.indexOf("</rPh>", at);
    if (end < 0) throw new XlsxError(DAMAGED);
    clean += xml.slice(i, at);
    i = end + 6;
  }
  clean += xml.slice(i);
  let out = "";
  for (const t of xmlElements(clean, "t")) out += t.body ?? "";
  return unescapeXml(out);
}

/** An attribute's value from a start tag's attribute text: ` r="A1" t="s"` → r is "A1" (never matches "ref" or "xr"). */
function attr(attrs: string, name: string): string | null {
  const key = `${name}="`;
  let i = attrs.indexOf(key);
  while (i > 0 && !/\s/.test(attrs[i - 1])) i = attrs.indexOf(key, i + key.length);
  if (i <= 0) return null;
  const end = attrs.indexOf('"', i + key.length);
  return end < 0 ? null : unescapeXml(attrs.slice(i + key.length, end));
}

// Excel's built-in number formats that show a date or a time.
const BUILTIN_DATE = new Set([14, 15, 16, 17, 22, 27, 30, 36, 50, 57]);
const BUILTIN_TIME = new Set([18, 19, 20, 21, 45, 46, 47]);

type CellKind = "date" | "time" | "datetime" | null;

function styleKinds(stylesXml: string | null): CellKind[] {
  if (!stylesXml) return [];
  const custom = new Map<number, CellKind>();
  for (const f of xmlElements(stylesXml, "numFmt")) {
    const id = Number(attr(f.attrs, "numFmtId"));
    const code = (attr(f.attrs, "formatCode") ?? "").toLowerCase().replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
    const hasDate = /[dy]/.test(code) || /m{3,}/.test(code);
    const hasTime = /h|s/.test(code);
    custom.set(id, hasDate && hasTime ? "datetime" : hasDate ? "date" : hasTime ? "time" : null);
  }
  return [...xmlElements(firstBody(stylesXml, "cellXfs") ?? "", "xf")].map((x) => {
    const id = Number(attr(x.attrs, "numFmtId") ?? "0");
    if (custom.has(id)) return custom.get(id) ?? null;
    if (id === 22) return "datetime";
    if (BUILTIN_DATE.has(id)) return "date";
    if (BUILTIN_TIME.has(id)) return "time";
    return null;
  });
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An Excel date number as the spreadsheet shows it (1900 or 1904 date system). */
export function excelSerialText(serial: number, kind: Exclude<CellKind, null>, date1904 = false): string {
  const days = Math.floor(serial);
  const minutes = Math.round((serial - days) * 24 * 60);
  const h = Math.floor(minutes / 60) % 24;
  const time = `${pad(h)}:${pad(minutes % 60)}`;
  if (kind === "time") return time;
  // 1900 system: day 1 is 1900-01-01 and Excel counts a 29 Feb 1900 that never was, so dates from March 1900 are one
  // day ahead; counting from 1899-12-30 gives the right calendar date for every date after it.
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const d = new Date(base + days * 86400000);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return kind === "datetime" && minutes > 0 ? `${date} ${time}` : date;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length && i < 4; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

function trimNumber(v: string): string {
  // Excel saves 22.4 as 22.399999999999999 at times: show what the cell shows (up to 15 significant digits).
  if (!/^-?\d+(\.\d+)?(E[+-]?\d+)?$/i.test(v)) return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  if (/E/i.test(v) && Math.abs(n) >= 1e15) return v;
  return String(Number(n.toPrecision(15)));
}

/** The first sheet of an .xlsx workbook as rows of cell texts (blank rows kept, so row numbers match Excel). */
export async function readXlsx(bytes: Uint8Array, inflate: Inflate): Promise<string[][]> {
  if (!looksLikeXlsx(bytes)) throw new XlsxError("This is not an Excel workbook (.xlsx). Choose the pit's Excel or CSV file.");
  const all = entries(bytes);
  const workbook = await readPart(bytes, all, "xl/workbook.xml", inflate);
  if (!workbook) throw new XlsxError("This file has no Excel sheet. Choose the pit's Excel or CSV file.");
  let date1904 = false;
  for (const w of xmlElements(workbook, "workbookPr")) date1904 = /^(1|true)$/.test(attr(w.attrs, "date1904") ?? "");
  let rid: string | null = null;
  for (const sh of xmlElements(workbook, "sheet")) {
    rid = attr(sh.attrs, "r:id");
    break;
  }
  const rels = (await readPart(bytes, all, "xl/_rels/workbook.xml.rels", inflate)) ?? "";
  let target = "worksheets/sheet1.xml";
  if (rid) {
    for (const rel of xmlElements(rels, "Relationship")) {
      if (attr(rel.attrs, "Id") !== rid) continue;
      const t = attr(rel.attrs, "Target");
      if (t) target = t.replace(/^\/?xl\//, "").replace(/^\//, "");
      break;
    }
  }
  const sheet = await readPart(bytes, all, `xl/${target}`, inflate);
  if (!sheet) throw new XlsxError("The first sheet of the workbook could not be found. Save it again in Excel and choose it again.");
  const sharedXml = await readPart(bytes, all, "xl/sharedStrings.xml", inflate);
  const shared = sharedXml ? [...xmlElements(sharedXml, "si")].map((si) => textOf(si.body ?? "")) : [];
  const kinds = styleKinds(await readPart(bytes, all, "xl/styles.xml", inflate));
  return sheetRows(sheet, shared, kinds, date1904);
}

/** The rows of a sheet's XML (exported for the tests: limits and malformed rows without building a workbook). */
export function sheetRows(sheet: string, shared: string[] = [], kinds: CellKind[] = [], date1904 = false): string[][] {
  const rows: string[][] = [];
  const tooMany = () => new XlsxError(`The sheet has more than ${XLSX_MAX_ROWS.toLocaleString()} rows. Split it into smaller files.`);
  for (const row of xmlElements(sheet, "row")) {
    // Blank rows Excel leaves out are added back so row numbers match; every row read counts toward the limit.
    const r = Number(attr(row.attrs, "r") ?? NaN);
    if (Number.isInteger(r) && r > rows.length + 1) {
      if (r - 1 > XLSX_MAX_ROWS) throw tooMany();
      while (rows.length < r - 1) rows.push([]);
    }
    const cells: string[] = [];
    for (const c of row.body ? xmlElements(row.body, "c") : []) {
      const ref = attr(c.attrs, "r");
      const at = ref ? columnIndex(ref) : cells.length;
      if (at < 0 || at >= MAX_COLS) continue;
      const type = attr(c.attrs, "t");
      const body = c.body ?? "";
      const v = firstBody(body, "v");
      let text = "";
      if (type === "s") text = v !== undefined ? shared[Number(v)] ?? "" : "";
      else if (type === "inlineStr") text = textOf(firstBody(body, "is") ?? "");
      else if (type === "str" || type === "e") text = v !== undefined ? unescapeXml(v) : "";
      else if (type === "b") text = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else if (type === "d") text = v !== undefined ? unescapeXml(v).replace("T", " ").replace(/:\d{2}(\.\d+)?Z?$/, "") : "";
      else if (v !== undefined) {
        const kind = kinds[Number(attr(c.attrs, "s") ?? "0")] ?? null;
        const n = Number(v);
        text = kind && Number.isFinite(n) && n >= 0 && n < 2958466 ? excelSerialText(n, kind, date1904) : trimNumber(unescapeXml(v));
      }
      while (cells.length < at) cells.push("");
      cells[at] = text;
    }
    rows.push(cells);
    if (rows.length > XLSX_MAX_ROWS) throw tooMany();
  }
  return rows;
}

/** Rows as CSV text (every cell quoted when needed), so the same CSV reader finds the column names and row numbers. */
export function rowsToCsv(rows: string[][]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return rows.map((r) => r.map(cell).join(",")).join("\n");
}

/** The browser's inflate (deflate-raw), for reading .xlsx in the page; stops at the part cap. */
export const browserInflate: Inflate = async (data) => {
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > XLSX_MAX_PART_BYTES) {
      await reader.cancel();
      throw new XlsxError(TOO_LARGE);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};
