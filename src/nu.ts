/**
 * What nu prints, read as values: the names in scope, and the refusal one line
 * earned.
 */

import { spawn } from "node:child_process";

import { type Form, formsOf } from "./ast";

export type ScopeKind = "command" | "alias" | "variable" | "external";

export interface ScopeEntry {
  name: string;
  kind: ScopeKind;
  description?: string;
  type?: string;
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
export const SCOPE_SCRIPT = `[(scope commands | each {|c| {name: $c.name, kind: "command", description: $c.description, type: $c.type}})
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

/** Short summaries: one sentence stays near 60 chars, the whole about near 120. */
const SENTENCE_MAX = 60;
const ABOUT_MAX = 120;

/** Cut at a word near `max`, so a summary never spills past its room. */
function capText(text: string, max: number) {
  if (text.length <= max) {
    return text;
  }

  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");

  const head = (space > 0 ? cut.slice(0, space) : cut)
    .trimEnd()
    .replace(/[.]+$/, "");

  return `${head} …`;
}

/** Drop parenthetical and bracketed asides, but keep backticked names intact. */
function withoutAsides(text: string) {
  let kept = "";
  let depth = 0;
  let quoted = false;

  for (const char of text) {
    if (char === "`") {
      quoted = !quoted;
      if (depth === 0) {
        kept += char;
      }
      continue;
    }

    if (!quoted && (char === "(" || char === "[")) {
      depth += 1;
      continue;
    }

    if (!quoted && (char === ")" || char === "]")) {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth === 0) {
      kept += char;
    }
  }

  return kept
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Split nu's prose at sentence ends, not at abbreviations or quoted names. */
function sentencesOf(text: string) {
  const clean = withoutAsides(text);
  const sentences: Array<string> = [];
  let current = "";
  let quoted = false;

  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index] ?? "";
    current += char;

    if (char === "`") {
      quoted = !quoted;
      continue;
    }

    if (quoted || !/[.!?]/.test(char)) {
      continue;
    }

    const next = clean[index + 1];
    if (next !== undefined && !/\s/.test(next)) {
      continue;
    }

    const before = current.slice(0, -1);
    const abbreviation =
      /(?:^|[\s(])(?:[A-Za-z]\.)+[A-Za-z]?$/.test(before) ||
      /(?:^|\s)(?:etc|vs)$/i.test(before);

    if (abbreviation) {
      continue;
    }

    const sentence = current.trim();
    if (sentence !== "") {
      sentences.push(sentence);
    }
    current = "";
  }

  const tail = current.trim();
  if (tail !== "") {
    sentences.push(tail);
  }

  return sentences;
}

/** Relational notes say nothing about what the command does. */
function isAsideNote(sentence: string) {
  return /^(?:counterpart|opposite|alias|see also)\b/i.test(sentence);
}

/** One step shorter: keep the clause before a comma or joining word. */
function condense(text: string) {
  const clean = withoutAsides(text);
  const cutPattern = /,\s|\s(?:and|or|but|if|when|that|which|while)\s/i;
  let offset = 0;

  while (offset < clean.length) {
    const rest = clean.slice(offset);
    const found = rest.search(cutPattern);
    if (found === -1) {
      return clean;
    }

    const at = offset + found;
    const head = clean.slice(0, at).replace(/[.…\s]+$/, "");

    if (head.split(/\s+/).filter(Boolean).length >= 2) {
      return `${head}.`;
    }

    offset = at + 1;
  }

  return clean;
}

/**
 * One step shorter again: drop a trailing modifier phrase when the head
 * already says enough. A short head keeps the whole sentence.
 */
function trimTrailingPhrase(text: string) {
  const pattern = /\s(?:in|into|from|for|with|using|by|on|at)\s/gi;
  let last = -1;

  for (const match of text.matchAll(pattern)) {
    last = match.index ?? -1;
  }

  if (last === -1) {
    return text;
  }

  const head = text.slice(0, last).replace(/[.…\s]+$/, "");
  const words = head.split(/\s+/).filter(Boolean).length;

  return words >= 4 ? `${head}.` : text;
}

