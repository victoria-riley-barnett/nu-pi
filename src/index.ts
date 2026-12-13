import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
  type BashOperations,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  formatSize,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";

import { checkLine, formatCheck } from "./check";
import { AGENT_CONFIG, configFor, digest } from "./config";
import { capCard, keepBothEnds } from "./cut";
import {
  digestOf,
  expandJet,
  Journal,
  type JournalRow,
  jetNameProblem,
  jetNames,
  type ToolMode,
} from "./journal";
import {
  diagnosticOf,
  diagnosticsOf,
  type NuDiagnostic,
  outputWithoutErrors,
} from "./nu-diagnostic";
import { formatOutline, outlineOf } from "./outline";
import { formatProblem, nearLine, type Problem } from "./problem";
import {
  describedAnything,
  describeName,
  formatDescription,
  formatScope,
  formatSearch,
  nearestNames,
  type ScopeEntry,
  scopeOf,
  searchName,
  usageLine,
} from "./scope";
import { protectedRanges, wrapStatements } from "./statements";

const NUSHELL_COMMAND = "nu";
const CANCEL_HINT = "Press Escape to cancel.";
const CWD_STATE_FILE = "nu-cwd";
/** Every answer lands here as one card, so a later call can read it again. */
const CARD_FOLDER = "cards";

/** A card over this size keeps its head and its tail instead of all of it. */
export { CARD_MAX_BYTES, capCard } from "./cut";

/** How much of the call's first line the answer repeats. */
const HEAD_ROOM = 60;
/** The head's share of a long first line, before the mark. */
const HEAD_KEEP = 40;
/** The tail's share, so two similar long calls read apart. */
const TAIL_KEEP = 18;

type BashToolUpdate = AgentToolResult<undefined>;

function killNushellProcessTree(pid?: number) {
  if (!pid) {
    return;
  }

  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // process tree already exited
      return;
    }
  }

  // A nu that ignores SIGTERM must not hold the call, so SIGKILL follows.
  const kill = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // process tree already exited
      }
    }
  }, 2000);

  kill.unref();
}

/**
 * A line that outlives this answers `(problem timeout …)` instead of holding
 * the turn. A search over the whole disk is the common case, and a person can
 * still ask for longer on the call.
 */
export const DEFAULT_TIMEOUT_SECONDS = 120;

const NU_TOOL = "nu";

/** The collapsed row shows this many lines of an answer. */
const PREVIEW_LINES = 12;

/** The call as one line: the mode when it is not `run`, then the command. */
export function callLine(args: { command?: string; mode?: string }) {
  const command = String(args.command ?? "").replace(/\s*\n\s*/g, " ; ");
  const mode = args.mode && args.mode !== "run" ? `${args.mode}  ` : "";

  return `nu  ${mode}${command}`;
}

/** The id the answer is named by, out of its first line. */
export function tagOf(head: string) {
  return head.match(/^nu:\d+/)?.[0] ?? head;
}

/** The answer's text, out of the tool result. */
function textOf(result: AgentToolResult<unknown>) {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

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

/**
 * A line that always ends a script, even when it printed nothing, as `cd` does.
 * A failed save must not turn a good command into an error. The old name is
 * read too, because a vendored `agent.nu` from an earlier release names it.
 */
const SAVE_CWD =
  "try { $env.PWD | save --force ($env.NU_PI_CWD_STATE? | default $env.PI_NU_CWD_STATE?) } catch { null }";

function getNuArgs(
  command: string,
  config = AGENT_CONFIG,
  render = "__show",
  saveCwd = false,
) {
  const script = wrapStatements(command, render, saveCwd) ?? command;

  return [
    "--config",
    config,
    "-c",
    saveCwd ? `${script}\n${SAVE_CWD}` : script,
  ];
}

/**
 * The answer with nu's one-line warnings removed: each of those answers as a
 * problem value below, so the same words would otherwise appear twice.
 */
function keepValues(output: string) {
  return output
    .split("\n")
    .filter((line) => !/^Warning: .+[.!]\s*:/.test(line))
    .join("\n")
    .trim();
}

/**
 * One answer, kept whole as a card beside the session. A card is the handle:
 * the call names its id, and `recall <id>` gives the bytes back on request.
 */
async function saveCard(dir: string, name: string, text: string) {
  const folder = join(dir, CARD_FOLDER);
  const path = join(folder, `${name}.txt`);

  try {
    await mkdir(folder, { recursive: true });
    await writeFile(path, capCard(text));
    return `${CARD_FOLDER}/${name}.txt`;
  } catch {
    // A card that cannot be written never costs the call its answer.
    return null;
  }
}

/**
 * A long answer keeps its first lines and its last, with a mark where the rest
 * went. The card keeps the whole of it, and the refusal names the card, never
 * the tree the call works in.
 */
export async function truncateBashToolOutput(
  output: string,
  options: { cwd: string; dir: string; name: string },
) {
  const card = await saveCard(options.dir, options.name, output);
  const cut = keepBothEnds(output, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
    id: options.name,
  });

  if (!cut.truncated) {
    return {
      output: cut.content,
      truncated: false,
      problem: null,
      path: card,
    };
  }

  const problem: Problem = {
    kind: "truncated",
    path: card ?? `${CARD_FOLDER}/${options.name}.txt`,
    lines: `${cut.outputLines}/${cut.totalLines}`,
    bytes: `${formatSize(cut.outputBytes)}/${formatSize(cut.totalBytes)}`,
  };

  return {
    output: cut.content,
    truncated: true,
    problem,
    path: card,
  };
}

