import type { CsvDelimiter } from "./types";

export interface ParsedRow {
  fields: string[];
  quotedFieldCount: number;
  embeddedDelimiterIndices: number[];
  multilineIndices: number[];
  bareQuoteError: boolean;
  unclosedQuoteError: boolean;
  byteLength: number;
}

const enum State {
  StartField = 0,
  InUnquoted = 1,
  InQuoted = 2,
  QuoteInQuoted = 3,
}

/**
 * Stateful RFC 4180 finite state machine CSV parser.
 * Uses chunk slice concatenation instead of per-char appends for high throughput.
 * Survives arbitrary chunk splits across CRLF, escaped quotes (""), and multiline quoted fields.
 */
export class CsvStreamParser {
  private readonly delimCode: number;
  private state: State = State.StartField;
  private pendingCR = false;

  private field = "";
  private fieldQuoted = false;
  private fieldHasDelimiter = false;
  private fieldHasNewline = false;

  private fields: string[] = [];
  private quotedFieldCount = 0;
  private embeddedDelimiterIndices: number[] = [];
  private multilineIndices: number[] = [];
  private bareQuoteError = false;
  private unclosedQuoteError = false;
  private rowByteLen = 0;
  private strippedInitialBom = false;

  constructor(delimiter: CsvDelimiter) {
    this.delimCode = delimiter.charCodeAt(0);
  }

  private commitField(): void {
    const colIdx = this.fields.length;
    this.fields.push(this.field);
    if (this.fieldQuoted) {
      this.quotedFieldCount++;
      if (this.fieldHasDelimiter) this.embeddedDelimiterIndices.push(colIdx);
      if (this.fieldHasNewline) this.multilineIndices.push(colIdx);
    }
    this.field = "";
    this.fieldQuoted = false;
    this.fieldHasDelimiter = false;
    this.fieldHasNewline = false;
  }

  private emitRow(onRow: (row: ParsedRow) => void, skipIfBlankSingle: boolean): void {
    if (
      skipIfBlankSingle &&
      this.fields.length === 1 &&
      this.fields[0] === "" &&
      this.quotedFieldCount === 0 &&
      !this.bareQuoteError &&
      !this.unclosedQuoteError
    ) {
      this.resetRow();
      return;
    }
    const row: ParsedRow = {
      fields: this.fields,
      quotedFieldCount: this.quotedFieldCount,
      embeddedDelimiterIndices: this.embeddedDelimiterIndices,
      multilineIndices: this.multilineIndices,
      bareQuoteError: this.bareQuoteError,
      unclosedQuoteError: this.unclosedQuoteError,
      byteLength: this.rowByteLen,
    };
    this.resetRow();
    onRow(row);
  }

  private resetRow(): void {
    this.fields = [];
    this.quotedFieldCount = 0;
    this.embeddedDelimiterIndices = [];
    this.multilineIndices = [];
    this.bareQuoteError = false;
    this.unclosedQuoteError = false;
    this.rowByteLen = 0;
  }

