/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */

import { appendFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DIGEST_BYTES,
  digestOf,
  Journal,
  type JournalRow,
  TAIL_BYTES,
  tailId,
} from "./journal";

function rowOf(cwd: string, text: string, over: Partial<JournalRow> = {}) {
  return {
    id: 1,
    at: 1,
    by: "agent" as const,
    mode: "run" as const,
    chat: "",
    cwd,
    text,
    state: "ran" as const,
    exit: 0,
    out: null,
    ...over,
  };
}

describe("the journal", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function journal() {
    dir = await mkdtemp(join(tmpdir(), "nu-journal-"));
    return { journal: new Journal(dir), dir };
  }

  it("keeps one row per call, and the ids never repeat", async () => {
    const { journal: kept } = await journal();

    kept.append(rowOf("/tmp", "ls"));
    kept.append(rowOf("/tmp", "pwd", { id: 2 }));

    expect(kept.rows().map((row) => row.id)).toEqual([1, 2]);
    expect(kept.nextId()).toBe(3);
  });

  it("hands out ids that two calls at once cannot share", async () => {
    const { journal: kept } = await journal();

    const ids = new Set([kept.nextId(), kept.nextId(), kept.nextId()]);

    expect(ids.size).toBe(3);
  });

  it("sees a row another process appended", async () => {
    const { journal: kept } = await journal();

    kept.append(rowOf("/tmp", "ls"));
    kept.append(rowOf("/tmp", "pwd", { id: 2 }));

    expect(kept.nextId()).toBe(3);

    // A person's own `!` line writes from a process that is not this one.
    appendFileSync(
      kept.path,
      `${JSON.stringify(rowOf("/tmp", "ls", { id: 9 }))}\n`,
    );

    expect(kept.nextId()).toBe(10);
  });

  it("reads only the tail of a long journal", async () => {
    const { journal: kept } = await journal();
    const digest = "d".repeat(DIGEST_BYTES);
    const rows = Array.from({ length: 500 }, (_, index) =>
      rowOf("/tmp", `ls #${index + 1}`, { id: index + 1, digest }),
    );

    await writeFile(
      kept.path,
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
      "utf-8",
    );

    const size = (await stat(kept.path)).size;
    const tail = tailId(kept.path);

    expect(size).toBeGreaterThan(TAIL_BYTES * 10);
    expect(tail.bytes).toBeLessThanOrEqual(TAIL_BYTES);
    expect(tail.bytes).toBeLessThan(size);
    expect(tail.id).toBe(500);
    expect(kept.nextId()).toBe(501);
  });

  it("skips the cut first line of a tail read", async () => {
    const { journal: kept } = await journal();
    const digest = "d".repeat(DIGEST_BYTES);
    const rows = Array.from({ length: 40 }, (_, index) =>
      rowOf("/tmp", `ls #${index + 1}`, { id: index + 1, digest }),
    );

    await writeFile(
      kept.path,
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
      "utf-8",
    );

    // The cut lands mid-row, and that row is not read as an id.
    expect(tailId(kept.path).bytes).toBe(TAIL_BYTES);
    expect(tailId(kept.path).id).toBe(40);
  });

  it("reports no id and no bytes for a file that is not there", () => {
    expect(
      tailId(join(tmpdir(), "nu-journal-absent", "nu-journal.nuon")),
    ).toEqual({ id: 0, bytes: 0 });
  });
});

/**
 * A card is a file: `recall <id>` opens `$env.PI_NU_CARDS/<id>.txt`. So the link
 * a run writes and the file it wrote have to name the same path.
 */
describe("a row that names its card", () => {
  let dir: string | undefined;

  afterEach(async () => {
    delete process.env.PI_NU_CARDS;

    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("links the card the run wrote, by session and row", async () => {
    dir = await mkdtemp(join(tmpdir(), "nu-card-"));
    const cards = join(dir, "cards");
    const answer = "journal.ts 3986b\nspec.md 14.1k";

    await mkdir(cards, { recursive: true });

    const journal = new Journal(dir);
    const id = journal.nextId();

    await writeFile(join(cards, `${id}.txt`), answer, "utf-8");

    journal.append(
      rowOf("/tmp", "ls", {
        id,
        digest: digestOf(answer),
        out: { session: "225efb", row: id },
      }),
    );

    const [row] = journal.rows();

    expect(row?.out).not.toBeNull();
    expect(row?.out?.row).toBe(id);

    process.env.PI_NU_CARDS = cards;

    const path = join(String(process.env.PI_NU_CARDS), `${row?.out?.row}.txt`);

    expect(path).toBe(join(cards, `${id}.txt`));
    expect(await readFile(path, "utf-8")).toBe(answer);
  });
});