/** Every `nu -c` call is a fresh shell, so remember where `cd` left us. */
function readSavedCwd(statePath: string, fallback: string) {
  try {
    const saved = readFileSync(statePath, "utf-8").trim();
    if (saved && statSync(saved).isDirectory()) {
      return saved;
    }
  } catch {
    // No directory from an earlier call yet.
  }

  return fallback;
}

/** One temporary state dir per starting folder, so the mkdir runs once. */
const temporary = new Map<string, string>();

/**
 * Where the state files live. `pi --no-session` reports no usable session
 * directory, so fall back to a temporary one named after the folder the run
 * started in. A saved `cd` belongs to that folder: a shared temporary dir would
 * hand one run's directory to the next one, whatever folder it started in.
 */
export function getStateDir(ctx: ExtensionContext) {
  const dir = ctx.sessionManager.getSessionDir();

  // `pi --no-session` reports an empty directory, and a join from it would
  // write to the filesystem root.
  if (dir && dir !== "/") {
    return dir;
  }

  const known = temporary.get(ctx.cwd);

  if (known) {
    return known;
  }

  const path = join(tmpdir(), `nu-pi-${digest(ctx.cwd)}`);
  mkdirSync(path, { recursive: true });
  temporary.set(ctx.cwd, path);

  return path;
}

/**
 * The session a card link names: the id pi carries for this session, the one
 * whose state dir holds `cards/`. So the link and the file agree. A manager that
 * carries no id is named by the state dir it reports.
 */
function sessionId(ctx: ExtensionContext) {
  const manager: { getSessionId?: () => string } = ctx.sessionManager;

  return manager.getSessionId?.() || basename(getStateDir(ctx));
}

