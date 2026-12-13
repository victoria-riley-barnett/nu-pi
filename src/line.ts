/**
 * `nu -c` renders one value per call: the last one. Every statement before it
 * is evaluated and dropped. This module turns multi-statement text into a script
 * that prints each statement's value, so a call reports everything it did.
 *
 * A statement keeps its own meaning: declarations pass through untouched, and
 * anything else runs in a subexpression with one render call after it.
 */

import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { ScopeEntry } from "./nu";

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

export function isDeclaration(statement: string) {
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
/**
 * Every statement as its own line, so each value reaches the answer. `save`
 * follows each wrapped statement: a `cd` writes the new directory at once, so
 * a later failure cannot lose it.
 */
export function wrapStatements(
  command: string,
  render = "__show",
  force = false,
  save = "",
) {
  const statements = splitStatements(command);

  if (statements.length === 0 || (!force && statements.length < 2)) {
    return null;
  }

  return statements
    .map((statement) => {
      const wrapped = isDeclaration(statement)
        ? statement
        : `(${statement}) | ${render} | print`;

      return save === "" ? wrapped : `${wrapped}\n${save}`;
    })
    .join("\n");
}

export interface Diagnostic {
  line: number;
  message: string;
  severity: string;
}

export interface Check {
  text: string;
  term: Array<Array<string>>;
  diagnostics: Array<Diagnostic>;
  writes: Array<string>;
  paths: Array<string>;
}

const REDIRECT = /(?:^|\s)(o>|err>|out\+err>|>>)\s*(\S+)/g;
/** A bare `>` is a redirect or a comparison. Only a path-like target settles it. */
const BARE_REDIRECT = /(?:^|\s)>\s*(\S+)/g;
const PATHLIKE = /[/.~]/;
const SAVE = /\bsave\s+(?:--\w+\s+)*([^\s|;]+)/g;
const WRITES = /\b(rm|mv|cp|mkdir|touch|truncate)\s+([^\s|;]+)/g;
const PATHISH =
  /(?:^|[\s|;])((?:\.{1,2}\/|~\/|\/)?[\w.-]+(?:\/[\w.-]+)+|[\w-]+\.[a-z]{1,6})(?=$|[\s|;])/gi;

/** A form nu parses before it looks a name up, so it needs no entry. */
const KEYWORDS = new Set([
  "let",
  "mut",
  "const",
  "def",
  "export",
  "use",
  "source",
  "if",
  "else",
  "for",
  "while",
  "match",
  "try",
  "return",
  "do",
]);

/** A path a program runs from, not a name the scope holds. */
function isPathForm(head: string) {
  return head.startsWith("~") || head.startsWith("/") || head.includes("/");
}

/**
 * Whether the first word of a line is a name the scope has. nu turns any bare
 * word into an external call, so prose and code look alike there; this answers
 * the part nu cannot, and reads entries already fetched, never a new spawn.
 */
export function bound(head: string, entries: readonly ScopeEntry[]): boolean {
  const word = head.trim().split(/[\s;,]+/)[0] ?? "";

  if (!word) {
    return false;
  }

  if (word.startsWith("$") || isPathForm(word)) {
    return true;
  }

  if (KEYWORDS.has(word)) {
    return true;
  }

  return entries.some((entry) => entry.name === word);
}

/** The character offset of a span, as `--ide-check` reports it. */
function lineAt(text: string, offset: number) {
  return text.slice(0, Math.max(0, offset)).split("\n").length;
}

function diagnosticsOf(stdout: string, text: string) {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line) as {
          severity?: string;
          message?: string;
          span?: { start?: number };
        };

        if (!entry.message) {
          return [];
        }

        return [
          {
            line: lineAt(text, entry.span?.start ?? 0),
            message: entry.message,
            severity: entry.severity ?? "Error",
          },
        ];
      } catch {
        return [];
      }
    });
}

/** The places a line names as targets: read off the text, never guessed. */
export function writesOf(text: string) {
  const named: Array<string> = [];

  for (const match of text.matchAll(REDIRECT)) {
    if (match[2] && !match[2].startsWith("&")) {
      named.push(match[2]);
    }
  }

  // `where size > 1kb` is a comparison; `ls > out.txt` names a file.
  for (const match of text.matchAll(BARE_REDIRECT)) {
    const target = match[1];

    if (target && !target.startsWith("$") && PATHLIKE.test(target)) {
      named.push(target);
    }
  }

  for (const match of text.matchAll(SAVE)) {
    if (match[1] && !match[1].startsWith("$")) {
      named.push(match[1]);
    }
  }

  for (const match of text.matchAll(WRITES)) {
    named.push(`${match[1]} ${match[2]}`);
  }

  return [...new Set(named)];
}

/** The paths a line names that exist where it would run. */
function pathsOf(text: string, cwd: string) {
  const found: Array<string> = [];

  for (const match of text.matchAll(PATHISH)) {
    const path = match[1];
    if (!path) {
      continue;
    }

    try {
      statSync(resolve(cwd, path.replace(/^~\//, `${process.env.HOME}/`)));
      found.push(path);
    } catch {
      // A path that is not there yet is not an answer.
    }
  }

  return [...new Set(found)];
}

function runCheck(file: string, config: string, cwd: string) {
  return new Promise<string>((resolve_) => {
    const child = spawn("nu", ["--config", config, "--ide-check", "20", file], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Array<Buffer> = [];

    child.stdout?.on("data", (data) => stdout.push(Buffer.from(data)));
    child.stderr?.on("data", () => {});
    child.on("error", () => resolve_(""));
    child.on("close", () =>
      resolve_(Buffer.concat(stdout).toString("utf-8").trim()),
    );
  });
}

/**
 * What a line means before anything runs: its statements, its term, what nu
 * makes of the syntax, and the paths it names. Effects wait for `run`.
 */
export async function checkLine(
  text: string,
  options: { cwd: string; config: string; dir: string; name: string },
): Promise<Check> {
  const file = join(options.dir, `nu-check-${options.name}.nu`);
  writeFileSync(file, text, "utf-8");

  const stdout = await runCheck(file, options.config, options.cwd);

  return {
    text,
    term: termOf(text),
    diagnostics: diagnosticsOf(stdout, text),
    writes: writesOf(text),
    paths: pathsOf(text, options.cwd),
  };
}

/** A check as the rows a model reads before it commits to a call. */
export function formatCheck(check: Check) {
  const statements = check.term.map(
    (stages, index) => `${index + 1}  ${stages.join(" | ")}`,
  );

  const diagnostics = check.diagnostics.map(
    (entry) => `${entry.severity} line ${entry.line}: ${entry.message}`,
  );

  const notes = [
    check.writes.length > 0
      ? `writes named: ${check.writes.join(", ")} (not run)`
      : "writes named: none",
    check.paths.length > 0 ? `paths here: ${check.paths.join(", ")}` : "",
  ].filter(Boolean);

  return [
    `${statements.length} statement${statements.length === 1 ? "" : "s"}`,
    ...statements,
    ...(diagnostics.length > 0 ? diagnostics : ["no parse errors"]),
    ...notes,
  ].join("\n");
}
