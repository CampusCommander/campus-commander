import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CSV_BYTE_ORDER_MARK,
  CSV_MAX_CELL_LENGTH,
  CSV_MAX_RECORD_CELLS,
  CSV_MAX_RECORD_LENGTH,
  CSV_RECORD_END,
  CsvError,
  createCsvReader,
  createCsvWriter,
  csvCellText,
  csvRecordText,
  csvTextBytes,
} from './csv.ts';

const readAll = (chunks) => {
  const reader = createCsvReader();
  const records = [];
  for (const chunk of chunks) records.push(...reader.push(chunk));
  records.push(...reader.end());
  return records;
};

const faultOf = (chunks) => {
  try {
    readAll(chunks);
  } catch (error) {
    assert.ok(error instanceof CsvError, `A CsvError, not ${error}`);
    return error.code;
  }
  return null;
};

const chunksOf = (text, size) => {
  if (size === null) return [text];
  const chunks = [];
  for (let start = 0; start < text.length; start += size)
    chunks.push(text.slice(start, start + size));
  return chunks;
};

/** Push every chunk of a record with no record end, and answer the fault that push raises. */
const faultBeforeEnd = (text, size) => {
  const reader = createCsvReader();
  try {
    for (const chunk of chunksOf(text, size)) reader.push(chunk);
  } catch (error) {
    assert.ok(error instanceof CsvError, `A CsvError, not ${error}`);
    return error.code;
  }
  return null;
};

test('a byte order mark and CRLF records read as the template header and its rows', () => {
  const text =
    CSV_BYTE_ORDER_MARK +
    'Device ID,Serial number,Status\r\n' +
    '04XTBHJ,C0A1-7F2D,DISABLED\r\n' +
    '02A1MB6,C0A1-7F2E,ACTIVE\r\n';
  assert.deepEqual(readAll([text]), [
    { line: 1, row: 1, cells: ['Device ID', 'Serial number', 'Status'] },
    { line: 2, row: 2, cells: ['04XTBHJ', 'C0A1-7F2D', 'DISABLED'] },
    { line: 3, row: 3, cells: ['02A1MB6', 'C0A1-7F2E', 'ACTIVE'] },
  ]);
  // A byte order mark inside a cell stays a cell character.
  assert.deepEqual(readAll(['a,\uFEFFb\n']), [
    { line: 1, row: 1, cells: ['a', '\uFEFFb'] },
  ]);
});

test('LF record ends read the same records as CRLF', () => {
  assert.deepEqual(readAll(['a,b\nc,d\n']), [
    { line: 1, row: 1, cells: ['a', 'b'] },
    { line: 2, row: 2, cells: ['c', 'd'] },
  ]);
  // A last record without a line end still reads.
  assert.deepEqual(readAll(['a,b\nc,d']), [
    { line: 1, row: 1, cells: ['a', 'b'] },
    { line: 2, row: 2, cells: ['c', 'd'] },
  ]);
});

test('quoted cells keep commas, quotes, and line feeds', () => {
  const text = '"a,b","say ""hi""","line one\nline two",plain\r\n';
  assert.deepEqual(readAll([text]), [
    {
      line: 1,
      row: 1,
      cells: ['a,b', 'say "hi"', 'line one\nline two', 'plain'],
    },
  ]);
  // The line of the next record counts the lines inside a quoted cell.
  assert.deepEqual(readAll([text, 'w,x,y,z\r\n']), [
    {
      line: 1,
      row: 1,
      cells: ['a,b', 'say "hi"', 'line one\nline two', 'plain'],
    },
    { line: 3, row: 2, cells: ['w', 'x', 'y', 'z'] },
  ]);
});

test('any chunk split reads the same records', () => {
  const text =
    CSV_BYTE_ORDER_MARK +
    'Device ID,Notes\r\n' +
    '04XTBHJ,"Loaner, cart 3\r\nreturns ""Friday"""\r\n' +
    '02A1MB6,repaired\r\n';
  const whole = readAll([text]);
  assert.equal(whole.length, 3);
  for (let split = 0; split <= text.length; split += 1) {
    assert.deepEqual(
      readAll([text.slice(0, split), text.slice(split)]),
      whole,
      `split at ${split}`,
    );
  }
  // One character at a time, including the halves of the CRLF pair and the doubled quote.
  const perCharacter = Array.from(text);
  assert.deepEqual(readAll(perCharacter), whole);
});

