/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CARD_FOLDER, Journal, pruneCards } from "./store";

const OLD = new Date("2026-01-01T00:00:00Z");

describe("pruneCards", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nu-prune-"));
    await mkdir(join(dir, CARD_FOLDER), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeCard(id: number, at: Date) {
    const path = join(dir, CARD_FOLDER, `${id}.txt`);
    await writeFile(path, `${id}`);
    await utimes(path, at, at);
  }

  async function cardNames() {
    return (await readdir(join(dir, CARD_FOLDER))).sort();
  }

  it("keeps the newest cards and drops the rest", async () => {
    for (const id of [1, 2, 3, 4, 5]) {
      await writeCard(id, OLD);
    }

    await pruneCards(dir, { keep: 3, now: Date.now() });

    expect(await cardNames()).toEqual(["3.txt", "4.txt", "5.txt"]);
  });

  it("keeps a card from the last day, whatever its count", async () => {
    for (const id of [1, 2, 3, 4, 5]) {
      await writeCard(id, OLD);
    }

    await writeCard(6, new Date());

    await pruneCards(dir, { keep: 2, now: Date.now() });

    expect(await cardNames()).toEqual(["5.txt", "6.txt"]);
  });

  it("answers nothing for a folder that holds no cards", async () => {
    await pruneCards(join(dir, "absent"), { keep: 1 });
    expect(await cardNames()).toEqual([]);
  });
});

describe("the journal cap", () => {
  it("keeps the newest rows when the file grows past its cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nu-journal-"));

    try {
      const journal = new Journal(dir);
      const text = "x".repeat(1024 * 1024);

      for (const id of [1, 2, 3]) {
        journal.append({
          id,
          at: id,
          by: "agent",
          mode: "run",
          chat: dir,
          cwd: dir,
          text,
          state: "ran",
          exit: 0,
          out: null,
        });
      }

      const rows = journal.rows();

      expect(rows.length).toBeLessThan(3);
      expect(rows.at(-1)?.id).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
