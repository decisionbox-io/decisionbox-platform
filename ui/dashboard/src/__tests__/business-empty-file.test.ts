/**
 * @jest-environment jsdom
 */
// An empty data file is caught when it is added (getting started, E2.1).
import { emptyFileMessage, fileHasNoData } from '@/lib/business/emptyFile';
import { TextDecoder, TextEncoder } from 'util';

// jsdom has neither; browsers have both.
Object.assign(globalThis, { TextDecoder, TextEncoder });

/** A zip with stored (uncompressed) entries, as a workbook is laid out. */
function zip(entries: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const parts: number[] = [];
  const central: number[] = [];
  const u16 = (a: number[], v: number) => a.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (a: number[], v: number) => a.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  let count = 0;
  for (const [name, body] of Object.entries(entries)) {
    const n = enc.encode(name);
    const d = enc.encode(body);
    const offset = parts.length;
    u32(parts, 0x04034b50); u16(parts, 20); u16(parts, 0); u16(parts, 0); u16(parts, 0); u16(parts, 0);
    u32(parts, 0); u32(parts, d.length); u32(parts, d.length); u16(parts, n.length); u16(parts, 0);
    parts.push(...n, ...d);
    u32(central, 0x02014b50); u16(central, 20); u16(central, 20); u16(central, 0); u16(central, 0); u16(central, 0); u16(central, 0);
    u32(central, 0); u32(central, d.length); u32(central, d.length); u16(central, n.length); u16(central, 0); u16(central, 0);
    u16(central, 0); u16(central, 0); u32(central, 0); u32(central, offset);
    central.push(...n);
    count++;
  }
  const cdOffset = parts.length;
  const out = [...parts, ...central];
  u32(out, 0x06054b50); u16(out, 0); u16(out, 0); u16(out, count); u16(out, count); u32(out, central.length); u32(out, cdOffset); u16(out, 0);
  return new Uint8Array(out);
}

const sheet = (rows: string[]) => `<worksheet><sheetData>${rows.join('')}</sheetData></worksheet>`;
const row = (r: number, v?: string) => (v ? `<row r="${r}"><c r="A${r}" t="s"><v>${v}</v></c></row>` : `<row r="${r}"><c r="A${r}" s="1"/></row>`);
const workbook = (rows: string[]) => new File([zip({ '[Content_Types].xml': '<Types/>', 'xl/worksheets/sheet1.xml': sheet(rows) }) as BlobPart], 'book.xlsx');

describe('an empty data file', () => {
  test('0 bytes is empty, whatever it is', async () => {
    expect(await fileHasNoData(new File([], 'empty.csv'))).toBe(true);
    expect(await fileHasNoData(new File([], 'empty.xlsx'))).toBe(true);
  });

  test('a CSV with headings and no rows is empty; one with a row is not', async () => {
    expect(await fileHasNoData(new File(['name,amount\r\n,\r\n\r\n'], 'a.csv'))).toBe(true);
    expect(await fileHasNoData(new File(['name,amount\n"x",1\n'], 'a.csv'))).toBe(false);
  });

  test('a workbook with headings and no rows is empty; one with a row is not', async () => {
    expect(await fileHasNoData(workbook([row(1, '0'), row(2)]))).toBe(true);
    expect(await fileHasNoData(workbook([row(1, '0'), row(2, '1')]))).toBe(false);
  });

  test('a file it cannot read counts as having data', async () => {
    expect(await fileHasNoData(new File(['not a zip'], 'a.xlsx'))).toBe(false);
    expect(await fileHasNoData(new File(['x'], 'notes.pdf'))).toBe(false);
  });

  test('says which file', () => {
    expect(emptyFileMessage('empty.csv')).toBe('empty.csv has no data in it. Check the file and add it again.');
  });
});