async function executeNushellCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  onUpdate?: (update: BashToolUpdate) => void,
  cwdStatePath?: string,
  nuOptions: {
    config?: string;
    render?: string;
    cards?: string;
  } = {},
) {
  return new Promise<{
    output: string;
    exitCode: number;
    cancelled: boolean;
  }>((resolve, reject) => {
    const env = { ...process.env };

    if (cwdStatePath) {
      env.NU_PI_CWD_STATE = cwdStatePath;
      // One release reads both names: a vendored `agent.nu` still asks the old one.
      env.PI_NU_CWD_STATE = cwdStatePath;
    }

    if (nuOptions.cards) {
      env.NU_PI_CARDS = nuOptions.cards;
      env.PI_NU_CARDS = nuOptions.cards;
    }

    const child = spawn(
      NUSHELL_COMMAND,
      getNuArgs(
        command,
        nuOptions.config,
        nuOptions.render,
        cwdStatePath !== undefined,
      ),
      {
        cwd,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const emitOutputUpdate = () => {
      if (!onUpdate) {
        return;
      }

      const output = [stdoutChunks, stderrChunks]
        .map((chunks) => Buffer.concat(chunks).toString("utf-8"))
        .filter(Boolean)
        .join("\n")
        .trim();

      onUpdate({
        content: output ? [{ type: "text", text: output }] : [],
        details: undefined,
      });
    };

    const abortHandler = () => {
      killNushellProcessTree(child.pid);
    };

    signal?.addEventListener("abort", abortHandler, { once: true });

    if (onUpdate) {
      onUpdate({
        content: [{ type: "text", text: CANCEL_HINT }],
        details: undefined,
      });
    }

    child.stdout?.on("data", (data) => {
      stdoutChunks.push(Buffer.from(data));
      emitOutputUpdate();
    });

    child.stderr?.on("data", (data) => {
      stderrChunks.push(Buffer.from(data));
      emitOutputUpdate();
    });

    child.on("error", (error) => {
      signal?.removeEventListener("abort", abortHandler);
      reject(error);
    });

    child.on("close", (code) => {
      signal?.removeEventListener("abort", abortHandler);

      const exitCode = code ?? 1;
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
      const stderr = Buffer.concat(stderrChunks).toString("utf-8");
      const output = [stdout, stderr].filter(Boolean).join("\n").trim();
      emitOutputUpdate();

      resolve({
        output,
        exitCode,
        cancelled: Boolean(signal?.aborted),
      });
    });
  });
}

interface ToolReply {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError: boolean;
}

/**
 * The call as the answer names it: the first line, cut, so a long program does
 * not come back in the answer it produced. The journal keeps the whole of it.
 */
export function headOf(text: string) {
  const [first = "", ...rest] = text.split("\n");
  const cut =
    first.length > HEAD_ROOM
      ? `${first.slice(0, HEAD_KEEP)} … ${first.slice(-TAIL_KEEP)}`
      : first;

  return rest.length > 0 ? `${cut} …` : cut;
}

/** The answer: the call named first, then what it answered. */
function reply(options: {
  id: number;
  mode: ToolMode;
  text: string;
  body: Array<string>;
  isError: boolean;
  details?: Record<string, unknown>;
}): ToolReply {
  const head = `nu:${options.id}  ${options.mode}  ${headOf(options.text)}`;

  return {
    content: [
      {
        type: "text",
        text: [head, ...options.body.filter(Boolean)].join("\n"),
      },
    ],
    details: {
      id: options.id,
      mode: options.mode,
      command: options.text,
      backend: "nu",
      ...options.details,
    },
    isError: options.isError,
  };
}

/** The journal never costs a call its answer. */
function record(journal: Journal, row: JournalRow) {
  try {
    journal.append(row);
  } catch {
    // A full disk is a reason to lose the row, never the answer.
  }
}

const NOT_FOUND = /Command `([^`]+)` not found/i;

/** A name nu did not know, with the neighbours that could have meant it. */
function unboundIn(output: string, entries: readonly ScopeEntry[]) {
  const name = output.match(NOT_FOUND)?.[1];

  if (!name) {
    return null;
  }

  const problem: Problem = {
    kind: "unbound",
    name,
    near: nearestNames(
      name,
      entries.map((entry) => entry.name),
    ),
  };

  return problem;
}

function keepCall(
  journal: Journal,
  call: { id: number; name: string; text: string; cwd: string },
): ToolReply {
  const problem = jetNameProblem(call.name);

  if (problem) {
    return reply({
      id: call.id,
      mode: "keep",
      text: call.name,
      body: [formatProblem({ kind: "usage", message: problem })],
      isError: true,
    });
  }

  if (!call.text) {
    return reply({
      id: call.id,
      mode: "keep",
      text: call.name,
      body: [
        formatProblem({
          kind: "usage",
          message: "A jet needs a line to keep.",
        }),
      ],
      isError: true,
    });
  }

  const jet = {
    name: call.name,
    at: Date.now(),
    by: "agent" as const,
    cwd: call.cwd,
    text: call.text,
  };

  try {
    journal.keep(jet);
  } catch {
    return reply({
      id: call.id,
      mode: "keep",
      text: call.text,
      body: [
        formatProblem({
          kind: "usage",
          message: `The jet file would not take ${call.name}.`,
        }),
      ],
      isError: true,
    });
  }

  return reply({
    id: call.id,
    mode: "keep",
    text: call.text,
    body: [`(jet ${call.name} (line ${JSON.stringify(call.text)}))`],
    isError: false,
    details: { jet },
  });
}

/**
 * A mode's target: the words after the mode's own name, when a call names the
 * mode twice. Only the mode in use loses its word, so a folder called `run` or
 * `check` keeps its name in the path. More text must follow, or the word is the
 * target itself.
 */
function targetOf(mode: "outline" | "describe", text: string) {
  const [head = "", ...rest] = text.trim().split(/\s+/);

  return head === mode && rest.length > 0 ? rest.join(" ") : text.trim();
}

/** The path an outline reads, with a repeated `outline` word dropped. */
export function outlineTarget(text: string) {
  return targetOf("outline", text);
}

function outlineCall(
  journal: Journal,
  call: { id: number; text: string; cwd: string },
): ToolReply {
  const target = outlineTarget(call.text) || ".";
  const path = resolve(call.cwd, target);

  record(journal, {
    id: call.id,
    at: Date.now(),
    by: "agent",
    mode: "outline",
    chat: journal.chat,
    cwd: call.cwd,
    text: target,
    state: "ran",
    exit: 0,
    // No card file backs this row, so there is nothing to link.
    out: null,
  });

  try {
    const outline = outlineOf(path);

    return reply({
      id: call.id,
      mode: "outline",
      text: target,
      body: [formatOutline(outline)],
      isError: false,
      details: { path, rows: outline.rows.length, total: outline.total },
    });
  } catch {
    return reply({
      id: call.id,
      mode: "outline",
      text: target,
      body: [formatProblem({ kind: "missing", path: target })],
      isError: true,
    });
  }
}

/**
 * nu's refusal as a problem value. When nu named a usage, the signature answers
 * instead: it is the line to write next, and the command itself gives it.
 */
async function nuProblem(
  diagnostic: NuDiagnostic,
  cwd: string,
  config: string,
): Promise<Problem> {
  const wanted = diagnostic.wanted ?? undefined;
  const named =
    wanted?.startsWith("Usage: ") === true
      ? wanted.slice("Usage: ".length).trim()
      : "";
  const signature = named === "" ? null : await usageLine(named, cwd, config);

  return {
    kind: "nu",
    thing: diagnostic.thing,
    wanted: signature ?? wanted,
    at: diagnostic.at ?? undefined,
  };
}

/**
 * A failure with no parseable error, so only the code is left to read. When the
 * line printed nothing either, the problem names two readings for the code: a
 * search that matched nothing, or a command that failed. The line cannot say
 * which one it is, so the words name both.
 */
export function exitProblem(code: number, output: string): Problem {
  return {
    kind: "exit",
    code,
    wanted:
      output.trim() === ""
        ? `Exit ${code} reads two ways: a search that matched nothing, or a command that failed. \`^cmd | complete\` names the code; \`ignore\` drops it.`
        : undefined,
  };
}

