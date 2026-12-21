import { formatSize } from "@earendil-works/pi-coding-agent";

/** A card over this size keeps its head and its tail instead of all of it. */
export const CARD_MAX_BYTES = 2 * 1024 * 1024;

/** Default caps on the output injected into the model's context. */
export const OUTPUT_MAX_BYTES = 8 * 1024;
export const OUTPUT_MAX_LINES = 80;

/** Read one positive integer from the environment, or use the default. */
function envLimit(name: string, fallback: number) {
  const raw = process.env[name]?.trim() ?? "";
  if (!/^\d+$/.test(raw)) {
    return fallback;
  }

  const value = Number(raw);
  return value > 0 ? value : fallback;
}

/** The injection caps the user chose; read per call so changes apply. */
export function maxInjected() {
  return {
    maxBytes: envLimit("NU_PI_MAX_BYTES", OUTPUT_MAX_BYTES),
    maxLines: envLimit("NU_PI_MAX_LINES", OUTPUT_MAX_LINES),
  };
}

/** Frame marks nu puts around a value answer; a stream has none. */
export const VALUE_START = "\x1e";
export const VALUE_END = "\x1f";

/** Drop the frame marks a value answer carries. */
export function stripMarks(text: string) {
  return text.split(VALUE_START).join("").split(VALUE_END).join("");
}

/** One text answer as a nuon string. Nuon keeps line breaks literal. */
export function nuonString(text: string) {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * The answer as the model reads it: a value stays nuon, and each run of bytes
 * a command printed becomes one nuon string.
 */
export function nuonAnswer(output: string) {
  return segmentsOf(output)
    .map((part) => (part.value ? part.text : nuonString(part.text)))
    .join("\n");
}

/** One value as a person reads it: a plain nuon string loses its quotes. */
function displayValue(text: string) {
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }

  return text;
}

/** The answer as the card shows it: values readable, bytes as they came. */
export function displayAnswer(output: string) {
  return segmentsOf(output)
    .map((part) => (part.value ? displayValue(part.text) : part.text))
    .join("\n");
}

/** Answer pieces: a framed nuon value, or a run of bytes a command printed. */
function segmentsOf(output: string) {
  const parts: Array<{ value: boolean; text: string }> = [];
  let at = 0;

  while (at < output.length) {
    const start = output.indexOf(VALUE_START, at);

    if (start === -1) {
      break;
    }

    const stream = output.slice(at, start).trim();
    if (stream !== "") {
      parts.push({ value: false, text: stream });
    }

    const end = output.indexOf(VALUE_END, start + 1);
    if (end === -1) {
      // A cut mid-frame: the rest is a stream, not a value to trust.
      const tail = output.slice(start + 1).trim();
      if (tail !== "") {
        parts.push({ value: false, text: tail });
      }
      return parts;
    }

    const value = output.slice(start + 1, end).trim();
    if (value !== "") {
      parts.push({ value: true, text: value });
    }

    at = end + 1;
  }

  const rest = output.slice(at).trim();
  if (rest !== "") {
    parts.push({ value: false, text: rest });
  }

  return parts;
}

/** One answer as it will be read: two ends, and what the caller kept. */
export type Cut = {
  content: string;
  truncated: boolean;
  outputLines: number;
  totalLines: number;
  outputBytes: number;
  totalBytes: number;
};

/**
 * The nearest start of a character at or before `at`, so a cut never splits a
 * multi-byte character into two broken halves.
 */
function startOfChar(buffer: Buffer, at: number) {
  let index = Math.min(Math.max(at, 0), buffer.length);

  while (
    index > 0 &&
    index < buffer.length &&
    (buffer[index] & 0xc0) === 0x80
  ) {
    index -= 1;
  }

  return index;
}

/**
 * Cut text to its two ends near a byte budget, on a line break when there is
 * one close to the seam. The seam says how much went. `lines` counts the whole
 * answer lines that stay: a line the seam splits is not one of them.
 */
