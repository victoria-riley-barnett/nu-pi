/**
 * `nu -c` renders one value per call: the last one. Every statement before it
 * is evaluated and dropped. This module turns multi-statement text into a script
 * that prints each statement's value, so a call reports everything it did.
 *
 * A statement keeps its own meaning: declarations pass through untouched, and
 * anything else runs in a subexpression with one render call after it.
 */

const DECLARATIONS = new Set([
  "alias",
  // `cd` must run at the top level, or the new directory belongs to a
  // subexpression and the next statement sees the old one.
  "cd",
  "const",
  "def",
  "def-env",
  "export",
  "extern",
  "hide",
  "let",
  "module",
  "mut",
  "overlay",
  "register",
  "source",
  "use",
]);

const CONTINUATIONS = new Set([
  "|",
  "+",
  "-",
  "*",
  "/",
  "=",
  ",",
  "&",
  "<",
  ">",
]);

interface ScanState {
  quote: string | null;
  rawHashes: number;
  comment: boolean;
  depth: number;
}

function isTokenStart(text: string, index: number) {
  if (index === 0) {
    return true;
  }

  return /[\s;(|]/.test(text[index - 1]);
}

/** Reads a raw string opener such as `r#'` or `r##"` at this index. */
function rawStringAt(text: string, index: number) {
  if (text[index] !== "r") {
    return null;
  }

  let cursor = index + 1;

  while (text[cursor] === "#") {
    cursor += 1;
  }

  const quote = text[cursor];

  if (quote !== '"' && quote !== "'") {
    return null;
  }

  return { hashes: cursor - index - 1, quote, bodyStart: cursor + 1 };
}

export interface ProtectedRange {
  /** The first index of the span. */
  start: number;
  /** The first index after the span. */
  end: number;
}

/**
 * The spans a scan must not read: every quoted string and every comment. A
 * habit inside one is data or prose, so it takes no repair and a fix leaves it
 * alone. A `#` opens a comment only at a token start, the rule the splitter
 * uses.
 */
export function protectedRanges(command: string): Array<ProtectedRange> {
  const ranges: Array<ProtectedRange> = [];
  let index = 0;

  while (index < command.length) {
    const char = command[index] ?? "";
    const raw = char === "r" ? rawStringAt(command, index) : null;

    if (raw) {
      const closer = `${raw.quote}${"#".repeat(raw.hashes)}`;
      const found = command.indexOf(closer, raw.bodyStart);
      const end = found === -1 ? command.length : found + closer.length;

      ranges.push({ start: index, end });
      index = end;
      continue;
    }

    if (char === '"' || char === "'") {
      let cursor = index + 1;

      while (cursor < command.length) {
        if (char === '"' && command[cursor] === "\\") {
          cursor += 2;
          continue;
        }

        if (command[cursor] === char) {
          cursor += 1;
          break;
        }

        cursor += 1;
      }

      const end = Math.min(cursor, command.length);

      ranges.push({ start: index, end });
      index = end;
      continue;
    }

    if (char === "#" && isTokenStart(command, index)) {
      const newline = command.indexOf("\n", index);
      const end = newline === -1 ? command.length : newline;

      ranges.push({ start: index, end });
      index = end;
      continue;
    }

    index += 1;
  }

  return ranges;
}

/** True when a separator here would break a line that nu reads as continued. */
function continuesHere(current: string) {
  return CONTINUATIONS.has(current.trimEnd().at(-1) ?? "");
}

function splitAt(command: string, separators: Set<string>) {
  const pieces: Array<string> = [];
  const state: ScanState = {
    quote: null,
    rawHashes: 0,
    comment: false,
    depth: 0,
  };
  let current = "";
  let index = 0;

  const flush = () => {
    const piece = current.trim();

    if (piece) {
      pieces.push(piece);
    }

    current = "";
  };

  while (index < command.length) {
    const char = command[index];

    if (state.comment) {
      if (char === "\n") {
        state.comment = false;
      }
      index += 1;
      continue;
    }

    if (state.quote) {
      if (state.rawHashes > 0) {
        const closer = `${state.quote}${"#".repeat(state.rawHashes)}`;

        if (command.startsWith(closer, index)) {
          current += closer;
          index += closer.length;
          state.quote = null;
          state.rawHashes = 0;
          continue;
        }
      } else if (char === "\\") {
        current += command.slice(index, index + 2);
        index += 2;
        continue;
      } else if (char === state.quote) {
        state.quote = null;
        current += char;
        index += 1;
        continue;
      }

      current += char;
      index += 1;
      continue;
    }

    const raw = rawStringAt(command, index);

    if (raw) {
      state.quote = raw.quote;
      state.rawHashes = raw.hashes;
      current += command.slice(index, raw.bodyStart);
      index = raw.bodyStart;
      continue;
    }

    if (char === "#" && isTokenStart(command, index)) {
      state.comment = true;
      index += 1;
      continue;
    }

    if (char === '"' || char === "'") {
      state.quote = char;
      current += char;
      index += 1;
      continue;
    }

    if (char === "(" || char === "[" || char === "{") {
      state.depth += 1;
      current += char;
      index += 1;
      continue;
    }

    if (char === ")" || char === "]" || char === "}") {
      state.depth = Math.max(0, state.depth - 1);
      current += char;
      index += 1;
      continue;
    }

    if (state.depth === 0 && separators.has(char)) {
      if (char === "\n" && continuesHere(current)) {
        current += char;
        index += 1;
        continue;
      }

      flush();
      index += 1;
      continue;
    }

    current += char;
    index += 1;
  }

  flush();

  return pieces;
}

/** The statements of a command, with comments and blank lines removed. */
export function splitStatements(command: string) {
  return splitAt(command, new Set([";", "\n"]));
}

/** The stages of one statement: the parts between `|` at depth zero. */
export function pipelineStages(statement: string) {
  return splitAt(statement, new Set(["|"]));
}

/**
 * The term a call means: one stage list per statement. The journal keeps this
 * beside the exact bytes, so a later pass can compare traces.
 */
export function termOf(command: string) {
  return splitStatements(command).map(pipelineStages);
}

function isDeclaration(statement: string) {
  const first = statement.split(/[\s(]/, 1)[0]?.toLowerCase() ?? "";

  if (DECLARATIONS.has(first)) {
    return true;
  }

  return /^\$[\w.]*\s*=/.test(statement);
}

/**
 * The script that prints every statement's value, or null when the command is
 * one statement and the display hook already renders it. Pass `force` when a
 * later statement follows the command, so the hook no longer sees its value.
 */
export function wrapStatements(
  command: string,
  render = "__show",
  force = false,
) {
  const statements = splitStatements(command);

  if (statements.length === 0 || (!force && statements.length < 2)) {
    return null;
  }

  return statements
    .map((statement) =>
      isDeclaration(statement)
        ? statement
        : `(${statement}) | ${render} | print`,
    )
    .join("\n");
}
