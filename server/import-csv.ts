import { BadRequestException } from '@nestjs/common';

export type CsvRow = { line: number; cells: string[] };

export function readCsv(input: string, label: string): CsvRow[] {
  if (input.includes('\0')) throw new BadRequestException(label + ' must be a UTF-8 CSV without null characters.');
  const rows: CsvRow[] = [];
  const source = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let cells: string[] = [], value = '', line = 1, start = 1;
  let state: 'field' | 'quoted' | 'closed' = 'field';
  const malformed = () => new BadRequestException(label + ', line ' + line + ': malformed CSV quoting.');
  const finishField = () => { cells.push(value.trim()); value = ''; state = 'field'; };
  const finishRow = () => {
    finishField();
    if (cells.some(Boolean) || cells.length > 1) rows.push({ line: start, cells });
    if (rows.length > 1001) throw new BadRequestException(label + ' supports up to 1,000 data rows per file.');
    cells = [];
    start = line + 1;
  };
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (state === 'quoted') {
      if (char !== '"') value += char;
      else if (source[index + 1] === '"') { value += char; index++; }
      else state = 'closed';
    } else if (char === ',') finishField();
    else if (char === '\n') finishRow();
    else if (char === '"' && state === 'field' && !value) state = 'quoted';
    else if (char === '"' || state === 'closed') throw malformed();
    else value += char;
    if (char === '\n') line++;
  }
  if (state === 'quoted') throw malformed();
  if (cells.length || value || state === 'closed') finishRow();
  return rows;
}
