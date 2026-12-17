import path from 'node:path';
import PDFDocument from 'pdfkit';
import { env } from '../config/env';

/*
 * The panel's lists as PDF files, made on the server like their Excel workbooks. Two layouts:
 *  - a list (A4 landscape): one table or more, a row per record, its heading repeated on every page;
 *  - details (A4 portrait): a block per record (a student), every field as "label: value", a block never split over two pages
 *    unless it is longer than a page.
 * Every page has the title, the day and time of the download and "Page n of N". The text is set in Noto Sans Devanagari (SIL
 * Open Font License, src/assets/fonts), which has the Latin letters too, so Marathi names read as they are written.
 */
export const PDF_MIME = 'application/pdf';

const FONTS = path.join(__dirname, '..', 'assets', 'fonts');
const REGULAR = path.join(FONTS, 'NotoSansDevanagari-Regular.ttf');
const BOLD = path.join(FONTS, 'NotoSansDevanagari-Bold.ttf');

/* The most rows of a list, and the most records of details, one file holds: past them, narrow the filters. */
export const PDF_MAX_ROWS = 10_000;
export const PDF_MAX_RECORDS = 3_000;
export const PDF_TOO_LARGE = 'There are too many rows for one PDF file. Narrow the filters and export again.';

const MISSING = '-';
/* A cell of a list shows this much at most (a long note); the Excel workbook has it whole. */
const CELL_MAX = 400;