async function describeCall(
  journal: Journal,
  call: { id: number; text: string; cwd: string; config: string },
): Promise<ToolReply> {
  const target = targetOf("describe", call.text);
  const entries = await scopeOf(call.cwd, call.config);
  const jets = jetNames(journal.jets());

  const answer = (body: Array<string>) => {
    record(journal, {
      id: call.id,
      at: Date.now(),
      by: "agent",
      mode: "describe",
      chat: journal.chat,
      cwd: call.cwd,
      text: target || "scope",
      state: "ran",
      exit: 0,
      // No card file backs this row, so there is nothing to link.
      out: null,
    });

    return reply({
      id: call.id,
      mode: "describe",
      text: target || "scope",
      body,
      isError: false,
      details: { names: entries.length, jets },
    });
  };

  if (!target) {
    return answer([formatScope(entries, jets)]);
  }

  const body: Array<string> = [];
  const jet = journal.jet(target);

  if (jet) {
    body.push(`(jet ${target} (line ${JSON.stringify(jet.text)}))`);
  }

  // One question, asked of every shape that can hold the name: a command with
  // its signatures, an alias, a variable, or a program on `PATH`.
  const described = await describeName(target, call.cwd, call.config);

  if (described !== null && describedAnything(described)) {
    body.push(formatDescription(target, described));
  }

  if (body.length > 0) {
    return answer(body);
  }

  // The word is not a name. Answer what mentions it, so a reader who does not
  // know the name of a thing can still reach the thing.
  const found = await searchName(target, call.cwd, call.config);

  if (found !== null) {
    return answer([formatSearch(target, found)]);
  }

  const problem: Problem = {
    kind: "unbound",
    name: target,
    near: nearestNames(target, [
      ...entries.map((entry) => entry.name),
      ...jets,
    ]),
  };

  return answer([formatProblem(problem), nearLine(problem)]);
}

