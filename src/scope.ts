import { spawn } from "node:child_process";

export type ScopeKind = "command" | "alias" | "variable" | "external";

export interface ScopeEntry {
  name: string;
  kind: ScopeKind;
}

const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; entries: Array<ScopeEntry> }>();
const externalCache = new Map<
  string,
  { at: number; entries: Array<ScopeEntry> }
>();

/**
 * One key, built from every value the answer depends on. A JSON array keeps
 * two paths from running together into one key.
 */
function cacheKey(...parts: readonly string[]) {
  return JSON.stringify(parts);
}

/** The names in scope where a call runs: commands, aliases, variables. */
export const SCOPE_SCRIPT = `[(scope commands | each {|c| {name: $c.name, kind: "command"}})
 (scope aliases | each {|a| {name: $a.name, kind: "alias"}})
 (scope variables | each {|v| {name: $v.name, kind: "variable"}})]
| flatten
| sort-by name
| to json --raw`;

/**
 * The asked-for names that `PATH` holds a program for. `scope commands` lists
 * nu's own names only, so a bare program is not in it, and `which` is the one
 * word that answers. One spawn answers every name, because the scan of `PATH`
 * is the work and not the name.
 */
export const EXTERNALS_SCRIPT = `$env.PI_NU_HEADS
| split row "\\n"
| uniq
| where {|name| $name != "" }
| each {|name|
    let kinds = (which $name | get type)
    {name: $name, kind: (if ($kinds | any {|kind| $kind == "external" }) { "external" } else { "none" })}
  }
| where {|entry| $entry.kind == "external"}
| to json --raw`;

/**
 * One name, asked of every shape that can hold it: a command with its
 * signatures and examples, an alias, a variable, or a program on `PATH`. The
 * answer is the scope's own words, so a describe call never runs the program it
 * names.
 */
export const DESCRIBE_SCRIPT = `let n = $env.PI_NU_NAME
let command = (scope commands | where name == $n | first 1 | each {|c|
  {name: $c.name category: $c.category description: $c.description
   signatures: ($c.signatures | transpose shape table | first 2 | each {|s|
     {shape: $s.shape
      params: ($s.table | where {|row| ($row.parameter_name != null) or ($row.parameter_type == "output") }
        | select parameter_name parameter_type syntax_shape short_flag is_optional)}})
   examples: ($c.examples | first 1 | select example)}
})
let alias = (scope aliases | where name == $n | first 3 | select name usage)
let variable = (scope variables | where name == $n | first 3 | select name type)
{command: $command alias: $alias variable: $variable external: (which $n | first 1)} | to json --raw`;

/**
 * A word, asked of the same scope: the names whose own description mentions it.
 * A reader who does not know the name of a thing can still find it.
 */
export const SEARCH_SCRIPT = `let w = $env.PI_NU_WORD
{command: (scope commands
   | where {|c| ($c.name | str contains --ignore-case $w) or (($c.description | default "") | str contains --ignore-case $w) }
   | select name category description
   | first 8)
 external: (which $w | first 1)} | to json --raw`;

function runNu(script: string, config: string, cwd: string, env = {}) {
  return new Promise<{ output: string; exitCode: number }>((resolve) => {
    const child = spawn("nu", ["--config", config, "-c", script], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];

    child.stdout?.on("data", (data) => stdout.push(Buffer.from(data)));
    child.stderr?.on("data", (data) => stderr.push(Buffer.from(data)));
    child.on("error", () => resolve({ output: "", exitCode: 1 }));
    child.on("close", (code) => {
      resolve({
        output: [...stdout, ...stderr]
          .map((chunk) => chunk.toString("utf-8"))
          .join("")
          .trim(),
        exitCode: code ?? 1,
      });
    });
  });
}

function distance(left: string, right: string) {
  const rows = left.length + 1;
  const cols = right.length + 1;
  let previous = Array.from({ length: cols }, (_, col) => col);

  for (let row = 1; row < rows; row += 1) {
    const current = [row];

    for (let col = 1; col < cols; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1;
      current[col] = Math.min(
        (previous[col] ?? 0) + 1,
        (current[col - 1] ?? 0) + 1,
        (previous[col - 1] ?? 0) + cost,
      );
    }

    previous = current;
  }

  return previous[cols - 1] ?? 0;
}

