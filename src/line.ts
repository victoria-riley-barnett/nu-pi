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

import { astOf } from "./ast";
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
      isDeclaration(nested) ? nested : `(${nested}) | ${render} | print`,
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
      : `(${withBody}) | ${render} | print`;

    wrapped.push(save === "" ? line : `${line}\n${save}`);
  }

  return wrapped.join("\n");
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

  const [stdout, parsed] = await Promise.all([
    runCheck(file, options.config, options.cwd),
    astOf(text, options.cwd),
  ]);

  return {
    text,
    term: parsed?.term ?? [],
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
