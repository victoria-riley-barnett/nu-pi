import { join } from "node:path";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { formatProblem } from "./answer";
import {
  cleanupTemporaryDirs,
  cwdStatePathOf,
  describeCall,
  getStateDir,
  readSavedCwd,
  runCall,
  sessionId,
  shapeRun,
} from "./calls";
import {
  blankEntry,
  type CardTheme,
  displayLine,
  layoutHead,
  layoutResult,
  type NuEntry,
} from "./entry";
import { repairFor } from "./habits";
import { aboutOf, scopeOf } from "./nu";
import { configFor, NuProcess, type ToolUpdate } from "./process";
import {
  CARD_FOLDER,
  Cards,
  digestOf,
  Journal,
  pruneCards,
  type ToolMode,
} from "./store";

export { CARD_MAX_BYTES, capCard } from "./answer";

/**
 * The published name for one answer kept as a card: `Cards` owns the work, and
 * this signature is the one a reader already holds.
 */
export async function truncateBashToolOutput(
  output: string,
  options: { cwd: string; dir: string; name: string },
) {
  return new Cards(options.dir).truncate(output, {
    name: options.name,
  });
}

const NU_TOOL = "nu";

/** The line a call names: command for run-like modes, target otherwise. */
function callTextOf(args: Record<string, unknown>) {
  const mode = String(args.mode ?? "run");

  return mode === "describe" || mode === "outline"
    ? String(args.target ?? "")
    : String(args.command ?? "");
}

