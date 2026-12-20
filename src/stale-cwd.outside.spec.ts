/**
 * Outside fact: a working directory that vanished still has a readable answer.
 */
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { configFor, NuProcess } from "./process";

describe("a working directory that vanished", () => {
  let root: string;
  let state: string;
  let target: string;
  let gone: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "nu-stale-"));
    state = join(root, "state");
    await mkdir(state, { recursive: true });
    target = join(root, "programmers", "vau-lang");
    await mkdir(target, { recursive: true });
    gone = join(root, "vau-lang");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function processOf() {
    return new NuProcess({
      config: configFor(state),
      cwdStatePath: join(state, "nu-cwd"),
      cards: join(state, "cards"),
    });
  }

  it("runs a cd relative to the vanished folder", async () => {
    const result = await processOf().run(
      "cd ../programmers/vau-lang/; print $env.PWD",
      { cwd: gone, signal: new AbortController().signal },
    );

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("programmers/vau-lang");
  });

  it("keeps the new directory for the next ! line", async () => {
    const ops = processOf().operations();
    const result = await ops.exec("cd ../programmers/vau-lang/", gone, {
      onData: () => {},
      env: {},
    } as never);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(state, "nu-cwd"), "utf-8")).toContain(
      "programmers/vau-lang",
    );
  });

  it("refuses a call in a gone folder with a readable message", async () => {
    await expect(
      processOf().run("print 1", {
        cwd: gone,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("working directory no longer exists");
  });

  it("says when nu is missing from PATH", async () => {
    const ops = processOf().operations();

    await expect(
      ops.exec("print 1", root, {
        onData: () => {},
        env: { PATH: "" },
      } as never),
    ).rejects.toThrow("nu 0.117+");
  });
});