export interface PdfHead {
  title: string;
  /* Lines under the title: the filters in force, the batch, …; none when empty. */
  lines?: string[];
}
export interface PdfColumn {
  label: string;
  /* How wide, against the other columns; by default as wide as its texts (within limits). */
  weight?: number;
  /*
   * A text the column always shows on one line, e.g. a date ('00/00/0000') or a heading word ('Students'): the column is at
   * least that wide, the space taken from the columns without one. Without it a date can break ("14/12/20" over "26").
   */
  fit?: string;
  /*
   * Its texts keep their line breaks ("COEP Approved – 20/01/2027, 14:35" over "Sarthi / Head Office: 12/30"); every other
   * column shows a text on as many lines as its width needs. The spaces of each line are still made one, a no-break space kept.
   */
  lines?: boolean;
}
export interface PdfTable {
  /* A heading over the table, when the file has more than one. */
  heading?: string;
  columns: PdfColumn[];
  rows: string[][];
}
export interface PdfList extends PdfHead {
  tables: PdfTable[];
}
export interface PdfSection {
  title: string;
  fields: [string, string][];
}
export interface PdfRecord {
  heading: string;
  sub?: string;
  sections: PdfSection[];
}
export interface PdfDetails extends PdfHead {
  records: PdfRecord[];
}

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.APP_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/* When the file was made, where the program is run: DD/MM/YYYY HH:MM. */
function madeAt(at: Date): string {
  const p = Object.fromEntries(clock.formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

const shown = (v: string | null | undefined, lines = false) => {
  const t = lines
    ? (v ?? '')
        .split('\n')
        .map((l) => l.replace(/[^\S\u00a0]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
    : (v ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return MISSING;
  return [...t].length > CELL_MAX ? `${[...t].slice(0, CELL_MAX - 1).join('')}…` : t;
};

type Doc = PDFKit.PDFDocument;

function open(head: PdfHead, layout: 'landscape' | 'portrait'): { doc: Doc; done: Promise<Buffer> } {
  const doc = new PDFDocument({
    size: 'A4',
    layout,
    margins: { top: 34, bottom: 34, left: 28, right: 28 },
    bufferPages: true,
    info: { Title: head.title, Creator: 'IPP portal', Producer: 'IPP portal' },
  });
  doc.registerFont('R', REGULAR);
  doc.registerFont('B', BOLD);
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

/* The title and its lines at the top of the first page. */
function heading(doc: Doc, head: PdfHead, at: Date, count: string) {
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  doc.font('B').fontSize(13).fillColor('#111').text(head.title, doc.page.margins.left, doc.page.margins.top, { width });
  doc.font('R').fontSize(8).fillColor('#444');
  for (const line of head.lines ?? []) if (line.trim()) doc.text(line, { width });
  doc.text(`Downloaded on ${madeAt(at)} · ${count}`, { width });
  doc.fillColor('#111');
  doc.moveDown(0.6);
}

/* "Page n of N" and the title at the foot of every page. */
function footers(doc: Doc, title: string) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const { left, right, bottom } = doc.page.margins;
    const width = doc.page.width - left - right;
    const y = doc.page.height - bottom + 10;
    doc.page.margins.bottom = 0;
    doc.font('R').fontSize(7).fillColor('#666');
    doc.text(title, left, y, { width: width * 0.75, lineBreak: false, ellipsis: true });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, left, y, { width, align: 'right', lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
  doc.fillColor('#111');
}

const bottomOf = (doc: Doc) => doc.page.height - doc.page.margins.bottom;

const PAD = 2.5;

/*
 * The columns' widths: by weight, or as wide as their texts (the first rows), each at least a little. A column with a fit text is
 * then at least as wide as that text (in bold, the wider of the two fonts, at the table's size), and the columns without one
 * share what is left in the same proportions. When the fit columns would take most of the page (60%), the widths stay by
 * weight alone. Exported for its test.
 */
export function widthsOf(doc: Doc, table: PdfTable, width: number, size: number): number[] {
  const sample = table.rows.slice(0, 300);
  const weights = table.columns.map((c, i) => {
    if (c.weight) return c.weight;
    const longest = Math.max([...c.label].length * 0.8, ...sample.flatMap((r) => shown(r[i], c.lines).split('\n').map((l) => [...l].length)));
    return Math.min(Math.max(longest, 3), 36);
  });
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const byWeight = weights.map((w) => (w / sum) * width);
  if (!table.columns.some((c) => c.fit)) return byWeight;
  doc.font('B').fontSize(size);
  const least = table.columns.map((c) => (c.fit ? doc.widthOfString(c.fit) + PAD * 2 + 1 : 0));
  const fitted = byWeight.map((w, i) => (least[i] ? Math.max(w, least[i]!) : w));
  const fixed = fitted.reduce((a, w, i) => a + (least[i] ? w : 0), 0);
  const free = byWeight.reduce((a, w, i) => a + (least[i] ? 0 : w), 0);
  if (fixed > width * 0.6 || free <= 0) return byWeight;
  const scale = (width - fixed) / free;
  return fitted.map((w, i) => (least[i] ? w : w * scale));
}

function drawTable(doc: Doc, table: PdfTable) {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const size = table.columns.length > 14 ? 6.5 : table.columns.length > 9 ? 7.5 : 8.5;
  const widths = widthsOf(doc, table, width, size);
  const heightOf = (cells: string[], font: 'R' | 'B') => {
    doc.font(font).fontSize(size);
    return Math.max(...cells.map((c, i) => doc.heightOfString(c, { width: widths[i]! - PAD * 2 }))) + PAD * 2;
  };
  const drawRow = (cells: string[], font: 'R' | 'B', fill: string | null) => {
    const h = heightOf(cells, font);
    const y = doc.y;
    if (fill) doc.rect(left, y, width, h).fill(fill);
    doc.fillColor('#111').font(font).fontSize(size);
    let x = left;
    cells.forEach((c, i) => {
      doc.text(c, x + PAD, y + PAD, { width: widths[i]! - PAD * 2 });
      x += widths[i]!;
    });
    doc.moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.3).strokeColor('#bbb').stroke();
    doc.x = left;
    doc.y = y + h;
  };
  const header = table.columns.map((c) => c.label);
  const fits = (h: number) => doc.y + h <= bottomOf(doc);

  if (table.heading) {
    if (!fits(40)) doc.addPage();
    doc.font('B').fontSize(10).text(table.heading, left, doc.y, { width });
    doc.moveDown(0.3);
  }
  if (!fits(heightOf(header, 'B') * 2)) doc.addPage();
  drawRow(header, 'B', '#e8edf3');
  if (!table.rows.length) {
    doc.font('R').fontSize(size).fillColor('#666').text('No rows.', left + PAD, doc.y + PAD, { width });
    doc.fillColor('#111');
  }
  table.rows.forEach((row, n) => {
    const cells = table.columns.map((c, i) => shown(row[i], c.lines));
    if (!fits(heightOf(cells, 'R'))) {
      doc.addPage();
      doc.y = doc.page.margins.top;
      drawRow(header, 'B', '#e8edf3');
    }
    drawRow(cells, 'R', n % 2 ? '#f7f9fb' : null);
  });
  doc.moveDown(1);
}

/* A list: one table or more, A4 landscape. */
export async function listPdf(list: PdfList, at: Date = new Date()): Promise<Buffer> {
  const total = list.tables.reduce((n, t) => n + t.rows.length, 0);
  const { doc, done } = open(list, 'landscape');
  heading(doc, list, at, total === 1 ? '1 row' : `${total.toLocaleString('en-IN')} rows`);
  for (const t of list.tables) drawTable(doc, t);
  footers(doc, list.title);
  doc.end();
  return done;
}

/* Details: a block per record, every field as "label: value" in two columns of pairs, A4 portrait. */
export async function detailsPdf(details: PdfDetails, at: Date = new Date()): Promise<Buffer> {
  const n = details.records.length;
  const { doc, done } = open(details, 'portrait');
  heading(doc, details, at, n === 1 ? '1 record' : `${n.toLocaleString('en-IN')} records`);
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const half = width / 2;
  const labelW = half * 0.38;
  const valueW = half - labelW - 6;
  const SIZE = 7.5;

  /* The height of one line of pairs, and drawing it at y. */
  const pairHeight = (pairs: [string, string][]) => {
    doc.fontSize(SIZE);
    return (
      Math.max(
        ...pairs.map(([l, v]) =>
          Math.max(doc.font('B').heightOfString(l, { width: labelW - PAD }), doc.font('R').heightOfString(shown(v), { width: valueW })),
        ),
      ) + PAD
    );
  };
  const drawPairs = (pairs: [string, string][], y: number) => {
    pairs.forEach(([l, v], i) => {
      const x = left + i * half;
      doc.font('B').fontSize(SIZE).fillColor('#444').text(l, x, y, { width: labelW - PAD });
      doc.font('R').fontSize(SIZE).fillColor('#111').text(shown(v), x + labelW, y, { width: valueW });
    });
  };
  type Line = { kind: 'title'; text: string } | { kind: 'pairs'; pairs: [string, string][] };
  const linesOf = (r: PdfRecord): Line[] =>
    r.sections.flatMap((s) => {
      const out: Line[] = [{ kind: 'title', text: s.title }];
      for (let i = 0; i < s.fields.length; i += 2) out.push({ kind: 'pairs', pairs: s.fields.slice(i, i + 2) });
      return out;
    });
  const lineHeight = (l: Line) => (l.kind === 'title' ? 14 : pairHeight(l.pairs));
  const headHeight = 22;

  details.records.forEach((r, index) => {
    const lines = linesOf(r);
    const total = headHeight + lines.reduce((h, l) => h + lineHeight(l), 0) + 10;
    const page = bottomOf(doc) - doc.page.margins.top;
    if (index > 0 && doc.y + total > bottomOf(doc) && total <= page) doc.addPage();
    if (doc.y + headHeight + 30 > bottomOf(doc)) doc.addPage();
    /* The record's heading bar. */
    const y0 = doc.y;
    doc.rect(left, y0, width, headHeight - 4).fill('#e8edf3');
    doc.fillColor('#111').font('B').fontSize(10).text(r.heading, left + 4, y0 + 3, { width: width * 0.6, lineBreak: false, ellipsis: true });
    if (r.sub)
      doc.font('R').fontSize(8).fillColor('#444').text(r.sub, left + width * 0.6, y0 + 5, { width: width * 0.4 - 4, align: 'right', lineBreak: false, ellipsis: true });
    doc.fillColor('#111');
    let y = y0 + headHeight;
    for (const l of lines) {
      const h = lineHeight(l);
      if (y + h > bottomOf(doc)) {
        doc.addPage();
        y = doc.page.margins.top;
      }
      if (l.kind === 'title') doc.font('B').fontSize(8.5).fillColor('#1f3b63').text(l.text, left, y + 3, { width });
      else drawPairs(l.pairs, y);
      y += h;
    }
    doc.fillColor('#111');
    doc.moveTo(left, y + 3).lineTo(left + width, y + 3).lineWidth(0.6).strokeColor('#999').stroke();
    doc.x = left;
    doc.y = y + 10;
  });
  if (!n) doc.font('R').fontSize(9).fillColor('#666').text('No records.', left, doc.y, { width });
  footers(doc, details.title);
  doc.end();
  return done;
}
