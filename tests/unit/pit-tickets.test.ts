// Pit ticket files (PT1): reading CSV and Excel, the column choices, every row's checks and the comparison wording.
// The database repeats the checks and decides matching (tests/db/pit-tickets.test.ts).
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { excelSerialText, looksLikeXlsx, readXlsx, rowsToCsv, sheetRows, XLSX_MAX_ROWS, XlsxError } from "@/lib/files/xlsx";
import { readSheet } from "@/lib/platform/imports";
import {
  canSeePitCosts, differenceText, guessPitMapping, materialDiffers, pitFiguresDiffer, pitQuantity, pitReasonText, layoutOf, mappingFromLayout, parsePitPrice, parsePitQuantity, parsePitTime, pitKey,
  pitMappingProblems, pitTruckKey, preparePitRows, PIT_SUGGEST_TOLERANCE,
} from "@/lib/tickets/pit";

const inflate = async (d: Uint8Array) => new Uint8Array(inflateRawSync(d));

/** A minimal .xlsx (ZIP of XML parts, deflated), as Excel writes it: shared strings, a date style, a time style. */
function xlsx(parts: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const raw = Buffer.from(enc.encode(text));
    const data = deflateRawSync(raw);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}

const WORKBOOK = `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Tickets" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const RELS = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
const STYLES = `<?xml version="1.0"?><styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="h:mm AM/PM"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`;
const STRINGS = `<?xml version="1.0"?><sst><si><t>Ticket #</t></si><si><t>Truck</t></si><si><t>Net Tons</t></si><si><t>UOM</t></si><si><t>Date</t></si><si><t>Time</t></si><si><r><t>Crushed </t></r><r><t>stone &amp; fines</t></r></si><si><t>T</t></si></sst>`;
// Row 1: a title; row 2: the column names; rows 3-4: tickets (a date number styled as a date, a time fraction, a number
// Excel saved as 22.399999999999999, an inline string, a ticket number stored as a number).
const SHEET = `<?xml version="1.0"?><worksheet><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>North Quarry ticket report</t></is></c></row>
<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="s"><v>2</v></c><c r="D2" t="s"><v>3</v></c><c r="E2" t="s"><v>4</v></c><c r="F2" t="s"><v>5</v></c><c r="G2" t="inlineStr"><is><t>Product</t></is></c></row>
<row r="3"><c r="A3"><v>100045</v></c><c r="B3" t="inlineStr"><is><t>T-12</t></is></c><c r="C3"><v>22.399999999999999</v></c><c r="D3" t="s"><v>7</v></c><c r="E3" s="1"><v>46329</v></c><c r="F3" s="2"><v>0.3194444444</v></c><c r="G3" t="s"><v>6</v></c></row>
<row r="5"><c r="A5" t="str"><v>100046</v></c><c r="B5" t="inlineStr"><is><t>T 14</t></is></c><c r="C5"><v>19</v></c><c r="D5" t="s"><v>7</v></c><c r="E5" s="1"><v>46330</v></c></row>
</sheetData></worksheet>`;

