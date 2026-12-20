import { astOf, errorSourceSpan, errorText } from "./ast";
import { protectedRanges } from "./line";
import { externalsOf, type ScopeEntry, scopeOf } from "./nu";

/**
 * Bash habits nu reads as something else, and parse fixes for syntax nu
 * refuses. Each names the fix and returns the line to copy: a model repeats an
 * example and argues with prose.
 */
export interface Repair {
  kind: "bashism" | "parse";
  hints: Array<string>;
  line: string;
  /** A fix obvious enough to apply in place on a run, with no refusal. */
  auto?: boolean;
}

/**
 * One bash habit, kept together with its fix: a hint alone leaves the model
 * arguing, and a fix alone leaves it without the reason to try again.
 *
 * Nu reads a quoted span as data and a comment as prose, so a habit inside one
 * is not a habit and a fix must not rewrite one: `2>&1` in `^bash -c '...'` is
 * bash's, not ours.
 */
interface Habit {
  hint: string;
  holds: (command: string, isProgram: ProgramOf) => boolean;
  fix: (command: string, isProgram: ProgramOf) => string;
  auto?: boolean;
}

/** Whether one statement calls a program, as the scope answers it. */
type ProgramOf = (statement: string) => boolean;

/** The line's code, with every quoted span and comment blanked. */
function unquoted(command: string) {
  let out = "";
  let from = 0;

  for (const range of protectedRanges(command)) {
    out +=
      command.slice(from, range.start) +
      " ".repeat(Math.max(0, range.end - range.start));
    from = range.end;
  }

  return out + command.slice(from);
}

/** `change` over the line's code, and never over a quoted span or a comment. */
function rewrite(command: string, change: (code: string) => string) {
  let out = "";
  let from = 0;

  for (const range of protectedRanges(command)) {
    out +=
      change(command.slice(from, range.start)) +
      command.slice(range.start, range.end);
    from = range.end;
  }

  return out + change(command.slice(from));
}

/**
 * The line's statements, each with the character that ended it. A separator is
 * a `;`, a pipe, a newline or the boundary of a block, and never a character
 * inside a quoted span, because `unquoted` blanks those.
 */
function statementsOf(command: string) {
  const code = unquoted(command);
  const found: Array<{ text: string; next: string }> = [];
  let from = 0;

  for (let at = 0; at <= code.length; at += 1) {
    const mark = code.charAt(at);

    if (at < code.length && !";|\n{}".includes(mark)) {
      continue;
    }

    found.push({ text: command.slice(from, at), next: mark });
    from = at + 1;
  }

  return found;
}

/** `change` over each statement of the line, its separators left in place. */
function perStatement(
  command: string,
  change: (statement: string, next: string) => string,
) {
  return statementsOf(command)
    .map(
      (statement) =>
        `${change(statement.text, statement.next)}${statement.next}`,
    )
    .join("");
}

/** A statement's first word, with its quoted spans left as data. */
function firstWord(statement: string) {
  return unquoted(statement).trim().split(/\s+/)[0] ?? "";
}

/**
 * Whether `mut <name>` stands before this point. nu allows `$name = …` to
 * reassign a mutable variable, so that line is not the bash habit.
 */
function declaresMut(before: string, name: string) {
  return new RegExp(`(^|[\\s;|])mut\\s+${name}\\b`).test(before);
}

/** The first `$x = …` that no `mut x` stands before, or null. */
function onceAssigned(code: string) {
  for (const found of code.matchAll(/(^|[\s;|])\$([A-Za-z_]\w*)\s*=(?!=|~)/g)) {
    if (!declaresMut(code.slice(0, found.index), found[2])) {
      return found;
    }
  }

  return null;
}

/**
 * Whether one statement calls a program. A program takes a redirect; an
 * internal command refuses one.
 *
 * `^` names a program, and a `/` names one by path, so both answer without the
 * scope. A bare word falls through to `PATH` in nu, so the scope says which: nu
 * calls a program on `PATH` an external, a builtin, alias or variable is nu's
 * own, and a word the scope does not know stays internal, which is the answer
 * that refuses least. No entries means no scope, and the same answer.
 */
function runsProgram(statement: string, entries?: readonly ScopeEntry[]) {
  const head = firstWord(statement);

  if (head.startsWith("^") || head.includes("/")) {
    return true;
  }

  const found = entries?.find((entry) => entry.name === head);

  return found?.kind === "external";
}