/** One short sentence from nu's description. */
function firstSentence(text: string) {
  const sentences = sentencesOf(text);
  const sentence =
    sentences.find((entry) => !isAsideNote(entry)) ?? sentences[0] ?? "";

  return capText(condense(sentence), SENTENCE_MAX);
}

/** A form's Nu description, with the projected forms nested inside it. */
interface Projection {
  description: string;
  forms: Array<Projection>;
}

/** Recurse over the parse; each combiner gives its Nu description. */
function project(
  forms: readonly Form[],
  descriptions: ReadonlyMap<string, string>,
): Array<Projection> {
  return forms.map((form) => ({
    description: descriptions.get(form.combiner) ?? "",
    forms: project(form.forms, descriptions),
  }));
}

/** Recurse over the projection; one sentence each, and a repeat stays once. */
function shortView(projections: readonly Projection[]) {
  const sentences: Array<string> = [];
  const seen = new Set<string>();

  const walk = (nodes: readonly Projection[]) => {
    for (const node of nodes) {
      const sentence = firstSentence(node.description);

      if (sentence !== "" && !seen.has(sentence)) {
        seen.add(sentence);
        sentences.push(sentence);
      }

      walk(node.forms);
    }
  };

  walk(projections);

  const joined = () => sentences.join(" ");
  while (joined().length > ABOUT_MAX) {
    const shorter = sentences.map(trimTrailingPhrase);

    if (shorter.every((sentence, index) => sentence === sentences[index])) {
      break;
    }

    sentences.splice(0, sentences.length, ...shorter);
  }

  // Keep whole sentences that fit, so the view never ends in a cut fragment.
  const kept: Array<string> = [];
  let length = 0;

  for (const sentence of sentences) {
    const extra = sentence.length + (kept.length > 0 ? 1 : 0);
    if (length + extra > ABOUT_MAX) {
      break;
    }

    kept.push(sentence);
    length += extra;
  }

  return kept.length > 0
    ? kept.join(" ")
    : capText(sentences[0] ?? "", ABOUT_MAX);
}

/**
 * What the line does, projected from Nu descriptions only. Parse the line to
 * forms, give each combiner its description, then recurse on that projection
 * for the short view. A repeat stays once.
 */
export async function aboutOf(
  command: string,
  cwd: string,
  config: string,
): Promise<string | undefined> {
  const forms = await formsOf(command, cwd);
  const descriptions = new Map(
    (await scopeOf(cwd, config))
      .filter(
        (entry): entry is ScopeEntry & { description: string } =>
          entry.kind === "command" &&
          typeof entry.description === "string" &&
          entry.description.trim() !== "",
      )
      .map((entry) => [entry.name, entry.description]),
  );
  const view = shortView(project(forms, descriptions));

  return view === "" ? undefined : view;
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

  const shown = entries
    .filter((entry) => !entry.name.startsWith("__"))
    .sort((left, right) => {
      const leftRank = left.type === "custom" ? 0 : 1;
      const rightRank = right.type === "custom" ? 0 : 1;
      return leftRank - rightRank || left.name.localeCompare(right.name);
    });
  const rows = shown
    .slice(0, limit)
    .map((entry) => `${entry.name.padEnd(24)} ${entry.kind}`);

  const hidden = Math.max(0, shown.length - rows.length);
  const tail =
    hidden > 0 ? [`… ${hidden} more. \`describe <name>\` reads one.`] : [];

  return [head, ...rows, ...tail].join("\n");
}

/**
 * nu's refusal, split into the two halves the problem value asks for: the thing
 * nu said, and the thing nu wanted. Every string is a slice of the text nu
 * printed; nothing here words a message of its own.
 *
 * nu has two shapes for the same diagnostic, and a call can print either one.
 * With `error_style = "short"`, which `nu/agent.nu` sets, a diagnostic is one
 * line: `Error: Input type not supported.: only X input data is supported,
 * input type: Y`. With the default style it is a block of caret labels. The
 * one-line shape carries no span; the block carries nothing the line lacks.
 */
export interface NuDiagnostic {
  /** The thing that was wrong: nu's own label for it, or the headline. */
  thing: string;
  /** What nu required, in nu's own words, or null when nu named nothing. */
  wanted: string | null;
  /** The span nu printed, as "line:col", or null when it printed none. */
  at: string | null;
}