describe("reading an Excel workbook (.xlsx)", () => {
  it("reads the first sheet as the spreadsheet shows it, and finds the column names below a title", async () => {
    const bytes = xlsx({ "xl/workbook.xml": WORKBOOK, "xl/_rels/workbook.xml.rels": RELS, "xl/styles.xml": STYLES, "xl/sharedStrings.xml": STRINGS, "xl/worksheets/sheet1.xml": SHEET });
    expect(looksLikeXlsx(bytes)).toBe(true);
    const rows = await readXlsx(bytes, inflate);
    expect(rows[2]).toEqual(["100045", "T-12", "22.4", "T", "2026-11-03", "07:40", "Crushed stone & fines"]);
    expect(rows[3]).toEqual([]); // the blank row 4 stays, so row numbers match Excel
    expect(rows[4]).toEqual(["100046", "T 14", "19", "T", "2026-11-04"]);
    const sheet = readSheet(rowsToCsv(rows));
    expect(sheet.table[0]).toEqual(["Ticket #", "Truck", "Net Tons", "UOM", "Date", "Time", "Product"]);
    expect(sheet.rowNumbers).toEqual([2, 3, 5]);
    expect(sheet.skipped).toEqual(["North Quarry ticket report"]);
  });

  it("refuses what it cannot read, in plain words", async () => {
    await expect(readXlsx(new TextEncoder().encode("Ticket,Truck\n1,2"), inflate)).rejects.toBeInstanceOf(XlsxError);
    await expect(readXlsx(xlsx({ "docProps/app.xml": "<x/>" }), inflate)).rejects.toThrow(/no Excel sheet/);
  });

  it("refuses unclosed tags in linear time (security review 2026-11-28: no lazy regular expressions)", () => {
    const size = 200 * 1024;
    const hostile = [
      "<row>".repeat(size / 5),
      `<row r="1">${"<c r=\"A1\"><v>1".repeat(size / 16)}`,
      `<row r="1"><c r="A1" t="inlineStr"><is>${"<t>x".repeat(size / 4)}</is></c></row>`,
      `<row r="1"><c r="A1" t="inlineStr"><is><t>a</t>${"<rPh>".repeat(size / 5)}</is></c></row>`,
    ];
    for (const xml of hostile) {
      const started = performance.now();
      expect(() => sheetRows(xml)).toThrow(XlsxError);
      expect(performance.now() - started, xml.slice(0, 30)).toBeLessThan(100);
    }
  });

  it("reads self-closing rows without swallowing the next row", () => {
    const xml = `<sheetData><row r="1"/><row r="2" spans="1:2"><c r="A2" t="inlineStr"><is><t>x</t></is></c><c r="B2"><v>3</v></c></row><row r="3" spans="1:2" /><row r="4"><c r="C4" t="b"><v>1</v></c></row></sheetData>`;
    expect(sheetRows(xml)).toEqual([[], ["x", "3"], [], ["", "", "TRUE"]]);
    // A <rowBreaks> element is not a row.
    expect(sheetRows(`<rowBreaks count="1"><brk id="5"/></rowBreaks><row r="1"><c r="A1"><v>7</v></c></row>`)).toEqual([["7"]]);
  });

  it("enforces the row limit on the rows read, not only on their numbers", () => {
    expect(sheetRows("<row/>".repeat(XLSX_MAX_ROWS))).toHaveLength(XLSX_MAX_ROWS);
    // Rows without numbers (or all numbered 1) still count.
    expect(() => sheetRows("<row/>".repeat(XLSX_MAX_ROWS + 1))).toThrow(/more than 20,000 rows/);
    expect(() => sheetRows(`<row r="1"/>`.repeat(XLSX_MAX_ROWS + 1))).toThrow(/more than 20,000 rows/);
    // A row number far ahead is refused before blank rows are added for it.
    expect(() => sheetRows(`<row r="5000000"><c r="A5000000"><v>1</v></c></row>`)).toThrow(/more than 20,000 rows/);
  });

  it("turns Excel date numbers into calendar dates and times", () => {
    expect(excelSerialText(46329, "date")).toBe("2026-11-03");
    expect(excelSerialText(46329.5, "datetime")).toBe("2026-11-03 12:00");
    expect(excelSerialText(0.75, "time")).toBe("18:00");
    expect(excelSerialText(44867, "date", true)).toBe("2026-11-03");
  });
});