function cutText(
  text: string,
  maxBytes: number,
  seam: (hidden: number) => string,
) {
  const buffer = Buffer.from(text, "utf-8");
  const total = buffer.length;
  const share = Math.floor(maxBytes / 2);
  const headEnd = startOfChar(buffer, share);
  const tailStart = startOfChar(buffer, total - (maxBytes - headEnd));

  let head = buffer.subarray(0, headEnd).toString("utf-8");
  let tail = buffer.subarray(tailStart).toString("utf-8");

  const headLine = head.lastIndexOf("\n");
  if (headLine !== -1) {
    head = head.slice(0, headLine + 1);
  }

  const tailLine = tail.indexOf("\n");
  if (tailLine !== -1) {
    tail = tail.slice(tailLine + 1);
  }

  const headBytes = Buffer.byteLength(head, "utf-8");
  const tailBytes = Buffer.byteLength(tail, "utf-8");

  // A break ends a whole line, so the head holds one line per break it keeps.
  const headLines = head.split("\n").length - 1;
  // The tail runs to the end of the text, so its last line is whole at a break.
  const tailLines =
    tailLine !== -1 ? tail.split("\n").length : tail.split("\n").length - 1;

  return {
    content: `${head}${seam(total - headBytes - tailBytes)}\n${tail}`,
    bytes: headBytes + tailBytes,
    total,
    lines: headLines + tailLines,
  };
}

/**
 * An answer too long for one read keeps its first lines and its last, with a
 * mark where the rest went. A listing puts its hits at the top and a program
 * puts its error at the bottom, so one end alone hides the half that matters.
 */
export function keepBothEnds(
  text: string,
  limits: { maxBytes: number; maxLines: number; id: string },
): Cut {
  const totalBytes = Buffer.byteLength(text, "utf-8");
  const lines = text.split("\n");
  const totalLines = lines.length;

  if (totalBytes <= limits.maxBytes && totalLines <= limits.maxLines) {
    return {
      content: text,
      truncated: false,
      outputLines: totalLines,
      totalLines,
      outputBytes: totalBytes,
      totalBytes,
    };
  }

  const share = Math.ceil(limits.maxLines / 2);
  let headCount = Math.min(share, totalLines);
  let tailCount = Math.min(limits.maxLines - share, totalLines - headCount);

  // A line costs its own bytes and the break that ends it.
  const sizeOf = (line: string) => Buffer.byteLength(line, "utf-8") + 1;
  let headBytes = lines.slice(0, headCount).reduce((n, l) => n + sizeOf(l), 0);
  let tailBytes = lines
    .slice(totalLines - tailCount)
    .reduce((n, l) => n + sizeOf(l), 0);

  const seamOf = () => `… ${totalLines - headCount - tailCount} lines hidden …`;

  // Drop whole lines from the heavier end until both ends fit the byte budget
  // as well as the line budget.
  while (headCount + tailCount > 0) {
    if (
      headBytes + tailBytes + Buffer.byteLength(seamOf(), "utf-8") <=
      limits.maxBytes
    ) {
      break;
    }

    if (tailCount === 0 || (headCount > 0 && headBytes >= tailBytes)) {
      headCount -= 1;
      headBytes -= sizeOf(lines[headCount]);
    } else {
      tailCount -= 1;
      tailBytes -= sizeOf(lines[totalLines - 1 - tailCount]);
    }
  }

  if (headCount + tailCount === 0) {
    // One line over the whole budget: cut the line itself.
    const cut = cutText(
      text,
      limits.maxBytes,
      (hidden) => `… ${formatSize(hidden)} hidden …`,
    );

    return {
      content: cut.content,
      truncated: true,
      // The seam splits a line, so count the whole lines that stay.
      outputLines: Math.min(cut.lines, totalLines),
      totalLines,
      outputBytes: cut.bytes,
      totalBytes,
    };
  }

  const head = lines.slice(0, headCount).join("\n");
  const tail =
    tailCount > 0 ? lines.slice(totalLines - tailCount).join("\n") : "";

  return {
    content: [head, seamOf(), tail].filter(Boolean).join("\n"),
    truncated: true,
    outputLines: headCount + tailCount,
    totalLines,
    outputBytes: headBytes + tailBytes,
    totalBytes,
  };
}