async function checkCall(
  journal: Journal,
  call: { id: number; text: string; cwd: string; dir: string; config: string },
): Promise<ToolReply> {
  if (!call.text) {
    return reply({
      id: call.id,
      mode: "check",
      text: "…",
      body: [
        formatProblem({ kind: "usage", message: "A check needs a line." }),
      ],
      isError: true,
    });
  }

  // A check runs nothing, so a bash habit is the whole answer: the refusal a
  // run gives, with the line to copy, and no parse behind it.
  const repair = repairOf(call.text);

  if (repair) {
    record(journal, {
      id: call.id,
      at: Date.now(),
      by: "agent",
      mode: "check",
      chat: journal.chat,
      cwd: call.cwd,
      text: call.text,
      // The line ran nothing: it waits for one that nu can read.
      state: "waits",
      waits: "bashism",
      // No card file backs this row, so there is nothing to link.
      out: null,
    });

    return reply({
      id: call.id,
      mode: "check",
      text: call.text,
      body: [
        formatProblem({
          kind: "bashism",
          hint: repair.hints.join(" "),
          line: repair.line,
        }),
      ],
      isError: true,
      details: { refusal: "bashism" },
    });
  }

  const check = await checkLine(call.text, {
    cwd: call.cwd,
    config: call.config,
    dir: call.dir,
    name: String(call.id),
  });

  const body = [formatCheck(check)];
  const first = check.diagnostics.find(
    (entry) => entry.severity.toLowerCase() === "error",
  );

  if (first) {
    body.push(
      formatProblem({
        kind: "nu",
        thing: first.message,
        at: String(first.line),
      }),
    );
  }

  record(journal, {
    id: call.id,
    at: Date.now(),
    by: "agent",
    mode: "check",
    chat: journal.chat,
    cwd: call.cwd,
    text: call.text,
    state: "ran",
    exit: first ? 1 : 0,
    // No card file backs this row, so there is nothing to link.
    out: null,
  });

  return reply({
    id: call.id,
    mode: "check",
    text: call.text,
    body,
    isError: Boolean(first),
    details: {
      statements: check.term.length,
      writes: check.writes,
      paths: check.paths,
    },
  });
}

