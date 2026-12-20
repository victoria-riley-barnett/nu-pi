import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { summaryOf } from "./nu";

/** The collapsed card shows this many body lines. */
export const PREVIEW_LINES = 20;

export interface CardTheme {
  fg(
    color:
      | "accent"
      | "toolTitle"
      | "toolOutput"
      | "text"
      | "muted"
      | "dim"
      | "error"
      | "warning"
      | "success",
    text: string,
  ): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
  italic(text: string): string;
}

/** One call, from start to settled: the single source for its card. */
export interface NuEntry {
  id: string;
  label: string;
  meta: string;
  command: string;
  /** The command's lower-level stages: statements and pipeline elements. */
  stages?: Array<string>;
  about?: string;
  /** Raw output lines; width is applied only when laying out. */
  body: Array<string>;
  hint: string;
  expanded: boolean;
  isPartial: boolean;
  isError: boolean;
  cancelled: boolean;
  timedOut: boolean;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  /** Invalidates the card that holds this entry. */
  touch?: () => void;
  ticker?: ReturnType<typeof setInterval>;
}

export function blankEntry(id: string): NuEntry {
  return {
    id,
    label: "nu",
    meta: "",
    command: "",
    body: [],
    hint: "",
    expanded: false,
    isPartial: true,
    isError: false,
    cancelled: false,
    timedOut: false,
  };
}

/** Duration as `4.2s` below a minute, then `1m 30s`. */
export function formatDuration(ms: number) {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }

  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** Duration text for one entry, with the tick that keeps it moving. */
export function timingText(entry: NuEntry) {
  if (entry.isPartial && entry.startedAt !== undefined && !entry.ticker) {
    entry.ticker = setInterval(() => entry.touch?.(), 1000);
    entry.ticker.unref?.();
  }

  if (!entry.isPartial) {
    entry.endedAt ??= Date.now();
    if (entry.ticker !== undefined) {
      clearInterval(entry.ticker);
      entry.ticker = undefined;
    }
  }

  const elapsed =
    !entry.isPartial && entry.durationMs !== undefined
      ? entry.durationMs
      : entry.startedAt !== undefined
        ? (entry.endedAt ?? Date.now()) - entry.startedAt
        : undefined;

  if (elapsed === undefined) {
    return "";
  }

  const elapsedText = formatDuration(elapsed);
  if (entry.cancelled) {
    return `Cancelled after ${elapsedText}`;
  }

  if (entry.timedOut) {
    return `Timed out after ${elapsedText}`;
  }

  return `${entry.isPartial ? "Elapsed" : "Took"} ${elapsedText}`;
}

/** One body line: problems stand out, hints and the line to copy read apart. */
function paintLine(theme: CardTheme, line: string) {
  const trimmed = line.trimStart();

  if (trimmed.startsWith("(problem")) {
    return theme.bold(theme.fg("error", line));
  }

  if (trimmed.startsWith("(hint")) {
    return theme.fg("warning", line);
  }

  if (trimmed.startsWith("(line")) {
    return theme.fg("success", line);
  }

  if (trimmed.startsWith("(thing") || trimmed.startsWith("(wanted")) {
    return theme.fg("error", line);
  }

  if (trimmed.startsWith("(at")) {
    return theme.fg("muted", line);
  }

  return theme.fg("text", line);
}

function backgroundOf(entry: NuEntry) {
  return entry.isPartial
    ? "toolPendingBg"
    : entry.isError
      ? "toolErrorBg"
      : "toolSuccessBg";
}

/** Paint one row's background and keep it across inner ANSI resets. */
export function paintRow(theme: CardTheme, bg: string, line: string) {
  return line
    .split("\x1b[0m")
    .map((part) => (part === "" ? "" : theme.bg(bg, part)))
    .join("\x1b[0m");
}

/** One row with the timing moved to the right edge of the inner width. */
function rightRow(text: string, right: string, inner: number) {
  if (right === "") {
    return truncateToWidth(text, inner, "…");
  }

  const left = truncateToWidth(
    text,
    Math.max(1, inner - visibleWidth(right) - 2),
    "…",
  );
  const gap = Math.max(1, inner - visibleWidth(left) - visibleWidth(right));

  return `${left}${" ".repeat(gap)}${right}`;
}

/** The shared leading stages across every entry in the stack. */
function commonStages(lists: Array<Array<string>>) {
  const first = lists[0] ?? [];
  let count = first.length;

  for (const list of lists.slice(1)) {
    let index = 0;
    while (index < count && list[index] === first[index]) {
      index += 1;
    }
    count = index;
  }

  return first.slice(0, count);
}

function timingOf(theme: CardTheme, entry: NuEntry) {
  const timing = timingText(entry);

  return timing === ""
    ? ""
    : theme.fg(
        /Timed out|Cancelled/.test(timing) ? "warning" : "muted",
        timing,
      );
}