/**
 * A card over the cap keeps its head and its tail, so one runaway answer cannot
 * fill the disk. The seam says how many bytes went.
 */
export function capCard(text: string) {
  if (Buffer.byteLength(text, "utf-8") <= CARD_MAX_BYTES) {
    return text;
  }

  return cutText(
    text,
    CARD_MAX_BYTES,
    (hidden) => `… ${hidden} bytes dropped …`,
  ).content;
}

/**
 * A refusal as a value. A call that could not mean anything answers with one of
 * these, and nothing throws. `kind` names the source of the refusal: the
 * interpreter, a program, or this tool.
 */
export type Problem =
  | { kind: "bashism"; hint: string; line: string }
  | { kind: "parse"; hint: string; line: string }
  | { kind: "nu"; thing: string; wanted?: string; at?: string }
  | { kind: "unbound"; name: string; near: readonly string[] }
  | { kind: "missing"; path: string }
  // The words go out as `say`, the word the line already writes prose with,
  // so this field keeps that name.
  | { kind: "usage"; message: string }
  | { kind: "timeout"; seconds: number }
  | { kind: "cancelled" }
  | { kind: "truncated"; path: string; lines: string; bytes: string }
  | { kind: "hint"; message: string }
  | { kind: "exit"; code: number; wanted?: string };

/** One problem field value longer than this keeps its two ends. */
const FIELD_MAX = 160;
const FIELD_HEAD = 110;
const FIELD_TAIL = 44;

/** Long field values keep their head and tail, so one huge line stays small. */
function clipField(text: string) {
  return text.length > FIELD_MAX
    ? `${text.slice(0, FIELD_HEAD)} … ${text.slice(-FIELD_TAIL)}`
    : text;
}

/**
 * A quoted string. `JSON.stringify` answers undefined for a value the run never
 * gave, and a template would write the word `undefined`; null keeps the field
 * out of the answer instead.
 */
function quote(text: unknown) {
  return typeof text === "string" ? JSON.stringify(clipField(text)) : null;
}

/** One `(name "value")` field, or nothing when there is no string to name. */
function field(name: string, value: unknown) {
  const text = quote(value);

  return text === null ? "" : `(${name} ${text})`;
}

function words(values: readonly string[]) {
  return values.map((value) => quote(value) ?? "").join(" ");
}

function fields(problem: Problem): Array<string> {
  return namedFields(problem).filter((field) => field !== "");
}

/** Every field the kind carries, in the order the model reads them. */
function namedFields(problem: Problem): Array<string> {
  switch (problem.kind) {
    case "bashism":
    case "parse":
      return [field("hint", problem.hint), field("line", problem.line)];
    case "nu":
      return [
        field("thing", problem.thing),
        field("wanted", problem.wanted),
        field("at", problem.at),
      ];
    case "unbound":
      return [field("name", problem.name), `(near ${words(problem.near)})`];
    case "missing":
      return [field("path", problem.path)];
    case "usage":
      return [field("say", problem.message)];
    case "timeout":
      return [`(seconds ${problem.seconds})`];
    case "cancelled":
      return [];
    case "truncated":
      return [
        field("path", problem.path),
        field("lines", problem.lines),
        field("bytes", problem.bytes),
      ];
    case "hint":
      return [field("say", problem.message)];
    case "exit":
      // `wanted` names how to read the code when the line printed nothing.
      return [`(code ${problem.code})`, field("wanted", problem.wanted)];
  }
}

/** One refusal, as the text the model reads. */
export function formatProblem(problem: Problem) {
  const lines = fields(problem).map((field) => `  ${field}`);

  return lines.length === 0
    ? `(problem ${problem.kind})`
    : [`(problem ${problem.kind}`, ...lines, ")"].join("\n");
}

/** The `(near ...)` list, or nothing when the name is far from every other. */
export function nearLine(problem: Problem) {
  if (problem.kind !== "unbound" || problem.near.length === 0) {
    return "";
  }

  return `scope: ${problem.near.join(", ")}`;
}
