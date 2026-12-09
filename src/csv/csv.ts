/**
 * A small RFC 4180 CSV reader and writer. Pure functions, no Node imports, no exceptions: every
 * failure is a typed CsvError in the result, because the input is a file from a remote service
 * and must never crash a tool call.
 *
 * Reader rules
 * - Fields are separated by one delimiter character ("," by default; see detectDelimiter).
 * - A field that starts with a double quote is quoted: delimiters and line breaks inside it are
 *   data, and "" stands for one quote. Text after the closing quote, up to the next delimiter, is
 *   appended as is (lenient, like spreadsheet programs). A quote inside an unquoted field is data.
 * - Records end at \r\n, \n or \r. A final line break does not start an empty record.
 * - A blank line (no characters at all) is skipped. A record holding one empty quoted field ("")
 *   is kept, so every table round-trips through writeCsv.
 * - A leading UTF-8 byte order mark is ignored.
 * - The only error is a quoted field that is still open at the end of the input.
 */

export type CsvErrorCode = "unterminated_quote" | "empty" | "too_many_header_rows";

export interface CsvError {
  readonly code: CsvErrorCode;
  readonly message: string;
  /** 1-based line where the problem starts, when there is one. */
  readonly line?: number;
}

export type CsvResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: CsvError };

export type Delimiter = "," | ";" | "\t";

const BOM = "\uFEFF";
const QUOTE = '"';

export const DELIMITERS: readonly Delimiter[] = [",", ";", "\t"];

/**
 * Picks the delimiter that occurs most often, outside quotes, on the first line. Ties and lines
 * without any candidate give ",". European spreadsheet exports use ";" with decimal commas.
 */
export function detectDelimiter(text: string): Delimiter {
  const counts = new Map<Delimiter, number>(DELIMITERS.map((delimiter) => [delimiter, 0]));
  let quoted = false;
  for (const char of text.startsWith(BOM) ? text.slice(1) : text) {
    if (char === QUOTE) quoted = !quoted;
    else if (!quoted && (char === "\n" || char === "\r")) break;
    else if (!quoted && counts.has(char as Delimiter)) {
      counts.set(char as Delimiter, (counts.get(char as Delimiter) as number) + 1);
    }
  }
  let best: Delimiter = ",";
  for (const delimiter of DELIMITERS) {
    if ((counts.get(delimiter) as number) > (counts.get(best) as number)) best = delimiter;
  }
  return best;
}

/** Splits CSV text into records of fields. See the module comment for the exact rules. */
export function readCsv(text: string, delimiter: Delimiter = ","): CsvResult<string[][]> {
  const input = text.startsWith(BOM) ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  // True once the current record has any content (a character, a delimiter or a quote).
  let started = false;
  let line = 1;
  let quoteLine = 1;
  let inQuotes = false;
  let index = 0;

  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRecord = () => {
    if (started) {
      endField();
      rows.push(row);
    }
    row = [];
    field = "";
    started = false;
  };

  while (index < input.length) {
    const char = input.charAt(index);
    if (inQuotes) {
      if (char === QUOTE) {
        if (input.charAt(index + 1) === QUOTE) {
          field += QUOTE;
          index += 2;
          continue;
        }
        inQuotes = false;
      } else {
        if (char === "\n" || (char === "\r" && input.charAt(index + 1) !== "\n")) line++;
        field += char;
      }
      index++;
      continue;
    }
    if (char === delimiter) {
      started = true;
      endField();
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && input.charAt(index + 1) === "\n") index++;
      endRecord();
      line++;
    } else if (char === QUOTE && field === "") {
      started = true;
      inQuotes = true;
      quoteLine = line;
    } else {
      started = true;
      field += char;
    }
    index++;
  }
  if (inQuotes) {
    return {
      ok: false,
      error: {
        code: "unterminated_quote",
        message: `a quoted field opened on line ${quoteLine} is never closed`,
        line: quoteLine
      }
    };
  }
  endRecord();
  return { ok: true, value: rows };
}

/** Quotes a field when the reader would otherwise read it differently. */
function writeField(field: string, delimiter: Delimiter, alone: boolean): string {
  const needsQuotes =
    (alone && field === "") ||
    field.startsWith(BOM) ||
    field.includes(delimiter) ||
    field.includes(QUOTE) ||
    field.includes("\n") ||
    field.includes("\r");
  return needsQuotes ? `${QUOTE}${field.replaceAll(QUOTE, QUOTE + QUOTE)}${QUOTE}` : field;
}

/** Writes records as CSV with \n line ends. readCsv(writeCsv(rows)) returns rows unchanged. */
export function writeCsv(rows: readonly (readonly string[])[], delimiter: Delimiter = ","): string {
  return rows
    .filter((row) => row.length > 0)
    .map((row) => row.map((field) => writeField(field, delimiter, row.length === 1)).join(delimiter))
    .join("\n");
}
