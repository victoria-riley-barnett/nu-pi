import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
} from "@earendil-works/pi-coding-agent";

import { capCard, keepBothEnds } from "./cut";
import type { Problem } from "./problem";

/** Every answer lands here as one card, so a later call can read it again. */
export const CARD_FOLDER = "cards";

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
    const card = await this.save(options.name, output);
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

  /**
   * One answer, kept whole as a card beside the session. A card is the handle:
   * the call names its id, and `recall <id>` gives the bytes back on request.
   */
  private async save(name: string, text: string) {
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
