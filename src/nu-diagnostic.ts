/**
 * nu's refusal, split into the two halves the problem value asks for: the thing
 * nu said, and the thing nu wanted. Every string is a slice of the text nu
 * printed; nothing here words a message of its own.
 *
 * nu has two shapes for the same diagnostic, and a call can print either one.
 * With `error_style = "short"`, which `nu/agent.nu` sets, a diagnostic is one
 * line: `Error: Input type not supported.: only X input data is supported,
 * input type: Y`. With the default style it is a block of caret labels. The
 * one-line shape carries no span; the block carries nothing the line lacks.
 */
export interface NuDiagnostic {
  /** The thing that was wrong: nu's own label for it, or the headline. */
  thing: string;
  /** What nu required, in nu's own words, or null when nu named nothing. */
  wanted: string | null;
  /** The span nu printed, as "line:col", or null when it printed none. */
  at: string | null;
}

const HEADER = /^(Error|Warning): nu::\S+/;

/**
 * The one-line shape. nu ends the say row with a full stop when the row is a
 * sentence, and with nothing when the row already carries its object:
 * `Error: Cannot find column 'zzz': column 'zzz' is missing ...`. So the
 * headline is whatever stands before the first colon that starts the labels.
 */
const SHORT = /^(?:Error|Warning): (.+?)\s*:\s*(.*)$/;
const SAY = /^\s*[x×!]\s+(\S.*?)\s*$/;
const SPAN = /\[([^\]\n]*):(\d+):(\d+)\]/;
/** A caret label: the words nu points at the span with, on its own line. */
const LABEL = /`--\s+(.+?)\s*$/;
const SUPPORTED = /only (.+?) input data is supported/i;
const USAGE = /\(?Usage:\s*([^)]*)\)?/;
const USE_INSTEAD = /\(?Use `([^`]+)`/;
const SUGGEST = /Did you mean `([^`]+)`/;
/** A label that reads as a sentence: the words nu points at the span with. */
const SENTENCE = /^(\S+\s+\S.*)$/;

/**
 * Every block nu printed, error or warning, as the same record. An error comes
 * before every warning: nu prints a deprecation warning above the error that
 * stopped the line, and the error is the one a reader must act on.
 */
export function diagnosticsOf(output: string): Array<NuDiagnostic> {
  const errors: Array<NuDiagnostic> = [];
  const warnings: Array<NuDiagnostic> = [];

  for (const block of blocksOf(output)) {
    const record = recordOf(block.text, block.rest);

    if (record !== null) {
      (block.error ? errors : warnings).push(record);
    }
  }

  return [...errors, ...warnings];
}

/**
 * The refusal a failed call printed, or null when nu printed no error. A
 * warning alone is not a refusal: the call ran.
 */
export function diagnosticOf(output: string): NuDiagnostic | null {
  for (const block of blocksOf(output)) {
    if (block.error) {
      return recordOf(block.text, block.rest);
    }
  }

  return null;
}

interface Block {
  /** The block's own text: one line for the short shape. */
  text: string;
  /** The lines after the header, for the block shape. */
  rest: string[];
  error: boolean;
  /** The line the block starts on, and the line after it. */
  start: number;
  end: number;
}

/**
 * The output with nu's `Error:` blocks removed. A refusal is restated as the
 * problem value, so the block hides nothing, while the lines of the other
 * statements are all a reader has left. A `Warning:` block stays: it names a
 * replacement and the call ran.
 */
export function outputWithoutErrors(output: string): string {
  const dropped = new Set<number>();

  for (const block of blocksOf(output)) {
    if (!block.error) {
      continue;
    }

    for (let line = block.start; line < block.end; line += 1) {
      dropped.add(line);
    }
  }

  return output
    .split(/\r?\n/)
    .filter((_line, index) => !dropped.has(index))
    .join("\n")
    .trim();
}

/** Splits the output at every header, in either shape. */
function blocksOf(output: string): Array<Block> {
  const lines = output.split(/\r?\n/);
  const starts = lines
    .map((line, index) => (/^(Error|Warning): /.test(line) ? index : -1))
    .filter((index) => index !== -1);

  return starts.map((start, position) => {
    const end = starts[position + 1] ?? lines.length;
    const block = lines.slice(start, end);
    const head = block[0] ?? "";

    if (!HEADER.test(head)) {
      // The short shape holds everything on its own line.
      return {
        text: head,
        rest: [],
        error: head.startsWith("Error: "),
        start,
        end,
      };
    }

    return {
      text: block.join("\n"),
      rest: block.slice(1),
      error: head.startsWith("Error: "),
      start,
      end,
    };
  });
}

function recordOf(text: string, rest: string[]): NuDiagnostic | null {
  const short = SHORT.exec(text);

  if (short?.[1] !== undefined) {
    const say = short[1].trim();
    const labels = (short[2] ?? "").split(", ");
    const words = labels.join(", ");
    // Card 3 of the restructure session is a not-found line with no full stop
    // whose tail only offers a replacement. Keep that shape out: a program's
    // own stderr reads the same, and the raw output answers for it.
    const offers = SUGGEST.test(words) || USE_INSTEAD.test(words);

    return !/[.!]$/.test(say) && offers
      ? null
      : shortRecord(say, labels, null, "");
  }

  const say = rest.find((line) => SAY.test(line));
  const headline =
    say === undefined ? undefined : (SAY.exec(say)?.[1] ?? undefined);

  if (headline === undefined) {
    return null;
  }

  const labels = labelsOf(rest);
  const span = spanOf(rest);
  const help = rest
    .filter((line) => /^\s*help:/.test(line))
    .map((line) => line.replace(/^\s*help:\s*/, ""))
    .join(" ");

  return shortRecord(
    headline.trim(),
    labels,
    span ? `${span.line}:${span.col}` : null,
    help,
  );
}

/**
 * One diagnostic, from its headline and the words after it. The labels name
 * both halves: the offending thing and what nu required.
 */
function shortRecord(
  say: string,
  labels: string[],
  at: string | null,
  help: string,
): NuDiagnostic {
  // The one-line shape splits its labels on the comma nu writes between them,
  // so `only list<any>, table, and range input data is supported` arrives as
  // three parts. The wanted words span all three: join them back first.
  const tail = labels.join(", ");
  const words = `${tail} ${help}`;
  // The named shapes say what to write instead. Any other block still keeps
  // the sentence nu printed after its headline: `expected duration with valid
  // units` is the text a reader can act on, in whichever shape nu printed it.
  const wanted =
    first([tail], SUPPORTED) ??
    USE_INSTEAD.exec(words)?.[1]?.trim() ??
    SUGGEST.exec(words)?.[1]?.trim() ??
    usageOf(tail) ??
    helpUsage(help) ??
    sentenceOf(labels, help);

  const type = first(labels, /^input type:\s*(.+)$/i);

  return {
    thing: type === undefined ? say : `input type: ${type}`,
    wanted: wanted ?? null,
    at,
  };
}

