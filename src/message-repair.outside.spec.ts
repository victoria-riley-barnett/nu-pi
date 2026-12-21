import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import nuBashExtension from "./index";

type Handler = (event: unknown, ctx: unknown) => unknown;

function setup(dir: string) {
  let messageEnd: Handler | undefined;
  const api = {
    events: { emit: vi.fn() },
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
    registerShortcut: vi.fn(),
    on: (name: string, handler: Handler) => {
      if (name === "message_end") {
        messageEnd = handler;
      }
    },
  } as unknown as ExtensionAPI;

  nuBashExtension(api);

  const ctx = {
    cwd: dir,
    sessionManager: { getSessionDir: () => dir },
  } as unknown as ExtensionContext;

  const emit = (message: unknown) => {
    if (!messageEnd) {
      throw new Error("no message_end handler");
    }
    return messageEnd({ type: "message_end", message }, ctx);
  };

  return { emit };
}

function toolCall(name: string, args: Record<string, unknown>) {
  return {
    type: "toolCall",
    id: "call-1",
    name,
    arguments: args,
  };
}

describe("message_end repair", () => {
  let dir = "";
  let emit: ReturnType<typeof setup>["emit"];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nu-message-repair-"));
    emit = setup(dir).emit;
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("replaces a run command that has a repair, without mutating the original", async () => {
    const originalCall = toolCall("nu", {
      command: "ls | where name =~ -i 'programm' | select name",
    });
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "checking" }, originalCall],
      timestamp: 1,
    };

    const result = (await emit(message)) as
      | {
          message: {
            content: Array<{ arguments?: { command?: string } }>;
            timestamp?: number;
          };
        }
      | undefined;
    const content = result?.message.content;

    expect(content?.[1]?.arguments?.command).toBe(
      "ls | where name =~ '(?i)programm' | select name",
    );
    // All other blocks and fields stay.
    expect(content?.[0]).toEqual({ type: "text", text: "checking" });
    expect(result?.message.timestamp).toBe(1);
    // The original message and its tool call stay untouched.
    expect(originalCall.arguments.command).toBe(
      "ls | where name =~ -i 'programm' | select name",
    );
    expect(message.content[1]).toBe(originalCall);
  }, 60_000);

  it("leaves a check call unchanged and returns undefined", async () => {
    const message = {
      role: "assistant",
      content: [
        toolCall("nu", {
          mode: "check",
          command: "ls | where name =~ -i 'programm' | select name",
        }),
      ],
    };

    await expect(emit(message)).resolves.toBeUndefined();
  }, 60_000);

  it("leaves a non-nu tool call unchanged and returns undefined", async () => {
    const message = {
      role: "assistant",
      content: [
        toolCall("bash", {
          command: "ls | where name =~ -i 'programm' | select name",
        }),
      ],
    };

    await expect(emit(message)).resolves.toBeUndefined();
  }, 60_000);

  it("leaves a clean nu command unchanged and returns undefined", async () => {
    const message = {
      role: "assistant",
      content: [toolCall("nu", { command: "ls | select name" })],
    };

    await expect(emit(message)).resolves.toBeUndefined();
  }, 60_000);
});