  push(rawChunk: string, onRow: (row: ParsedRow) => void): void {
    let chunk = rawChunk;
    if (!this.strippedInitialBom && chunk.length > 0) {
      this.strippedInitialBom = true;
      if (chunk.charCodeAt(0) === 0xfeff) {
        chunk = chunk.slice(1);
      }
    }

    const len = chunk.length;
    const delim = this.delimCode;
    let i = 0;

    if (this.pendingCR && len > 0) {
      this.pendingCR = false;
      if (chunk.charCodeAt(0) === 10) {
        i = 1;
      }
    }

    let sliceStart = i;

    const appendSlice = (end: number) => {
      if (end > sliceStart) {
        this.field += chunk.slice(sliceStart, end);
      }
    };

    while (i < len) {
      const code = chunk.charCodeAt(i);

      switch (this.state) {
        case State.StartField: {
          if (code === 34) {
            // '"'
            this.fieldQuoted = true;
            this.state = State.InQuoted;
            i++;
            sliceStart = i;
          } else if (code === delim) {
            this.rowByteLen += 1;
            this.commitField();
            i++;
            sliceStart = i;
          } else if (code === 13) {
            // '\r'
            this.commitField();
            this.emitRow(onRow, true);
            if (i + 1 < len) {
              if (chunk.charCodeAt(i + 1) === 10) i++;
            } else {
              this.pendingCR = true;
            }
            i++;
            sliceStart = i;
          } else if (code === 10) {
            // '\n'
            this.commitField();
            this.emitRow(onRow, true);
            i++;
            sliceStart = i;
          } else {
            this.state = State.InUnquoted;
            sliceStart = i;
            i++;
          }
          break;
        }

        case State.InUnquoted: {
          if (code === delim) {
            appendSlice(i);
            this.rowByteLen += i - sliceStart + 1;
            this.commitField();
            this.state = State.StartField;
            i++;
            sliceStart = i;
          } else if (code === 13) {
            appendSlice(i);
            this.rowByteLen += i - sliceStart;
            this.commitField();
            this.emitRow(onRow, false);
            this.state = State.StartField;
            if (i + 1 < len) {
              if (chunk.charCodeAt(i + 1) === 10) i++;
            } else {
              this.pendingCR = true;
            }
            i++;
            sliceStart = i;
          } else if (code === 10) {
            appendSlice(i);
            this.rowByteLen += i - sliceStart;
            this.commitField();
            this.emitRow(onRow, false);
            this.state = State.StartField;
            i++;
            sliceStart = i;
          } else if (code === 34) {
            // Bare quote inside unquoted field: flag and preserve literal character
            this.bareQuoteError = true;
            i++;
          } else {
            i++;
          }
          break;
        }

        case State.InQuoted: {
          if (code === 34) {
            appendSlice(i);
            this.rowByteLen += i - sliceStart;
            this.state = State.QuoteInQuoted;
            i++;
            sliceStart = i;
          } else {
            if (code === delim) {
              this.fieldHasDelimiter = true;
            } else if (code === 10 || code === 13) {
              this.fieldHasNewline = true;
            }
            i++;
          }
          break;
        }

        case State.QuoteInQuoted: {
          if (code === 34) {
            // Escaped quote "" -> literal "
            this.field += '"';
            this.rowByteLen += 1;
            this.state = State.InQuoted;
            i++;
            sliceStart = i;
          } else if (code === delim) {
            this.rowByteLen += 1;
            this.commitField();
            this.state = State.StartField;
            i++;
            sliceStart = i;
          } else if (code === 13) {
            this.commitField();
            this.emitRow(onRow, false);
            this.state = State.StartField;
            if (i + 1 < len) {
              if (chunk.charCodeAt(i + 1) === 10) i++;
            } else {
              this.pendingCR = true;
            }
            i++;
            sliceStart = i;
          } else if (code === 10) {
            this.commitField();
            this.emitRow(onRow, false);
            this.state = State.StartField;
            i++;
            sliceStart = i;
          } else {
            // Characters immediately after closing quote: treat as malformed recovery
            this.bareQuoteError = true;
            this.state = State.InUnquoted;
            sliceStart = i;
            i++;
          }
          break;
        }
      }
    }

    if (this.state === State.InUnquoted || this.state === State.InQuoted) {
      appendSlice(len);
      this.rowByteLen += len - sliceStart;
    }
  }

  finish(onRow: (row: ParsedRow) => void): void {
    this.pendingCR = false;
    if (this.state === State.InQuoted) {
      this.unclosedQuoteError = true;
      this.commitField();
      this.emitRow(onRow, false);
    } else if (this.state === State.QuoteInQuoted || this.state === State.InUnquoted) {
      this.commitField();
      this.emitRow(onRow, false);
    } else if (this.fields.length > 0) {
      this.commitField();
      this.emitRow(onRow, false);
    }
    this.state = State.StartField;
  }
}
