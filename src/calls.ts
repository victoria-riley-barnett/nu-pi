import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatSize } from "@earendil-works/pi-coding-agent";

import {
  displayAnswer,
  formatProblem,
  keepBothEnds,
  maxInjected,
  nuonAnswer,
  type Problem,
} from "./answer";
import { displayLine } from "./entry";
import { repairFor } from "./habits";
import {
  type About,
  aboutOf,
  describedAnything,
  describeName,
  diagnosticOf,
  diagnosticsOf,
  formatDescription,
  formatScope,
  formatSearch,
  type NuDiagnostic,
  nearestNames,
  outputWithoutErrors,
  type ScopeEntry,
  scopeOf,
  searchName,
  usageLine,
} from "./nu";
import { digest, NuProcess, type ToolUpdate } from "./process";
import {
  CARD_FOLDER,
  Cards,
  digestOf,
  expandJet,
  type Journal,
  type JournalRow,
  jetNames,
  keepValues,
  type ToolMode,
} from "./store";

export const CWD_STATE_FILE = "nu-cwd";

/** How much of the call's first line the answer repeats. */
const HEAD_ROOM = 60;
/** The head's share of a long first line, before the mark. */
const HEAD_KEEP = 40;
/** The tail's share, so two similar long calls read apart. */
const TAIL_KEEP = 18;

/** Every `nu -c` call is a fresh shell, so remember where `cd` left us. */
export function readSavedCwd(statePath: string, fallback: string) {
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
 * Remove the temporary state dirs this process made, for a run with no session.
 * A session's own dir belongs to pi, so it stays. Called when the session ends.
 */
export function cleanupTemporaryDirs() {
  for (const dir of temporary.values()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A dir another process still reads stays; the OS clears the rest.
    }
  }

  temporary.clear();
}

/**
 * Where the state files live. `pi --no-session` reports no usable session
 * directory, so fall back to a temporary one named after the folder the run
 * started in and the process. A saved `cd` belongs to that folder, and the
 * process id keeps another run in the same folder from deleting this config.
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

  const path = join(tmpdir(), `nu-pi-${digest(ctx.cwd)}-${process.pid}`);
  mkdirSync(path, { recursive: true });
  temporary.set(ctx.cwd, path);

  return path;
}

/**
 * The session a card link names: the id pi carries for this session, the one
 * whose state dir holds `cards/`. So the link and the file agree. A manager that
 * carries no id is named by the state dir it reports.
 */
export function sessionId(ctx: ExtensionContext) {
  const manager: { getSessionId?: () => string } = ctx.sessionManager;

  return manager.getSessionId?.() || basename(getStateDir(ctx));
}