/** The main command word a call runs, after any leading `cd` setup. */
function commandNameOf(text: string) {
  const line = text
    .trim()
    .replace(/^\s*cd\s+[^;\n]*(?:;|\n)\s*/, "")
    .replace(/^[($^]+/, "");
  const word = line.match(/^(?:\/|\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)*/)?.[0] ?? "";

  return word;
}

/** The name the call row shows: the command word, or the mode's own name. */
function callLabelOf(args: Record<string, unknown>) {
  const mode = String(args.mode ?? "run");

  return mode === "run" ? commandNameOf(callTextOf(args)) || "nu" : mode;
}

/** Show the Nu directory in the footer when it differs from Pi's session cwd. */
function showSavedCwd(ctx: ExtensionContext) {
  const ui = (
    ctx as {
      ui?: { setStatus?: (key: string, text: string | undefined) => void };
    }
  ).ui;

  if (!ui?.setStatus) {
    return;
  }

  const saved = readSavedCwd(cwdStatePathOf(ctx), ctx.cwd);
  ui.setStatus("nu-cwd", saved === ctx.cwd ? undefined : `nu cwd: ${saved}`);
}

/** The answer's text, out of the tool result. */
function textOf(result: AgentToolResult<unknown>) {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

/** Drop blank lines at the ends, so a card has no wasted space below. */
function trimEmpty(lines: Array<string>) {
  let start = 0;
  let end = lines.length;

  while (start < end && lines[start]?.trim() === "") {
    start += 1;
  }

  while (end > start && lines[end - 1]?.trim() === "") {
    end -= 1;
  }

  return lines.slice(start, end);
}

/** One call's card part: head from renderCall, body from renderResult. */
class EntryView implements Component {
  constructor(
    readonly entry: NuEntry,
    readonly part: "head" | "result",
    readonly theme: CardTheme,
  ) {}

  invalidate() {}

  render(width: number) {
    return this.part === "head"
      ? layoutHead(this.entry, width, this.theme)
      : layoutResult(this.entry, width, this.theme);
  }
}

export { exitProblem, getStateDir, headOf } from "./calls";
export { type Repair, repairFor, repairOf } from "./habits";

export default function nuBashExtension(pi: ExtensionAPI) {
  const entries = new Map<string, NuEntry>();

  const entryOf = (id: string) => {
    let entry = entries.get(id);
    if (!entry) {
      entry = blankEntry(id);
      entries.set(id, entry);
    }
    return entry;
  };

  pi.on("session_start", (_, ctx) => {
    const dir = getStateDir(ctx);

    showSavedCwd(ctx);

    // Old cards go, so a session folder does not grow without end.
    void pruneCards(dir).catch(() => null);

    // Warm the scope, so the first refusal already names its neighbours.
    void Promise.resolve()
      .then(() => scopeOf(ctx.cwd, configFor(dir)))
      .catch(() => []);
  });

  // A run with no session leaves a temporary state dir; it goes on the way out.
  pi.on("session_shutdown", () => {
    cleanupTemporaryDirs();
    entries.clear();
  });

  // Replace a bad command before the transcript keeps a copy of it.
  pi.on("message_end", async (event, ctx) => {
    try {
      const message = event.message as {
        role?: unknown;
        content?: unknown;
      };

      if (message.role !== "assistant" || !Array.isArray(message.content)) {
        return undefined;
      }

      const dir = getStateDir(ctx);
      const config = configFor(dir);
      const cwd = readSavedCwd(cwdStatePathOf(ctx), ctx.cwd);
      const nextContent: Array<unknown> = [...message.content];
      let changed = false;

      for (let index = 0; index < nextContent.length; index += 1) {
        const block = nextContent[index] as
          | {
              type?: unknown;
              name?: unknown;
              arguments?: Record<string, unknown>;
            }
          | null
          | undefined;

        if (
          !block ||
          typeof block !== "object" ||
          block.type !== "toolCall" ||
          block.name !== NU_TOOL
        ) {
          continue;
        }

        const args = block.arguments;
        if (
          !args ||
          typeof args !== "object" ||
          (args.mode !== undefined && args.mode !== "run") ||
          typeof args.command !== "string" ||
          args.command === ""
        ) {
          continue;
        }

        const repair = await repairFor(args.command, cwd, config);
        if (
          !repair ||
          typeof repair.line !== "string" ||
          repair.line === "" ||
          repair.line === args.command
        ) {
          continue;
        }

        nextContent[index] = {
          ...block,
          arguments: { ...args, command: repair.line },
        };
        changed = true;
      }

      if (!changed) {
        return undefined;
      }

      return {
        message: {
          ...event.message,
          content: nextContent,
        } as typeof event.message,
      };
    } catch {
      return undefined;
    }
  });

  pi.registerTool({
    name: NU_TOOL,
    label: "nu",
    renderShell: "self",
    description: "Nushell actor, output nuon (cap), read tail, live parses.",
    promptSnippet: "Run Nushell in the session directory",
    promptGuidelines: [
      "Write Nu, not Bash. Chain `;`, pipe `|`, bind `let x = ...`. Use `ls`, `open --raw`, `lines`, `where`, `select`, `from json`, `to nuon`; skip `cat`, `grep`, `sed`, `awk`.",
      "`cd` persists. `mode: check` parses; no run. `timeout` stops slow calls.",
      "Huge output stops at the inject cap.",
    ],
    parameters: Type.Object({
      command: Type.Optional(
        Type.String({
          description: "The Nushell line for run, check, or keep.",
        }),
      ),
      mode: Type.Optional(
        Type.String({
          enum: ["run", "check", "outline", "describe", "keep"],
          description:
            "What the call does: run (default) executes the line, check parses it without running, outline lists the target path, describe inspects the target name, keep stores the line as jet keepName.",
        }),
      ),
      target: Type.Optional(
        Type.String({
          description: "The path for outline, or the name for describe.",
        }),
      ),
      keepName: Type.Optional(
        Type.String({ description: "The jet name for a keep call." }),
      ),
      timeout: Type.Optional(
        Type.Number({ description: "Seconds before the call stops." }),
      ),
    }),
    renderCall(args, theme, context) {
      const id = context.toolCallId;
      const entry = entryOf(id);
      if (context.executionStarted && entry.startedAt === undefined) {
        entry.startedAt = Date.now();
        entry.endedAt = undefined;
      }
      const rawArgs = args as Record<string, unknown>;
      const tags: Array<string> = [];
      const keepName =
        String(rawArgs.mode ?? "run") === "keep"
          ? displayLine(String(rawArgs.keepName ?? "").trim())
          : "";
      if (keepName !== "") {
        tags.push(theme.fg("accent", keepName));
      }
      entry.label = callLabelOf(rawArgs) || "nu";
      entry.meta = tags.length > 0 ? `  ${tags.join("  ")}` : "";
      entry.command = callTextOf(rawArgs).replace(/\s*\n\s*/g, " ; ");
      entry.touch = () => context.invalidate();

      return new EntryView(entry, "head", theme as unknown as CardTheme);
    },
    renderResult(result, options, theme, context) {
      const id = context.toolCallId;
      const entry = entryOf(id);
      const details = result.details as
        | {
            about?: string;
            brief?: string;
            timeout?: number;
            timedOut?: boolean;
            cancelled?: boolean;
            body?: Array<string>;
          }
        | undefined;
      if (details?.about) {
        entry.about = details.about;
      }
      if (typeof details?.brief === "string") {
        entry.brief = details.brief;
      }
      const lines = textOf(result).split("\n");
      const bodyLines = (details?.body ?? lines).flatMap((line) =>
        line.split(/\r?\n/),
      );
      entry.body = trimEmpty(bodyLines);
      entry.expanded = options.expanded;
      entry.hint = context.keyHint("app.tools.expand", "to expand");
      entry.isPartial = options.isPartial;
      entry.isError = context.isError;
      entry.cancelled = Boolean(details?.cancelled);
      entry.timedOut = Boolean(details?.timedOut);
      entry.durationMs = context.durationMs;
      if (!options.isPartial) {
        entry.endedAt ??= Date.now();
      }
      entry.touch = () => context.invalidate();

      return new EntryView(entry, "result", theme as unknown as CardTheme);
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const stateDir = getStateDir(ctx);
      const journal = new Journal(stateDir);
      const cwdStatePath = cwdStatePathOf(ctx);
      const cwd = readSavedCwd(cwdStatePath, ctx.cwd);
      const config = configFor(stateDir);
      const mode = (params.mode ?? "run") as ToolMode;
      const command = (params.command ?? "").trim();
      const target = (params.target ?? "").trim();
      const timeout = params.timeout;
      const id = journal.nextId();

      if (mode === "describe") {
        return describeCall(journal, { id, text: target, cwd, config });
      }

      const labelText = mode === "outline" ? target : command;
      const label = mode === "run" ? undefined : { mode, text: labelText };
      const line =
        mode === "check"
          ? `check ${JSON.stringify(command)}`
          : mode === "keep"
            ? `keep ${JSON.stringify(params.keepName ?? "")} ${JSON.stringify(command)}`
            : mode === "outline"
              ? target === ""
                ? "outline"
                : `outline ${JSON.stringify(target)}`
              : command;

      const runId = _toolCallId;
      const entry = entryOf(runId);
      entry.label = mode === "run" ? commandNameOf(command) || "nu" : mode;
      entry.command = line.replace(/\s*\n\s*/g, " ; ");

      // The same parsed summary a finished card shows, early enough to read
      // while the call is still in motion.
      if (mode === "run") {
        void aboutOf(line, cwd, config)
          .then((info) => {
            if (
              info &&
              (entry.about !== info.about || entry.brief !== info.brief)
            ) {
              entry.about = info.about;
              entry.brief = info.brief;
              entry.touch?.();
            }
          })
          .catch(() => null);
      }

      const update = (part: ToolUpdate) => {
        onUpdate?.(part);
      };

      const result = await runCall({
        journal,
        id,
        config,
        text: line,
        cwd,
        cwdStatePath,
        dir: stateDir,
        session: sessionId(ctx),
        signal,
        onUpdate: update,
        ...(timeout === undefined ? {} : { timeout }),
        ...(label ? { label } : {}),
        ...(mode === "check" ? { repairText: command } : {}),
      });
      showSavedCwd(ctx);

      return result;
    },
  });

  pi.on("user_bash", async (_event, ctx) => {
    const dir = getStateDir(ctx);
    const config = configFor(dir);
    const cwdStatePath = cwdStatePathOf(ctx);
    const session = sessionId(ctx);
    const run = new NuProcess({
      config,
      cwdStatePath,
      cards: join(dir, CARD_FOLDER),
      jets: new Journal(dir).jetsPath,
    }).operations({ onCwd: () => showSavedCwd(ctx) });

    return {
      operations: {
        exec: async (
          command: string,
          cwd: string,
          options: Parameters<typeof run.exec>[2],
        ) => {
          const journal = new Journal(dir);
          const id = journal.nextId();
          const workCwd = readSavedCwd(cwdStatePath, cwd);
          let exit = 1;
          let waits: string | undefined;
          let digest: string | undefined;
          let out: { session: string; row: number } | null = null;
          let recorded = false;

          const remember = () => {
            if (recorded) {
              return;
            }

            recorded = true;

            try {
              const shared = {
                id,
                at: Date.now(),
                by: "person" as const,
                mode: "run" as const,
                chat: journal.chat,
                cwd,
                text: command,
                out,
              };

              journal.append(
                waits === undefined
                  ? {
                      ...shared,
                      state: "ran" as const,
                      exit,
                      ...(digest === undefined ? {} : { digest }),
                    }
                  : { ...shared, state: "waits" as const, waits },
              );
            } catch {
              // The journal must never stop a person's command.
            }
          };

          try {
            const repair = await repairFor(command, workCwd, config);

            if (repair) {
              const text = formatProblem({
                kind: repair.kind,
                hint: repair.hints.join(" "),
                line: repair.line,
              });
              options.onData(Buffer.from(`${text}\n`));
              waits = repair.kind;
              return { exitCode: 1 };
            }

            let raw = "";
            const result = await run.exec(command, cwd, {
              ...options,
              onData: (data: Buffer) => {
                raw += data.toString("utf-8");
              },
            });
            const code = result.exitCode ?? 1;
            const shaped = await shapeRun({
              command,
              cwd: workCwd,
              config,
              cards: new Cards(dir),
              id,
              output: raw,
              exitCode: code,
            });
            const text = shaped.display.join("\n");

            if (text !== "") {
              options.onData(Buffer.from(`${text}\n`));
            }

            exit = shaped.noMatch ? 0 : code;
            digest = digestOf(raw);
            out = shaped.kept.path ? { session, row: id } : null;

            return { exitCode: exit };
          } catch (error) {
            digest = digestOf(
              error instanceof Error ? error.message : String(error),
            );
            throw error;
          } finally {
            remember();
          }
        },
      },
    };
  });
}
