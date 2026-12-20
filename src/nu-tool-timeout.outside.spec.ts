/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import nuBashExtension from "./index";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

describe("nu tool timeout", () => {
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
    sessionDir = await mkdtemp(join(tmpdir(), "nu-timeout-spec-"));
  });

  afterEach(async () => {
    await rm(sessionDir, { recursive: true, force: true });
  });

  it("runs without a timeout when the call sets none", async () => {
    if (!nuTool) {
      throw new Error("nu tool was not registered");
    }

    const result = await nuTool.execute(
      "no-timeout",
      { command: "1 + 1" },
      undefined,
      undefined,
      {
        cwd: sessionDir,
        sessionManager: { getSessionDir: () => sessionDir },
      } as unknown as ExtensionToolContext,
    );

    expect((result.details as { timeout?: number }).timeout).toBeUndefined();
    expect(result.isError).toBe(false);
  }, 30_000);

  it("refuses a timeout that is not positive", async () => {
    if (!nuTool) {
      throw new Error("nu tool was not registered");
    }

    const result = await nuTool.execute(
      "bad-timeout",
      { command: "1 + 1", timeout: 0 },
      undefined,
      undefined,
      {
        cwd: sessionDir,
        sessionManager: { getSessionDir: () => sessionDir },
      } as unknown as ExtensionToolContext,
    );
    const said = result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");

    expect(result.isError).toBe(true);
    expect(said).toContain("(problem usage");
    expect(said).toContain("2147483");
  }, 30_000);

  it("stops a real nu at the timeout and says the line timed out", async () => {
    if (!nuTool) {
      throw new Error("nu tool was not registered");
    }

    const started = Date.now();
    const result = await nuTool.execute(
      "timeout-check",
      { command: "sleep 30sec", timeout: 1 },
      undefined,
      undefined,
      {
        cwd: sessionDir,
        sessionManager: { getSessionDir: () => sessionDir },
      } as unknown as ExtensionToolContext,
    );
    const elapsed = Date.now() - started;

    const said = result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");

    expect(result.isError).toBe(true);
    expect(said).toContain(
      ["(problem timeout", "  (seconds 1)", ")"].join("\n"),
    );
    expect(elapsed).toBeLessThan(15_000);
  }, 60_000);

  it("says a person's cancel was cancelled, not timed out", async () => {
    if (!nuTool) {
      throw new Error("nu tool was not registered");
    }

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);

    const result = await nuTool.execute(
      "cancel-check",
      { command: "sleep 30sec", timeout: 30 },
      controller.signal,
      undefined,
      {
        cwd: sessionDir,
        sessionManager: { getSessionDir: () => sessionDir },
      } as unknown as ExtensionToolContext,
    );
    const said = result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");

    expect(result.isError).toBe(true);
    expect(said).toContain("(problem cancelled)");
    expect(said).not.toContain("(problem timeout");
    expect(result.details).toMatchObject({ cancelled: true });
    expect((result.details as { timedOut?: boolean }).timedOut).toBeUndefined();
  }, 30_000);
});