/**
 * pi's line words and the nu command each one does the work of. The line and
 * the shell are two languages: a person who writes `ls | markdown` means
 * `to md`, and a `near` list of unrelated names says nothing to them.
 */
export const LINE_WORDS: Record<string, string> = {
  count: "length",
  group: "group-by",
  markdown: "to md",
  show: "to nuon",
  text: "to text",
};

/**
 * The nu name for a pi line word, or null when the word is not the line's.
 * `outline` is pi's own mode rather than a command, so the mode is the answer.
 */
export function lineWordCommand(name: string): string | null {
  const word = name.toLowerCase();

  if (word === "outline") {
    return "outline";
  }

  return LINE_WORDS[word] ?? null;
}

/** The names a wrong name is probably reaching for: near enough to copy. */
export function nearestNames(
  name: string,
  names: readonly string[],
  limit = 3,
) {
  const lineWord = lineWordCommand(name);

  // A line word is not a misspelling, so the answer is the one command and
  // not a neighbour that shares two letters with it.
  if (lineWord !== null) {
    return [lineWord];
  }

  const wanted = name.toLowerCase();

  return names
    .filter((candidate): candidate is string => typeof candidate === "string")
    .map((candidate) => {
      const other = candidate.toLowerCase();
      const score = other.startsWith(wanted.slice(0, 2))
        ? 0
        : other.includes(wanted) || wanted.includes(other)
          ? 1
          : distance(wanted, other);
      return { candidate, score };
    })
    .filter((entry) => entry.score <= 2)
    .sort((left, right) => left.score - right.score)
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/**
 * The entries a warm cache already holds, or null. The cache is the API: a
 * caller that needs names reads this one, and never asks nu again. The key is
 * the config and the directory, since both decide which names are in scope.
 */
export function cachedScope(
  cwd: string,
  config = "",
): Array<ScopeEntry> | null {
  const hit = cache.get(cacheKey(config, cwd));

  if (!hit || Date.now() - hit.at >= CACHE_MS) {
    return null;
  }

  return hit.entries;
}

/**
 * The scope is state, not configuration: it changes with cwd, with a sourced
 * file, and with a `use`. A short cache keeps a burst of calls to one boot.
 */
export async function scopeOf(cwd: string, config: string) {
  const hit = cachedScope(cwd, config);
  if (hit) {
    return hit;
  }

  const result = await runNu(SCOPE_SCRIPT, config, cwd);

  if (result.exitCode !== 0) {
    return [];
  }

  try {
    const parsed = JSON.parse(result.output) as Array<ScopeEntry>;
    const entries = parsed.filter(
      (entry) => entry && typeof entry.name === "string",
    );
    cache.set(cacheKey(config, cwd), { at: Date.now(), entries });
    return entries;
  } catch {
    return [];
  }
}

/**
 * The names among `heads` that `PATH` holds a program for, as nu's own
 * `external` kind. A repair that asks about no head spawns nothing, and an
 * answer keeps for the same span the scope keeps.
 */
export async function externalsOf(
  heads: readonly string[],
  cwd: string,
  config: string,
): Promise<Array<ScopeEntry>> {
  if (heads.length === 0) {
    return [];
  }

  const key = cacheKey(config, cwd, [...heads].sort().join(" "));
  const hit = externalCache.get(key);

  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.entries;
  }

  const result = await runNu(EXTERNALS_SCRIPT, config, cwd, {
    PI_NU_HEADS: heads.join("\n"),
  });

  if (result.exitCode !== 0) {
    return [];
  }

  try {
    const parsed = JSON.parse(result.output) as Array<ScopeEntry>;
    const entries = parsed.filter(
      (entry) =>
        entry && typeof entry.name === "string" && entry.kind === "external",
    );
    externalCache.set(key, { at: Date.now(), entries });
    return entries;
  } catch {
    return [];
  }
}

