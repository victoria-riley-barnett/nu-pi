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
import { afterEach, beforeEach, vi } from "vitest";

import nuBashExtension, { truncateBashToolOutput } from "./index";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

const realTmp = realpathSync("/tmp");

describe("truncateBashToolOutput", () => {
  let tempDir: string | undefined;
  let stateDir: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();

    for (const dir of [tempDir, stateDir]) {
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }

    tempDir = undefined;
    stateDir = undefined;
  });

  it("keeps a long answer beside the session, not in the tree under work", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "nu-tool-cwd-"));
    stateDir = await mkdtemp(join(tmpdir(), "nu-tool-state-"));

    const lines = Array.from({ length: 4000 }, (_, i) => `${i}`);
    const output = lines.join("\n");
    const expectedPath = join(stateDir, "cards", "7.txt");
    const result = await truncateBashToolOutput(output, {
      cwd: tempDir,
      dir: stateDir,
      name: "7",
    });

    expect(result.truncated).toBe(true);
    // Both ends stay: the first rows and the last, never one half alone.
    expect(result.output.startsWith("0\n1\n2\n")).toBe(true);
    expect(result.output.trimEnd().endsWith("3999")).toBe(true);
    expect(result.output).toContain("lines hidden");
    expect(result.output).not.toContain("recall");
    expect(result.problem).toMatchObject({
      kind: "truncated",
      path: "cards/7.txt",
    });
    await expect(readFile(expectedPath, "utf-8")).resolves.toBe(output);
  });

  it("reads the inject cap from the user's env, per call", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "nu-tool-cwd-"));
    stateDir = await mkdtemp(join(tmpdir(), "nu-tool-state-"));
    const lines = Array.from({ length: 200 }, (_, i) => `${i}`);
    const output = lines.join("\n");
    const savedLines = process.env.NU_PI_MAX_LINES;
    const savedBytes = process.env.NU_PI_MAX_BYTES;
    process.env.NU_PI_MAX_LINES = "4";
    process.env.NU_PI_MAX_BYTES = "200";

    try {
      const small = await truncateBashToolOutput(output, {
        cwd: tempDir,
        dir: stateDir,
        name: "9",
      });
      expect(small.truncated).toBe(true);
      expect(small.output.split("\n").length).toBeLessThanOrEqual(6);
      expect(small.output).toContain("lines hidden");
      expect(small.output).not.toContain("recall");

      process.env.NU_PI_MAX_LINES = "500";
      process.env.NU_PI_MAX_BYTES = "20000";
      const big = await truncateBashToolOutput(output, {
        cwd: tempDir,
        dir: stateDir,
        name: "10",
      });
      expect(big.truncated).toBe(false);
    } finally {
      if (savedLines === undefined) {
        delete process.env.NU_PI_MAX_LINES;
      } else {
        process.env.NU_PI_MAX_LINES = savedLines;
      }
      if (savedBytes === undefined) {
        delete process.env.NU_PI_MAX_BYTES;
      } else {
        process.env.NU_PI_MAX_BYTES = savedBytes;
      }
    }
  });

  it("keeps a short answer as a card too, so recall can give it back", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "nu-tool-cwd-"));
    stateDir = await mkdtemp(join(tmpdir(), "nu-tool-state-"));

    const result = await truncateBashToolOutput("2", {
      cwd: tempDir,
      dir: stateDir,
      name: "8",
    });

    expect(result.truncated).toBe(false);
    expect(result.path).toBe("cards/8.txt");
    await expect(
      readFile(join(stateDir, "cards", "8.txt"), "utf-8"),
    ).resolves.toBe("2");
  });
});

/**
 * The real `nu`, so a call's answer is read the way a session reads it: the
 * statement wrapping, the shipped config and the card beside the session meet.
 */
