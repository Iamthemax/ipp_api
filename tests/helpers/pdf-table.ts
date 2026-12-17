import path from 'node:path';
import PDFDocument from 'pdfkit';
import { widthsOf, type PdfTable } from '../../src/lib/pdf';

/*
 * How a PDF list lays out a table (src/lib/pdf.ts): the columns' widths on an A4 landscape page at the table's text size, and
 * whether a text fits a column on one line (bold, the wider font, with the cell's padding).
 */
const FONTS = path.join(__dirname, '..', '..', 'src', 'assets', 'fonts');
const PAD = 2.5;

export function tableLayout(table: PdfTable) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape' });
  doc.registerFont('R', path.join(FONTS, 'NotoSansDevanagari-Regular.ttf'));
  doc.registerFont('B', path.join(FONTS, 'NotoSansDevanagari-Bold.ttf'));
  const size = table.columns.length > 14 ? 6.5 : table.columns.length > 9 ? 7.5 : 8.5;
  const widths = widthsOf(doc, table, doc.page.width - doc.page.margins.left - doc.page.margins.right, size);
  const column = (label: string) => widths[table.columns.findIndex((c) => c.label === label)]!;
  return {
    widths,
    /* Whether the text fits the column on one line. */
    fits: (label: string, text: string) => doc.font('B').fontSize(size).widthOfString(text) + PAD * 2 <= column(label),
  };
}
