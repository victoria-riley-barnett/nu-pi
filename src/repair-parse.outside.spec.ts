/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import nuBashExtension, { repairFor } from "./index";
import { configFor } from "./process";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

/**
 * A habit answers with a line to copy, so that line has to be one nu reads. Each
 * repair goes through the same checker a `check` call uses, because a fix that
 * does not parse teaches a wrong line, which costs more than no hint.
 *
 * `runs` marks a line whose repair a real nu can run here. A `pnpm` line runs
 * this repo's own suite, so those two only parse. `silent` marks a line whose
 * bash form discards the error, so its repair answers nothing at all.
 */
const HABITS: ReadonlyArray<{
  line: string;
  runs?: boolean;
  silent?: boolean;
}> = [
  { line: "pnpm test 2>&1" },
  { line: "pnpm test 2>&1 | tail -5" },
  { line: "ls 2>&1 | length", runs: true },
  { line: "ls src 2>&1 | length", runs: true },
  { line: "^printf hi 2>&1 | length", runs: true },
  { line: "1 + 1 1> out.txt", runs: true },
  { line: "ls 2> err.txt", runs: true },
  { line: "ls /nope 2>/dev/null", runs: true, silent: true },
  { line: "ls x 2>$null", runs: true, silent: true },
  { line: "ls /nope err> /dev/null", runs: true, silent: true },
  { line: "ls x err> $null", runs: true, silent: true },
  { line: "^printf hi 2>/dev/null", runs: true },
  { line: "^printf hi 2>$null", runs: true },
  // A bare program, with no `^` and no `/`: only the scope says what it is.
  { line: "rg --version 2>/dev/null", runs: true },
  { line: "pnpm test && pnpm lint" },
  { line: "print $(ls)", runs: true },
  { line: "ls; echo $?", runs: true },
  { line: "mkdir -p a/b", runs: true },
  { line: "export FOO=bar", runs: true },
  { line: 'let x = "abc"; print ($x | str slice 1..2)', runs: true },
  { line: 'let y = "abc"; print ($y | str truncate 5)', runs: true },
  { line: "foreach x in [1] { print $x }", runs: true },
  { line: "cp -R a b" },
  { line: "ls | sort name", runs: true },
  { line: "$x = 1", runs: true },
  { line: "let x = {b: 1}; $x?.b", runs: true },
  { line: '"abc" =~ -i "B"', runs: true },
  { line: "sleep 0", runs: true },
  { line: 'let d = "src"; ls $d/*.nu', runs: true },
  { line: 'open --raw src/one.nu | str append "x"', runs: true },
  { line: 'rg -n "let\\s" src/one.nu', runs: true },
];

/** The answer's text, out of the tool result. */
function textOf(result: Awaited<ReturnType<RegisteredTool["execute"]>>) {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

/** The real `nu` through the tool, so a run reads as a session reads it. */
function toolFor(dir: string) {
  const tools = new Map<string, RegisteredTool>();
  const api = {
    events: { emit: vi.fn() },
    registerCommand: vi.fn(),
    registerTool: (entry: RegisteredTool) => {
      tools.set(entry.name, entry);
    },
    registerShortcut: vi.fn(),
    on: vi.fn(),
  } as unknown as ExtensionAPI;

  nuBashExtension(api);

  const run = (command: string | Record<string, unknown>) =>
    (tools.get("nu") as RegisteredTool).execute(
      "spec",
      (typeof command === "string" ? { command } : command) as Parameters<
        RegisteredTool["execute"]
      >[1],
      undefined,
      undefined,
      {
        cwd: dir,
        sessionManager: { getSessionDir: () => dir },
      } as unknown as ExtensionToolContext,
    );

  return { run };
}

describe("a repair is a line nu reads", () => {
  let dir = "";
  let tool: ReturnType<typeof toolFor>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nu-repair-"));
    tool = toolFor(dir);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const habit of HABITS) {
    it(`parses: ${habit.line}`, async () => {
      const repair = await repairFor(habit.line, dir, configFor(dir));

      expect(repair).not.toBeNull();

      const answer = textOf(
        await tool.run({ mode: "check", command: repair?.line ?? "" }),
      );

      expect({ line: repair?.line, ok: answer.includes("ok: true") }).toEqual({
        line: repair?.line,
        ok: true,
      });
    }, 60_000);
  }

  it("hands a bare program `err>`, not `do -i`", async () => {
    // `rg` is no nu command, so nu runs it from `PATH` and its stderr is a
    // program's, which is the one redirect it takes.
    const repair = await repairFor(
      "rg --version 2>/dev/null",
      dir,
      configFor(dir),
    );

    expect(repair?.line).toContain("err>");
    expect(repair?.line).not.toContain("do -i");
  }, 60_000);

  it("keeps a program's own `err>` redirect", async () => {
    // `err>` is nu's own form and `^printf` is a program, so no habit applies.
    const repair = await repairFor(
      "^printf hi err> /dev/null",
      dir,
      configFor(dir),
    );

    expect(repair).toBeNull();
  }, 60_000);

  it("gives an internal command `do -i` for a bare `err>` drop", async () => {
    const repair = await repairFor(
      "ls nope err> /dev/null",
      dir,
      configFor(dir),
    );

    expect(repair?.line).toBe("do -i { ls nope }");
  }, 60_000);

  it("names the parse fix for a variable path", async () => {
    const repair = await repairFor(
      'let d = "src"; ls $d/*.nu',
      dir,
      configFor(dir),
    );

    expect(repair?.kind).toBe("parse");
    expect(repair?.line).toContain('$"($d)/*.nu"');
  }, 60_000);

  it("doubles a regex escape nu refuses", async () => {
    const repair = await repairFor(
      'rg -n "let\\s" src/one.nu',
      dir,
      configFor(dir),
    );

    expect(repair?.kind).toBe("parse");
    expect(repair?.line).toContain('"let\\\\s"');
  }, 60_000);
});

/**
 * The parse above is nu's own parser, and a parser accepts lines nu still
 * refuses to run: `2>&1` on an internal command parses nowhere, but an
 * `out+err>` on one parses and fails at run time. So each repaired line runs
 * too, and the answer says no `(problem …` in nu's or this tool's words.
 */
describe("a repaired line runs", () => {
  let dir = "";
  let tool: ReturnType<typeof toolFor>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nu-repair-run-"));
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "one.nu"), "let a = 1\n");
    tool = toolFor(dir);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const habit of HABITS.filter((entry) => entry.runs)) {
    it(`runs: ${habit.line}`, async () => {
      const repair = await repairFor(habit.line, dir, configFor(dir));

      expect(repair).not.toBeNull();

      const answer = textOf(await tool.run(repair?.line ?? ""));

      expect({
        line: repair?.line,
        nu: answer.includes("(problem nu"),
        bashism: answer.includes("(problem bashism"),
        // A repaired line is a line a session copies, so no problem at all:
        // an unbound name in the fix (`(x | get b?)`) is a problem too.
        any: answer.includes("(problem "),
      }).toEqual({ line: repair?.line, nu: false, bashism: false, any: false });

      // `2>/dev/null` means the error never reaches the answer, so neither does
      // a problem: an exit code the shell swallowed is still a problem.
      if (habit.silent) {
        expect(answer).not.toContain("(problem ");
      }
    }, 60_000);
  }
});
