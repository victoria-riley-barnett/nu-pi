import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const NUSHELL = "nu";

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
      NUSHELL,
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

  if (known) {
    return known;
  }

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