/**
 * The last words nu printed for the span: its label when the label reads as a
 * sentence, else the help sentence. Null when nu named nothing to do instead.
 */
function sentenceOf(labels: string[], help: string): string | null {
  for (const label of labels) {
    const found = SENTENCE.exec(label)?.[1]?.trim();

    if (found !== undefined && found !== "") {
      return found;
    }
  }

  const words = help.trim();

  return words === "" ? null : words;
}

/** The first label that holds the pattern, as its first group. */
function first(labels: string[], pattern: RegExp): string | undefined {
  for (const label of labels) {
    const found = pattern.exec(label)?.[1]?.trim();

    if (found !== undefined && found !== "") {
      return found;
    }
  }

  return undefined;
}

/** `help: Usage: str lpad {flags}` names one command: keep only that word. */
function helpUsage(help: string): string | null {
  const usage = /Usage:\s*(.*)$/.exec(help)?.[1];

  return usage === undefined ? null : (commandOf(usage) ?? null);
}

/** `Usage: str lpad {flags}` names one command, and a placeholder ends it. */
function usageOf(labels: string): string | null {
  const usage = USAGE.exec(labels)?.[1]?.trim();

  return usage === undefined ? null : (commandOf(usage) ?? null);
}

/** The command words of a usage line, up to the first `{flag}` or `<arg>`. */
function commandOf(usage: string): string | null {
  const words = usage
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "" && !/^[{<]/.test(word));

  return words.length === 0 ? null : `Usage: ${words.join(" ")}`;
}

/** The caret labels nu pointed at the span with, in block order. */
function labelsOf(lines: string[]): Array<string> {
  return lines.flatMap((line) => {
    const label = LABEL.exec(line);

    return label?.[1] === undefined ? [] : [label[1].trim()];
  });
}

/** The span nu pointed at: the last two numbers of the label, as line:col. */
function spanOf(lines: string[]) {
  for (const line of lines) {
    const span = SPAN.exec(line);

    if (span) {
      return { line: Number(span[2]), col: Number(span[3]) };
    }
  }

  return null;
}
