import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';

const clinicalFont = createRequire(import.meta.url).resolve('@fontpkg/unifont/unifont-15.0.01.ttf');

function clinicalPdfText(value: string) {
  return value.replace(/[\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(/\p{Cc}/gu, char => char === '\n' ? char : char === '\t' ? ' ' : '');
}

export function clinicalPdf(title: string, lines: string[]) {
  return new Promise<Buffer>((resolve, reject) => {
    const heading = clinicalPdfText(title);
    const pdf = new PDFDocument({ size: 'LETTER', margin: 50, font: clinicalFont, info: { Title: heading } });
    const chunks: Buffer[] = [];
    pdf.on('data', chunk => chunks.push(chunk));
    pdf.on('error', reject);
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.fontSize(19).text(heading).moveDown();
    pdf.fontSize(11);
    for (const line of lines) {
      const text = clinicalPdfText(line);
      if (text) pdf.text(text, { lineGap: 3 });
      else pdf.moveDown();
    }
    pdf.end();
  });
}

function literal(value: string) {
  const winAnsi = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
  const codes = [128, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 142, 145, 146, 147, 148,
    149, 150, 151, 152, 153, 154, 155, 156, 158, 159];
  return '(' + [...value.normalize('NFC')].map(char => {
    const code = char.codePointAt(0)!;
    if (/[\\()]/.test(char)) return '\\' + char;
    if (code >= 32 && code <= 126) return char;
    const encoded = codes[winAnsi.indexOf(char)] ?? (code >= 160 && code <= 255 ? code : 0);
    return encoded ? '\\' + encoded.toString(8) : '?';
  }).join('') + ')';
}

export function certificatePdf(title: string, lines: string[]) {
  const written = lines.flatMap(line => line.replace(/\s+/g, ' ').match(/.{1,46}(?:\s|$)|.{1,46}/gu) ?? ['']);
  const pages = [];
  for (let i = 0; i < written.length; i += 38) pages.push(written.slice(i, i + 38));
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + pages.map((_, i) => (4 + i * 2) + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  for (const [index, page] of pages.entries()) {
    const content = [
      'BT /F1 19 Tf 50 740 Td ' + literal(title) + ' Tj',
      '/F1 11 Tf 0 -36 Td',
      ...page.map((line, i) => (i ? '0 -17 Td ' : '') + literal(line.trim()) + ' Tj'),
      'ET',
    ].join('\n');
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents '
      + (5 + index * 2) + ' 0 R >>',
    '<< /Length ' + Buffer.byteLength(content) + ' >>\nstream\n' + content + '\nendstream');
  }
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += (index + 1) + ' 0 obj\n' + body + '\nendobj\n';
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const xref = Buffer.byteLength(pdf);
  const count = objects.length + 1;
  pdf += 'xref\n0 ' + count + '\n0000000000 65535 f \n' + offsets.join('') + 'trailer\n<< /Size '
    + count + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf);
}
