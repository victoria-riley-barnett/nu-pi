/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanupTemporaryDirs, getStateDir } from "./calls";
import nuBashExtension from "./index";
import { configFor } from "./process";

// The disk holds the answer; the stub only keeps a real nu from starting.
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

class FakeChildProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = 4242;
}

describe("the saved directory of the last call", () => {
  let nuTool: RegisteredTool | undefined;
  let sessionDir: string;

  beforeEach(async () => {
    const registeredTools = new Map<string, RegisteredTool>();
    const api = {
      events: { emit: vi.fn() },
      registerCommand: vi.fn(),
      registerTool: (tool: RegisteredTool) => {
        registeredTools.set(tool.name, tool);
      },
      registerShortcut: vi.fn(),
      on: vi.fn(),
    } as unknown as ExtensionAPI;
    nuBashExtension(api);
    nuTool = registeredTools.get("nu");
    sessionDir = await mkdtemp(join(tmpdir(), "nu-cwd-spec-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(sessionDir, { recursive: true, force: true });
  });

  function registeredTool() {
    if (!nuTool) {
      throw new Error("nu tool was not registered");
    }

    return nuTool;
  }

  function lastSpawnCall() {
    const call = vi.mocked(spawn).mock.calls.at(-1);

    if (!call) {
      throw new Error("spawn was not called");
    }

    return call;
  }

  function run(command: string, cwd: string, id = "spec-session") {
    const child = new FakeChildProcess();
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("out\n"));
        child.emit("close", 0);
      });
      return child as ReturnType<typeof spawn>;
    });

    return registeredTool().execute(
      "cwd-check",
      { command },
      undefined,
      undefined,
      {
        cwd,
        sessionManager: {
          getSessionDir: () => sessionDir,
          getSessionId: () => id,
        },
      } as unknown as ExtensionToolContext,
    );
  }

  it("runs the next command in the directory the last call saved", async () => {
    const saved = await mkdtemp(join(tmpdir(), "nu-cwd-saved-"));

    try {
      await writeFile(join(sessionDir, "nu-cwd-spec-session"), saved);
      await run("print 1", "/tmp");

      const [, , options] = lastSpawnCall();

      expect((options as { cwd: string }).cwd).toBe(saved);
    } finally {
      await rm(saved, { recursive: true, force: true });
    }
  });

  it("does not read a directory saved by another session", async () => {
    const other = await mkdtemp(join(tmpdir(), "nu-cwd-other-"));

    try {
      await writeFile(join(sessionDir, "nu-cwd-other-session"), other);
      await run("print 1", "/tmp", "this-session");

      const [, , options] = lastSpawnCall();

      expect((options as { cwd: string }).cwd).toBe("/tmp");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe("a run with no session", () => {
  it("removes its temporary state dir on the way out", () => {
    const cwd = join(tmpdir(), `nu-no-session-${process.pid}`);
    const ctx = {
      cwd,
      sessionManager: { getSessionDir: () => "" },
    } as unknown as ExtensionContext;
    const dir = getStateDir(ctx);

    expect(existsSync(dir)).toBe(true);

    cleanupTemporaryDirs();

    expect(existsSync(dir)).toBe(false);
  });

  it("recreates the config after its temporary state dir disappears", () => {
    const cwd = join(tmpdir(), `nu-config-heal-${process.pid}`);
    const ctx = {
      cwd,
      sessionManager: { getSessionDir: () => "" },
    } as unknown as ExtensionContext;
    const dir = getStateDir(ctx);

    try {
      const config = configFor(dir);
      const text = readFileSync(config, "utf-8");

      rmSync(dir, { recursive: true, force: true });

      const healed = configFor(dir);

      expect(healed).toBe(config);
      expect(existsSync(healed)).toBe(true);
      expect(readFileSync(healed, "utf-8")).toBe(text);
    } finally {
      cleanupTemporaryDirs();
    }
  });
});
