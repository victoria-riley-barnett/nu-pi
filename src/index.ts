import { join } from "node:path";
import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import {
  CWD_STATE_FILE,
  checkCall,
  cleanupTemporaryDirs,
  describeCall,
  getStateDir,
  keepCall,
  outlineCall,
  readSavedCwd,
  runCall,
  sessionId,
} from "./calls";
import { scopeOf } from "./nu";
import { configFor, NuProcess } from "./process";
import {
  CARD_FOLDER,
  Cards,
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

/** The collapsed row shows this many lines of an answer. */
const PREVIEW_LINES = 24;

interface TimerState {
  startedAt?: number;
  endedAt?: number;
  interval?: ReturnType<typeof setInterval>;
}

/** Duration as `4.2s` below a minute, then `1m 30s`. */
function formatDuration(ms: number) {
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }

  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** Elapsed and timeout, while running and once done. */
function timingText(input: {
  state: unknown;
  durationMs?: number;
  timeout?: number;
  isPartial: boolean;
  cancelled?: boolean;
  timedOut?: boolean;
  invalidate: () => void;
}) {
  const state = input.state as TimerState;

  if (state.startedAt !== undefined && input.isPartial && !state.interval) {
    state.interval = setInterval(input.invalidate, 1000);
  }

  if (!input.isPartial) {
    state.endedAt ??= Date.now();
    if (state.interval !== undefined) {
      clearInterval(state.interval);
      state.interval = undefined;
    }
  }

  const elapsed =
    !input.isPartial && input.durationMs !== undefined
      ? input.durationMs
      : state.startedAt !== undefined
        ? (state.endedAt ?? Date.now()) - state.startedAt
        : undefined;
  const elapsedText = elapsed === undefined ? "" : formatDuration(elapsed);
  const time =
    elapsedText === ""
      ? ""
      : input.cancelled
        ? `Cancelled after ${elapsedText}`
        : input.timedOut
          ? `Timed out after ${elapsedText}`
          : `${input.isPartial ? "Elapsed" : "Took"} ${elapsedText}`;
  const limit = input.timeout === undefined ? "" : `timeout ${input.timeout}s`;

  return [time, limit].filter(Boolean).join(" · ");
}

/** The call as one line: the mode when it is not `run`, then the command. */
export function callLine(args: { command?: string; mode?: string }) {
  const command = String(args.command ?? "").replace(/\s*\n\s*/g, " ; ");
  const mode = args.mode && args.mode !== "run" ? `${args.mode}  ` : "";

  return `nu  ${mode}${command}`;
}

/** The id the answer is named by, out of its first line. */
export function tagOf(head: string) {
  return head.match(/^nu:\d+/)?.[0] ?? head;
}

/** The answer's text, out of the tool result. */
function textOf(result: AgentToolResult<unknown>) {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

/** Lines without the terminal width's trailing padding, so HTML stays tight. */
class NuText implements Component {
  private text: string;
  private readonly indent: string;
  private cachedWidth = -1;
  private cachedLines: readonly string[] = [];

  constructor(text = "", indent = "") {
    this.text = text;
    this.indent = indent;
  }

  setText(text: string) {
    if (text === this.text) {
      return;
    }

    this.text = text;
    this.cachedWidth = -1;
  }

  invalidate() {
    this.cachedWidth = -1;
  }

  render(width: number) {
    if (this.cachedWidth === width) {
      return this.cachedLines;
    }

    this.cachedWidth = width;
    this.cachedLines = wrapTextWithAnsi(
      this.text.replace(/\t/g, "   "),
      Math.max(1, width - this.indent.length),
    ).map((line) => `${this.indent}${line}`);

    return this.cachedLines;
  }
}

interface Painter {
  fg(
    color:
      | "accent"
      | "toolTitle"
      | "toolOutput"
      | "text"
      | "muted"
      | "dim"
      | "error"
      | "warning"
      | "success",
    text: string,
  ): string;
  bold(text: string): string;
  italic(text: string): string;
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

/** One body line: problems stand out, hints and the line to copy read apart. */
function paintLine(theme: Painter, line: string) {
  const trimmed = line.trimStart();

  if (trimmed.startsWith("(problem")) {
    return theme.bold(theme.fg("error", line));
  }

  if (trimmed.startsWith("(hint")) {
    return theme.fg("warning", line);
  }

  if (trimmed.startsWith("(line")) {
    return theme.fg("success", line);
  }

  if (trimmed.startsWith("(thing") || trimmed.startsWith("(wanted")) {
    return theme.fg("error", line);
  }

  if (trimmed.startsWith("(at")) {
    return theme.fg("muted", line);
  }

  return theme.fg("text", line);
}

export { exitProblem, getStateDir, headOf, outlineTarget } from "./calls";
export { type Repair, repairFor, repairOf } from "./habits";

export default function nuBashExtension(pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    const dir = getStateDir(ctx);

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
  });

  pi.registerTool({
    name: NU_TOOL,
    label: "nu",
    description:
      "Run one Nushell line. The answer names the line first, then its value. A line that cannot run answers `(problem kind …)`.",
    promptSnippet: "Run Nushell in the current working directory",
    promptGuidelines: [],
    parameters: Type.Object({
      command: Type.String({
        description:
          "The Nushell line. For `outline`, a path. For `describe`, a name, or empty for the whole scope.",
      }),
      mode: Type.Optional(
        Type.Union(
          [
            Type.Literal("run"),
            Type.Literal("check"),
            Type.Literal("outline"),
            Type.Literal("describe"),
          ],
          {
            description:
              "`run` executes (the default). `check` parses and reports. `outline` reads a path as rows. `describe` asks the scope about one name.",
          },
        ),
      ),
      keep: Type.Optional(
        Type.String({
          description:
            "Store this line as a jet under this name instead of running it.",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description:
            "Seconds until the call stops. Optional; no default. Must be positive.",
        }),
      ),
    }),
    renderCall(args, theme, context) {
      const state = context.state as TimerState;
      if (context.executionStarted && state.startedAt === undefined) {
        state.startedAt = Date.now();
        state.endedAt = undefined;
      }

      const text =
        context.lastComponent instanceof NuText
          ? context.lastComponent
          : new NuText();
      const command = String(args.command ?? "").replace(/\s*\n\s*/g, " ; ");
      const shown =
        context.expanded || command.length <= 80
          ? command
          : `${command.slice(0, 52)} … ${command.slice(-24)}`;
      const tags: Array<string> = [];
      if (args.mode && args.mode !== "run") {
        tags.push(theme.fg("warning", args.mode));
      }
      if (args.keep) {
        tags.push(theme.fg("accent", `keep ${args.keep}`));
      }
      if (args.timeout !== undefined) {
        tags.push(theme.fg("muted", `timeout ${args.timeout}s`));
      }
      const label = theme.bold(theme.fg("accent", "nu"));
      const meta = tags.length > 0 ? `  ${tags.join("  ")}` : "";
      const title = theme.bold(theme.fg("toolTitle", shown));

      text.setText(`${label}${meta}  ${title}`);

      return text;
    },
    renderResult(result, options, theme, context) {
      const box =
        context.lastComponent instanceof Container
          ? context.lastComponent
          : new Container();
      const details = result.details as
        | {
            about?: string;
            timeout?: number;
            timedOut?: boolean;
            cancelled?: boolean;
          }
        | undefined;
      const about = details?.about;
      const [, ...rawBody] = textOf(result).split("\n");
      const body = trimEmpty(rawBody);
      const shown = options.expanded ? body : body.slice(0, PREVIEW_LINES);

      box.clear();

      if (about) {
        box.addChild(new NuText(theme.italic(theme.fg("muted", about)), "  "));
      }

      if (shown.length > 0) {
        const lines = shown.map((line, index) => {
          const clean = line.replace(/\s+$/, "");
          const painted = paintLine(theme, clean);

          // A table header row reads better dim, above the rows it names.
          return index === 0 && /^#\s/.test(clean.trimStart())
            ? theme.fg("muted", clean)
            : painted;
        });

        // A blank line keeps the body apart from the summary above it.
        const text = about ? `\n${lines.join("\n")}` : lines.join("\n");

        box.addChild(new NuText(text, "  "));
      }

      if (shown.length < body.length) {
        const hint = context.keyHint("app.tools.expand", "to expand");
        const rest = body.length - shown.length;

        box.addChild(
          new NuText(theme.fg("muted", `… ${rest} more lines, ${hint}`), "  "),
        );
      }

      const timing = timingText({
        state: context.state,
        durationMs: context.durationMs,
        timeout: details?.timeout ?? context.args?.timeout,
        isPartial: options.isPartial,
        cancelled: details?.cancelled,
        timedOut: details?.timedOut,
        invalidate: () => context.invalidate(),
      });

      if (timing) {
        const warning = details?.timedOut || details?.cancelled;
        box.addChild(
          new NuText(theme.fg(warning ? "warning" : "muted", timing), "  "),
        );
      }

      box.invalidate();

      return box;
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const stateDir = getStateDir(ctx);
      const journal = new Journal(stateDir);
      const cwdStatePath = join(stateDir, CWD_STATE_FILE);
      const cwd = readSavedCwd(cwdStatePath, ctx.cwd);
      const config = configFor(stateDir);
      const mode: ToolMode = params.mode ?? "run";
      const text = (params.command ?? "").trim();
      const id = journal.nextId();

      if (params.keep) {
        return keepCall(journal, { id, name: params.keep, text, cwd });
      }

      if (mode === "outline") {
        return outlineCall(journal, { id, text, cwd });
      }

      if (mode === "describe") {
        return describeCall(journal, { id, text, cwd, config });
      }

      if (mode === "check") {
        return checkCall(journal, { id, text, cwd, dir: stateDir, config });
      }

      return runCall({
        journal,
        id,
        config,
        text,
        cwd,
        cwdStatePath,
        dir: stateDir,
        session: sessionId(ctx),
        signal,
        onUpdate,
        timeout: params.timeout,
      });
    },
  });

  pi.on("user_bash", async (event, ctx) => {
    const dir = getStateDir(ctx);

    try {
      const journal = new Journal(dir);

      journal.append({
        id: journal.nextId(),
        at: Date.now(),
        by: "person",
        mode: "run",
        chat: journal.chat,
        cwd: event.cwd,
        text: event.command,
        state: "ran",
        // A person's own command is theirs to run; this side never sees its exit.
        exit: -1,
        // No card file backs this row, so there is nothing to link.
        out: null,
      });
    } catch {
      // The journal must never stop a person's command.
    }

    return {
      operations: new NuProcess({
        config: configFor(dir),
        cwdStatePath: join(dir, CWD_STATE_FILE),
        cards: join(dir, CARD_FOLDER),
      }).operations(),
    };
  });
}