test('a chunk split inside a surrogate pair keeps the character whole', () => {
  const text = 'Device ID,Notes\r\n04XTBHJ,Chromebook 😀 cart\r\n';
  const at = text.indexOf('😀') + 1;
  assert.deepEqual(readAll([text.slice(0, at), text.slice(at)]), [
    { line: 1, row: 1, cells: ['Device ID', 'Notes'] },
    { line: 2, row: 2, cells: ['04XTBHJ', 'Chromebook 😀 cart'] },
  ]);
  // A lone high surrogate at the end of the file stays a cell character.
  assert.deepEqual(readAll(['a,\uD83D']), [
    { line: 1, row: 1, cells: ['a', '\uD83D'] },
  ]);
});

test('the first record sets the column count and a ragged record refuses the file', () => {
  assert.equal(faultOf(['a,b\nc,d\ne,f,g\n']), 'ragged-record');
  assert.equal(faultOf(['a,b\nc\n']), 'ragged-record');
  // A blank row sets no width, so it never reads as a ragged record. It still holds its row.
  assert.deepEqual(readAll(['a,b\n\n  ,  \nc,d\n']), [
    { line: 1, row: 1, cells: ['a', 'b'] },
    { line: 4, row: 4, cells: ['c', 'd'] },
  ]);
});

test('a blank record holds its row, even when it spans lines', () => {
  // The header is row 1, and the record after a two-line blank record is row 3 (technical design,
  // "Source row number"). The reader answers no record for the blank one.
  assert.deepEqual(readAll(['a,b\r\n" \r\n ",  \r\nc,d\r\n']), [
    { line: 1, row: 1, cells: ['a', 'b'] },
    { line: 4, row: 3, cells: ['c', 'd'] },
  ]);
  // A CRLF record end inside the blank cell counts the same way.
  assert.deepEqual(readAll(['a,b\n" \r\n "\nc,d\n']), [
    { line: 1, row: 1, cells: ['a', 'b'] },
    { line: 4, row: 3, cells: ['c', 'd'] },
  ]);
});

test('an open quote refuses the file', () => {
  assert.equal(faultOf(['a,b\n"c,d\n']), 'unterminated-quote');
  assert.equal(faultOf(['a,b\nc,"d']), 'unterminated-quote');
  assert.equal(faultOf(['a,b\nc,"d""']), 'unterminated-quote');
});

test('a quote outside its RFC 4180 place refuses the file', () => {
  // Text after a closing quote would otherwise change the cell text.
  const afterClose = 'Device ID,Notes\r\nexample-device,"North"lab"\r\n';
  assert.equal(faultOf([afterClose]), 'malformed-quote');
  // A quote inside an unquoted cell is not literal text either.
  const insideUnquoted = 'Device ID,Notes\r\nexample-device,North"lab\r\n';
  assert.equal(faultOf([insideUnquoted]), 'malformed-quote');
  // Every chunk split refuses the same way and answers no record first.
  for (const text of [afterClose, insideUnquoted]) {
    for (let split = 0; split <= text.length; split += 1) {
      assert.equal(
        faultOf([text.slice(0, split), text.slice(split)]),
        'malformed-quote',
        `split at ${split}`,
      );
    }
    assert.equal(faultOf(Array.from(text)), 'malformed-quote');
  }
  // A quote after a space of an unquoted cell is outside its place too.
  assert.equal(faultOf(['a, "b"\n']), 'malformed-quote');
  // A doubled quote, a quoted line feed, and a quoted comma still read.
  assert.deepEqual(readAll(['"x""y","line one\nline two"\n']), [
    { line: 1, row: 1, cells: ['x"y', 'line one\nline two'] },
  ]);
});

test('the cell limit counts code points and refuses a longer cell', () => {
  const longest = 'x'.repeat(CSV_MAX_CELL_LENGTH);
  assert.deepEqual(readAll([`a,${longest}\n`]), [
    { line: 1, row: 1, cells: ['a', longest] },
  ]);
  assert.equal(faultOf([`a,${longest}x\n`]), 'cell-too-long');
  // A quoted cell counts the same way, and the quotes stay out of the count.
  assert.equal(faultOf([`a,"${longest}x"\n`]), 'cell-too-long');
  assert.deepEqual(readAll([`a,"${longest}"\n`]), [
    { line: 1, row: 1, cells: ['a', longest] },
  ]);
  // One astral character is one code point and two UTF-16 units.
  const astral = '😀'.repeat(CSV_MAX_CELL_LENGTH);
  assert.equal(
    readAll([`a,${astral}\n`])[0].cells[1].length,
    2 * CSV_MAX_CELL_LENGTH,
  );
  assert.equal(faultOf([`a,${astral}😀\n`]), 'cell-too-long');
});