function bodyRows(
  theme: CardTheme,
  entry: NuEntry,
  bg: string,
  indent: string,
  rows: Array<{ bg: string; text: string; wrap?: boolean }>,
) {
  const raw = entry.expanded ? entry.body : entry.body.slice(0, PREVIEW_LINES);

  raw.forEach((line, index) => {
    const clean = line.replace(/\s+$/, "");
    const painted =
      index === 0 && /^#\s/.test(clean.trimStart())
        ? theme.fg("muted", clean)
        : paintLine(theme, clean);

    rows.push({ bg, text: `${indent}${painted}`, wrap: true });
  });

  if (raw.length < entry.body.length) {
    const hidden = entry.body.length - raw.length;
    rows.push({
      bg,
      text: `${indent}${theme.fg("muted", `… ${hidden} more lines, ${entry.hint}`)}`,
    });
  }
}

function singleHead(theme: CardTheme, entry: NuEntry) {
  const label = entry.label || "nu";
  const command = entry.command.replace(/\s+/g, " ").trim();
  // Show the label only when the command starts with it, so a label found
  // later in a grouped line does not repeat.
  const named = command === label || command.startsWith(`${label} `);
  const rest = named ? command.slice(label.length).trimStart() : command;
  const parts: Array<string> = [];

  if (named) {
    parts.push(theme.bold(theme.fg("accent", label)));
  }
  if (entry.meta.trim() !== "") {
    parts.push(entry.meta.trimStart());
  }
  if (rest !== "") {
    parts.push(theme.bold(theme.fg("toolTitle", rest)));
  }

  return parts.join("  ");
}

/**
 * Lay one stack of entries out at a width. A single entry is a normal card; a
 * shared prefix stage shows once, and the calls branch from it. Width work
 * happens only here: headings clip to one line, and body rows wrap whole.
 */
export function layoutCard(
  entries: readonly NuEntry[],
  width: number,
  theme: CardTheme,
  summaryOverride?: string,
): Array<string> {
  const visible = entries;
  if (visible.length === 0) {
    return [];
  }

  const inner = Math.max(1, width - 2);
  const rows: Array<{ bg: string; text: string; wrap?: boolean }> = [];
  const summary =
    summaryOverride ??
    summaryOf(
      visible.map((entry) => entry.about),
      visible.map((entry) => entry.label),
    );

  if (summary !== undefined) {
    rows.push({
      bg: backgroundOf(visible[0] as NuEntry),
      text: `  ${theme.italic(theme.fg("muted", summary))}`,
      wrap: true,
    });
  }

  if (visible.length === 1) {
    const entry = visible[0] as NuEntry;
    const bg = backgroundOf(entry);
    const raw = entry.expanded
      ? entry.body
      : entry.body.slice(0, PREVIEW_LINES);

    rows.push({
      bg,
      text: rightRow(singleHead(theme, entry), timingOf(theme, entry), inner),
    });

    if (summary !== undefined && raw.length > 0) {
      rows.push({ bg, text: "" });
    }

    bodyRows(theme, entry, bg, "  ", rows);
  } else {
    const lists = visible.map((entry) =>
      entry.stages !== undefined && entry.stages.length > 0
        ? entry.stages
        : [entry.command.replace(/\s+/g, " ").trim()],
    );
    const prefix = commonStages(lists);

    if (prefix.length > 0) {
      const first = visible[0] as NuEntry;
      const meta =
        first.meta.trim() === "" ? "" : `  ${first.meta.trimStart()}`;

      rows.push({
        bg: backgroundOf(first),
        text: `${theme.bold(theme.fg("toolTitle", prefix.join(" › ")))}${meta}`,
      });
    }

    visible.forEach((entry, index) => {
      const bg = backgroundOf(entry);
      const last = index === visible.length - 1;
      const glyph = last ? "└ " : "├ ";
      const cont = last ? "  " : "│ ";
      const stages = (lists[index] as Array<string>).slice(prefix.length);
      const command =
        stages.length > 0
          ? stages.join(" › ")
          : entry.command.replace(/\s+/g, " ").trim();
      const head =
        prefix.length === 0
          ? `${glyph}${singleHead(theme, entry)}`
          : `${glyph}${theme.bold(theme.fg("toolTitle", command))}`;

      rows.push({
        bg,
        text: rightRow(head, timingOf(theme, entry), inner),
      });
      bodyRows(theme, entry, bg, `${cont}  `, rows);
    });
  }

  return rows.flatMap(({ bg, text, wrap }) => {
    const lines = wrap
      ? wrapTextWithAnsi(text, inner)
      : [truncateToWidth(text, inner, "…")];

    return lines.map((clipped) => {
      const padded = ` ${clipped}${" ".repeat(Math.max(0, width - 1 - visibleWidth(clipped)))}`;

      return paintRow(theme, bg, padded);
    });
  });
}