/** The statement with the span at [from, to) cut, and its spaces tidied. */
function cutSpan(statement: string, from: number, to: number) {
  return `${statement.slice(0, from)}${statement.slice(to)}`.trim();
}

/** The statement with the span `found` swapped for `text`. */
function swapSpan(statement: string, found: RegExpMatchArray, text: string) {
  const at = found.index ?? 0;

  return `${statement.slice(0, at)}${found[1] ?? ""}${text}${statement.slice(at + found[0].length)}`;
}

/** The span of `pattern` in the statement's code, or null. */
function spanIn(statement: string, pattern: RegExp) {
  return unquoted(statement).match(pattern);
}

/** The span's place in the statement, which `unquoted` keeps aligned. */
function spanEnd(found: RegExpMatchArray) {
  return (found.index ?? 0) + found[0].length;
}

/**
 * Where `=~ -i` sits, and where the pattern's open quote sits after it. The
 * quoted pattern is a blank span in the line's code, so the quote is read from
 * the line itself, and only spaces may sit between the flag and the quote.
 */
function flagInPattern(command: string) {
  const found = unquoted(command).match(/=~\s+-i/);

  if (!found) {
    return null;
  }

  const from = spanEnd(found);
  const quotes = ['"', "'"]
    .map((quote) => command.indexOf(quote, from))
    .filter((at) => at !== -1);

  if (quotes.length === 0) {
    return null;
  }

  const quoteAt = Math.min(...quotes);

  return /^\s*$/.test(command.slice(from, quoteAt))
    ? { flagAt: found.index ?? 0, quoteAt }
    : null;
}

/** A stream dropped, a stream sent to a file, and both streams merged. */
const DISCARD = /(^|\s)2>\s*(?:\/dev\/null|\$null)\b/;
const ERR_DISCARD = /(^|\s)err>\s*(?:\/dev\/null|\$null)\b/;
const ERR_FILE = /(^|\s)2>(?!\s*(?:\/dev\/null|\$null)\b)(?!&)\s*/;
const OUT_FILE = /(^|\s)1>\s*/;
const MERGE = /(^|\s)\d*>&\d+/;
const MERGE_AT_END = /(^|\s)\d*>&\d+\s*$/;

/**
 * The heads a redirect habit reads as a program or not, so a caller asks nu
 * about the bare words a redirect sits behind and about no others.
 */
export function programHeads(command: string) {
  const heads: Array<string> = [];

  for (const statement of statementsOf(command)) {
    const code = unquoted(statement.text);

    if (!DISCARD.test(code) && !ERR_DISCARD.test(code) && !MERGE.test(code)) {
      continue;
    }

    const head = firstWord(statement.text);

    // A word with a quote, a `$` or a `(` is nu's own value, not a name.
    if (/^[A-Za-z0-9_.+-]+$/.test(head) && !heads.includes(head)) {
      heads.push(head);
    }
  }

  return heads;
}

const STR_APPEND = /\bstr\s+append\b/;

/** One `A | str append B` becomes `((A) + B)`, keeping any later stages. */
function fixAppends(command: string) {
  const parts = statementsOf(command);

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];

    if (!part) {
      continue;
    }

    const found = STR_APPEND.exec(unquoted(part.text));

    if (!found) {
      continue;
    }

    // Walk back to the start of this pipeline: the stages before `str append`
    // are joined by `|`, while `;`, a newline or a brace opens a new one.
    let start = index;
    while (start > 0 && parts[start - 1]?.next === "|") {
      start -= 1;
    }

    if (start === index) {
      continue;
    }

    const upstream = parts.slice(start, index);
    const left = upstream
      .map((piece, position) =>
        position < upstream.length - 1
          ? `${piece.text}${piece.next}`
          : piece.text,
      )
      .join("")
      .trim();
    const arg = part.text.slice((found.index ?? 0) + found[0].length).trim();

    parts.splice(start, index - start + 1, {
      text: `((${left}) + ${arg})`,
      next: part.next,
    });
    index = start;
  }

  return parts.map((part) => `${part.text}${part.next}`).join("");
}