test('csv-bounds: a record at the length limit passes and one above refuses, quoted or unquoted, one chunk or chunks of 7', () => {
  const cell = 'x'.repeat(CSV_MAX_CELL_LENGTH);
  const cells = Array.from(
    { length: CSV_MAX_RECORD_LENGTH / CSV_MAX_CELL_LENGTH },
    () => cell,
  );
  assert.equal(cells.length * CSV_MAX_CELL_LENGTH, CSV_MAX_RECORD_LENGTH);
  const exact = [
    ['unquoted', cells.join(',')],
    ['quoted', cells.map((value) => `"${value}"`).join(',')],
  ];
  for (const [label, text] of exact) {
    for (const size of [null, 7]) {
      const records = readAll(chunksOf(text, size));
      assert.equal(records.length, 1, `${label} ${size}`);
      assert.equal(records[0].cells.length, cells.length, `${label} ${size}`);
      assert.equal(
        records[0].cells.reduce((sum, value) => sum + value.length, 0),
        CSV_MAX_RECORD_LENGTH,
        `${label} ${size}`,
      );
    }
  }
  const above = [
    ['unquoted', [...cells, 'y'].join(',')],
    ['quoted', [...cells.map((value) => `"${value}"`), '"y"'].join(',')],
  ];
  for (const [label, text] of above) {
    for (const size of [null, 7]) {
      assert.equal(
        faultBeforeEnd(text, size),
        'record-too-long',
        `${label} ${size}`,
      );
    }
  }
  // The length counts UTF-16 units. 128 astral cells hold 2,097,152 units and 1,048,576 points.
  const astralCell = '😀'.repeat(CSV_MAX_CELL_LENGTH / 2);
  const astralCells = Array.from({ length: cells.length }, () => astralCell);
  const astral = readAll([astralCells.join(',')]);
  assert.equal(
    astral[0].cells.reduce((sum, value) => sum + value.length, 0),
    CSV_MAX_RECORD_LENGTH,
  );
  assert.equal(
    faultBeforeEnd([...astralCells, 'a'].join(','), null),
    'record-too-long',
  );
});

test('csv-bounds: a record at the cell limit passes and one above refuses, quoted or unquoted, one chunk or chunks of 7', () => {
  const cells = Array.from({ length: CSV_MAX_RECORD_CELLS }, () => 'a');
  const exact = [
    ['unquoted', cells.join(',')],
    ['quoted', cells.map((value) => `"${value}"`).join(',')],
  ];
  for (const [label, text] of exact) {
    for (const size of [null, 7]) {
      const records = readAll(chunksOf(text, size));
      assert.equal(records.length, 1, `${label} ${size}`);
      assert.equal(
        records[0].cells.length,
        CSV_MAX_RECORD_CELLS,
        `${label} ${size}`,
      );
    }
  }
  const above = [
    ['unquoted', [...cells, 'a'].join(',')],
    ['quoted', [...cells.map((value) => `"${value}"`), '"a"'].join(',')],
  ];
  for (const [label, text] of above) {
    for (const size of [null, 7]) {
      assert.equal(
        faultBeforeEnd(text, size),
        'record-too-long',
        `${label} ${size}`,
      );
    }
  }
});

test('csv-bounds: a record refuses before its record end and the header record counts', () => {
  const cells = Array.from({ length: CSV_MAX_RECORD_CELLS + 1 }, () => 'a');
  const reader = createCsvReader();
  assert.throws(
    () => reader.push(cells.join(',')),
    (error) => error instanceof CsvError && error.code === 'record-too-long',
  );
  // A first record past the length limit refuses while it streams, before its last cell ends.
  const headerCell = 'x'.repeat(CSV_MAX_CELL_LENGTH);
  const header = [...Array.from({ length: 128 }, () => headerCell), 'y'].join(
    ',',
  );
  assert.equal(faultBeforeEnd(header, 100_000), 'record-too-long');
});

