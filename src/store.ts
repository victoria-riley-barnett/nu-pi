import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { formatSize } from "@earendil-works/pi-coding-agent";

import { capCard, keepBothEnds, maxInjected, type Problem } from "./answer";

export type ToolMode = "run" | "check" | "outline" | "describe" | "keep";
export type Author = "person" | "agent";

/** A row that ran reports an exit; a row that did not run names what it waits for. */
export type RowState = "ran" | "waits";

/** Where an answer lives: a session, and the row in it. */
export interface Link {
  session: string;
  row: number;
}

/** One call: the bytes a person or an agent wrote, and what it answered. */
export interface JournalRow {
  id: number;
  at: number;
  by: Author;
  mode: ToolMode;
  /** Which chat a row belongs to: the rows that share this string. */
  chat: string;
  /** The directory the call ran in. */
  cwd: string;
  text: string;
  state: RowState;
  exit?: number;
  /** What a row that did not run waits for: a name, or a line nu can read. */
  waits?: string;
  /** The answer's first lines, capped, so a dead link still reads. */
  digest?: string;
  out: Link | null;
  jet?: string;
}

/**
 * A call worth keeping, owned like a wiki page: the line, the way to run it,
 * and the guard that says where it still means the same thing. The latest row
 * for a name wins; earlier rows stay as its history.
 */
export interface Jet {
  name: string;
  at: number;
  by: Author;
  cwd: string;
  text: string;
}

const JOURNAL_FILE = "nu-journal.nuon";
const JETS_FILE = "nu-jets.nuon";
const NAME = /^[a-z][a-z0-9-]*$/i;

/** A digest holds the answer's first lines, and never more than this. */
export const DIGEST_BYTES = 4096;

/** A call reads the end of the journal, and never more than this. */
export const TAIL_BYTES = 64 * 1024;

/** A journal keeps this much tail; older rows go first. */
export const JOURNAL_MAX_BYTES = 2 * 1024 * 1024;

/** A byte cut that keeps the text valid: a split character is dropped. */
function cut(text: string, limit: number) {
  const bytes = Buffer.from(text, "utf-8");
  let end = Math.min(limit, bytes.length);

  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }

  return bytes.subarray(0, end).toString("utf-8");
}

/**
 * The answer's first lines, capped. Declared lossy: nothing reads a digest as
 * the answer, and a dead link replays the row instead.
 */
export function digestOf(answer: string) {
  const text = answer.trim();

  if (Buffer.byteLength(text) <= DIGEST_BYTES) {
    return text;
  }

  let kept = "";

  for (const line of text.split("\n")) {
    const next = kept ? `${kept}\n${line}` : line;

    if (Buffer.byteLength(next) > DIGEST_BYTES) {
      break;
    }

    kept = next;
  }

  return kept || cut(text, DIGEST_BYTES);
}

/** Ids handed out in this process, so two calls at once cannot share one. */
const issued = new Map<string, number>();

/**
 * An old row keeps reading: a missing field takes its default, and a row the
 * old release marked `waits` keeps that state.
 */
function normaliseRow(row: Partial<JournalRow>): JournalRow {
  const state: RowState = row.state === "waits" ? "waits" : "ran";

  return {
    id: row.id ?? 0,
    at: row.at ?? 0,
    by: row.by ?? "agent",
    mode: row.mode ?? "run",
    chat: row.chat ?? "",
    cwd: row.cwd ?? "",
    text: row.text ?? "",
    state,
    ...(state === "ran" ? { exit: row.exit ?? 0 } : { waits: row.waits ?? "" }),
    ...(row.digest === undefined ? {} : { digest: row.digest }),
    out: row.out ?? null,
    ...(row.jet === undefined ? {} : { jet: row.jet }),
  };
}

function normaliseJet(jet: Partial<Jet>): Jet {
  return {
    name: jet.name ?? "",
    at: jet.at ?? 0,
    by: jet.by ?? "agent",
    cwd: jet.cwd ?? "",
    text: jet.text ?? "",
  };
}

function readRows(path: string): Array<unknown> {
  let text = "";

  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return [];
  }

  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });
}

/**
 * The highest id in the file's last rows, and what that read cost in bytes. A
 * call needs one id, so it reads the tail and not the whole file.
 */
export function tailId(path: string): { id: number; bytes: number } {
  let fd: number | undefined;

  try {
    fd = openSync(path, "r");

    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    let filled = 0;

    while (filled < buffer.length) {
      const read = readSync(
        fd,
        buffer,
        filled,
        buffer.length - filled,
        start + filled,
      );

      if (read === 0) {
        break;
      }

      filled += read;
    }

    const lines = buffer.subarray(0, filled).toString("utf-8").split("\n");

    // A read that starts past byte 0 begins mid-row, so its first line is cut.
    if (start > 0) {
      lines.shift();
    }

    return { id: highestId(lines), bytes: filled };
  } catch {
    return { id: 0, bytes: 0 };
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** The highest id the rows carry. A line cut or damaged carries none. */
function highestId(lines: readonly string[]) {
  let id = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      continue;
    }

    try {
      const read = Number((JSON.parse(trimmed) as Partial<JournalRow>).id ?? 0);

      if (Number.isFinite(read)) {
        id = Math.max(id, read);
      }
    } catch {
      // a line cut by the tail read, or damaged, carries no id
    }
  }

  return id;
}

