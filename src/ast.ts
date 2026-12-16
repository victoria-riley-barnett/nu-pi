/**
 * One line as nu's own parser reads it. `ast --json` gives the top-level
 * pipelines, each stage and each redirection, with the source each spans. A
 * second parser in TypeScript cannot stay in step with nu; this one is nu's.
 */

import { spawn } from "node:child_process";

export interface AstSpan {
  start?: number | null;
  end?: number | null;
  span_source?: string | null;
}

export interface AstElement {
  pipe?: AstSpan | null;
  expr?: { expr?: unknown; span?: AstSpan | null } | null;
  redirection?: unknown;
}

/** One form in the parse: its combiner word, and the forms nested in it. */
export interface Form {
  combiner: string;
  forms: Array<Form>;
}

export interface AstPipeline {
  elements?: Array<AstElement> | null;
}

export interface AstBlock {
  pipelines?: Array<AstPipeline> | null;
}

export interface AstResult {
  text: string;
  pipelines: Array<AstPipeline>;
  statements: Array<string>;
  term: Array<Array<string>>;
  error: unknown;
}

/** The one script: parse the text in the variable, and answer block plus error. */
const AST_SCRIPT = `let parsed = (ast $env.PI_NU_TEXT --json)
let block = (try { $parsed.block | from json } catch { {pipelines: []} })
{block: $block, error: ($parsed.error? | default null)} | to json --raw`;

const CACHE_MS = 5000;
const CACHE_LIMIT = 80;
const cache = new Map<string, { at: number; result: AstResult | null }>();

function inputText(value: unknown) {
  return value && typeof value === "object" && "span_source" in value
    ? String((value as AstSpan).span_source ?? "")
    : "";
}

function fileText(file: unknown) {
  if (!file || typeof file !== "object") {
    return "";
  }

  const entry = file as {
    expr?: { span?: AstSpan | null } | null;
    span?: AstSpan | null;
  };

  return [
    inputText(entry.span ?? entry.expr?.span),
    inputText(entry.expr?.span),
  ]
    .filter(Boolean)
    .join(" ");
}

function targetText(target: unknown): string {
  if (!target || typeof target !== "object") {
    return "";
  }

  const entry = target as Record<string, unknown>;

  if ("File" in entry) {
    return fileText(entry.File);
  }

  // A pipe is the connector between elements, and the element's `pipe`
  // already carries its exact spelling (`|` or `out+err>|`).
  return "";
}

function redirectionText(redirection: unknown): string {
  if (!redirection) {
    return "";
  }

  if (Array.isArray(redirection)) {
    return redirection.map(redirectionText).filter(Boolean).join(" ");
  }

  if (typeof redirection !== "object") {
    return "";
  }

  const entry = redirection as Record<string, unknown>;

  if ("Single" in entry) {
    const single = entry.Single;
    if (single && typeof single === "object" && "target" in single) {
      return targetText((single as { target?: unknown }).target);
    }
    return "";
  }

  if ("Separate" in entry) {
    const separate = entry.Separate as
      | { out?: unknown; err?: unknown }
      | undefined;
    return [targetText(separate?.out), targetText(separate?.err)]
      .filter(Boolean)
      .join(" ");
  }

  return "";
}

function elementText(element: AstElement | undefined) {
  const expr = inputText(element?.expr?.span);
  const redirection = redirectionText(element?.redirection);

  return [expr, redirection].filter(Boolean).join(" ");
}

function statementText(pipeline: AstPipeline) {
  const elements = pipeline.elements ?? [];
  const parts: Array<string> = [];

  elements.forEach((element, index) => {
    parts.push(elementText(element));

    if (index < elements.length - 1) {
      parts.push(inputText(element?.pipe) || "|");
    }
  });

  return parts.join(" ").trim();
}

function termOf(pipelines: Array<AstPipeline>) {
  return pipelines
    .map((pipeline) =>
      (pipeline.elements ?? [])
        .map((element) => elementText(element).trim())
        .filter(Boolean),
    )
    .filter((stages) => stages.length > 0);
}

function statementsOf(pipelines: Array<AstPipeline>) {
  return pipelines.map(statementText).filter(Boolean);
}

function combinerOf(element: AstElement | undefined) {
  const expr = element?.expr?.expr;

  if (!expr || typeof expr !== "object") {
    return "";
  }

  const entry = expr as Record<string, unknown>;

  if ("Call" in entry) {
    const call = entry.Call as { head?: unknown } | undefined;
    return inputText(call?.head);
  }

  if ("ExternalCall" in entry && Array.isArray(entry.ExternalCall)) {
    const head = entry.ExternalCall[0] as { span?: AstSpan | null } | undefined;
    return inputText(head?.span);
  }

  return "";
}

/** The body inside one container, with any closure signature removed. */
function containerBody(text: string) {
  const trimmed = text.trim();

  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    return trimmed.slice(1, -1);
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed.slice(1, -1).replace(/^\s*\|[^|]*\|/, "");
  }

  return null;
}

function spanKey(span: AstSpan | null | undefined) {
  return span && typeof span.start === "number" && typeof span.end === "number"
    ? `${span.start}:${span.end}`
    : null;
}

