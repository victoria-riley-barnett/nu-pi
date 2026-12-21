/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import nuBashExtension from "./index";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
type ToolResult = Awaited<ReturnType<RegisteredTool["execute"]>>;

const realTmp = realpathSync("/tmp");

/**
 * Runs the real `nu`, so the shipped config, the statement wrapping and the
 * saved PWD meet each other the way they do in a session.
 */
describe("nushell tool calls", () => {
  let tool: RegisteredTool;
  let sessionDir: string;

  beforeEach(async () => {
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
    sessionDir = await mkdtemp(join(tmpdir(), "nu-tool-spec-"));
    tool = tools.get("nu") as RegisteredTool;
  });

  afterEach(async () => {
    await rm(sessionDir, { recursive: true, force: true });
  });

  function textOf(result: ToolResult) {
    return result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")
      .trim();
  }

  /** The answer as the model reads it. */
  function answerOf(result: ToolResult) {
    return textOf(result);
  }

  function run(command: string | Record<string, unknown>, cwd = sessionDir) {
    const params =
      typeof command === "string" ? { command } : (command as object);
    return tool.execute(
      "spec",
      params as Parameters<RegisteredTool["execute"]>[1],
      undefined,
      undefined,
      {
        cwd,
        sessionManager: { getSessionDir: () => sessionDir },
      } as unknown as ExtensionToolContext,
    );
  }

  function journalPath() {
    return join(sessionDir, "nu-journal.nuon");
  }

  it("quotes a command's stream as one nuon string", async () => {
    const result = await run("print hello");

    expect(textOf(result)).toBe('"hello"');
    expect((result.details as { body?: Array<string> }).body).toEqual([
      "hello",
    ]);
  }, 30_000);

  it("keeps each line of a multi-line card body on its own row", async () => {
    const result = await run('print "one\\ntwo"');
    const body = (result.details as { body?: Array<string> }).body;

    expect(body).toEqual(["one", "two"]);
  }, 30_000);

  it("keeps an outline inside its rows and the injected cap", async () => {
    const folder = join(sessionDir, "big");
    await mkdir(folder, { recursive: true });

    for (let index = 0; index < 80; index += 1) {
      await writeFile(join(folder, `f${index}.txt`), "");
    }

    const result = await run({ mode: "outline", target: "big" });
    const text = textOf(result);

    expect(text).toContain("more");
    expect(text.length).toBeLessThan(8192);
    expect(text.split("\n").length).toBeLessThan(70);
  }, 30_000);

  it("shows one time idea on the card head", async () => {
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      italic: (text: string) => text,
    };
    const view = tool.renderCall?.(
      { command: "1 + 1", timeout: 240 },
      theme as never,
      {
        toolCallId: "head-spec",
        executionStarted: true,
        invalidate: () => {},
      } as never,
    );
    const lines = (
      view as unknown as { render: (width: number) => Array<string> }
    )
      .render(100)
      .join("\n");

    expect(lines).not.toContain("limit");
    expect(lines).toContain("Elapsed");

    const external = tool.renderCall?.(
      { command: "^floor/target/vau --root . --steps" },
      theme as never,
      {
        toolCallId: "external-head-spec",
        executionStarted: true,
        invalidate: () => {},
      } as never,
    );
    const externalLines = (
      external as unknown as { render: (width: number) => Array<string> }
    ).render(100);
    const head = externalLines.join(" ");

    expect(head).toContain("floor/target/vau  --root . --steps");
    expect(head).not.toContain("^floor/target/vau");

    const hidden = tool.renderCall?.(
      { command: "^./.bin/tool --flag" },
      theme as never,
      {
        toolCallId: "hidden-head-spec",
        executionStarted: true,
        invalidate: () => {},
      } as never,
    );
    const hiddenHead = (
      hidden as unknown as { render: (width: number) => Array<string> }
    )
      .render(100)
      .join(" ");

    expect(hiddenHead).toContain("./.bin/tool  --flag");
  }, 30_000);

  it("gives the answer only, and the call row its own head", async () => {
    const result = await run("1 + 1");

    expect(textOf(result)).toBe("2");
    expect((result.details as Record<string, unknown>).command).toBe("1 + 1");
  }, 30_000);

  it("renders every statement's value", async () => {
    const result = await run("let a = 1\n$a + 1");

    expect(answerOf(result)).toBe("2");
  }, 30_000);

  it("renders a for loop body's value", async () => {
    await mkdir(join(sessionDir, "notes"), { recursive: true });
    await writeFile(join(sessionDir, "notes", "a.md"), "# A");

    const result = await run(
      'for p in ["notes"] { print $"--- ($p)"; ls $p | to md }',
    );
    const answer = answerOf(result);

    expect(answer).toContain("--- notes");
    expect(answer).toContain("a.md");
  }, 30_000);

  it("names what each combiner does, one sentence each", async () => {
    const result = await run("ls | select name type size | first 3");
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("List the filenames.");
    expect(about).toContain("Select only these columns.");
    expect(about).toContain("Return only the first several rows of the input.");
    expect(about).not.toContain("Opposite of");
  }, 30_000);

  it("names the combiner of a nested form, then its inner forms", async () => {
    const result = await run("let n = (ls | length); $n | first 2");
    const about = (result.details as { about?: string }).about ?? "";
    const order = [
      "Create a variable.",
      "List the filenames.",
      "Count the number of items",
      "Return only the first several rows",
    ].map((sentence) => about.indexOf(sentence));

    expect(order.every((at) => at !== -1)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  }, 30_000);

  it("keeps one plain brief for the main action", async () => {
    const list = await run("cd .; ls | select name type | first 3");
    const setup = await run("let n = (ls | length); $n | first 2");
    const external = await run("cd .; ^false");
    const capture = await run("cd .; ^false | complete");
    const record = await run(
      "let r = (^false | complete); {out: $r.stdout} | to nuon",
    );
    const move = await run(
      "let root = ($env.HOME | path join projects/tech); mv ($root | path join programmers) ($root | path join Programmars); ls $root | where name =~ '(?i)programm' | select name | table",
    );
    const briefOf = (result: typeof list) =>
      (result.details as { brief?: string }).brief ?? "";

    expect(briefOf(list)).toBe("List the filenames.");
    expect(briefOf(setup)).toBe("List the filenames.");
    expect(briefOf(external)).toBe("");
    expect(briefOf(capture)).toBe("Capture the outputs.");
    expect(briefOf(record)).toBe("Converts table data into Nuon text.");
    expect((record.details as { about?: string }).about ?? "").not.toContain(
      "`out:`",
    );
    expect(briefOf(move)).toBe("Move files.");
  }, 30_000);

  it("names a combiner inside a closure", async () => {
    const result = await run("ls | each {|f| open $f } | length");
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("List the filenames");
    expect(about).toContain("Run a closure on each row of the input list");
    expect(about).toContain("Load a file into a cell");
    expect(about).toContain("Count the number of items");
  }, 30_000);

  it("names a repeated combiner once", async () => {
    const result = await run("ls | first 1 | first 2");
    const about = (result.details as { about?: string }).about ?? "";
    const hits = about.match(/Return only the first/g) ?? [];

    expect(hits).toHaveLength(1);
  }, 30_000);

  it("names every form, including a setup cd", async () => {
    const result = await run("cd .; ls | select name");
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("Change directory.");
    expect(about).toContain("List the filenames.");
  }, 30_000);

  it("names an external command the scope has no description for", async () => {
    const result = await run("cd .; ^false");
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("Change directory.");
    expect(about).toContain("`false`.");
  }, 30_000);

  it("keeps whole sentences when the about is full", async () => {
    const result = await run(
      "let a = (ls | select name); $a | first 1 | to md",
    );
    const about = (result.details as { about?: string }).about ?? "";

    expect(about.length).toBeLessThanOrEqual(240);
    expect(about.endsWith(".")).toBe(true);
    expect(about).not.toContain("…");
  }, 30_000);

  it("takes the main clause of a description", async () => {
    const result = await run("ls | columns");
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("Produce a list of its columns' names.");
  }, 30_000);

  it("drops a trailing phrase instead of cutting a sentence", async () => {
    const result = await run('glob "*.md" | length');
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("Creates a list of files and/or folders.");
    expect(about).not.toContain("…");
  }, 30_000);

  it("drops a parenthetical aside from a description", async () => {
    const result = await run('ansi gradient "red" "blue"');
    const about = (result.details as { about?: string }).about ?? "";

    expect(about).toContain("Add a color gradient to the given string.");
    expect(about).not.toContain("ANSI color codes");
  }, 30_000);

  it("keeps the call out of the answer it produced", async () => {
    const result = await run("let a = 1\n$a + 1");

    expect(textOf(result)).toBe("2");
    expect(textOf(result)).not.toContain("let a = 1");
  }, 30_000);

  it("keeps every answer as a card, and recall --raw gives it back", async () => {
    await run("ls | length");
    await run("1 + 1");

    const body = await readFile(join(sessionDir, "cards", "1.txt"), "utf-8");
    expect(body.trim()).toMatch(/^\d+$/);

    const back = await run("recall 1 --raw");

    expect(JSON.parse(answerOf(back))).toBe(body.trim());
  }, 30_000);

  it("answers a card with its lines, so a verb narrows it", async () => {
    const answer = await run("seq 1 8000");
    const id = textOf(answer).match(/cards\/(\d+)\.txt/)?.[1];

    const head = await run(`recall ${id} | first 3`);
    expect(answerOf(head)).toBe("[1, 2, 3]");

    const counted = await run(`recall ${id} | where $it == 8000 | length`);
    expect(answerOf(counted).trim()).toBe("1");
  }, 30_000);

  it("reads bytes that `to nuon` wrote as hex back as text", async () => {
    const result = await run("^printf 'ab\\ncd' | first 2 | to nuon");

    // The value, then the read that gives its rows back: the marker alone
    // leaves the model holding a hexdump.
    expect(answerOf(result)).toBe(
      '"ab\n[2 bytes of hex, read as text]"\n(problem hint\n  (say "`lines` reads those bytes as rows.")\n)',
    );
  }, 30_000);

  it("answers a card that is not there with a value", async () => {
    const result = await run("recall 99");

    expect(answerOf(result)).toContain("(problem missing");
    expect(answerOf(result)).toContain("cards/99.txt");
  }, 30_000);

  it("cuts a long answer, names its card, and keeps all of it", async () => {
    const result = await run("seq 1 8000");
    const text = textOf(result);
    const id = text.match(/cards\/(\d+)\.txt/)?.[1];

    expect(text).toContain("(problem truncated");
    expect(id).toBeTruthy();
    expect((result.details as Record<string, unknown>).output).toBeUndefined();

    const card = await readFile(
      join(sessionDir, "cards", `${id}.txt`),
      "utf-8",
    );

    expect(card).toContain("  8000");
    expect(card.trim().split("\n").length).toBeGreaterThan(8000);
  }, 30_000);

  it("keeps the directory after a `cd` that printed nothing", async () => {
    await run("cd /tmp");

    const result = await run("pwd");

    expect(answerOf(result)).toBe(JSON.stringify(realTmp));
  }, 30_000);

  it("keeps the directory when a later statement fails", async () => {
    // `cd` runs first, then `^false` ends the script. The directory is already
    // on disk, so the next call starts there.
    await run("cd /tmp; ^false");

    const result = await run("pwd");

    expect(answerOf(result)).toBe(JSON.stringify(realTmp));
  }, 30_000);

  it("ignores a stale PWD inherited from the host", async () => {
    const saved = process.env.PWD;
    process.env.PWD = "/nonexistent/nu-pi-pwd";

    try {
      const result = await run("pwd");

      expect(result.isError).toBe(false);
      expect(answerOf(result)).toBeTruthy();
      expect(answerOf(result)).not.toContain("PWD points");
    } finally {
      if (saved === undefined) {
        delete process.env.PWD;
      } else {
        process.env.PWD = saved;
      }
    }
  }, 30_000);

  it("runs an alias from the person's own config, under either name", async () => {
    const config = join(sessionDir, "user-config.nu");
    await writeFile(config, "alias hello = echo hello\n");
    const saved = {
      NU_PI_USER_CONFIG: process.env.NU_PI_USER_CONFIG,
      PI_NU_USER_CONFIG: process.env.PI_NU_USER_CONFIG,
    };

    try {
      // One release reads both names, so a shell that sets the old one still works.
      for (const name of ["NU_PI_USER_CONFIG", "PI_NU_USER_CONFIG"]) {
        delete process.env.NU_PI_USER_CONFIG;
        delete process.env.PI_NU_USER_CONFIG;
        process.env[name] = config;

        expect(answerOf(await run("hello"))).toBe('"hello"');
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  }, 30_000);

  it("fixes a bash habit in place and runs the line", async () => {
    const result = await run("ls /nope 2>/dev/null");

    expect(result.isError).toBe(false);
    expect(textOf(result)).not.toContain("(problem ");
    // The answer names the line nu ran, so the fix stays visible.
    expect(textOf(result)).toContain("do -i { ls /nope }");
  }, 30_000);

  it("says what a line means and runs nothing", async () => {
    const file = join(sessionDir, "keep.txt");
    await writeFile(file, "here");

    const result = await run({ mode: "check", command: `rm ${file}` });

    expect((result.details as Record<string, unknown>).mode).toBe("check");
    expect(answerOf(result)).toContain("count: 1");
    expect(answerOf(result)).toContain(`rm ${file}`);
    await expect(readFile(file, "utf-8")).resolves.toBe("here");
  }, 30_000);

  it("answers a name from the scope it would run in", async () => {
    const result = await run({ mode: "describe", target: "open" });

    expect(answerOf(result)).toContain('(name "open")');
    expect(answerOf(result)).toContain("(command open");
  }, 30_000);

  it("answers a wrong name with its neighbours, and not as an error", async () => {
    const result = await run({ mode: "describe", target: "opne" });

    expect(result.isError).toBe(false);
    expect(answerOf(result)).toContain("(problem unbound");
    expect(answerOf(result)).toContain("open");
  }, 30_000);

  it("answers a name with its signature, an example, and the page to read next", async () => {
    const result = await run({ mode: "describe", target: "sort-by" });
    const answer = answerOf(result);

    expect(answer).toContain("(sig ");
    expect(answer).toContain("sort-by");
    expect(answer).toContain("[-r|--reverse]");
    expect(answer).toContain("(case ");
    expect(answer).toContain('(see "help sort-by")');
  }, 30_000);

  it("answers a program that is not in the scope by where it sits", async () => {
    const result = await run({ mode: "describe", target: "nu" });
    const answer = answerOf(result);

    expect(answer).toContain("(external nu (at ");
    expect(answer).toContain('(ask "nu --help")');
  }, 60_000);

  it("answers a word with the names that mention it", async () => {
    const result = await run({ mode: "describe", target: "closure" });
    const answer = answerOf(result);

    expect(answer).toContain('(describe "closure")');
    expect(answer).toContain("(here ");
  }, 30_000);

  it("answers a usage error with the signature to write next", async () => {
    const result = await run("ls | sort a b");
    const answer = answerOf(result);

    expect(result.isError).toBe(true);
    expect(answer).toContain("(problem nu");
    expect(answer).toContain("| sort ");
    expect(answer).toContain("--reverse");
  }, 30_000);

  it("lists the tool's own commands through describe", async () => {
    const result = await run({ mode: "describe" });
    const answer = answerOf(result);

    expect(result.isError).toBe(false);
    expect(answer).toContain("outline");
    expect(answer).toContain("check");
    expect(answer).toContain("keep");
  }, 30_000);

  it("describes one tool command like any Nu name", async () => {
    const result = await run({ mode: "describe", target: "outline" });
    const answer = answerOf(result);

    expect(result.isError).toBe(false);
    expect(answer).toContain('(name "outline")');
    expect(answer).toContain("(command outline");
    expect(answer).toContain('(say "The outline of a path:');
  }, 30_000);

  it("reads a folder as rows a person recognizes", async () => {
    await mkdir(join(sessionDir, "notes"), { recursive: true });
    await writeFile(join(sessionDir, "notes", "a.md"), "# A");

    const result = await run({ mode: "outline", target: "notes" });

    expect(answerOf(result)).toContain("a.md");
    expect(answerOf(result)).toMatch(/\d+b \d{4}-\d{2}-\d{2}/);
  }, 30_000);

  it("answers nupi and nu-pi with help, not an unknown command", async () => {
    for (const command of ["nupi", "nu-pi help"]) {
      const result = await run(command);
      const about = (result.details as { about?: string }).about ?? "";

      expect(result.isError).toBe(false);
      expect(answerOf(result)).toContain("shell commands:");
      expect(answerOf(result)).toContain("describe");
      expect(about).toContain("Show nu-pi help.");
    }
  }, 30_000);

  it("keeps a line as a jet, then calls it by its name", async () => {
    const kept = await run({
      mode: "keep",
      keepName: "count-files",
      command: "ls | length",
    });
    expect(answerOf(kept)).toContain("jet: count-files");

    const called = await run("count-files");

    expect(answerOf(called)).toContain(
      '(jet count-files (line "ls | length"))',
    );
    expect(called.isError).toBe(false);
  }, 30_000);
  it("keeps one row per call, with the line", async () => {
    await run("ls | length");
    await run("pwd");

    const rows = (await readFile(journalPath(), "utf-8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 1,
      by: "agent",
      mode: "run",
      text: "ls | length",
    });
    expect(rows[1]).toMatchObject({ id: 2, text: "pwd" });
  }, 30_000);
});