test('csv-bounds: the record limits start again for each record', () => {
  const cells = Array.from({ length: 64 }, () => 'x'.repeat(15_625));
  const text = cells.join(',');
  assert.equal(
    cells.reduce((sum, value) => sum + value.length, 0),
    1_000_000,
  );
  const reader = createCsvReader();
  let count = 0;
  for (let record = 0; record < 100; record += 1) {
    count += reader.push(text).length;
    count += reader.push('\n').length;
  }
  count += reader.end().length;
  assert.equal(count, 100);
  // A record at the cell limit also leaves no count behind for the next record.
  const manyCells = Array.from(
    { length: CSV_MAX_RECORD_CELLS },
    () => 'a',
  ).join(',');
  const cellReader = createCsvReader();
  assert.equal(cellReader.push(`${manyCells}\n${manyCells}\n`).length, 2);
});

test('csv-bounds: push refuses the first excess UTF-16 unit at the end of a chunk', () => {
  const cell = 'x'.repeat(CSV_MAX_CELL_LENGTH);
  const high = '\uD83D';
  const low = '\uDE00';
  const emoji = `${high}${low}`;
  const full = Array.from(
    { length: CSV_MAX_RECORD_LENGTH / CSV_MAX_CELL_LENGTH },
    () => `${cell},`,
  ).join('');
  const unquoted = `${full},,,${high}`;
  const quoted = `${full},,"${high}`;
  for (const [label, text] of [
    ['unquoted', unquoted],
    ['quoted', quoted],
  ]) {
    assert.equal(text.length % 7, 0, `${label} length`);
    // The last seven-unit chunk ends on the high half of a pair, at unit 2,097,153.
    assert.equal(faultBeforeEnd(text, 7), 'record-too-long', `${label} 7`);
    assert.equal(faultBeforeEnd(text, null), 'record-too-long', `${label} all`);
  }
  // Zero, one, and two units left before the record limit, in both quotation states.
  const lead = Array.from(
    { length: CSV_MAX_RECORD_LENGTH / CSV_MAX_CELL_LENGTH - 1 },
    () => cell,
  ).join(',');
  for (const quotedField of [false, true]) {
    for (const left of [0, 1, 2]) {
      const tail = 'y'.repeat(CSV_MAX_CELL_LENGTH - left);
      const prefix = quotedField
        ? `${lead},"${tail}${high}`
        : `${lead},${tail}${high}`;
      const reader = createCsvReader();
      const label = `${quotedField ? 'quoted' : 'unquoted'} ${left} left`;
      if (left === 0) {
        assert.throws(
          () => reader.push(prefix),
          (error) =>
            error instanceof CsvError && error.code === 'record-too-long',
          label,
        );
        continue;
      }
      assert.deepEqual(reader.push(prefix), [], label);
      if (left === 1) {
        // The high half fills the record, so the low half is the first excess unit.
        assert.throws(
          () => reader.push(low),
          (error) =>
            error instanceof CsvError && error.code === 'record-too-long',
          label,
        );
        continue;
      }
      // Two units left: the pair fits and stays whole.
      assert.deepEqual(reader.push(low), [], label);
      const records = [
        ...reader.push(quotedField ? '"\n' : '\n'),
        ...reader.end(),
      ];
      assert.equal(records.length, 1, label);
      const last = records[0].cells.at(-1);
      assert.ok(last.endsWith(emoji), label);
      assert.equal(last.length, tail.length + 2, label);
    }
  }
  // The cell limit keeps counting code points across a split pair.
  const nearCell = `${'z'.repeat(CSV_MAX_CELL_LENGTH - 1)}${high}`;
  const cellReader = createCsvReader();
  assert.deepEqual(cellReader.push(nearCell), []);
  const cellRecords = [...cellReader.push(`${low}\n`), ...cellReader.end()];
  assert.equal(cellRecords.length, 1);
  assert.equal(
    cellRecords[0].cells[0],
    `${'z'.repeat(CSV_MAX_CELL_LENGTH - 1)}${emoji}`,
  );
  assert.throws(
    () => createCsvReader().push(`${'z'.repeat(CSV_MAX_CELL_LENGTH)}${high}`),
    (error) => error instanceof CsvError && error.code === 'cell-too-long',
  );
});