describe("a run call", () => {
  let tool: RegisteredTool;
  let sessionDir: string;
  let handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;

  beforeEach(async () => {
    const tools = new Map<string, RegisteredTool>();
    handlers = new Map();
    const api = {
      events: { emit: vi.fn() },
      registerCommand: vi.fn(),
      registerTool: (entry: RegisteredTool) => {
        tools.set(entry.name, entry);
      },
      registerShortcut: vi.fn(),
      on: (
        name: string,
        handler: (event: unknown, ctx: unknown) => unknown,
      ) => {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI;

    nuBashExtension(api);
    sessionDir = await mkdtemp(join(tmpdir(), "nu-tool-call-"));
    tool = tools.get("nu") as RegisteredTool;
  });

  afterEach(async () => {
    await rm(sessionDir, { recursive: true, force: true });
  });

  function run(command: string | Record<string, unknown>) {
    const params =
      typeof command === "string" ? { command } : (command as object);
    return tool.execute(
      "spec",
      params as Parameters<RegisteredTool["execute"]>[1],
      undefined,
      undefined,
      {
        cwd: sessionDir,
        sessionManager: { getSessionDir: () => sessionDir },
      } as unknown as ExtensionToolContext,
    );
  }

  function textOf(result: Awaited<ReturnType<typeof run>>) {
    return result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")
      .trim();
  }

  /** The answer without the header line that names the call. */
  function answerOf(result: Awaited<ReturnType<typeof run>>) {
    return textOf(result);
  }

  it("keeps the other statements' answer when one statement fails", async () => {
    // nu stops the script at the failed statement, so the answer it already
    // printed is the one the refusal used to hide.
    const answer = answerOf(await run("1 + 1\nnotacommand"));

    expect(answer).toContain("2");
    expect(answer).toContain("(problem nu");
    expect(answer).not.toContain("recall");
  }, 30_000);

  it("sends stdout to the file the line names for stdout", async () => {
    // A repair that swaps the two words still parses, so only the file tells.
    // The run fixes the habit and runs the corrected line in the same call.
    const result = await run("1 + 1 1> out.txt");

    expect(result.isError).toBe(false);
    expect(textOf(result)).not.toContain("(problem bashism");

    await expect(readFile(join(sessionDir, "out.txt"), "utf-8")).resolves.toBe(
      "2",
    );
  }, 30_000);

  it("still refuses a bash habit that is not an obvious rewrite", async () => {
    const result = await run("1 + 1 && print hi");

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("(problem bashism");
    expect(textOf(result)).toContain('(line "1 + 1 ; print hi")');
  }, 30_000);

  it("runs a reassignment of a mutable variable", async () => {
    // `mut x` makes `$x = …` valid nu, so the habit for a bare `$x = 1` must skip it.
    expect(answerOf(await run("mut p = 0; $p = 1; $p"))).toBe("1");
  }, 30_000);

  it("runs a line whose habit sits in a comment or a string", async () => {
    // The line is valid nu: a `&&` in prose, and one inside a string, are data.
    expect(answerOf(await run("print hi # a && b"))).toBe('"hi"');
    expect(answerOf(await run('print "a && b"'))).toBe('"a && b"');
  }, 30_000);

  it("reads a path through outline without running it", async () => {
    await mkdir(join(sessionDir, "src"), { recursive: true });
    await writeFile(join(sessionDir, "src", "one.nu"), "let a = 1\n");

    const text = textOf(await run({ mode: "outline", target: "src" }));

    expect(text).not.toContain("(problem missing");
    expect(text).toContain("one.nu");
  }, 30_000);

  it("runs `echo`, which Nushell keeps as another name for `print`", async () => {
    // The old habit refused `echo` as a bash word. `help echo` documents it,
    // and a real nu answers `string` for `echo hi | describe`.
    const result = await run("echo hi");

    expect(answerOf(result)).toBe('"hi"');
    expect(textOf(result)).not.toContain("(problem bashism");
  }, 30_000);

  it("keeps a person's ! cd for the next ! line", async () => {
    const handler = handlers.get("user_bash");
    expect(handler).toBeTruthy();
    const setStatus = vi.fn();
    const ctx = {
      cwd: sessionDir,
      ui: { setStatus },
      sessionManager: { getSessionDir: () => sessionDir },
    } as unknown as ExtensionToolContext;

    type LineOperations = {
      exec: (
        command: string,
        cwd: string,
        options: {
          onData: (data: Buffer) => void;
          env: Record<string, string>;
        },
      ) => Promise<{ exitCode: number }>;
    };

    async function line(command: string) {
      const event = await handler?.({ command, cwd: sessionDir }, ctx);
      const operations = (event as { operations?: LineOperations } | undefined)
        ?.operations;
      if (!operations) {
        throw new Error("no bash operations");
      }

      let out = "";
      const result = await operations.exec(command, sessionDir, {
        onData: (data: Buffer) => {
          out += data.toString("utf-8");
        },
        env: {},
      });

      return { out, exitCode: result.exitCode };
    }

    expect((await line("cd /tmp")).exitCode).toBe(0);
    const pwd = await line("pwd");

    expect(pwd.out.trim()).toBe(realTmp);
    expect(setStatus).toHaveBeenCalledWith("nu-cwd", `nu cwd: ${realTmp}`);

    const rows = (await readFile(join(sessionDir, "nu-journal.nuon"), "utf-8"))
      .split("\n")
      .filter(Boolean)
      .map(
        (row) =>
          JSON.parse(row) as { by?: string; exit?: number; text?: string },
      )
      .filter((row) => row.by === "person");

    expect(rows.at(-1)).toMatchObject({ text: "pwd", exit: 0 });
  }, 30_000);

  it("gives a person's ! line the same habit hint as the nu tool", async () => {
    const handler = handlers.get("user_bash");
    const ctx = {
      cwd: sessionDir,
      ui: { setStatus: vi.fn() },
      sessionManager: {
        getSessionDir: () => sessionDir,
        getSessionId: () => "person-session",
      },
    } as unknown as ExtensionToolContext;
    const event = await handler?.(
      { command: "pnpm test && pnpm lint", cwd: sessionDir },
      ctx,
    );
    const operations = (
      event as {
        operations?: {
          exec: (
            command: string,
            cwd: string,
            options: {
              onData: (data: Buffer) => void;
              env: Record<string, string>;
            },
          ) => Promise<{ exitCode: number }>;
        };
      }
    )?.operations;

    if (!operations) {
      throw new Error("no bash operations");
    }

    let out = "";
    const result = await operations.exec("pnpm test && pnpm lint", sessionDir, {
      onData: (data: Buffer) => {
        out += data.toString("utf-8");
      },
      env: {},
    });

    expect(result.exitCode).toBe(1);
    expect(out).toContain("(problem bashism");
    expect(out).toContain("pnpm test ; pnpm lint");
  }, 30_000);

  it("formats a failed ! line as a nu problem", async () => {
    const handler = handlers.get("user_bash");
    const ctx = {
      cwd: sessionDir,
      ui: { setStatus: vi.fn() },
      sessionManager: {
        getSessionDir: () => sessionDir,
        getSessionId: () => "person-session",
      },
    } as unknown as ExtensionToolContext;
    const event = await handler?.(
      { command: "notacommand", cwd: sessionDir },
      ctx,
    );
    const operations = (
      event as {
        operations?: {
          exec: (
            command: string,
            cwd: string,
            options: {
              onData: (data: Buffer) => void;
              env: Record<string, string>;
            },
          ) => Promise<{ exitCode: number }>;
        };
      }
    )?.operations;

    if (!operations) {
      throw new Error("no bash operations");
    }

    let out = "";
    await operations.exec("notacommand", sessionDir, {
      onData: (data: Buffer) => {
        out += data.toString("utf-8");
      },
      env: {},
    });

    expect(out).toContain("(problem nu");
    expect(out).toContain("notacommand");
  }, 30_000);

  it("answers a parse fix with the line to copy, and records the row as waiting", async () => {
    const result = await run('let d = "src"; ls $d/*.nu');
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toContain("(problem parse");
    expect(text).toContain("($d)/*.nu");

    const rows = (await readFile(join(sessionDir, "nu-journal.nuon"), "utf-8"))
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            mode?: string;
            state?: string;
            waits?: string;
          },
      );

    expect(rows.at(-1)).toMatchObject({
      mode: "run",
      state: "waits",
      waits: "parse",
    });
  }, 30_000);

  it("answers a bash habit under check, and records the row as waiting", async () => {
    // A check runs nothing, so the refusal is the whole answer: the same one a
    // run gives, with the line to copy.
    const result = await run({
      mode: "check",
      command: "pnpm test && pnpm lint",
    });

    expect(result.isError).toBe(true);
    expect(answerOf(result)).toContain("(problem bashism");
    expect(answerOf(result)).toContain('(line "pnpm test ; pnpm lint")');

    const rows = (await readFile(join(sessionDir, "nu-journal.nuon"), "utf-8"))
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            mode?: string;
            state?: string;
            waits?: string;
          },
      );

    expect(rows.at(-1)).toMatchObject({
      mode: "check",
      state: "waits",
      waits: "bashism",
    });
  }, 30_000);

  it("reads a bare program as a program, so its stderr is `err>`", async () => {
    // `rg` is no nu command: nu runs it from `PATH`, and the refusal a redirect
    // gets is the one a program gets.
    const answer = textOf(await run("rg --version 2>/dev/null"));

    expect(answer).toContain("err>");
    expect(answer).not.toContain("do -i {");
  }, 30_000);

  it("keeps a search with no match quiet, not a failed call", async () => {
    // A real search over a real file that holds no match: exit 1, no output.
    await writeFile(join(sessionDir, "notes.txt"), "a\nb\n");

    for (const command of ["^grep zzz notes.txt", "^rg zzz notes.txt"]) {
      const result = await run(command);
      const answer = answerOf(result);

      expect(result.isError).toBe(false);
      expect(answer).toBe("");
      expect(answer).not.toContain("(problem exit");
    }
  }, 30_000);

  it("names the code for a failed line with no output", async () => {
    const answer = answerOf(await run("^false"));

    expect(answer).toContain("(problem exit");
    expect(answer).toContain("(code 1)");
    // The code is the whole of what nu gives, so no reading is invented.
    expect(answer).not.toContain("wanted");
  }, 30_000);

  it("names `lines` when the answer holds bytes", async () => {
    // `first` over a program's stream gives bytes, and the marker alone leaves
    // the model holding a hexdump instead of rows.
    const answer = answerOf(await run("^printf 'a\\nb\\n' | first 2"));

    expect(answer).toContain("bytes");
    expect(answer).toContain("`lines`");
  }, 30_000);
});
