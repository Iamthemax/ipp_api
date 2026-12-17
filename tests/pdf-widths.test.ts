import path from 'node:path';
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import { widthsOf, type PdfTable } from '../src/lib/pdf';

/*
 * The widths of a PDF list's columns (src/lib/pdf.ts widthsOf): by weight, and a column with a fit text (a date, a heading
 * word) at least as wide as that text on one line, the space taken from the columns without one.
 */
const FONTS = path.join(__dirname, '..', 'src', 'assets', 'fonts');
function doc() {
  const d = new PDFDocument({ size: 'A4', layout: 'landscape' });
  d.registerFont('R', path.join(FONTS, 'NotoSansDevanagari-Regular.ttf'));
  d.registerFont('B', path.join(FONTS, 'NotoSansDevanagari-Bold.ttf'));
  return d;
}
const WIDTH = 785;
const SIZE = 7.5;
const long = 'Certification Course in Artificial Intelligence & Machine Learning';
const table = (fit?: string): PdfTable => ({
  columns: [
    { label: '#', weight: 3 },
    'Batch name',
    'Centre',
    'Technology',
    'Where the students are',
    { label: 'Start date', weight: 8, ...(fit ? { fit } : {}) },
    { label: 'End date', weight: 8, ...(fit ? { fit } : {}) },
  ].map((c) => (typeof c === 'string' ? { label: c } : c)),
  rows: [['1', 'Chhatrapati Sambhajinagar Morning Weekday Batch (IPP-B-0001)', 'Sumago Infotech Private Limited Training Centre', long, 'With Divisional Officer: 2', '14/12/2026', '15/12/2026']],
});
const total = (w: number[]) => w.reduce((a, b) => a + b, 0);

describe('PDF list column widths', () => {
  it('without a fit text: by weight, as before (a date column can be narrower than a date)', () => {
    const d = doc();
    const w = widthsOf(d, table(), WIDTH, SIZE);
    expect(total(w)).toBeCloseTo(WIDTH, 5);
    expect(w[5]!).toBeLessThan(d.font('R').fontSize(SIZE).widthOfString('14/12/2026') + 5);
  });

  it('with a fit text: the date columns hold a date on one line, the others share the rest in proportion', () => {
    const d = doc();
    const before = widthsOf(d, table(), WIDTH, SIZE);
    const w = widthsOf(d, table('00/00/0000'), WIDTH, SIZE);
    expect(total(w)).toBeCloseTo(WIDTH, 5);
    const date = d.font('B').fontSize(SIZE).widthOfString('00/00/0000') + 5;
    expect(w[5]!).toBeGreaterThanOrEqual(date);
    expect(w[6]!).toBeGreaterThanOrEqual(date);
    /* Every other column gives up the same share. */
    expect(w[1]! / before[1]!).toBeCloseTo(w[3]! / before[3]!, 5);
    expect(w[1]!).toBeLessThan(before[1]!);
  });

  it('a column that keeps its line breaks (lines) is as wide as its longest line, not as its whole text', () => {
    const d = doc();
    const two = (lines?: boolean): PdfTable => ({
      columns: [{ label: 'A' }, { label: 'B', ...(lines ? { lines } : {}) }],
      rows: [['x'.repeat(20), `${'y'.repeat(10)}\n${'z'.repeat(10)}`]],
    });
    const [a, b] = widthsOf(d, two(true), WIDTH, SIZE);
    expect(b! / a!).toBeCloseTo(10 / 20, 5);
    /* Without it the break is a space: one text of 21. */
    const [a2, b2] = widthsOf(d, two(), WIDTH, SIZE);
    expect(b2! / a2!).toBeCloseTo(21 / 20, 5);
  });

  it('keeps the widths by weight when the fit texts would take most of the page', () => {
    const d = doc();
    const huge = 'A very long text that no column can hold on one line of a landscape page';
    expect(widthsOf(d, table(huge), WIDTH, SIZE)).toEqual(widthsOf(d, table(), WIDTH, SIZE));
  });
});
