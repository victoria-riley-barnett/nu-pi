/**
 * Outside fact: the answer comes from outside this repo — a real nu, the disk,
 * or a process. A test whose answer this repo's source states is not kept.
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  diagnosticOf,
  diagnosticsOf,
  type NuDiagnostic,
  outputWithoutErrors,
} from "./nu-diagnostic";

interface Run {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** One real nu, run to its close event, with both streams kept apart. */
function runNu(line: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("nu", ["--no-config-file", "-c", line], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

describe("a refused call, as nu prints it", () => {
  it("gives one thing and one span for a line nu rejects at the parser", async () => {
    // `let x = ` has no value: nu stops before it runs anything.
    const run = await runNu("let x = ");
    const diagnostic = diagnosticOf(run.stderr);

    expect(run.code).not.toBe(0);
    expect(diagnostic).not.toBeNull();
    // Structure only: nu's wording may change, its two halves may not.
    expect(typeof diagnostic?.thing).toBe("string");
    expect((diagnostic?.thing ?? "").trim().length).toBeGreaterThan(0);
    expect(diagnostic?.at).toMatch(/^\d+:\d+$/);
  }, 60_000);

  it("keeps the stdout text of the other statements and drops the error block", async () => {
    const missing = join(tmpdir(), `pi-nu-no-such-file-${process.pid}.txt`);
    const run = await runNu(`print "kept-stdout"; open "${missing}"`);
    const found: Array<NuDiagnostic> = diagnosticsOf(run.stderr);
    // No severity field: `diagnosticOf` is the selector for an `Error:` block.
    const error = diagnosticOf(run.stderr);

    expect(run.code).not.toBe(0);
    expect(found.length).toBeGreaterThan(0);
    expect(error).not.toBeNull();
    expect((error?.thing ?? "").trim().length).toBeGreaterThan(0);

    const kept = outputWithoutErrors(`${run.stdout}\n${run.stderr}`);

    expect(kept).toContain("kept-stdout");
    expect(kept).not.toContain("Error: ");
  }, 60_000);

  it("keeps the words nu printed after the headline of a parse mismatch", async () => {
    // nu rejects `sleep 6` at the parser: its label names the missing unit.
    const run = await runNu("sleep 6");
    const diagnostic = diagnosticOf(run.stderr);

    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("expected duration with valid units");
    expect(diagnostic?.wanted ?? "").toMatch(/duration/i);
  }, 60_000);

  it("answers the error, not the deprecation warning nu printed first", async () => {
    const run = await runNu('let x = "abc"; $x | str upcase 1');
    const error = diagnosticOf(run.stderr);
    const found: Array<NuDiagnostic> = diagnosticsOf(run.stderr);

    expect(run.code).not.toBe(0);
    // nu really prints the warning above the error: the order is not ours.
    expect(run.stderr).toContain("deprecated");
    expect(run.stderr).toContain("incompatible_path_access");
    expect(error?.thing).toContain("cell path");
    // An error outranks a warning, wherever nu printed it.
    expect(found[0]?.thing).toContain("cell path");
    expect((error?.wanted ?? "").length).toBeGreaterThan(0);
  }, 60_000);
});
