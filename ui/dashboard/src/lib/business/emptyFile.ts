// Whether a data file has nothing in it (getting started, E2.1): 0 bytes,
// or headings with no rows under them. It is checked in the browser when the
// file is added, because the server never opens an upload (it is read later,
// in the sandbox). When the file cannot be read here, it counts as having
// data, so the check never stops a good file.

const CSV_PEEK = 256 * 1024;
const SHEET_MAX = 5 * 1024 * 1024;

function readBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(blob);
  });
}

/** A line with something in it besides separators and quotes. */
const filled = (line: string) => /[^\s,;|"'\t]/.test(line);

function csvEmpty(text: string, whole: boolean): boolean {
  const lines = text.split(/\r\n|\n|\r/).filter(filled).length;
  // Part of a large file with one line or less in it: no way to tell.
  return whole && lines <= 1;
}

async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return readBytes(await new Response(stream).blob());
}

/** Rows with a value in them, in one sheet's XML. */
function filledRows(xml: string): number {
  return xml.split('<row').slice(1).filter((row) => /<(v|t)[\s>]/.test(row)).length;
}

/** An xlsx/xlsm (a zip) whose every sheet has one filled row or none; null when it cannot be told. */
async function workbookEmpty(bytes: Uint8Array): Promise<boolean | null> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  let sheets = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return null;
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
    if (!/^xl\/worksheets\/[^/]+\.xml$/.test(name)) continue;
    sheets++;
    // A big sheet has rows in it.
    if (compressed > SHEET_MAX || local + 30 > bytes.length) return false;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = bytes.subarray(start, start + compressed);
    const data = method === 0 ? raw : method === 8 ? await inflate(raw) : null;
    if (!data) return null;
    if (filledRows(decoder.decode(data)) > 1) return false;
  }
  return sheets > 0 ? true : null;
}

export async function fileHasNoData(file: File): Promise<boolean> {
  if (file.size === 0) return true;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  try {
    if (ext === 'csv') {
      const bytes = await readBytes(file.slice(0, CSV_PEEK));
      return csvEmpty(new TextDecoder().decode(bytes), file.size <= CSV_PEEK);
    }
    if (ext === 'xlsx' || ext === 'xlsm') {
      return (await workbookEmpty(await readBytes(file))) === true;
    }
  } catch {
    // Unreadable here: the reader on the server says what is wrong with it.
  }
  return false;
}

export const emptyFileMessage = (name: string) => `${name} has no data in it. Check the file and add it again.`;