test('csv-bounds: a 256 MB process reads 100,000 long cells as record-too-long and a 2,000,000-character record passes', () => {
  const register = fileURLToPath(
    new URL('../../test-register.mjs', import.meta.url),
  );
  const moduleUrl = new URL('./csv.ts', import.meta.url).href;
  const script = String.raw`
import { CsvError, createCsvReader } from ${JSON.stringify(moduleUrl)};
const cell = 'x'.repeat(16384);
let caught = null;
try {
  const reader = createCsvReader();
  for (let start = 0; start < 100000; start += 32) {
    let chunk = '';
    for (let index = start; index < Math.min(start + 32, 100000); index += 1) {
      if (index > 0) chunk += ',';
      chunk += cell;
    }
    reader.push(chunk);
  }
  reader.push('\n');
  reader.end();
} catch (error) {
  caught = error;
}
if (!(caught instanceof CsvError) || caught.code !== 'record-too-long')
  throw new Error('the long record did not answer record-too-long: ' + String(caught));
const cell2 = 'y'.repeat(16000);
const reader2 = createCsvReader();
for (let start = 0; start < 125; start += 5) {
  let chunk = '';
  for (let index = start; index < Math.min(start + 5, 125); index += 1) {
    if (index > 0) chunk += ',';
    chunk += cell2;
  }
  reader2.push(chunk);
}
const records = [...reader2.push('\n'), ...reader2.end()];
if (records.length !== 1 || records[0].cells.length !== 125)
  throw new Error('the 2,000,000-character record did not pass');
const total = records[0].cells.reduce((sum, value) => sum + value.length, 0);
if (total !== 2000000) throw new Error('the record held ' + total + ' characters');
console.log('passes record-too-long');
`;
  const child = spawnSync(
    process.execPath,
    [
      '--max-old-space-size=256',
      '--import',
      register,
      '--input-type=module',
      '--eval',
      script,
    ],
    {
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    },
  );
  assert.equal(child.error, undefined, String(child.error));
  assert.equal(child.status, 0, `status ${child.status}: ${child.stderr}`);
  assert.equal(child.signal, null, `signal ${child.signal}`);
  assert.match(child.stdout, /passes record-too-long/);
});

test('the writer quotes a cell that holds a comma, a semicolon, a tab, a quote, or a line end', () => {
  assert.equal(csvCellText('plain'), 'plain');
  assert.equal(csvCellText('a,b'), '"a,b"');
  // Excel can split a file at these two signs too.
  assert.equal(csvCellText('Mon; Tue'), '"Mon; Tue"');
  assert.equal(csvCellText('\t=1+1'), '"\t=1+1"');
  assert.equal(csvCellText('say "hi"'), '"say ""hi"""');
  assert.equal(csvCellText('line one\nline two'), '"line one\nline two"');
  assert.equal(csvCellText('carriage\rreturn'), '"carriage\rreturn"');
  assert.equal(csvCellText(''), '');
  assert.equal(csvRecordText(['a', 'b,c']), 'a,"b,c"\r\n');
  assert.equal(CSV_RECORD_END, '\r\n');
});

test('the writer counts its UTF-8 bytes and its records', () => {
  const writer = createCsvWriter();
  assert.equal(writer.start(), CSV_BYTE_ORDER_MARK);
  assert.equal(writer.bytes, 3);
  assert.equal(writer.rows, 0);
  writer.row(['Device ID', 'Notes']);
  writer.row(['04XTBHJ', 'café']);
  // 9 + 1 + 5 + 2 = 17 bytes for the header, and 7 + 1 + 5 + 2 = 15 bytes for the row.
  assert.equal(csvTextBytes('Device ID,Notes\r\n'), 17);
  assert.equal(csvTextBytes('04XTBHJ,café\r\n'), 15);
  assert.equal(writer.bytes, 3 + 17 + 15);
  assert.equal(writer.rows, 2);
  // A written file reads back through the reader.
  assert.deepEqual(
    readAll([CSV_BYTE_ORDER_MARK, 'Device ID,Notes\r\n04XTBHJ,café\r\n']),
    [
      { line: 1, row: 1, cells: ['Device ID', 'Notes'] },
      { line: 2, row: 2, cells: ['04XTBHJ', 'café'] },
    ],
  );
});

test('a written record round-trips every RFC 4180 hazard', () => {
  const cells = [
    ...['a,b', 'a;b', '\ta', 'say "hi"', 'line one\nline two'],
    ...['plain', ''],
  ];
  assert.deepEqual(readAll([csvRecordText(cells)]), [
    { line: 1, row: 1, cells },
  ]);
});

test('an empty file reads as no record', () => {
  assert.deepEqual(readAll(['']), []);
  assert.deepEqual(readAll([CSV_BYTE_ORDER_MARK]), []);
  assert.deepEqual(readAll(['\r\n\r\n']), []);
});