const HABITS: ReadonlyArray<Habit> = [
  {
    hint: "Pipe both streams with `out+err>|`. Put no space before `|`.",
    auto: true,
    holds: (command, isProgram) =>
      statementsOf(command).some(
        (statement) =>
          statement.next === "|" &&
          MERGE_AT_END.test(unquoted(statement.text)) &&
          isProgram(statement.text),
      ),
    fix: (command, isProgram) =>
      perStatement(command, (statement, next) => {
        const found = next === "|" ? spanIn(statement, MERGE) : null;

        return found && isProgram(statement)
          ? swapSpan(statement, found, "out+err>").trimEnd()
          : statement;
      }),
  },
  {
    hint: "An internal command has no stderr redirect. Drop `2>&1`.",
    auto: true,
    holds: (command, isProgram) =>
      statementsOf(command).some(
        (statement) =>
          statement.next === "|" &&
          MERGE_AT_END.test(unquoted(statement.text)) &&
          !isProgram(statement.text),
      ),
    fix: (command, isProgram) =>
      perStatement(command, (statement, next) => {
        const found = next === "|" ? spanIn(statement, MERGE) : null;

        return found && !isProgram(statement)
          ? `${cutSpan(statement, found.index ?? 0, spanEnd(found))} `
          : statement;
      }),
  },
  {
    hint: "Both streams arrive on their own. Drop `2>&1`.",
    auto: true,
    holds: (command) =>
      statementsOf(command).some(
        (statement) =>
          statement.next !== "|" && MERGE.test(unquoted(statement.text)),
      ),
    fix: (command) =>
      perStatement(command, (statement, next) => {
        const found = next === "|" ? null : spanIn(statement, MERGE);

        return found
          ? cutSpan(statement, found.index ?? 0, spanEnd(found))
          : statement;
      }),
  },
  {
    hint: "An internal command has no stderr redirect. `do -i { … }` runs it quietly.",
    auto: true,
    holds: (command, isProgram) =>
      statementsOf(command).some(
        (statement) =>
          DISCARD.test(unquoted(statement.text)) && !isProgram(statement.text),
      ),
    fix: (command, isProgram) =>
      perStatement(command, (statement) => {
        const found = spanIn(statement, DISCARD);

        if (!found || isProgram(statement)) {
          return statement;
        }

        return `do -i { ${cutSpan(statement, found.index ?? 0, spanEnd(found))} }`;
      }),
  },
  {
    hint: "A program's stderr goes to `err>`, as in `^cmd err> /dev/null`.",
    auto: true,
    holds: (command, isProgram) =>
      statementsOf(command).some(
        (statement) =>
          DISCARD.test(unquoted(statement.text)) && isProgram(statement.text),
      ),
    fix: (command, isProgram) =>
      perStatement(command, (statement) => {
        const found = spanIn(statement, DISCARD);

        return found && isProgram(statement)
          ? swapSpan(statement, found, "err> /dev/null")
          : statement;
      }),
  },
  {
    hint: "An internal command has no stderr redirect. `do -i { … }` runs it quietly.",
    auto: true,
    holds: (command, isProgram) =>
      statementsOf(command).some(
        (statement) =>
          ERR_DISCARD.test(unquoted(statement.text)) &&
          !isProgram(statement.text),
      ),
    fix: (command, isProgram) =>
      perStatement(command, (statement) => {
        const found = spanIn(statement, ERR_DISCARD);

        if (!found || isProgram(statement)) {
          return statement;
        }

        return `do -i { ${cutSpan(statement, found.index ?? 0, spanEnd(found))} }`;
      }),
  },
  {
    hint: "Name stdout with `out>`, not `1>`.",
    auto: true,
    holds: (command) => OUT_FILE.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) => code.replace(/(^|\s)1>\s*/g, "$1out> ")),
  },
  {
    hint: "Name stderr with `err>`, not `2>`.",
    auto: true,
    holds: (command) => ERR_FILE.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(
          /(^|\s)2>(?!\s*(?:\/dev\/null|\$null)\b)(?!&)\s*/g,
          "$1err> ",
        ),
      ),
  },
  {
    hint: "Join commands with `;`, not `&&`.",
    holds: (command) => /(^|[^&])&&/.test(unquoted(command)),
    fix: (command) => rewrite(command, (code) => code.replace(/&&/g, ";")),
  },
  {
    hint: "Interpolate with `(...)`, not `$(...)`.",
    holds: (command) => /\$\(/.test(unquoted(command)),
    fix: (command) => rewrite(command, (code) => code.replace(/\$\(/g, "(")),
  },
  {
    hint: "Read the exit code from `$env.LAST_EXIT_CODE`, not `$?`.",
    holds: (command) => /(?<![_\w])\$\?/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/(?<![_\w])\$\?/g, "$env.LAST_EXIT_CODE"),
      ),
  },
  {
    hint: "Drop `-p`. `mkdir` makes each parent.",
    holds: (command) =>
      /(^|[\s;|])mkdir\s+(-p|--parents)\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/(^|[\s;|])mkdir\s+(-p|--parents)\b/g, "$1mkdir"),
      ),
  },
  {
    hint: 'Nushell sets an environment variable with `$env.NAME = "value"`, not `export`.',
    holds: (command) =>
      /(^|[\s;|])export\s+[A-Za-z_]\w*=/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code
          .replace(
            /(^|[\s;|])export\s+([A-Za-z_]\w*)\s*=\s*(\S+)/g,
            (_match, lead: string, name: string, value: string) =>
              `${lead}$env.${name} = "${value}"`,
          )
          // A quoted value is not in `code`, so the value keeps its own quotes.
          .replace(
            /(^|[\s;|])export\s+([A-Za-z_]\w*)\s*=\s*/g,
            (_match, lead: string, name: string) => `${lead}$env.${name} = `,
          ),
      ),
  },
  {
    hint: "Read part of a string with `str substring A..B`.",
    holds: (command) => /\bstr\s+slice\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/\bstr\s+slice\b/g, "str substring"),
      ),
  },
  {
    hint: "Write `str substring 0..N`, not `str truncate N`.",
    holds: (command) => /\bstr\s+truncate\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/\bstr\s+truncate\s+([^\s;|)]+)/g, "str substring 0..$1"),
      ),
  },
  {
    hint: "Loop with `for x in $list { ... }`.",
    holds: (command) => /(^|[\s;|])foreach\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) => code.replace(/(^|[\s;|])foreach\b/g, "$1for")),
  },
  {
    hint: "`sort` orders a list. Name a column with `sort-by`.",
    // One bare word is a column: a flag, a pipe and the end of the line are not.
    // Two words stay nu's own usage error, which names the signature to write.
    holds: (command) =>
      /(^|[\s;|])sort\s+[^\s|;-]+(?=[ \t]*(?:$|\n|[|;]))/.test(
        unquoted(command),
      ),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(
          /(^|[\s;|])sort\s+(?=[^\s|;-]+[ \t]*(?:$|\n|[|;]))/g,
          "$1sort-by ",
        ),
      ),
  },
  {
    hint: "Declare a variable with `let`: `let x = 1`. `$env.X =` stays.",
    holds: (command) => onceAssigned(unquoted(command)) !== null,
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(
          /(^|[\s;|])\$([A-Za-z_]\w*)\s*=(?!=|~)/g,
          (match, lead: string, name: string, at: number, all: string) =>
            declaresMut(all.slice(0, at), name)
              ? match
              : `${lead}let ${name} =`,
        ),
      ),
  },
  {
    hint: "Write `($x | get b?)`. `get` takes no `-i` in 0.117.",
    holds: (command) =>
      /\$[A-Za-z_]\w*\?\.[A-Za-z_]\w*(?!\.)/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(
          /\$([A-Za-z_]\w*)\?\.([A-Za-z_]\w*)(?!\.)/g,
          "($$$1 | get $2?)",
        ),
      ),
  },
  {
    hint: 'Put the flag in the pattern: `=~ "(?i)x"`.',
    holds: (command) => flagInPattern(command) !== null,
    fix: (command) => {
      const found = flagInPattern(command);

      if (found === null) {
        return command;
      }

      // The flag leaves the line, and enters the pattern it stands in front of.
      const tail = command.slice(found.quoteAt);

      return `${command.slice(0, found.flagAt)}=~ ${tail.charAt(0)}(?i)${tail.slice(1)}`;
    },
  },
  {
    hint: 'Append a string with `+`: `($x + "y")`. `str append` is not in nu 0.117.',
    holds: (command) => fixAppends(command) !== command,
    fix: (command) => fixAppends(command),
  },
  {
    hint: "Copy a directory with `--recursive`: `cp` takes no `-R`.",
    holds: (command) => /(^|[\s;|])cp\s+-R(?=\s|$)/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/(^|[\s;|])cp(\s+)-R(?=\s|$)/g, "$1cp$2--recursive"),
      ),
  },
  {
    hint: "Give a duration a unit: `sleep 6sec`.",
    holds: (command) =>
      /(^|[\s;|])sleep\s+\d+(?![\w.])(?=\s*(?:$|[;|)\]}]))/.test(
        unquoted(command),
      ),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(
          /(^|[\s;|])sleep\s+(\d+)(?![\w.])(?=\s*(?:$|[;|)\]}]))/g,
          "$1sleep $2sec",
        ),
      ),
  },
];