const HEADER = /^(Error|Warning): nu::\S+/;

/**
 * The one-line shape. nu ends the say row with a full stop when the row is a
 * sentence, and with nothing when the row already carries its object:
 * `Error: Cannot find column 'zzz': column 'zzz' is missing ...`. So the
 * headline is whatever stands before the first colon that starts the labels.
 */
const SHORT = /^(?:Error|Warning): (.+?)\s*:\s*(.*)$/;
const SAY = /^\s*[x×!]\s+(\S.*?)\s*$/;
const SPAN = /\[([^\]\n]*):(\d+):(\d+)\]/;
/** A caret label: the words nu points at the span with, on its own line. */
const LABEL = /`--\s+(.+?)\s*$/;
const SUPPORTED = /only (.+?) input data is supported/i;
const USAGE = /\(?Usage:\s*([^)]*)\)?/;
const USE_INSTEAD = /\(?Use `([^`]+)`/;
const SUGGEST = /Did you mean `([^`]+)`/;
/** A label that reads as a sentence: the words nu points at the span with. */
const SENTENCE = /^(\S+\s+\S.*)$/;

/**
 * Every block nu printed, error or warning, as the same record. An error comes
 * before every warning: nu prints a deprecation warning above the error that
 * stopped the line, and the error is the one a reader must act on.
 */
export function diagnosticsOf(output: string): Array<NuDiagnostic> {
  const errors: Array<NuDiagnostic> = [];
  const warnings: Array<NuDiagnostic> = [];

  for (const block of blocksOf(output)) {
    const record = recordOf(block.text, block.rest);

    if (record !== null) {
      (block.error ? errors : warnings).push(record);
    }
  }

  return [...errors, ...warnings];
}

/**
 * The refusal a failed call printed, or null when nu printed no error. A
 * warning alone is not a refusal: the call ran.
 */
export function diagnosticOf(output: string): NuDiagnostic | null {
  for (const block of blocksOf(output)) {
    if (block.error) {
      return recordOf(block.text, block.rest);
    }
  }

  return null;
}

interface Block {
  /** The block's own text: one line for the short shape. */
  text: string;
  /** The lines after the header, for the block shape. */
  rest: string[];
  error: boolean;
  /** The line the block starts on, and the line after it. */
  start: number;
  end: number;
}

/**
 * The output with nu's `Error:` blocks removed. A refusal is restated as the
 * problem value, so the block hides nothing, while the lines of the other
 * statements are all a reader has left. A `Warning:` block stays: it names a
 * replacement and the call ran.
 */
export function outputWithoutErrors(output: string): string {
  const dropped = new Set<number>();

  for (const block of blocksOf(output)) {
    if (!block.error) {
      continue;
    }

    for (let line = block.start; line < block.end; line += 1) {
      dropped.add(line);
    }
  }

  return output
    .split(/\r?\n/)
    .filter((_line, index) => !dropped.has(index))
    .join("\n")
    .trim();
}

/** Splits the output at every header, in either shape. */
function blocksOf(output: string): Array<Block> {
  const lines = output.split(/\r?\n/);
  const starts = lines
    .map((line, index) => (/^(Error|Warning): /.test(line) ? index : -1))
    .filter((index) => index !== -1);

  return starts.map((start, position) => {
    const end = starts[position + 1] ?? lines.length;
    const block = lines.slice(start, end);
    const head = block[0] ?? "";

    if (!HEADER.test(head)) {
      // The short shape holds everything on its own line.
      return {
        text: head,
        rest: [],
        error: head.startsWith("Error: "),
        start,
        end,
      };
    }

    return {
      text: block.join("\n"),
      rest: block.slice(1),
      error: head.startsWith("Error: "),
      start,
      end,
    };
  });
}

function recordOf(text: string, rest: string[]): NuDiagnostic | null {
  const short = SHORT.exec(text);

  if (short?.[1] !== undefined) {
    const say = short[1].trim();
    const labels = (short[2] ?? "").split(", ");
    const words = labels.join(", ");
    // Card 3 of the restructure session is a not-found line with no full stop
    // whose tail only offers a replacement. Keep that shape out: a program's
    // own stderr reads the same, and the raw output answers for it.
    const offers = SUGGEST.test(words) || USE_INSTEAD.test(words);

    return !/[.!]$/.test(say) && offers
      ? null
      : shortRecord(say, labels, null, "");
  }

  const say = rest.find((line) => SAY.test(line));
  const headline =
    say === undefined ? undefined : (SAY.exec(say)?.[1] ?? undefined);

  if (headline === undefined) {
    return null;
  }

  const labels = labelsOf(rest);
  const span = spanOf(rest);
  const help = rest
    .filter((line) => /^\s*help:/.test(line))
    .map((line) => line.replace(/^\s*help:\s*/, ""))
    .join(" ");

  return shortRecord(
    headline.trim(),
    labels,
    span ? `${span.line}:${span.col}` : null,
    help,
  );
}

/**
 * One diagnostic, from its headline and the words after it. The labels name
 * both halves: the offending thing and what nu required.
 */
function shortRecord(
  say: string,
  labels: string[],
  at: string | null,
  help: string,
): NuDiagnostic {
  // The one-line shape splits its labels on the comma nu writes between them,
  // so `only list<any>, table, and range input data is supported` arrives as
  // three parts. The wanted words span all three: join them back first.
  const tail = labels.join(", ");
  const words = `${tail} ${help}`;
  // The named shapes say what to write instead. Any other block still keeps
  // the sentence nu printed after its headline: `expected duration with valid
  // units` is the text a reader can act on, in whichever shape nu printed it.
  const wanted =
    first([tail], SUPPORTED) ??
    USE_INSTEAD.exec(words)?.[1]?.trim() ??
    SUGGEST.exec(words)?.[1]?.trim() ??
    usageOf(tail) ??
    helpUsage(help) ??
    sentenceOf(labels, help);

  const type = first(labels, /^input type:\s*(.+)$/i);

  return {
    thing: type === undefined ? say : `input type: ${type}`,
    wanted: wanted ?? null,
    at,
  };
}

