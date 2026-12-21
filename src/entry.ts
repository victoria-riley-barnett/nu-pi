import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

/** The collapsed card shows this many body lines. */
export const PREVIEW_LINES = 20;

/** One preview line stays within this many characters. */
const PREVIEW_CHARS = 220;

/** Keep a long preview line short, with both ends kept. */
function clipPreviewLine(line: string) {
  const chars = Array.from(line);

  if (chars.length <= PREVIEW_CHARS) {
    return line;
  }

  return `${chars.slice(0, 170).join("")} … ${chars.slice(-40).join("")}`;
}

/** End index of a CSI sequence whose parameters start at `index`. */
function csiEnd(text: string, index: number) {
  let at = index;

  while (at < text.length) {
    const code = text.charCodeAt(at);

    if (code >= 0x40 && code <= 0x7e) {
      return at + 1;
    }

    at += 1;
  }

  return at;
}

/** End index of an OSC or string-control sequence after its opener. */
function stringEnd(text: string, index: number) {
  let at = index;

  while (at < text.length) {
    const code = text.charCodeAt(at);

    if (code === 0x07 || code === 0x9c) {
      return at + 1;
    }

    if (code === 0x1b && text[at + 1] === "\\") {
      return at + 2;
    }

    at += 1;
  }

  return at;
}

/** End index of an escape sequence that starts with ESC at `index`. */
function escapeEnd(text: string, index: number) {
  const next = text[index + 1];

  if (next === undefined) {
    return text.length;
  }

  if (next === "[") {
    return csiEnd(text, index + 2);
  }

  if (next === "]") {
    return stringEnd(text, index + 2);
  }

  if (next === "P" || next === "X" || next === "^" || next === "_") {
    return stringEnd(text, index + 2);
  }

  let at = index + 1;
  while (at < text.length) {
    const code = text.charCodeAt(at);

    if (code < 0x20 || code > 0x2f) {
      break;
    }

    at += 1;
  }

  return Math.min(text.length, at + 1);
}

/**
 * One line of outside text made safe for the terminal: no escape sequence,
 * no control character, and tabs become spaces so widths agree. A command
 * output that holds ANSI color, cursor moves or raw binary cannot change the
 * screen around its card.
 */
export function displayLine(text: string) {
  let out = "";
  let column = 0;
  let at = 0;

  while (at < text.length) {
    const code = text.charCodeAt(at);

    if (code === 0x1b) {
      at = escapeEnd(text, at);
      continue;
    }

    if (code === 0x9b) {
      at = csiEnd(text, at + 1);
      continue;
    }

    if (
      code === 0x9d ||
      code === 0x90 ||
      code === 0x98 ||
      code === 0x9e ||
      code === 0x9f
    ) {
      at = stringEnd(text, at + 1);
      continue;
    }

    if (code === 0x09) {
      const spaces = 8 - (column % 8);
      out += " ".repeat(spaces);
      column += spaces;
      at += 1;
      continue;
    }

    if (code === 0x0a || code === 0x0d) {
      out += " ";
      column += 1;
      at += 1;
      continue;
    }

    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      at += 1;
      continue;
    }

    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      at += 1;
      continue;
    }

    let char = text[at] ?? "";

    if (code >= 0xd800 && code <= 0xdbff && at + 1 < text.length) {
      const low = text.charCodeAt(at + 1);

      if (low >= 0xdc00 && low <= 0xdfff) {
        char += text[at + 1] ?? "";
        at += 1;
      }
    }

    out += char;
    column += Math.max(0, visibleWidth(char));
    at += 1;
  }

  return out;
}

/** Room a heading keeps beside its timing before timing drops to its own row. */
const HEAD_GAP = 2;

interface Row {
  bg: string;
  text: string;
  wrap?: boolean;
  /** Plain prefix on the first line. */
  first?: string;
  /** Plain prefix on each wrapped continuation line. */
  hang?: string;
}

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
  /** The full auto summary, and the one-line brief the card shows. */
  about?: string;
  brief?: string;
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
    return `Cancelled · Elapsed ${elapsedText}`;
  }

  if (entry.timedOut) {
    return `Timed out · Elapsed ${elapsedText}`;
  }

  return `Elapsed ${elapsedText}`;
}

