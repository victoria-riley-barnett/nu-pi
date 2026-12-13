import { spawn } from "node:child_process";
import type {
  AgentToolResult,
  BashOperations,
} from "@earendil-works/pi-coding-agent";

import { wrapStatements } from "./statements";

const NUSHELL_COMMAND = "nu";
const CANCEL_HINT = "Press Escape to cancel.";

export type BashToolUpdate = AgentToolResult<undefined>;

const SAVE_CWD =
  "try { $env.PWD | save --force ($env.NU_PI_CWD_STATE? | default $env.PI_NU_CWD_STATE?) } catch { null }";

/** What one call needs to start a nu: its config, its state, and its cards. */
export interface NuProcessOptions {
  config: string;
  cwdStatePath: string;
  cards: string;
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
   * The arguments for one nu. A call keeps where `cd` left it; a person's `!`
   * line runs as their own shell would, and keeps nothing.
   */
  private args(command: string, saveCwd = false) {
    const script = wrapStatements(command, "__show", saveCwd) ?? command;

    return [
      "--config",
      this.options.config,
      "-c",
      saveCwd ? `${script}\n${SAVE_CWD}` : script,
    ];
  }

  /** One call's line: a nu of its own, its output streamed, its exit read. */
  async run(
    command: string,
    options: {
      cwd: string;
      signal?: AbortSignal;
      onUpdate?: (update: BashToolUpdate) => void;
    },
  ) {
    const { cwd, signal, onUpdate } = options;
    const cwdStatePath = this.options.cwdStatePath;

    return new Promise<{
      output: string;
      exitCode: number;
      cancelled: boolean;
    }>((resolve, reject) => {
      const env = { ...process.env };

      if (cwdStatePath) {
        env.NU_PI_CWD_STATE = cwdStatePath;
        // One release reads both names: a vendored `agent.nu` still asks the old one.
        env.PI_NU_CWD_STATE = cwdStatePath;
      }

      if (this.options.cards) {
        env.NU_PI_CARDS = this.options.cards;
        env.PI_NU_CARDS = this.options.cards;
      }

      const child = spawn(NUSHELL_COMMAND, this.args(command, true), {
        cwd,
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

        const output = [stdoutChunks, stderrChunks]
          .map((chunks) => Buffer.concat(chunks).toString("utf-8"))
          .filter(Boolean)
          .join("\n")
          .trim();

        onUpdate({
          content: output ? [{ type: "text", text: output }] : [],
          details: undefined,
        });
      };

      const abortHandler = () => {
        this.kill(child.pid);
      };

      signal?.addEventListener("abort", abortHandler, { once: true });

      if (onUpdate) {
        onUpdate({
          content: [{ type: "text", text: CANCEL_HINT }],
          details: undefined,
        });
      }

      child.stdout?.on("data", (data) => {
        stdoutChunks.push(Buffer.from(data));
        emitOutputUpdate();
      });

      child.stderr?.on("data", (data) => {
        stderrChunks.push(Buffer.from(data));
        emitOutputUpdate();
      });

      child.on("error", (error) => {
        signal?.removeEventListener("abort", abortHandler);
        reject(error);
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
  operations(): BashOperations {
    const cards = this.options.cards;
    const cwdState = this.options.cwdStatePath;
    const state = {
      NU_PI_CARDS: cards,
      NU_PI_CWD_STATE: cwdState,
      // One release reads both names: a vendored `agent.nu` still asks the old one.
      PI_NU_CARDS: cards,
      PI_NU_CWD_STATE: cwdState,
    };

    return {
      exec: (command, cwd, options) =>
        new Promise((settle, reject) => {
          const child = spawn(NUSHELL_COMMAND, this.args(command), {
            cwd,
            detached: process.platform !== "win32",
            env: { ...process.env, ...options.env, ...state },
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

          child.on("error", (error) => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }

            options.signal?.removeEventListener("abort", abortHandler);
            reject(error);
          });

          child.on("close", (code) => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }

            options.signal?.removeEventListener("abort", abortHandler);

            if (options.signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }

            if (timedOut) {
              reject(new Error(`timeout:${options.timeout}`));
              return;
            }

            settle({ exitCode: code ?? 1 });
          });
        }),
    };
  }
}
