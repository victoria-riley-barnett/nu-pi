import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  BashOperations,
} from "@earendil-works/pi-coding-agent";

import { stripMarks } from "./answer";
import { wrapStatements } from "./line";

const NUSHELL_COMMAND = "nu";

export type ToolUpdate = AgentToolResult<undefined>;

const SAVE_CWD =
  "try { $env.PWD | save --force ($env.NU_PI_CWD_STATE? | default $env.PI_NU_CWD_STATE?) } catch { null }";

function isDir(path: string | undefined): path is string {
  if (!path) {
    return false;
  }

  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The nearest existing directory at or above a path. */
function ancestorDir(path: string | undefined) {
  if (!path) {
    return undefined;
  }

  let dir = path;

  for (;;) {
    if (isDir(dir)) {
      return dir;
    }

    const parent = dirname(dir);

    if (parent === dir) {
      return undefined;
    }

    dir = parent;
  }
}

/** A live directory nu can start in: the path, its nearest ancestor, or home. */
function liveDir(cwd: string) {
  return ancestorDir(cwd) ?? homedir();
}

/** Rewrite a leading `cd` whose target exists when read from the missing cwd. */
function rebaseCd(command: string, from: string) {
  const match = command.match(
    /^(\s*cd\s+)(?:"([^"]+)"|'([^']+)'|([^\s;|&\n]+))/,
  );

  if (!match) {
    return command;
  }

  const raw = match[2] ?? match[3] ?? match[4] ?? "";
  const target = raw.startsWith("~")
    ? join(homedir(), raw.slice(1))
    : resolve(from, raw);

  if (!isDir(target)) {
    return command;
  }

  return `${match[1]}${JSON.stringify(target)}${command.slice(match[0].length)}`;
}

/** The directory and command for a call, or a clear refusal when the cwd is gone. */
function startPlan(intended: string, command: string) {
  if (isDir(intended)) {
    return { cwd: intended, command };
  }

  const rebased = rebaseCd(command, intended);

  if (rebased !== command) {
    return { cwd: liveDir(intended), command: rebased };
  }

  throw new Error(
    `working directory no longer exists: ${intended}. Run \`cd <absolute path>\` to move to an existing folder.`,
  );
}

/** A spawn error a person can read: a missing nu is not a missing cwd. */
function launchError(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT") {
    return new Error(
      "nu 0.117+ was not found on PATH. Install Nushell from https://www.nushell.sh/book/installation.html.",
    );
  }

  return error;
}