/** Keep the newest rows under the cap, so one long session stays bounded. */
function trimJournal(path: string) {
  try {
    if (statSync(path).size <= JOURNAL_MAX_BYTES) {
      return;
    }

    const lines = readFileSync(path, "utf-8").split("\n").filter(Boolean);
    const kept: Array<string> = [];
    let bytes = 0;

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];

      if (line === undefined) {
        continue;
      }

      const size = Buffer.byteLength(line, "utf-8") + 1;

      if (bytes + size > JOURNAL_MAX_BYTES && kept.length > 0) {
        break;
      }

      kept.push(line);
      bytes += size;
    }

    writeFileSync(path, `${kept.reverse().join("\n")}\n`);
  } catch {
    // A journal that cannot trim still keeps its rows.
  }
}

function appendRow(path: string, row: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`);
  trimJournal(path);
}

/**
 * The session's calls on disk, one record per line. The file is nuon as well
 * as JSON, so `open nu-journal.nuon | lines | each { from nuon }` reads it.
 */
export class Journal {
  constructor(private readonly dir: string) {}

  get path() {
    return join(this.dir, JOURNAL_FILE);
  }

  get jetsPath() {
    return join(this.dir, JETS_FILE);
  }

  /** The chat a row belongs to. One journal folder is one chat. */
  get chat() {
    return this.dir;
  }

  rows() {
    return readRows(this.path).map((row) => normaliseRow(row as JournalRow));
  }

  jets() {
    return readRows(this.jetsPath).map((jet) => normaliseJet(jet as Jet));
  }

  /**
   * The next id: one past the highest on disk, past the highest this process
   * handed out, and one past the last append. The tail read sees a row another
   * process wrote, because it opens the file and asks for its size.
   */
  nextId() {
    const kept = tailId(this.path).id;
    const id = Math.max(kept, issued.get(this.dir) ?? 0) + 1;

    issued.set(this.dir, id);

    return id;
  }

  append(row: JournalRow) {
    appendRow(this.path, row);
    return row;
  }

  /** The live row for a name: the last one written. */
  jet(name: string) {
    return latestJet(this.jets(), name);
  }
}

/** The last row written for a name: the one now in force. */
function latestJet(jets: readonly Jet[], name: string) {
  for (let index = jets.length - 1; index >= 0; index -= 1) {
    const jet = jets[index];

    if (jet && jet.name === name) {
      return jet;
    }
  }

  return undefined;
}

/**
 * A kept name called by its own word, expanded to the line it stands for. The
 * first word must be the whole name, so `ls` never becomes a jet by accident.
 */
export function expandJet(command: string, jets: readonly Jet[]) {
  const [head, ...rest] = command.trim().split(/\s+/);
  const jet = head ? latestJet(jets, head) : undefined;

  if (!jet) {
    return null;
  }

  return {
    jet,
    text: [jet.text, ...rest].filter(Boolean).join(" "),
  };
}

/** The names a call may use, newest last, for the vocabulary line. */
export function jetNames(jets: readonly Jet[]) {
  return [
    ...new Set(jets.map((jet) => jet.name).filter((name) => NAME.test(name))),
  ];
}

/** Every answer lands here as one card, so a later call can read it again. */
export const CARD_FOLDER = "cards";

/** How many cards one session folder keeps. */
export const CARD_KEEP = 200;

/** A day in milliseconds: a card newer than this stays, whatever its count. */
const FRESH_MS = 24 * 60 * 60 * 1000;

/**
 * Drop the old cards, so the folder does not grow without end. The newest
 * `keep` stay, and a card from the last day stays too: another pane may still
 * hold its id. A journal row whose card went answers `(problem missing …)`.
 */
export async function pruneCards(
  dir: string,
  options: { keep?: number; now?: number } = {},
) {
  const keep = options.keep ?? CARD_KEEP;
  const now = options.now ?? Date.now();
  const folder = join(dir, CARD_FOLDER);
  let names: Array<string> = [];

  try {
    names = await readdir(folder);
  } catch {
    return;
  }

  const cards = names
    .filter((name) => /^\d+\.txt$/.test(name))
    .map((name) => ({ name, id: Number(name.slice(0, -4)) }))
    .sort((one, two) => two.id - one.id);

  for (const [index, card] of cards.entries()) {
    if (index < keep) {
      continue;
    }

    const path = join(folder, card.name);
    let fresh = false;

    try {
      fresh = now - statSync(path).mtimeMs < FRESH_MS;
    } catch {
      continue;
    }

    if (fresh) {
      continue;
    }

    await rm(path, { force: true }).catch(() => null);
  }
}

/**
 * The answer with nu's one-line warnings removed: each of those answers as a
 * problem value below, so the same words would otherwise appear twice.
 */
export function keepValues(output: string) {
  return output
    .split("\n")
    .filter((line) => !/^Warning: .+[.!]\s*:/.test(line))
    .join("\n")
    .trim();
}

/** An answer kept whole, on disk, under the call's own name. */
export class Cards {
  constructor(private readonly dir: string) {}

  /**
   * A long answer keeps its first lines and its last, with a mark where the
   * rest went. The card keeps the whole of it, and the refusal names the card,
   * never the tree the call works in.
   */
  async truncate(
    output: string,
    options: { name: string },
  ): Promise<{
    output: string;
    truncated: boolean;
    problem: Problem | null;
    path: string | null;
  }> {
    const card = await this.saveCard(options.name, output);
    const cut = keepBothEnds(output, {
      ...maxInjected(),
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

  /**
   * One answer, kept whole as a card beside the session. A card is the handle:
   * the call names its id, and `recall <id>` gives the bytes back on request.
   */
  async saveCard(name: string, text: string) {
    const folder = join(this.dir, CARD_FOLDER);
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
}
