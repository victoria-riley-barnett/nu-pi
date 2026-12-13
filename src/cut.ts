import { formatSize } from "@earendil-works/pi-coding-agent";

/** A card over this size keeps its head and its tail instead of all of it. */
export const CARD_MAX_BYTES = 2 * 1024 * 1024;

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

  const seamOf = () =>
    `… ${totalLines - headCount - tailCount} lines hidden, recall ${limits.id} …`;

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
      (hidden) => `… ${formatSize(hidden)} hidden, recall ${limits.id} …`,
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