/** Wrap one row to a width, keeping its prefixes and every line inside it. */
function wrapRow(row: Row, inner: number) {
  const first = row.first ?? "";
  const hang = row.hang ?? first;
  const lead = visibleWidth(first) + visibleWidth(hang) <= inner ? first : "";
  const tail = visibleWidth(hang) < inner ? hang : "";
  const room = Math.max(
    1,
    inner - Math.max(visibleWidth(lead), visibleWidth(tail)),
  );
  const lines = wrapTextWithAnsi(row.text, room);

  return lines
    .map((line, index) => {
      // A wrapped indent can leave a blank first line; drop it.
      const prefix = index === 0 ? lead : tail;
      return `${prefix}${line}`;
    })
    .filter(
      (line, index, all) =>
        !(index === 0 && all.length > 1 && line.trim() === ""),
    );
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

/** A head wraps whole so its words stay readable; timing drops below when needed. */
function headRows(
  bg: string,
  text: string,
  timing: string,
  inner: number,
  first: string,
  hang: string,
): Array<Row> {
  const timingWidth = visibleWidth(timing);
  const headWidth = visibleWidth(first) + visibleWidth(text);
  const fitsBeside = headWidth + HEAD_GAP + timingWidth <= inner;

  if (timing === "" && headWidth <= inner) {
    return [{ bg, text: `${first}${text}` }];
  }

  if (timing !== "" && fitsBeside) {
    return [{ bg, text: rightRow(`${first}${text}`, timing, inner) }];
  }

  const rows: Array<Row> = [{ bg, text, wrap: true, first, hang }];

  if (timing !== "") {
    rows.push({
      bg,
      text: `${" ".repeat(Math.max(0, inner - timingWidth))}${timing}`,
    });
  }

  return rows;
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

function bodyLines(entry: NuEntry) {
  return entry.body.flatMap((line) => line.split(/\r?\n/));
}

function bodyRows(
  theme: CardTheme,
  entry: NuEntry,
  bg: string,
  indent: string,
  rows: Array<Row>,
) {
  const all = bodyLines(entry);
  const raw = entry.expanded ? all : all.slice(0, PREVIEW_LINES);

  raw.forEach((line, index) => {
    const safe = displayLine(line);
    const clipped = entry.expanded ? safe : clipPreviewLine(safe);
    const clean = clipped.replace(/\s+$/, "");
    const painted =
      index === 0 && /^#\s/.test(clean.trimStart())
        ? theme.fg("muted", clean)
        : paintLine(theme, clean);

    rows.push({ bg, text: painted, wrap: true, first: indent, hang: indent });
  });

  if (raw.length < all.length) {
    const hidden = all.length - raw.length;
    rows.push({
      bg,
      text: theme.fg(
        "muted",
        `… ${hidden} more lines, ${displayLine(entry.hint)}`,
      ),
      wrap: true,
      first: indent,
      hang: indent,
    });
  }
}

function singleHead(theme: CardTheme, entry: NuEntry) {
  const label = displayLine(entry.label || "nu");
  const command = displayLine(entry.command.replace(/\s+/g, " ").trim());
  const bare = command.replace(/^\^+/, "");
  const named = bare === label || bare.startsWith(`${label} `);
  const rest = named ? bare.slice(label.length).trimStart() : command;
  const parts: Array<string> = [theme.bold(theme.fg("accent", label))];

  if (entry.meta.trim() !== "") {
    parts.push(entry.meta.trimStart());
  }
  if (rest !== "") {
    parts.push(theme.bold(theme.fg("toolTitle", rest)));
  }

  return parts.join("  ");
}

function renderRows(rows: Array<Row>, width: number, theme: CardTheme) {
  const inner = Math.max(0, width - 2);

  return rows.flatMap((row) => {
    const { bg } = row;
    const lines =
      inner === 0
        ? [""]
        : row.wrap
          ? wrapRow(row, inner)
          : [truncateToWidth(`${row.first ?? ""}${row.text}`, inner, "…")];

    return lines.map((clipped) => {
      const padded = ` ${clipped}${" ".repeat(Math.max(0, width - 1 - visibleWidth(clipped)))}`;

      return paintRow(theme, bg, truncateToWidth(padded, width, ""));
    });
  });
}

function summaryText(entry: NuEntry) {
  const summary = entry.brief !== undefined ? entry.brief : entry.about;

  if (summary === undefined || summary.trim() === "") {
    return undefined;
  }

  return displayLine(summary);
}

/** The card head: the brief summary, then the call row and its timing. */
export function layoutHead(
  entry: NuEntry,
  width: number,
  theme: CardTheme,
): Array<string> {
  const inner = Math.max(0, width - 2);
  const bg = backgroundOf(entry);
  const summary = summaryText(entry);
  const rows: Array<Row> = [];

  if (summary !== undefined) {
    rows.push({
      bg,
      text: theme.italic(theme.fg("muted", summary)),
      wrap: true,
      first: "  ",
      hang: "  ",
    });
  }

  rows.push(
    ...headRows(
      bg,
      singleHead(theme, entry),
      timingOf(theme, entry),
      inner,
      "",
      "  ",
    ),
  );

  return renderRows(rows, width, theme);
}

/** The card body: the preview rows and the hint that more exist. */
export function layoutResult(
  entry: NuEntry,
  width: number,
  theme: CardTheme,
): Array<string> {
  const bg = backgroundOf(entry);
  const summary = summaryText(entry);
  const lines = bodyLines(entry);
  const rows: Array<Row> = [];

  if (summary !== undefined && lines.length > 0) {
    rows.push({ bg, text: "" });
  }

  bodyRows(theme, entry, bg, "  ", rows);

  if (rows.length === 0) {
    rows.push({ bg, text: "" });
  }

  return renderRows(rows, width, theme);
}

/** Both card parts together, for tests and simple callers. */
export function layoutCard(
  entries: readonly NuEntry[],
  width: number,
  theme: CardTheme,
): Array<string> {
  return entries.flatMap((entry) => [
    ...layoutHead(entry, width, theme),
    ...layoutResult(entry, width, theme),
  ]);
}