/** One parameter as nu declares it: its name, shape, and how it is written. */
export interface SignatureParam {
  parameter_name?: string | null;
  parameter_type?: string | null;
  syntax_shape?: string | null;
  short_flag?: string | null;
  is_optional?: boolean | null;
}

/** One input shape a command takes, with the parameters that go with it. */
export interface Signature {
  shape?: string | null;
  params?: Array<SignatureParam> | null;
}

export interface CommandEntry {
  name?: string | null;
  category?: string | null;
  description?: string | null;
  signatures?: Array<Signature> | null;
  examples?: Array<{ example?: string | null }> | null;
}

export interface ExternalEntry {
  command?: string | null;
  path?: string | null;
  type?: string | null;
}

export interface Description {
  command: Array<CommandEntry>;
  alias: Array<Record<string, unknown>>;
  variable: Array<Record<string, unknown>>;
  external?: Array<ExternalEntry> | null;
}

/** One name as the scope answers it: what it is, where it sits, how to call it. */
export async function describeName(name: string, cwd: string, config: string) {
  const result = await runNu(DESCRIBE_SCRIPT, config, cwd, {
    PI_NU_NAME: name,
  });

  if (result.exitCode !== 0) {
    return null;
  }

  try {
    return JSON.parse(result.output) as Description;
  } catch {
    return null;
  }
}

/** Whether the scope answered anything at all for that name. */
export function describedAnything(described: Description | null) {
  return (
    described !== null &&
    (described.command.length > 0 ||
      described.alias.length > 0 ||
      described.variable.length > 0 ||
      // `which` answers a built-in with no path; only a program is a program.
      (described.external ?? []).some((entry) => pathOf(entry) !== ""))
  );
}

/**
 * The program's own path, or "" when `which` names no program. Nu answers a
 * custom command with the file that defines it, and that file is no program.
 */
function pathOf(external: ExternalEntry) {
  return external.type === "external" ? String(external.path ?? "") : "";
}

/** A switch, as it is written: `[-r|--reverse]`, `[--name]`, or `[-n]`. */
function flagOf(param: SignatureParam) {
  const name = param.parameter_name ?? "";
  const short = param.short_flag ?? "";
  const long = name === "" ? "" : `--${name}`;
  const words = [short === "" ? "" : `-${short}`, long]
    .filter((word) => word !== "")
    .join("|");

  return words === "" ? "" : `[${words}]`;
}

/** One parameter as the line writes it: `...comparator`, `[<file>]`, `[-r|--reverse]`. */
export function paramOf(param: SignatureParam) {
  const type = param.parameter_type ?? "";

  if (type === "switch") {
    return flagOf(param);
  }

  // The output row carries the command's result type, not an argument.
  if (type === "output") {
    return "";
  }

  const name = param.parameter_name ?? "";
  const rest = type === "rest" || type.startsWith("oneof<");
  const word = name === "" ? "rest" : name;

  // A rest parameter already stands for "any number", so it takes no brackets.
  if (rest) {
    return `...${word}`;
  }

  return param.is_optional === false ? `<${word}>` : `[<${word}>]`;
}

/**
 * One signature as the line to write next: the input shape, the result shape,
 * the name, and every parameter with its flag. This is the fact a reader
 * without the command in memory needs, taken from the command itself.
 */
export function sigOf(command: CommandEntry, signature: Signature) {
  const params = (signature.params ?? [])
    .map(paramOf)
    .filter((part) => part !== "");
  const output = (signature.params ?? []).find(
    (param) => param.parameter_type === "output",
  )?.syntax_shape;
  const input = String(signature.shape ?? "");
  const head = output ? `${input} -> ${output}` : input;
  const shown = params.slice(0, 10).join(" ");
  const more = params.length > 10 ? " …" : "";
  const call = [String(command.name ?? ""), shown]
    .filter((word) => word !== "")
    .join(" ");

  return [head, "|", call]
    .filter((word) => word !== "")
    .join(" ")
    .concat(more);
}

/** The signature a name is called by, or null: what a usage error should quote. */
const sigCache = new Map<string, string>();

