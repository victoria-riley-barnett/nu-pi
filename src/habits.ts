import { protectedRanges } from "./statements";

/**
 * Bash habits nu reads as something else. Each names the fix and returns the
 * line to copy: a model repeats an example and argues with prose.
 */
export interface Repair {
  hints: Array<string>;
  line: string;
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
  holds: (command: string) => boolean;
  fix: (command: string) => string;
}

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

/** The statement's first word, with its quoted spans left as data. */
function firstWord(statement: string) {
  return unquoted(statement).trim().split(/\s+/)[0] ?? "";
}

/** A program takes a redirect; an internal command refuses one. `^` names it. */
function runsProgram(statement: string) {
  return firstWord(statement).startsWith("^");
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
const ERR_FILE = /(^|\s)2>(?!\s*(?:\/dev\/null|\$null)\b)(?!&)\s*/;
const OUT_FILE = /(^|\s)1>\s*/;
const MERGE = /(^|\s)\d*>&\d+/;
const MERGE_AT_END = /(^|\s)\d*>&\d+\s*$/;

const HABITS: ReadonlyArray<Habit> = [
  {
    hint: "A program pipes both streams with `out+err>|`, and the pipe follows with no space. Write `^cmd out+err>| length`.",
    holds: (command) =>
      statementsOf(command).some(
        (statement) =>
          statement.next === "|" &&
          MERGE_AT_END.test(unquoted(statement.text)) &&
          runsProgram(statement.text),
      ),
    fix: (command) =>
      perStatement(command, (statement, next) => {
        const found = next === "|" ? spanIn(statement, MERGE) : null;

        return found && runsProgram(statement)
          ? swapSpan(statement, found, "out+err>").trimEnd()
          : statement;
      }),
  },
  {
    hint: "An internal command cannot redirect stderr. Drop `2>&1` and keep the pipe: `ls src | length`.",
    holds: (command) =>
      statementsOf(command).some(
        (statement) =>
          statement.next === "|" &&
          MERGE_AT_END.test(unquoted(statement.text)) &&
          !runsProgram(statement.text),
      ),
    fix: (command) =>
      perStatement(command, (statement, next) => {
        const found = next === "|" ? spanIn(statement, MERGE) : null;

        return found && !runsProgram(statement)
          ? `${cutSpan(statement, found.index ?? 0, spanEnd(found))} `
          : statement;
      }),
  },
  {
    hint: "The answer holds both streams already, so a bare `2>&1` adds nothing: drop it.",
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
    hint: "Bash's `2>` sends stderr to a file. An internal command refuses that word (`print` takes it as an argument) and `$null` is no value. `err>` keeps the failing exit code, so `do -i { ... }` drops the error and exits 0.",
    holds: (command) =>
      statementsOf(command).some(
        (statement) =>
          DISCARD.test(unquoted(statement.text)) &&
          !runsProgram(statement.text),
      ),
    fix: (command) =>
      perStatement(command, (statement) => {
        const found = spanIn(statement, DISCARD);

        if (!found || runsProgram(statement)) {
          return statement;
        }

        return `do -i { ${cutSpan(statement, found.index ?? 0, spanEnd(found))} }`;
      }),
  },
  {
    hint: "Bash's `2>` sends stderr to a file; a program writes it with `err>`, as in `^cmd err> /dev/null`. `$null` is no value, and `/dev/null` is the file.",
    holds: (command) =>
      statementsOf(command).some(
        (statement) =>
          DISCARD.test(unquoted(statement.text)) && runsProgram(statement.text),
      ),
    fix: (command) =>
      perStatement(command, (statement) => {
        const found = spanIn(statement, DISCARD);

        return found && runsProgram(statement)
          ? swapSpan(statement, found, "err> /dev/null")
          : statement;
      }),
  },
  {
    hint: "`1>` names a file for stdout in Nushell; the word is `out>`, as in `1 + 1 out> out.txt`.",
    holds: (command) => OUT_FILE.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) => code.replace(/(^|\s)1>\s*/g, "$1out> ")),
  },
  {
    hint: "`2>` names a file for stderr in Nushell; the word is `err>`, as in `^cmd err> err.txt`.",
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
    hint: "Nushell joins commands with `;`, not `&&`.",
    holds: (command) => /(^|[^&])&&/.test(unquoted(command)),
    fix: (command) => rewrite(command, (code) => code.replace(/&&/g, ";")),
  },
  {
    hint: "Nushell interpolates with `(...)`, not `$(...)`.",
    holds: (command) => /\$\(/.test(unquoted(command)),
    fix: (command) => rewrite(command, (code) => code.replace(/\$\(/g, "(")),
  },
  {
    hint: "Nushell keeps the exit code in `$env.LAST_EXIT_CODE`, not `$?`.",
    holds: (command) => /(?<![_\w])\$\?/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/(?<![_\w])\$\?/g, "$env.LAST_EXIT_CODE"),
      ),
  },
  {
    hint: "Nushell's `mkdir` makes each parent already, so it takes no `-p`.",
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
    hint: "Nushell reads part of a string with `str substring A..B`, not `str slice A..B`.",
    holds: (command) => /\bstr\s+slice\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/\bstr\s+slice\b/g, "str substring"),
      ),
  },
  {
    hint: "Nushell cuts a string to its first N characters with `str substring 0..N`, not `str truncate N`.",
    holds: (command) => /\bstr\s+truncate\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/\bstr\s+truncate\s+([^\s;|)]+)/g, "str substring 0..$1"),
      ),
  },
  {
    hint: "Nushell loops with `for x in $list { ... }`, not `foreach`.",
    holds: (command) => /(^|[\s;|])foreach\b/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) => code.replace(/(^|[\s;|])foreach\b/g, "$1for")),
  },
  {
    hint: "`sort` orders a whole list. Name a column with `sort-by COLUMN`.",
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
    hint: "Nushell declares a variable with `let`, not with a bare `$x =`: write `let x = 1`. `$env.X =` stays as it is.",
    holds: (command) =>
      /(^|[\s;|])\$[A-Za-z_]\w*\s*=(?!=|~)/.test(unquoted(command)),
    fix: (command) =>
      rewrite(command, (code) =>
        code.replace(/(^|[\s;|])\$([A-Za-z_]\w*)\s*=(?!=|~)/g, "$1let $2 ="),
      ),
  },
  {
    hint: "Nushell reads `$x?.b` as `($x | get b?)`; `get` has no `-i` flag in 0.117.",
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
    hint: 'Nushell has no `-i` on `=~`; the flag goes in the pattern as `(?i)`: `=~ "(?i)x"`.',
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
    hint: "A duration needs a unit: `sleep 6sec`, not `sleep 6`.",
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

/** The repair for a line with bash habits, or null when there is nothing to fix. */
export function repairOf(command: string): Repair | null {
  const held = HABITS.filter((habit) => habit.holds(command));

  if (held.length === 0) {
    return null;
  }

  return {
    hints: held.map((habit) => habit.hint),
    line: held.reduce((line, habit) => habit.fix(line), command),
  };
}