/** The nested containers in an expression, in source order, with repeats gone. */
function containerSources(value: unknown, outer?: AstSpan | null) {
  const outerKey = spanKey(outer);
  const seen = new Set<string>();
  const found: Array<string> = [];

  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }

    if (!node || typeof node !== "object") {
      return;
    }

    const entry = node as Record<string, unknown>;
    const span = entry.span as AstSpan | undefined;

    if (span && typeof span === "object") {
      const source = String(span.span_source ?? "");
      const key = spanKey(span);

      if (
        containerBody(source) !== null &&
        key !== outerKey &&
        (key === null || !seen.has(key))
      ) {
        if (key !== null) {
          seen.add(key);
        }
        found.push(source);
        return;
      }
    }

    for (const item of Object.values(entry)) {
      walk(item);
    }
  };

  walk(value);

  return found;
}

async function formsFrom(text: string, cwd: string): Promise<Array<Form>> {
  const parsed = await astOf(text, cwd);

  if (!parsed || parsed.pipelines.length === 0) {
    return [];
  }

  const forms: Array<Form> = [];

  for (const pipeline of parsed.pipelines) {
    for (const element of pipeline.elements ?? []) {
      const combiner = combinerOf(element);

      if (combiner !== "") {
        const children: Array<Form> = [];

        for (const source of containerSources(
          element.expr,
          element.expr?.span,
        )) {
          const body = containerBody(source);

          if (body !== null) {
            children.push(...(await formsFrom(body, cwd)));
          }
        }

        forms.push({ combiner, forms: children });
        continue;
      }

      const own = inputText(element.expr?.span);
      const ownBody = containerBody(own);

      if (ownBody !== null) {
        forms.push(...(await formsFrom(ownBody, cwd)));
        continue;
      }

      for (const source of containerSources(element.expr, element.expr?.span)) {
        const body = containerBody(source);

        if (body !== null) {
          forms.push(...(await formsFrom(body, cwd)));
        }
      }
    }
  }

  return forms;
}

/** The line as a recursive tree of forms: each combiner and its nested forms. */
export function formsOf(
  text: string,
  cwd = process.cwd(),
): Promise<Array<Form>> {
  return formsFrom(text, cwd);
}

function errorValue(raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === "" || raw === "null") {
    return null;
  }

  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }

  return raw;
}

function responseOf(raw: string): AstResult | null {
  let parsed: { block?: unknown; error?: unknown };

  try {
    parsed = JSON.parse(raw) as { block?: unknown; error?: unknown };
  } catch {
    return null;
  }

  const block =
    parsed.block && typeof parsed.block === "object"
      ? (parsed.block as AstBlock)
      : { pipelines: [] };
  const pipelines = Array.isArray(block.pipelines) ? block.pipelines : [];

  return {
    text: "",
    pipelines,
    statements: statementsOf(pipelines),
    term: termOf(pipelines),
    error: errorValue(parsed.error),
  };
}

function runAst(text: string, cwd: string) {
  return new Promise<AstResult | null>((resolve) => {
    const child = spawn("nu", ["--no-config-file", "-c", AST_SCRIPT], {
      cwd,
      env: { ...process.env, PI_NU_TEXT: text },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];

    child.stdout?.on("data", (data) => stdout.push(Buffer.from(data)));
    child.stderr?.on("data", (data) => stderr.push(Buffer.from(data)));
    child.on("error", () => resolve(null));
    child.on("close", () => {
      if (Buffer.concat(stderr).length > 0 && stdout.length === 0) {
        resolve(null);
        return;
      }

      const result = responseOf(Buffer.concat(stdout).toString("utf-8").trim());
      if (result) {
        result.text = text;
      }
      resolve(result);
    });
  });
}

/** nu's parse of one line, its statements, its stages, and its parse error. */
export async function astOf(
  text: string,
  cwd = process.cwd(),
): Promise<AstResult | null> {
  const hit = cache.get(text);

  if (hit && Date.now() - hit.at < CACHE_MS) {
    return hit.result;
  }

  const result = await runAst(text, cwd);

  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }

  cache.set(text, { at: Date.now(), result });

  return result;
}

/** Every string nu put in the error value, so a repair can read its wording. */
export function errorText(error: unknown): string {
  const parts: Array<string> = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      parts.push(value);
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
      }
      return;
    }

    if (value && typeof value === "object") {
      for (const item of Object.values(value)) {
        walk(item);
      }
    }
  };

  walk(error);

  return parts.join(" ");
}

interface OffsetSpan {
  start: number;
  end: number;
}

function numericSpan(value: unknown): OffsetSpan | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = numericSpan(item);
      if (found) {
        return found;
      }
    }
    return null;
  }

  const entry = value as Record<string, unknown>;

  if (typeof entry.start === "number" && typeof entry.end === "number") {
    return { start: entry.start, end: entry.end };
  }

  for (const item of Object.values(entry)) {
    const found = numericSpan(item);
    if (found) {
      return found;
    }
  }

  return null;
}

/**
 * The error's span, moved from nu's internal source buffer to an offset in the
 * line itself. The delta comes from the first expression nu parsed.
 */
export function errorSourceSpan(result: AstResult): OffsetSpan | null {
  const error = numericSpan(result.error);

  if (!error || result.text === "") {
    return null;
  }

  for (const pipeline of result.pipelines) {
    for (const element of pipeline.elements ?? []) {
      const span = element?.expr?.span;
      const start = span?.start;
      const source = inputText(span);

      if (typeof start !== "number" || source === "") {
        continue;
      }

      const at = result.text.indexOf(source);
      if (at === -1) {
        continue;
      }

      const delta = start - at;
      const startAt = Math.max(0, error.start - delta);
      const endAt = Math.min(result.text.length, error.end - delta);

      return { start: startAt, end: Math.max(startAt, endAt) };
    }
  }

  return null;
}