/** The canonical path nu reports as PWD. */
function pwdOf(dir: string) {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The directory the last `cd` left, when the path still exists. */
function savedCwd(statePath: string | undefined, fallback: string) {
  if (!statePath) {
    return fallback;
  }

  try {
    const saved = readFileSync(statePath, "utf-8").trim();

    if (isDir(saved)) {
      return saved;
    }
  } catch {
    // No saved directory yet.
  }

  return fallback;
}

/** What one call needs to start a nu: its config, its state, and its cards. */
export interface NuProcessOptions {
  config: string;
  cwdStatePath: string;
  cards: string;
  jets?: string;
}

/**
 * One nu, started for one call: the line written in, its output streamed out,
 * and its process tree ended when the call ends.
 */
export class NuProcess {
  constructor(private readonly options: NuProcessOptions) {}

  /**
   * End a nu's process tree. A nu that ignores SIGTERM must not hold the call,
   * so SIGKILL follows.
   */
  private kill(pid?: number) {
    if (!pid) {
      return;
    }

    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    }

    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // process tree already exited
        return;
      }
    }

    const kill = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // process tree already exited
        }
      }
    }, 2000);

    kill.unref();
  }

  /**
   * The arguments for one nu. A call and a person's `!` line both keep where
   * `cd` left them.
   */
  private async args(command: string, saveCwd = false) {
    // Only a line that can change directory needs the save statement; other
    // single statements run as written, so values print and output streams.
    const save =
      saveCwd && /(^|[^\w-])cd([^\w-]|$)/.test(command) ? SAVE_CWD : "";
    // A loop body's last value needs the wrapper too, so its values print.
    const force = /^\s*(for|while|loop)\b/.test(command);
    // A wrapped statement carries its own save, so a `cd` survives a later
    // failure. A single statement stays unwrapped and the save ends the script.
    const wrapped = await wrapStatements(command, "__show", force, save);
    const script = wrapped ?? (save === "" ? command : `${command}\n${save}`);

    return ["--config", this.options.config, "-c", script];
  }

  /** One call's line: a nu of its own, its output streamed, its exit read. */
  async run(
    command: string,
    options: {
      cwd: string;
      signal?: AbortSignal;
      onUpdate?: (update: ToolUpdate) => void;
    },
  ) {
    const { cwd, signal, onUpdate } = options;
    const cwdStatePath = this.options.cwdStatePath;
    const plan = startPlan(cwd, command);
    const workDir = plan.cwd;
    const args = await this.args(plan.command, true);

    return new Promise<{
      output: string;
      exitCode: number;
      cancelled: boolean;
    }>((resolve, reject) => {
      // nu reads PWD from the environment, not from its process cwd. An
      // inherited PWD from another folder would point at a missing directory.
      const env: NodeJS.ProcessEnv = { ...process.env, PWD: pwdOf(workDir) };

      if (cwdStatePath) {
        env.NU_PI_CWD_STATE = cwdStatePath;
        // One release reads both names: a vendored `agent.nu` still asks the old one.
        env.PI_NU_CWD_STATE = cwdStatePath;
      }

      if (this.options.cards) {
        env.NU_PI_CARDS = this.options.cards;
        env.PI_NU_CARDS = this.options.cards;
      }

      if (this.options.jets) {
        env.NU_PI_JETS = this.options.jets;
        env.PI_NU_JETS = this.options.jets;
      }

      const child = spawn(NUSHELL_COMMAND, args, {
        cwd: workDir,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const emitOutputUpdate = () => {
        if (!onUpdate) {
          return;
        }

        const output = stripMarks(
          [stdoutChunks, stderrChunks]
            .map((chunks) => Buffer.concat(chunks).toString("utf-8"))
            .filter(Boolean)
            .join("\n"),
        ).trim();

        onUpdate({
          content: output ? [{ type: "text", text: output }] : [],
          details: undefined,
        });
      };

      const abortHandler = () => {
        this.kill(child.pid);
      };

      signal?.addEventListener("abort", abortHandler, { once: true });

      child.stdout?.on("data", (data) => {
        stdoutChunks.push(Buffer.from(data));
        emitOutputUpdate();
      });

      child.stderr?.on("data", (data) => {
        stderrChunks.push(Buffer.from(data));
        emitOutputUpdate();
      });

      child.on("error", (error: NodeJS.ErrnoException) => {
        signal?.removeEventListener("abort", abortHandler);
        reject(launchError(error));
      });

      child.on("close", (code) => {
        signal?.removeEventListener("abort", abortHandler);

        const exitCode = code ?? 1;
        const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderr = Buffer.concat(stderrChunks).toString("utf-8");
        const output = [stdout, stderr].filter(Boolean).join("\n").trim();
        emitOutputUpdate();

        resolve({
          output,
          exitCode,
          cancelled: Boolean(signal?.aborted),
        });
      });
    });
  }

  /** The operations a person's `!` line runs: the same nu, the same cards. */
  operations(hooks: { onCwd?: (cwd: string) => void } = {}): BashOperations {
    const cards = this.options.cards;
    const cwdState = this.options.cwdStatePath;
    const jets = this.options.jets;
    const state = {
      NU_PI_CARDS: cards,
      NU_PI_CWD_STATE: cwdState,
      // One release reads both names: a vendored `agent.nu` still asks the old one.
      PI_NU_CARDS: cards,
      PI_NU_CWD_STATE: cwdState,
      ...(jets ? { NU_PI_JETS: jets, PI_NU_JETS: jets } : {}),
    };

    return {
      exec: async (command, cwd, options) => {
        const plan = startPlan(savedCwd(cwdState, cwd), command);
        const args = await this.args(plan.command, true);
        const start = plan.cwd;

        return new Promise((settle, reject) => {
          const child = spawn(NUSHELL_COMMAND, args, {
            cwd: start,
            detached: process.platform !== "win32",
            env: {
              ...process.env,
              ...options.env,
              ...state,
              PWD: pwdOf(start),
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });

          let timedOut = false;
          const timeoutHandle = options.timeout
            ? setTimeout(() => {
                timedOut = true;
                this.kill(child.pid);
              }, options.timeout * 1000)
            : undefined;

          const abortHandler = () => {
            this.kill(child.pid);
          };

          options.signal?.addEventListener("abort", abortHandler, {
            once: true,
          });

          child.stdout?.on("data", options.onData);
          child.stderr?.on("data", options.onData);

          child.on("error", (error: NodeJS.ErrnoException) => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }

            options.signal?.removeEventListener("abort", abortHandler);
            reject(launchError(error));
          });

          child.on("close", (code) => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }

            options.signal?.removeEventListener("abort", abortHandler);

            if (options.signal?.aborted) {
              reject(new Error("command cancelled"));
              return;
            }

            if (timedOut) {
              reject(new Error(`timed out after ${options.timeout}s`));
              return;
            }

            hooks.onCwd?.(savedCwd(cwdState, start));
            settle({ exitCode: code ?? 1 });
          });
        });
      },
    };
  }
}