describe("pit ticket columns and rows", () => {
  it("guesses the usual column names, keeps the unit apart from the truck, and leaves the price out without the costs check", () => {
    expect(guessPitMapping(["Ticket #", "Truck No", "Net Tons", "UOM", "Ship Date", "Time Out", "Product", "Price/Ton"], true))
      .toEqual(["ticket_number", "truck", "quantity", "unit", "date", "time", "material", "price"]);
    expect(guessPitMapping(["Ticket", "Unit", "Unit #", "Qty", "Date", "Price"], false)).toEqual(["ticket_number", "unit", "truck", "quantity", "date", ""]);
  });

  it("remembers a pit's layout by column name and reports what is missing", () => {
    const headers = ["Tkt", "Veh", "Wt", "U", "Day"];
    const mapping = ["ticket_number", "truck", "quantity", "unit", "date"];
    const layout = layoutOf(headers, mapping);
    expect(layout).toEqual({ Tkt: "ticket_number", Veh: "truck", Wt: "quantity", U: "unit", Day: "date" });
    // Next month's file has the columns in another order (and one renamed in capitals).
    expect(mappingFromLayout(["day", "VEH", "Tkt", "Wt", "U", "Extra"], layout, true)).toEqual(["date", "truck", "ticket_number", "quantity", "unit", ""]);
    // Columns the remembered layout does not place are still matched by their names (owner walkthrough 2026-11-29:
    // "Unit" and "Material" stayed empty); a field the layout already placed is never given twice.
    expect(mappingFromLayout(["Tkt", "Veh", "Net Tons", "Unit", "Day", "Material", "Wt"], layout, true))
      .toEqual(["ticket_number", "truck", "", "unit", "date", "material", "quantity"]);
    expect(pitMappingProblems(["ticket_number", "truck", "quantity", "", "date"])).toEqual(['Choose the column for "Unit".']);
    expect(pitMappingProblems(["ticket_number", "truck", "quantity", "unit", "date", "date"])).toEqual(['Two columns are set to "Date". Choose one.']);
  });

  it("checks every row as the database will, with the spreadsheet's row numbers", () => {
    const table = [
      ["Ticket", "Truck", "Tons", "Unit", "Date", "Time", "Price"],
      ["A-1", "12", "22.4", "t", "11/3/2026", "7:40 AM", "$11.75"],
      ["A-1", "12", "22.4", "t", "11/3/2026", "", ""],
      ["", "12", "1,022.5", "t", "11/30/2026", "", "12.345"],
      ["A-3", "14", "22.40001", "t", "45964", "noon", ""],
      ["A-4", "14", "18", "", "2024-01-01", "1940", "abc"],
    ];
    const rows = preparePitRows(table, ["ticket_number", "truck", "quantity", "unit", "date", "time", "price"], "2026-11-28", [1, 2, 3, 4, 6, 7], { withPrice: true });
    expect(rows[0]).toMatchObject({ row: 2, errors: [], data: { ticket_number: "A-1", ticket_date: "2026-11-03", ticket_time: "07:40", quantity: "22.4", price_per_unit_cents: 1175 } });
    expect(rows[1].warnings[0]).toMatch(/earlier row of this file/);
    expect(rows[2].errors).toEqual(["The ticket number is missing.", "The date 2026-11-30 is after today."]);
    expect(rows[2].data.quantity).toBe("1022.5");
    expect(rows[2].warnings[0]).toMatch(/more than two decimals/);
    expect(rows[3].row).toBe(6);
    expect(rows[3].errors.join(" ")).toMatch(/Excel date number/);
    expect(rows[3].errors.join(" ")).toMatch(/at most 3 decimals/);
    expect(rows[3].warnings[0]).toMatch(/not a time/);
    expect(rows[4].errors).toEqual(["The date 2024-01-01 is more than two years ago.", "The unit is missing (t, tons, yd…)."]);
    expect(rows[4].data.ticket_time).toBe("19:40");
    // Without the costs check no price is read at all.
    expect(preparePitRows(table, ["ticket_number", "truck", "quantity", "unit", "date", "time", "price"], "2026-11-28")[0].data.price_per_unit_cents).toBeNull();
  });

  it("reads quantities, times and prices without rounding", () => {
    expect(parsePitQuantity("22.400")).toBe("22.4");
    expect(parsePitQuantity("0")).toBeNull();
    expect(parsePitQuantity("22.4005")).toBeNull();
    expect(parsePitTime("13:05:44")).toBe("13:05");
    expect(parsePitTime("12:15 pm")).toBe("12:15");
    expect(parsePitTime("12:15 am")).toBe("00:15");
    expect(parsePitTime("2026-11-03 06:30")).toBe("06:30");
    expect(parsePitTime("25:00")).toBeNull();
    expect(parsePitPrice("$1,150.50")).toBe(115050);
    expect(parsePitPrice("11.5")).toBe(1150);
    expect(parsePitPrice("11.505")).toBe("fraction");
    expect(parsePitPrice("")).toBeNull();
  });

  it("compares ticket numbers and trucks the way the database does", () => {
    expect(pitKey(" sc-1001 ")).toBe("SC1001");
    expect(pitKey("#57 / a")).toBe("57A");
    expect(pitTruckKey("T 12")).toBe(pitTruckKey("t-12"));
    expect(PIT_SUGGEST_TOLERANCE).toBe(0.1);
  });

  it("words a difference with the pit's figure first", () => {
    expect(differenceText({ quantity: "22.400", unit_code: "ton" }, { quantity: 21.4, unit_code: "ton", entered_by_driver: true })).toBe("Pit says 22.4 t, driver entered 21.4 t");
    expect(differenceText({ quantity: 1, unit_code: "load" }, { quantity: 22, unit_code: "ton" })).toBe("Pit says 1 load, ticket says 22 t (different units: nothing is converted)");
    // Plurals (walkthrough 2026-11-29: "2 load").
    expect(pitQuantity(2, "load")).toBe("2 loads");
    expect(pitQuantity("1.000", "load")).toBe("1 load");
    expect(pitQuantity(3, "cu_yd")).toBe("3 yd");
    expect(pitQuantity(4, null, "pallets")).toBe("4 pallets");
    expect(pitFiguresDiffer({ quantity: "2.000", unit_code: "load" }, { quantity: 2, unit_code: "load" })).toBe(false);
    expect(pitFiguresDiffer({ quantity: 2, unit_code: "load" }, { quantity: 1, unit_code: "load" })).toBe(true);
    expect(differenceText({ quantity: 5, unit_code: null, unit_text: "pallets" }, { quantity: 5, unit_code: "each" })).toMatch(/^Pit says 5 pallets, ticket says 5 each \(the pit's unit is not one of yours/);
  });

  it("the costs check is FIN1's Costs and profit (costs.view, 20261120026000)", () => {
    expect(canSeePitCosts({ permissions: ["costs.view"] })).toBe(true);
    expect(canSeePitCosts({ permissions: ["billing.view"] })).toBe(false);
    expect(canSeePitCosts({ permissions: ["tickets.review", "billing.manage", "costs.manage"] })).toBe(false);
  });
});

describe("why a ticket is suggested, and the material hint (walkthrough 2026-11-29)", () => {
  it("never claims more than was found", () => {
    expect(pitReasonText("same_number_other_pit", "Asphalt Plant 2")).toBe("Same number, but this order loads at Asphalt Plant 2");
    expect(pitReasonText("same_number_other_pit", null)).toBe("Same number, but this order loads at another pit");
    expect(pitReasonText("same_number_other_day")).toBe("Same number, but delivered on another day");
    expect(pitReasonText("same_number_many")).toMatch(/^Same number, but more than one of your tickets for this load has it/);
    expect(pitReasonText("same_truck_day")).toBe("Same truck, same day, similar quantity. Suggestion only");
    for (const r of ["same_number_other_pit", "same_number_other_day", "same_truck_day", "same_number"]) expect(pitReasonText(r)).not.toMatch(/more than one/);
  });

  it("warns when the pit's material is not what the order carries, and stays quiet when either is unknown", () => {
    expect(materialDiffers("#57 Stone", ["Linehaul, Fowler → Remington"])).toBe(true);
    expect(materialDiffers("#57 stone", ["57 Stone, washed"])).toBe(false);
    expect(materialDiffers("Pea Gravel", ["Fill sand", "Pea gravel"])).toBe(false);
    expect(materialDiffers("", ["Fill sand"])).toBe(false);
    expect(materialDiffers("Fill sand", [])).toBe(false);
  });
});