/**
 * The repair for a line with bash habits, or null when there is nothing to
 * fix. `entries` is the scope the line runs in, so a bare program reads as a
 * program; a caller without one reads every bare word as internal.
 */
export function repairOf(
  command: string,
  entries?: readonly ScopeEntry[],
): Repair | null {
  const isProgram: ProgramOf = (statement) => runsProgram(statement, entries);
  const held = HABITS.filter((habit) => habit.holds(command, isProgram));

  if (held.length === 0) {
    return null;
  }

  return {
    kind: "bashism",
    hints: held.map((habit) => habit.hint),
    line: held.reduce((line, habit) => habit.fix(line, isProgram), command),
    auto: held.every((habit) => habit.auto === true),
  };
}

/** Rewrite `$d/path` to `$"($d)/path"`, the form nu parses. */
function fixVariablePaths(command: string) {
  let changed = false;
  const line = rewrite(command, (code) =>
    code.replace(
      /\$([A-Za-z_]\w*)\/([^\s;|)\]}"']*)/g,
      (_match, name: string, rest: string) => {
        changed = true;
        return `$"($${name})/${rest}"`;
      },
    ),
  );

  return changed ? line : null;
}

/** Double the backslash nu named in an escape error, until the line parses. */
async function fixEscapes(command: string, cwd: string) {
  let line = command;

  for (let step = 0; step < 8; step += 1) {
    const parsed = await astOf(line, cwd);

    if (!parsed?.error) {
      return line === command ? null : line;
    }

    if (!/unrecognized escape sequence/i.test(errorText(parsed.error))) {
      return null;
    }

    const span = errorSourceSpan(parsed);
    if (!span) {
      return null;
    }

    const slice = line.slice(span.start, span.end);
    const found = slice.indexOf("\\");

    if (found === -1) {
      return null;
    }

    const at = span.start + found;
    line = `${line.slice(0, at)}\\${line.slice(at)}`;
  }

  return null;
}