/**
 * The last words nu printed for the span: its label when the label reads as a
 * sentence, else the help sentence. Null when nu named nothing to do instead.
 */
function sentenceOf(labels: string[], help: string): string | null {
  for (const label of labels) {
    const found = SENTENCE.exec(label)?.[1]?.trim();

    if (found !== undefined && found !== "") {
      return found;
    }
  }

  const words = help.trim();

  return words === "" ? null : words;
}

/** The first label that holds the pattern, as its first group. */
function first(labels: string[], pattern: RegExp): string | undefined {
  for (const label of labels) {
    const found = pattern.exec(label)?.[1]?.trim();

    if (found !== undefined && found !== "") {
      return found;
    }
  }

  return undefined;
}

/** `help: Usage: str lpad {flags}` names one command: keep only that word. */
function helpUsage(help: string): string | null {
  const usage = /Usage:\s*(.*)$/.exec(help)?.[1];

  return usage === undefined ? null : (commandOf(usage) ?? null);
}

/** `Usage: str lpad {flags}` names one command, and a placeholder ends it. */
function usageOf(labels: string): string | null {
  const usage = USAGE.exec(labels)?.[1]?.trim();

  return usage === undefined ? null : (commandOf(usage) ?? null);
}

/** The command words of a usage line, up to the first `{flag}` or `<arg>`. */
function commandOf(usage: string): string | null {
  const words = usage
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "" && !/^[{<]/.test(word));

  return words.length === 0 ? null : `Usage: ${words.join(" ")}`;
}

/** The caret labels nu pointed at the span with, in block order. */
function labelsOf(lines: string[]): Array<string> {
  return lines.flatMap((line) => {
    const label = LABEL.exec(line);

    return label?.[1] === undefined ? [] : [label[1].trim()];
  });
}

/** The span nu pointed at: the last two numbers of the label, as line:col. */
function spanOf(lines: string[]) {
  for (const line of lines) {
    const span = SPAN.exec(line);

    if (span) {
      return { line: Number(span[2]), col: Number(span[3]) };
    }
  }

  return null;
}
