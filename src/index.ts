import { join } from "node:path";
import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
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

/**
 * A line that outlives this answers `(problem timeout …)` instead of holding
 * the turn. A search over the whole disk is the common case, and a person can
 * still ask for longer on the call.
 */
export const DEFAULT_TIMEOUT_SECONDS = 120;

const NU_TOOL = "nu";

/** The collapsed row shows this many lines of an answer. */
const PREVIEW_LINES = 12;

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
            "Seconds until the call stops. Defaults to 120. Raise it for a longer run.",
        }),
      ),
    }),
    renderCall(args, theme, context) {
      const text =
        context.lastComponent instanceof Text
          ? context.lastComponent
          : new Text("", 0, 0);

      text.setText(theme.fg("toolTitle", theme.bold(callLine(args))));

      return text;
    },
    renderResult(result, options, theme, context) {
      const box =
        context.lastComponent instanceof Container
          ? context.lastComponent
          : new Container();
      const [head = "", ...body] = textOf(result).split("\n");
      const shown = options.expanded ? body : body.slice(0, PREVIEW_LINES);

      box.clear();
      box.addChild(new Text(theme.fg("muted", tagOf(head)), 0, 0));

      if (shown.length > 0) {
        box.addChild(
          new Text(
            shown.map((line) => theme.fg("toolOutput", line)).join("\n"),
            0,
            0,
          ),
        );
      }

      if (shown.length < body.length) {
        const hint = context.keyHint("app.tools.expand", "to expand");
        const rest = body.length - shown.length;

        box.addChild(
          new Text(theme.fg("muted", `… ${rest} more lines, ${hint}`), 0, 0),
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
        timeout: params.timeout ?? DEFAULT_TIMEOUT_SECONDS,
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
