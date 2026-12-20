/**
 * `nu -c` renders one value per call: the last one. Every statement before it
 * is evaluated and dropped. This module turns multi-statement text into a script
 * that prints each statement's value, so a call reports everything it did.
 *
 * A statement keeps its own meaning: declarations pass through untouched, and
 * anything else runs in a subexpression with one render call after it.
 */

import { astOf } from "./ast";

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

export function isDeclaration(statement: string) {
  const first = statement.split(/[\s(]/, 1)[0]?.toLowerCase() ?? "";

  if (DECLARATIONS.has(first)) {
    return true;
  }

  return /^\$[\w.]*\s*=/.test(statement);
}

/** A loop discards the value of each body statement, so the tool prints it. */
const LOOP = /^\s*(for|while|loop)\b/;

function blanked(text: string) {
  const chars = text.split("");

  for (const range of protectedRanges(text)) {
    for (let at = range.start; at < range.end; at += 1) {
      if (chars[at] !== "\n") {
        chars[at] = " ";
      }
    }
  }

  return chars.join("");
}

/** The last brace block in a loop statement: its body. */
function loopBodySpan(statement: string) {
  const code = blanked(statement);
  let end = -1;

  for (let at = code.length - 1; at >= 0; at -= 1) {
    if (code[at] === "}") {
      end = at;
      break;
    }
  }

  if (end === -1) {
    return null;
  }

  let depth = 0;

  for (let at = end; at >= 0; at -= 1) {
    if (code[at] === "}") {
      depth += 1;
    } else if (code[at] === "{") {
      depth -= 1;

      if (depth === 0) {
        return { start: at, end: end + 1 };
      }
    }
  }

  return null;
}

async function wrapLoopBodies(statement: string, render: string) {
  if (!LOOP.test(statement)) {
    return statement;
  }

  const span = loopBodySpan(statement);

  if (!span) {
    return statement;
  }

  const body = statement.slice(span.start + 1, span.end - 1);
  const parsed = await astOf(body);

  if (!parsed || parsed.statements.length === 0) {
    return statement;
  }

  const parts: Array<string> = [];

  for (const inner of parsed.statements) {
    const nested = await wrapLoopBodies(inner, render);
    parts.push(
      isDeclaration(nested) ? nested : `(${nested}) | ${render} | print $in`,
    );
  }

  return `${statement.slice(0, span.start + 1)}\n${parts.join("\n")}\n${statement.slice(span.end - 1)}`;
}

/**
 * Every statement as its own line, so each value reaches the answer. The
 * statements and stages are nu's own parse, so strings, comments and blocks
 * never split in the wrong place. `save` follows each wrapped statement: a
 * `cd` writes the new directory at once, so a later failure cannot lose it.
 */
export async function wrapStatements(
  command: string,
  render = "__show",
  force = false,
  save = "",
) {
  const parsed = await astOf(command);

  // A line nu cannot parse goes to nu as written, so nu reports its own error.
  if (!parsed || parsed.error || parsed.statements.length === 0) {
    return null;
  }

  const statements = parsed.statements;

  if (!force && statements.length < 2) {
    return null;
  }

  const wrapped: Array<string> = [];

  for (const statement of statements) {
    const withBody = await wrapLoopBodies(statement, render);
    const line = isDeclaration(withBody)
      ? withBody
      : `(${withBody}) | ${render} | print $in`;

    wrapped.push(save === "" ? line : `${line}\n${save}`);
  }

  return wrapped.join("\n");
}
