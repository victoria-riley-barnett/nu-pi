/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkLine } from "./check";
import { configFor } from "./config";
import { repairOf } from "./index";

/**
 * A habit answers with a line to copy, so that line has to be one nu reads. Each
 * repair goes through the same checker a `check` call uses, because a fix that
 * does not parse teaches a wrong line, which costs more than no hint.
 *
 * This is the lane the `out+err>` habit missed: its own spec asserted the string
 * and nothing ever parsed it, so a line nu refuses shipped as the answer.
 */
const HABITS = [
  "pnpm test 2>&1",
  "pnpm test 2>&1 | tail -5",
  "ls 1> out.txt",
  "ls 2> err.txt",
  "pnpm test && pnpm lint",
  "print $(ls)",
  "ls; echo $?",
  "cd /tmp; echo hi",
  "mkdir -p a/b",
  "export FOO=bar",
  'let x = "abc"; print ($x | str slice 1..2)',
  'let y = "abc"; print ($y | str truncate 5)',
  "foreach x in [1] { print $x }",
  "ls | sort name",
];

describe("a repair is a line nu reads", () => {
  let dir = "";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nu-repair-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const [index, habit] of HABITS.entries()) {
    it(`parses: ${habit}`, async () => {
      const repair = repairOf(habit);

      expect(repair).not.toBeNull();

      const check = await checkLine(repair?.line ?? "", {
        cwd: dir,
        config: configFor(dir),
        dir,
        name: `repair-${index}`,
      });
      const errors = check.diagnostics.filter(
        (entry) => entry.severity.toLowerCase() === "error",
      );

      expect({
        line: repair?.line,
        errors: errors.map((entry) => `${entry.line}: ${entry.message}`),
      }).toEqual({ line: repair?.line, errors: [] });
    }, 60_000);
  }
});