export async function usageLine(name: string, cwd: string, config: string) {
  // A signature follows the config and the directory, not only the name.
  const key = cacheKey(config, cwd, name);
  const hit = sigCache.get(key);

  if (hit !== undefined) {
    return hit;
  }

  const described = await describeName(name, cwd, config);
  const command = described?.command[0];
  const signature = command?.signatures?.[0];
  const line = command && signature ? sigOf(command, signature) : null;

  if (line !== null) {
    sigCache.set(key, line);
  }

  return line;
}

export function formatDescription(name: string, described: Description) {
  const lines = [`(name ${JSON.stringify(name)})`];

  for (const command of described.command) {
    const call = command.name ?? name;
    const head = [call, command.category]
      .map((value) => String(value ?? ""))
      .filter((value) => value !== "")
      .join(" ");
    lines.push(`(command ${head})`);

    if (command.description) {
      lines.push(`  (say ${JSON.stringify(String(command.description))})`);
    }

    for (const signature of command.signatures ?? []) {
      lines.push(`  (sig ${sigOf(command, signature)})`);
    }

    for (const example of command.examples ?? []) {
      if (example.example) {
        lines.push(`  (case ${JSON.stringify(String(example.example))})`);
      }
    }

    lines.push(`  (see ${JSON.stringify(`help ${call}`)})`);
  }

  for (const alias of described.alias) {
    lines.push(`(alias ${String(alias.name ?? name)})`);

    if (alias.usage) {
      lines.push(`  (say ${JSON.stringify(String(alias.usage))})`);
    }
  }

  for (const variable of described.variable) {
    lines.push(
      `(variable ${String(variable.name ?? name)} ${String(variable.type ?? "")})`,
    );
  }

  for (const external of described.external ?? []) {
    const path = pathOf(external);

    if (path === "") {
      continue;
    }

    const call = String(external.command ?? name);
    lines.push(
      `(external ${call} (at ${JSON.stringify(path)}) (ask ${JSON.stringify(`${call} --help`)}))`,
    );
  }

  return lines.join("\n");
}

/** A word as the scope answers it: names that mention it, and a program that is called it. */
export async function searchName(word: string, cwd: string, config: string) {
  const result = await runNu(SEARCH_SCRIPT, config, cwd, { PI_NU_WORD: word });

  if (result.exitCode !== 0) {
    return null;
  }

  try {
    const found = JSON.parse(result.output) as Description;
    return describedAnything(found) ? found : null;
  } catch {
    return null;
  }
}

/**
 * A word the scope does not hold as a name, answered by what mentions it. The
 * word is quoted, so a reader can tell a search from a name.
 */
export function formatSearch(word: string, found: Description) {
  const lines = [`(describe ${JSON.stringify(word)})`];

  for (const command of found.command) {
    lines.push(
      `(here ${String(command.name ?? "")} ${String(command.category ?? "")} ${JSON.stringify(String(command.description ?? ""))})`,
    );
  }

  for (const external of found.external ?? []) {
    const path = pathOf(external);

    if (path === "") {
      continue;
    }

    const call = String(external.command ?? word);
    lines.push(
      `(external ${call} (at ${JSON.stringify(path)}) (ask ${JSON.stringify(`${call} --help`)}))`,
    );
  }

  return lines.join("\n");
}

/** The environment, bounded: names grouped by kind, and the kept ones. */
export function formatScope(
  entries: readonly ScopeEntry[],
  jets: readonly string[],
  limit = 80,
) {
  const counts = entries.reduce<Record<string, number>>((total, entry) => {
    total[entry.kind] = (total[entry.kind] ?? 0) + 1;
    return total;
  }, {});

  const head = [
    `${entries.length} names in scope`,
    `${counts.command ?? 0} commands`,
    `${counts.alias ?? 0} aliases`,
    `${counts.variable ?? 0} variables`,
    jets.length > 0 ? `jets: ${jets.join(", ")}` : "no jets",
  ].join(" · ");

  const rows = entries
    .slice(0, limit)
    .map((entry) => `${entry.name.padEnd(24)} ${entry.kind}`);

  const hidden = Math.max(0, entries.length - rows.length);
  const tail =
    hidden > 0 ? [`… ${hidden} more. \`describe <name>\` reads one.`] : [];

  return [head, ...rows, ...tail].join("\n");
}