/** nu-pi's own rules, in the order a call reads them. */
export const AGENT_CONFIG = fileURLToPath(
  new URL("../nu/agent.nu", import.meta.url),
);

/** A path as a string literal a nu config can `source`. */
function literal(path: string) {
  return JSON.stringify(path);
}

let asked: { path: string | null } | undefined;

/**
 * The config a person edits, asked of nu itself. `--config` replaces the file
 * nu would read, so this path has to be named for their aliases to survive.
 * `NU_PI_USER_CONFIG` overrides it, and an empty value turns it off. One
 * release still reads the older `PI_NU_USER_CONFIG`.
 */
export function userConfig() {
  const chosen = process.env.NU_PI_USER_CONFIG ?? process.env.PI_NU_USER_CONFIG;

  if (chosen !== undefined) {
    return chosen && existsSync(chosen) ? chosen : null;
  }

  if (asked) {
    return asked.path;
  }

  let path: string | null = null;

  try {
    const found = execFileSync(
      NUSHELL_COMMAND,
      [
        "--no-config-file",
        "-c",
        "$nu.default-config-dir | path join config.nu",
      ],
      { encoding: "utf-8" },
    ).trim();

    path = found && existsSync(found) ? found : null;
  } catch {
    // No nu to ask: a call still runs, without the person's aliases.
    path = null;
  }

  asked = { path };

  return path;
}

/// A short name for a path, so two folders never share a temporary state dir.
export function digest(text: string) {
  let hash = 5381;

  for (const code of text) {
    hash = (hash * 33) ^ code.charCodeAt(0);
  }

  return (hash >>> 0).toString(36);
}

const built = new Map<string, string>();

/**
 * A config that loads the person's aliases, commands and env first, then
 * nu-pi's display rules, because the last word wins. `--config` replaces the
 * file nu would read, so an alias reaches a call only through this one.
 *
 * Written on first use and kept: the read stays sync, so a timeout is armed
 * before the call's first await.
 */
export function configFor(dir: string) {
  const user = userConfig();
  const path = join(dir, "configs", `agent-${digest(user ?? "none")}.nu`);
  const known = built.get(path);

  if (known && existsSync(known)) {
    return known;
  }

  built.delete(path);

  const text = [
    ...(user
      ? [
          "# The person's own config first, so their aliases, commands and",
          "# environment reach this call.",
          `source ${literal(user)}`,
          "",
        ]
      : []),
    "# nu-pi's rules last, so they have the last word.",
    `source ${literal(AGENT_CONFIG)}`,
    "",
  ].join("\n");

  mkdirSync(join(dir, "configs"), { recursive: true });
  writeFileSync(path, text);
  built.set(path, path);

  return path;
}