async function runCall(options: {
  journal: Journal;
  id: number;
  config: string;
  text: string;
  cwd: string;
  cwdStatePath: string;
  dir: string;
  /** The session a card link names: the one whose state dir holds `cards/`. */
  session: string;
  signal?: AbortSignal;
  onUpdate?: (update: BashToolUpdate) => void;
  timeout?: number;
}): Promise<ToolReply> {
  const { journal, id, text, cwd, dir, config, session } = options;

  if (!text) {
    return reply({
      id,
      mode: "run",
      text: "…",
      body: [formatProblem({ kind: "usage", message: "A call needs a line." })],
      isError: true,
    });
  }

  const repair = repairOf(text);

  if (repair) {
    record(journal, {
      id,
      at: Date.now(),
      by: "agent",
      mode: "run",
      chat: journal.chat,
      cwd,
      text,
      // The line ran nothing: it waits for one that nu can read.
      state: "waits",
      waits: "bashism",
      // No card file backs this row, so there is nothing to link.
      out: null,
    });

    return reply({
      id,
      mode: "run",
      text,
      body: [
        formatProblem({
          kind: "bashism",
          hint: repair.hints.join(" "),
          line: repair.line,
        }),
      ],
      isError: true,
      details: { refusal: "bashism" },
    });
  }

  const expanded = expandJet(text, journal.jets());
  const command = expanded?.text ?? text;

  // AbortSignal.timeout lives on Node's internal clock, invisible to fake
  // timers and uncancelable; a manual setTimeout keeps the abort in our hands
  const timeoutController = new AbortController();
  let timedOut = false;
  const timeoutHandle = options.timeout
    ? setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, options.timeout * 1000)
    : undefined;

  try {
    const combinedSignal = AbortSignal.any(
      options.signal
        ? [options.signal, timeoutController.signal]
        : [timeoutController.signal],
    );

    const result = await executeNushellCommand(
      command,
      cwd,
      combinedSignal,
      options.onUpdate,
      options.cwdStatePath,
      {
        cards: join(dir, CARD_FOLDER),
        config,
      },
    );

    const kept = await truncateBashToolOutput(result.output, {
      cwd,
      dir,
      name: String(id),
    });

    // nu refused the line: the answer says what nu refused, with its own
    // fields, while the card above still holds the raw output.
    const diagnostic =
      result.cancelled || result.exitCode === 0
        ? null
        : diagnosticOf(result.output);

    const body: Array<string> = [];

    if (expanded) {
      body.push(`jet  ${command}`);
    }

    // A warning that names a replacement teaches in motion: the call ran, and
    // nu said what to write next time. The problem replaces the warning's own
    // line, so one fact is not said twice.
    const notices =
      diagnostic || result.cancelled || result.exitCode !== 0
        ? []
        : diagnosticsOf(result.output)
            .filter((notice) => notice.wanted !== null)
            .slice(0, 2);

    const answer = notices.length === 0 ? kept.output : keepValues(kept.output);

    // One refused statement must not hide the others: the error block is
    // restated as the problem below, and the rest of the answer still shows.
    const shown = diagnostic ? outputWithoutErrors(answer) : answer;

    if (shown) {
      body.push(shown);
    }

    // Bytes come back as text with a marker, and the marker alone leaves the
    // model holding a hexdump; `lines` is the read that gives it rows again.
    if (/bytes of hex, read as text|bytes were not text/.test(answer)) {
      body.push("`lines` reads those bytes as rows.");
    }

    for (const notice of notices) {
      body.push(formatProblem(await nuProblem(notice, cwd, config)));
    }

    // A refusal no longer hides the answer, so the cut still names its card.
    if (kept.problem) {
      body.push(formatProblem(kept.problem));
      body.push(`the whole answer: recall ${id}`);
    }

    if (result.cancelled) {
      // `0` seconds names a person's cancel; a real clock is the only other case.
      body.push(
        formatProblem({
          kind: "timeout",
          seconds: timedOut ? (options.timeout ?? 0) : 0,
        }),
      );
    } else if (diagnostic) {
      body.push(formatProblem(await nuProblem(diagnostic, cwd, config)));
    } else if (result.exitCode !== 0) {
      const unbound = unboundIn(result.output, await scopeOf(cwd, config));

      if (unbound) {
        body.push(formatProblem(unbound));

        const near = nearLine(unbound);
        if (near) {
          body.push(near);
        }
      } else {
        body.push(formatProblem(exitProblem(result.exitCode, kept.output)));
      }
    }

    record(journal, {
      id,
      at: Date.now(),
      by: "agent",
      mode: "run",
      chat: journal.chat,
      cwd,
      text: command,
      state: "ran",
      exit: result.exitCode,
      digest: digestOf(result.output),
      // `saveCard` wrote `<dir>/cards/<id>.txt` above, so this row can link it.
      out: kept.path ? { session, row: id } : null,
      jet: expanded?.jet.name,
    });

    return reply({
      id,
      mode: "run",
      text,
      body,
      isError: result.exitCode !== 0 || result.cancelled,
      details: {
        cwd,
        exitCode: result.exitCode,
        killed: result.cancelled,
        truncated: kept.truncated,
        output: body.join("\n"),
        jet: expanded?.jet.name,
      },
    });
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/** The operations a person's `!` line runs: the same nu, the same cards. */
function personOperations(dir: string, config: string): BashOperations {
  const cards = join(dir, CARD_FOLDER);
  const cwdState = join(dir, CWD_STATE_FILE);
  const state = {
    NU_PI_CARDS: cards,
    NU_PI_CWD_STATE: cwdState,
    // One release reads both names: a vendored `agent.nu` still asks the old one.
    PI_NU_CARDS: cards,
    PI_NU_CWD_STATE: cwdState,
  };

  return {
    exec(command, cwd, options) {
      return new Promise((settle, reject) => {
        const child = spawn(NUSHELL_COMMAND, getNuArgs(command, config), {
          cwd,
          detached: process.platform !== "win32",
          env: { ...process.env, ...options.env, ...state },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });

        let timedOut = false;
        const timeoutHandle = options.timeout
          ? setTimeout(() => {
              timedOut = true;
              killNushellProcessTree(child.pid);
            }, options.timeout * 1000)
          : undefined;

        const abortHandler = () => {
          killNushellProcessTree(child.pid);
        };

        options.signal?.addEventListener("abort", abortHandler, { once: true });

        child.stdout?.on("data", options.onData);
        child.stderr?.on("data", options.onData);

        child.on("error", (error) => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }

          options.signal?.removeEventListener("abort", abortHandler);
          reject(error);
        });

        child.on("close", (code) => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }

          options.signal?.removeEventListener("abort", abortHandler);

          if (options.signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }

          if (timedOut) {
            reject(new Error(`timeout:${options.timeout}`));
            return;
          }

          settle({ exitCode: code ?? 1 });
        });
      });
    },
  };
}