/** A parse error nu named, with the line that parses, or null. */
async function parseRepairFor(
  command: string,
  cwd: string,
): Promise<Repair | null> {
  const parsed = await astOf(command, cwd);

  if (!parsed?.error) {
    return null;
  }

  const message = errorText(parsed.error);
  const span = errorSourceSpan(parsed);
  const at = span ? command.slice(span.start, span.end) : "";

  if (/valid variable name/i.test(message) && at.includes("$")) {
    const fixed = fixVariablePaths(command);

    if (fixed !== null) {
      const checked = await astOf(fixed, cwd);

      if (checked && !checked.error) {
        return {
          kind: "parse",
          hints: ['Write a path made from a variable as `$"($x)/\u2026"`.'],
          line: fixed,
        };
      }
    }
  }

  if (/unrecognized escape sequence/i.test(message)) {
    const fixed = await fixEscapes(command, cwd);

    if (fixed !== null) {
      return {
        kind: "parse",
        hints: [
          'Write a regex escape in `"\u2026"` as `\\\\.`, or use single quotes.',
        ],
        line: fixed,
      };
    }
  }

  return null;
}

/**
 * The repair a call gets, with nu deciding. The scope answers nu's own names
 * and `which` answers the bare head, so `rg` reads as a program and `ls` does
 * not. A line with no habit asks nu nothing: the scope is a spawn.
 */
export async function repairFor(
  command: string,
  cwd: string,
  config: string,
): Promise<Repair | null> {
  // Whichever branch a habit takes, a habit that holds without the scope holds
  // with it, so this answer decides whether a spawn is worth making.
  if (repairOf(command) !== null) {
    const entries = [
      ...(await scopeOf(cwd, config)),
      ...(await externalsOf(programHeads(command), cwd, config)),
    ];
    const habit = repairOf(command, entries);

    if (habit) {
      const parse = await parseRepairFor(habit.line, cwd);

      return parse
        ? {
            ...habit,
            hints: [...habit.hints, ...parse.hints],
            line: parse.line,
          }
        : habit;
    }
  }

  return parseRepairFor(command, cwd);
}
