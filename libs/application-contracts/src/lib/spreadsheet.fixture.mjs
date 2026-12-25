/**
 * What a spreadsheet program does to a CSV file, as
 * `docs/research/user-file-spreadsheet-round-trip.md` measured it. The tests of the user file compare
 * each function here with the files that the programs saved.
 */
import { readFileSync } from 'node:fs';
import { createCsvReader, csvCellText, csvRecordText } from './csv.ts';

/** The folder of the saved files of the record. */
export const folder = new URL(
  '../../test-data/user-file-round-trip/',
  import.meta.url,
);
export const readFile = (content) => {
  const reader = createCsvReader();
  return [...reader.push(content), ...reader.end()].map(({ cells }) => cells);
};
/** Decode one saved file as the import does: UTF-8, and a refusal of each other byte. */
export const savedText = (name) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    readFileSync(new URL(name, folder)),
  );
export const savedFile = (name) => readFile(savedText(name));
/** One record as Excel saves it: it writes quotes around each cell with a tab too. */
export const excelRecord = (cells) =>
  `${cells
    .map((cell) =>
      cell.includes('\t')
        ? `"${cell.replaceAll('"', '""')}"`
        : csvCellText(cell),
    )
    .join(',')}\r\n`;

/** Each character that LibreOffice writes as another ASCII character in US-ASCII. */
export const [lookAlikes, asciiCells] = ['source', 'libreoffice-us-ascii'].map(
  (name) => savedFile(`look-alike-characters/${name}.csv`).slice(1),
);
export const asciiOf = new Map(
  lookAlikes.map(([, cell], index) => [cell[1], asciiCells[index][1][1]]),
);
/** A file as LibreOffice saves it in US-ASCII: it changes the characters, and then it quotes the cells. */
export const inUsAscii = (content) =>
  readFile(content)
    .map((cells) =>
      csvRecordText(
        cells.map((cell) =>
          cell.replace(/\P{ASCII}/gu, (character) =>
            // U+F100 becomes a NUL, and Excel drops it.
            character === '\uf100' ? '' : (asciiOf.get(character) ?? '?'),
          ),
        ),
      ),
    )
    .join('');

/**
 * The text import of Excel: each line is one row, and each row ends at the last filled column of the
 * file. A quote opens a cell at its start only, and the text after the closing quote joins the cell.
 * A person picks the separators and the quote sign. The saved files hold the comma and `"` only.
 */
export const textImport = (content, separators = ',', quote = '"') => {
  const pattern = new RegExp(
    `^(?:${quote}((?:[^${quote}]|${quote}${quote})*)${quote}?)?([^${separators}]*)`,
  );
  const rows = content
    .split(/\r\n?|\n/)
    .slice(0, -1)
    .map((line) => {
      const cells = [];
      for (let index = 0; index <= line.length; index += 1) {
        const [taken, quoted = '', rest] = pattern.exec(line.slice(index));
        cells.push(quoted.replaceAll(quote + quote, quote) + rest);
        index += taken.length;
      }
      return cells;
    });
  const width = Math.max(
    ...rows.map((cells) => cells.findLastIndex((cell) => cell !== '') + 1),
  );
  return rows.map((cells) =>
    Array.from({ length: width }, (_, index) => cells[index] ?? ''),
  );
};

const formula = '=HYPERLINK(A2&A3)';
/**
 * A value, and the value of a later cell of the same row. Excel ran the formula in the four files
 * before their rule, and its cell showed texts of two other rows (the record, "A formula behind a
 * split").
 */
export const splitFormulas = [
  ['behind a semicolon', `x;${formula};y`, 'none'],
  ['behind a last line without a text', 'Room 4\n', `Art,${formula},x`],
  [
    'behind a last line that ends with a comma',
    'Room 4\nnear the door,',
    `Art,${formula},x`,
  ],
  [
    'behind a last line that ends with a semicolon',
    'Room 4\nnear the door;',
    `Art,${formula},x`,
  ],
];
/** Values with a `;`, a comma, or two lines that stay in each file. */
export const ordinaryTexts = [
  ...['Mon; Tue', '+1 555 0100; +1 555 0101', 'Room 4, near the door'],
  'Room 4\nnear the door',
];
/** The accepted cost of the rule: ordinary values that leave as `[read only]`. */
export const refusedTexts = ['Room 4; @front desk', 'Bus 7; -late'];
/**
 * The planted formulas that stand at the start of a cell after a split of a file: at `;` alone, as
 * in a region with that list separator, and in the text import at the comma and at both signs.
 */
export const runningCells = (content) =>
  [';', ',', ',;'].flatMap((separators) =>
    textImport(content, separators)
      .flat()
      .filter((cell) => /^[=+\-@]HYPERLINK\(/.test(cell)),
  );

/** A seeded generator, so each run builds the same values. */
export const seeded = (state) => () => {
  state = (state + 0x6d2b79f5) | 0;
  let next = Math.imul(state ^ (state >>> 15), 1 | state);
  next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
  return ((next ^ (next >>> 14)) >>> 0) / 2 ** 32;
};