export default function nuBashExtension(pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    // Warm the scope, so the first refusal already names its neighbours.
    void Promise.resolve()
      .then(() => scopeOf(ctx.cwd, configFor(getStateDir(ctx))))
      .catch(() => []);
  });

  pi.registerTool({
    name: NU_TOOL,
    label: "nu",
    description:
      "Run one Nushell line. The answer names the line first, then its value. A call that cannot mean anything answers with `(problem kind …)`, not a stack of errors.",
    promptSnippet: "Run Nushell in the current working directory",
    promptGuidelines: [],
    parameters: Type.Object({
      command: Type.String({
        description:
          "The Nushell line. For `outline`, a path. For `describe`, a name, or empty for the whole scope.",
      }),
      mode: Type.Optional(
        Type.Union(
          [
            Type.Literal("run"),
            Type.Literal("check"),
            Type.Literal("outline"),
            Type.Literal("describe"),
          ],
          {
            description:
              "`run` executes (the default). `check` parses and reports. `outline` reads a path as rows. `describe` asks the scope about one name.",
          },
        ),
      ),
      keep: Type.Optional(
        Type.String({
          description:
            "Store this line as a jet under this name instead of running it.",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description:
            "Seconds before the call is aborted. Defaults to 120. A longer run needs this set.",
        }),
      ),
    }),
    renderCall(args, theme, context) {
      const text =
        context.lastComponent instanceof Text
          ? context.lastComponent
          : new Text("", 0, 0);

      text.setText(theme.fg("toolTitle", theme.bold(callLine(args))));

      return text;
    },
    renderResult(result, options, theme, context) {
      const box =
        context.lastComponent instanceof Container
          ? context.lastComponent
          : new Container();
      const [head = "", ...body] = textOf(result).split("\n");
      const shown = options.expanded ? body : body.slice(0, PREVIEW_LINES);

      box.clear();
      box.addChild(new Text(theme.fg("muted", tagOf(head)), 0, 0));

      if (shown.length > 0) {
        box.addChild(
          new Text(
            shown.map((line) => theme.fg("toolOutput", line)).join("\n"),
            0,
            0,
          ),
        );
      }

      if (shown.length < body.length) {
        const hint = context.keyHint("app.tools.expand", "to expand");
        const rest = body.length - shown.length;

        box.addChild(
          new Text(theme.fg("muted", `… ${rest} more lines, ${hint}`), 0, 0),
        );
      }

      box.invalidate();

      return box;
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const stateDir = getStateDir(ctx);
      const journal = new Journal(stateDir);
      const cwdStatePath = join(stateDir, CWD_STATE_FILE);
      const cwd = readSavedCwd(cwdStatePath, ctx.cwd);
      const config = configFor(stateDir);
      const mode: ToolMode = params.mode ?? "run";
      const text = (params.command ?? "").trim();
      const id = journal.nextId();

      if (params.keep) {
        return keepCall(journal, { id, name: params.keep, text, cwd });
      }

      if (mode === "outline") {
        return outlineCall(journal, { id, text, cwd });
      }

      if (mode === "describe") {
        return describeCall(journal, { id, text, cwd, config });
      }

      if (mode === "check") {
        return checkCall(journal, { id, text, cwd, dir: stateDir, config });
      }

      return runCall({
        journal,
        id,
        config,
        text,
        cwd,
        cwdStatePath,
        dir: stateDir,
        session: sessionId(ctx),
        signal,
        onUpdate,
        timeout: params.timeout ?? DEFAULT_TIMEOUT_SECONDS,
      });
    },
  });

  pi.on("user_bash", async (event, ctx) => {
    const dir = getStateDir(ctx);

    try {
      const journal = new Journal(dir);

      journal.append({
        id: journal.nextId(),
        at: Date.now(),
        by: "person",
        mode: "run",
        chat: journal.chat,
        cwd: event.cwd,
        text: event.command,
        state: "ran",
        // A person's own command is theirs to run; this side never sees its exit.
        exit: -1,
        // No card file backs this row, so there is nothing to link.
        out: null,
      });
    } catch {
      // The journal must never stop a person's command.
    }

    return {
      operations: personOperations(dir, configFor(dir)),
    };
  });
}