/** The saved directory belongs to one session, not the shared session folder. */
export function cwdStatePathOf(ctx: ExtensionContext) {
  return join(getStateDir(ctx), `${CWD_STATE_FILE}-${sessionId(ctx)}`);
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

/** The answer: the call's nuon lines; display text lives in details. */
function reply(options: {
  id: number;
  mode: ToolMode;
  text: string;
  body: Array<string>;
  /** What the card shows, when that is not the model's own text. */
  display?: Array<string>;
  isError: boolean;
  details?: Record<string, unknown>;
}): ToolReply {
  return {
    content: [
      {
        type: "text",
        text: options.body.filter(Boolean).join("\n"),
      },
    ],
    details: {
      id: options.id,
      mode: options.mode,
      command: options.text,
      backend: "nu",
      body: options.display ?? options.body,
      ...options.details,
    },
    isError: options.isError,
  };
}

/** What the line does, in nu's own words; a miss leaves the line silent. */
async function aboutFor(command: string, cwd: string, config: string) {
  try {
    return await aboutOf(command, cwd, config);
  } catch {
    return undefined;
  }
}

/** The auto summary fields a result carries, when the line has one. */
function aboutFields(about: About | undefined) {
  return about ? { about: about.about, brief: about.brief } : {};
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

/**
 * A mode's target: the words after the mode's own name, when a call names the
 * mode twice. More text must follow, or the word is the target itself.
 */
function targetOf(mode: "describe", text: string) {
  const [head = "", ...rest] = text.trim().split(/\s+/);

  return head === mode && rest.length > 0 ? rest.join(" ") : text.trim();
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
 * A failure with no parseable error. The code is all nu gives, so the problem
 * carries the code and no reading of it: nu cannot say why the line failed,
 * and a guess here would teach a wrong cause.
 */
export function exitProblem(code: number): Problem {
  return {
    kind: "exit",
    code,
  };
}

const SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);

/** The leading program word after any `cd` setup or habit wrapper. */
function programHeadOf(command: string) {
  let line = command.trim();

  for (;;) {
    const next = line
      .replace(/^cd\s+[^;\n]*(?:;|\n)\s*/, "")
      .replace(/^(?:do\s+(?:-i\s+)?\{|try\s*\{)\s*/, "")
      .replace(/^\^\s*/, "")
      .trimStart();

    if (next === line) {
      return line.match(/^[A-Za-z_][\w-]*/)?.[0] ?? "";
    }

    line = next;
  }
}

/**
 * A search program exits 1 when it finds no match, with no output. That is an
 * empty answer, not a failed call.
 */
function isNoMatchExit(command: string, exitCode: number, output: string) {
  if (exitCode !== 1 || output.trim() !== "") {
    return false;
  }

  const head = programHeadOf(command);
  if (SEARCH_PROGRAMS.has(head)) {
    return true;
  }

  return (
    head === "git" &&
    /^git\s+grep\b/.test(command.trim().replace(/^\^+\s*/, ""))
  );
}

export async function describeCall(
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

  return answer([formatProblem(problem)]);
}

/** The answer lines and problems for one finished run, shared by tool and ! lines. */
export async function shapeRun(options: {
  command: string;
  cwd: string;
  config: string;
  cards: Cards;
  id: number;
  output: string;
  exitCode: number;
  cancelled?: boolean;
  timedOut?: boolean;
  timeout?: number;
}) {
  const { command, cwd, config, cards, id, output, exitCode } = options;
  const cancelled = options.cancelled === true;
  // nu refused the line: the answer says what nu refused, with its own
  // fields, while the card above still holds the raw output.
  const diagnostic = cancelled || exitCode === 0 ? null : diagnosticOf(output);
  // A warning that names a replacement teaches in motion: the call ran, and
  // nu said what to write next time. The problem replaces the warning's own
  // line, so one fact is not said twice.
  const notices =
    diagnostic || cancelled || exitCode !== 0
      ? []
      : diagnosticsOf(output)
          .filter((notice) => notice.wanted !== null)
          .slice(0, 2);
  // One refused statement must not hide the others: the error block is
  // restated as the problem below, and the rest of the answer still shows.
  const cleaned = diagnostic ? outputWithoutErrors(output) : output;
  const keptValues = notices.length === 0 ? cleaned : keepValues(cleaned);
  const display = displayAnswer(keptValues)
    .split(/\r?\n/)
    .map(displayLine)
    .join("\n")
    .trim();
  const answer = nuonAnswer(keptValues);
  const card = await cards.saveCard(String(id), display);
  const cut = keepBothEnds(answer, { ...maxInjected(), id: String(id) });
  const kept = {
    output: cut.content,
    truncated: cut.truncated,
    path: card,
    problem: cut.truncated
      ? ({
          kind: "truncated",
          path: card ?? `${CARD_FOLDER}/${id}.txt`,
          lines: `${cut.outputLines}/${cut.totalLines}`,
          bytes: `${formatSize(cut.outputBytes)}/${formatSize(cut.totalBytes)}`,
        } satisfies Problem)
      : null,
  };
  const body: Array<string> = [];
  const shown: Array<string> = [];
  const note = (text: string) => {
    if (text !== "") {
      body.push(text);
      shown.push(text);
    }
  };

  if (kept.output !== "") {
    body.push(kept.output);
  }
  const shownCut = keepBothEnds(display, { ...maxInjected(), id: String(id) });
  if (shownCut.content !== "") {
    shown.unshift(...shownCut.content.split("\n"));
  }

  // Bytes come back as text with a marker, and the marker alone leaves the
  // model holding a hexdump; `lines` is the read that gives it rows again.
  if (/bytes of hex, read as text|bytes were not text/.test(answer)) {
    note(
      formatProblem({
        kind: "hint",
        message: "`lines` reads those bytes as rows.",
      }),
    );
  }

  for (const notice of notices) {
    note(formatProblem(await nuProblem(notice, cwd, config)));
  }

  // A refusal no longer hides the answer, so the cut still names its card.
  if (kept.problem) {
    note(formatProblem(kept.problem));
  }

  if (cancelled) {
    note(
      formatProblem(
        options.timedOut
          ? { kind: "timeout", seconds: options.timeout ?? 0 }
          : { kind: "cancelled" },
      ),
    );
  } else if (diagnostic) {
    note(formatProblem(await nuProblem(diagnostic, cwd, config)));
  } else if (exitCode !== 0) {
    const noMatch = isNoMatchExit(command, exitCode, output);

    if (!noMatch) {
      const unbound = unboundIn(output, await scopeOf(cwd, config));

      if (unbound) {
        note(formatProblem(unbound));
      } else {
        note(formatProblem(exitProblem(exitCode)));
      }
    }
  }

  return {
    body,
    display: shown,
    kept,
    diagnostic,
    notices,
    noMatch: isNoMatchExit(command, exitCode, output),
  };
}

export async function runCall(options: {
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
  onUpdate?: (update: ToolUpdate) => void;
  timeout?: number;
  /** The call row and journal name a mode and line of their own. */
  label?: { mode: ToolMode; text: string };
  /** The line a habit check reads, when the command wraps another line. */
  repairText?: string;
}): Promise<ToolReply> {
  const { journal, id, text, cwd, dir, config, session } = options;
  const mode = options.label?.mode ?? "run";
  const repairText = options.repairText ?? text;
  let shownText = options.label?.text ?? text;

  if (!text) {
    return reply({
      id,
      mode,
      text: shownText || "…",
      body: [
        formatProblem({
          kind: "usage",
          message: "A call needs a line. `describe` lists modes.",
        }),
      ],
      isError: true,
    });
  }

  const limit = options.timeout;
  if (
    limit !== undefined &&
    (!Number.isFinite(limit) || limit <= 0 || limit > 2_147_483)
  ) {
    return reply({
      id,
      mode,
      text: shownText,
      body: [
        formatProblem({
          kind: "usage",
          message: "A timeout must be positive and at most 2147483 seconds.",
        }),
      ],
      isError: true,
    });
  }

  const repair = await repairFor(repairText, cwd, config);

  // A run fixes the most obvious bash habits in place and runs the line nu can
  // read: a refusal costs a whole call for a fix the tool already knows.
  const autoFixed = repair?.kind === "bashism" && repair.auto && mode === "run";
  const line = autoFixed && repair ? repair.line : text;
  shownText = options.label?.text ?? line;

  if (repair && !autoFixed) {
    record(journal, {
      id,
      at: Date.now(),
      by: "agent",
      mode,
      chat: journal.chat,
      cwd,
      text: shownText,
      // The line ran nothing: it waits for one that nu can read.
      state: "waits",
      waits: repair.kind,
      // No card file backs this row, so there is nothing to link.
      out: null,
    });

    return reply({
      id,
      mode,
      text: shownText,
      body: [
        formatProblem({
          kind: repair.kind,
          hint: repair.hints.join(" "),
          line: repair.line,
        }),
      ],
      isError: true,
      details: {
        refusal: repair.kind,
        ...aboutFields(await aboutFor(repairText, cwd, config)),
      },
    });
  }

  const expanded = expandJet(line, journal.jets());
  const command = expanded?.text ?? line;
  const nu = new NuProcess({
    config,
    cwdStatePath: options.cwdStatePath,
    cards: join(dir, CARD_FOLDER),
    jets: journal.jetsPath,
  });
  const cards = new Cards(dir);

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

  let result: Awaited<ReturnType<NuProcess["run"]>>;

  try {
    const combinedSignal = AbortSignal.any(
      options.signal
        ? [options.signal, timeoutController.signal]
        : [timeoutController.signal],
    );

    result = await nu.run(command, {
      cwd,
      signal: combinedSignal,
      onUpdate: options.onUpdate,
    });
  } finally {
    clearTimeout(timeoutHandle);
  }

  const shaped = await shapeRun({
    command,
    cwd,
    config,
    cards,
    id,
    output: result.output,
    exitCode: result.exitCode,
    cancelled: result.cancelled,
    timedOut,
    timeout: options.timeout,
  });
  const { body, kept, noMatch } = shaped;
  const display = [...shaped.display];

  if (expanded) {
    const jetLine = `(jet ${expanded.jet.name} (line ${JSON.stringify(command)}))`;
    body.unshift(jetLine);
    display.unshift(jetLine);
  }

  // A fixed bash habit stays visible in the answer the model reads.
  if (autoFixed && repair) {
    const fixedLine = `(hint ${JSON.stringify(repair.hints.join(" "))} (line ${JSON.stringify(repair.line)}))`;
    body.unshift(fixedLine);
    display.unshift(fixedLine);
  }

  record(journal, {
    id,
    at: Date.now(),
    by: "agent",
    mode,
    chat: journal.chat,
    cwd,
    text: options.label ? shownText : command,
    state: "ran",
    exit: result.exitCode,
    digest: digestOf(result.output),
    // `cards.saveCard` wrote `<dir>/cards/<id>.txt` above, so this row can
    // link it.
    out: kept.path ? { session, row: id } : null,
    jet: expanded?.jet.name,
  });

  const about = result.cancelled
    ? undefined
    : await aboutFor(command, cwd, config);

  return reply({
    id,
    mode,
    text: shownText,
    body,
    display,
    isError: (result.exitCode !== 0 && !noMatch) || result.cancelled,
    details: {
      cwd,
      exitCode: result.exitCode,
      killed: result.cancelled,
      ...(timedOut ? { timedOut } : {}),
      ...(result.cancelled && !timedOut ? { cancelled: true } : {}),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      truncated: kept.truncated,
      jet: expanded?.jet.name,
      ...(noMatch ? { noMatch: true } : {}),
      ...aboutFields(about),
    },
  });
}
