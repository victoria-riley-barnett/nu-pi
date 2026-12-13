/**
 * A refusal as a value. A call that could not mean anything answers with one of
 * these, and nothing throws. `kind` names the source of the refusal: the
 * interpreter, a program, or this tool.
 */
export type Problem =
  | { kind: "bashism"; hint: string; line: string }
  | { kind: "nu"; thing: string; wanted?: string; at?: string }
  | { kind: "unbound"; name: string; near: readonly string[] }
  | { kind: "missing"; path: string }
  // The words go out as `say`, the word the line already writes prose with,
  // so this field keeps that name.
  | { kind: "usage"; message: string }
  | { kind: "timeout"; seconds: number }
  | { kind: "truncated"; path: string; lines: string; bytes: string }
  | { kind: "exit"; code: number; wanted?: string };

/**
 * A quoted string. `JSON.stringify` answers undefined for a value the run never
 * gave, and a template would write the word `undefined`; null keeps the field
 * out of the answer instead.
 */
function quote(text: unknown) {
  return typeof text === "string" ? JSON.stringify(text) : null;
}

/** One `(name "value")` field, or nothing when there is no string to name. */
function field(name: string, value: unknown) {
  const text = quote(value);

  return text === null ? "" : `(${name} ${text})`;
}

function words(values: readonly string[]) {
  return values.map((value) => quote(value) ?? "").join(" ");
}

function fields(problem: Problem): Array<string> {
  return namedFields(problem).filter((field) => field !== "");
}

/** Every field the kind carries, in the order the model reads them. */
function namedFields(problem: Problem): Array<string> {
  switch (problem.kind) {
    case "bashism":
      return [field("hint", problem.hint), field("line", problem.line)];
    case "nu":
      return [
        field("thing", problem.thing),
        field("wanted", problem.wanted),
        field("at", problem.at),
      ];
    case "unbound":
      return [field("name", problem.name), `(near ${words(problem.near)})`];
    case "missing":
      return [field("path", problem.path)];
    case "usage":
      return [field("say", problem.message)];
    case "timeout":
      return [`(seconds ${problem.seconds})`];
    case "truncated":
      return [
        field("path", problem.path),
        field("lines", problem.lines),
        field("bytes", problem.bytes),
      ];
    case "exit":
      // `wanted` names how to read the code when the line printed nothing.
      return [`(code ${problem.code})`, field("wanted", problem.wanted)];
  }
}

/** One refusal, as the text the model reads. */
export function formatProblem(problem: Problem) {
  return [
    `(problem ${problem.kind}`,
    ...fields(problem).map((field) => `  ${field}`),
    ")",
  ].join("\n");
}

/** The `(near ...)` list, or nothing when the name is far from every other. */
export function nearLine(problem: Problem) {
  if (problem.kind !== "unbound" || problem.near.length === 0) {
    return "";
  }

  return `scope: ${problem.near.join(", ")}`;
}
