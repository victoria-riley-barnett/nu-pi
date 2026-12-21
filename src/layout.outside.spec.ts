/**
 * Outside fact: the answer comes from outside this repo — the width pi hands a
 * card, and the terminal cell each character takes.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

import { blankEntry, type CardTheme, layoutCard, type NuEntry } from "./entry";

const theme: CardTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
};

function entryOf(patch: Partial<NuEntry>): NuEntry {
  return { ...blankEntry("1"), isPartial: false, ...patch };
}

const plain = (lines: Array<string>) => lines.map((line) => line.trimEnd());

describe("a card in a thin pane", () => {
  it("keeps every rendered row inside each width from 4 to 80", () => {
    const entry = entryOf({
      command: "ls | where size > 10kb | sort-by modified | select name size",
      body: [
        "# a heading that runs past a narrow column",
        "a single word".repeat(30),
      ],
      startedAt: 0,
      durationMs: 1200,
    });

    for (let width = 4; width <= 80; width += 1) {
      const lines = layoutCard([entry], width, theme);

      expect(lines.length, `width ${width}`).toBeGreaterThan(0);
      for (const line of lines) {
        expect(
          visibleWidth(line),
          `width ${width}: ${line}`,
        ).toBeLessThanOrEqual(width);
      }
    }
  });

  it("wraps a body line with its indent kept on every continuation", () => {
    const body =
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu";
    const lines = plain(
      layoutCard([entryOf({ command: "echo x", body: [body] })], 24, theme),
    );
    const rows = lines.slice(1).map((line) => line.slice(1));

    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.startsWith("  ")).toBe(true);
    }
    expect(rows.join(" ").split(/\s+/).join(" ")).toContain(body);
  });

  it("wraps a heading whole instead of clipping it to a sliver", () => {
    const command = "ls | where size > 10kb | sort-by modified";
    const lines = plain(layoutCard([entryOf({ command })], 16, theme)).join(
      " ",
    );

    expect(lines).not.toContain("…");
    expect(lines.split(/\s+/).join(" ")).toContain(command);
  });

  it("keeps a collapsed card short: twenty lines and clipped long lines", () => {
    const body = Array.from({ length: 25 }, (_, index) => `row ${index}`);
    body.push("x".repeat(500));
    const lines = plain(
      layoutCard([entryOf({ command: "ls", body })], 320, theme),
    );

    expect(lines).toHaveLength(1 + 20 + 1);
    expect(lines[lines.length - 2]?.length).toBeLessThan(260);
    expect(lines[lines.length - 1]).toContain("6 more lines");
  });

  it("wraps a long heading whole instead of clipping the command", () => {
    const command =
      "cd ~/projects/tech/programmers/vau-lang; let all = (open --raw prototypes/mini.vau | lines); for n in [431 438 444 450 458] { print $n }";
    const entry = entryOf({
      command,
      body: ["431: #t"],
      startedAt: 0,
      durationMs: 12_000,
    });
    const lines = plain(layoutCard([entry], 80, theme)).join(" ");

    expect(lines).not.toContain("…");
    expect(lines.split(/\s+/).join(" ")).toContain(
      command.split(/\s+/).join(" "),
    );
    expect(lines).toContain("Elapsed 12.0s");
  });

  it("keeps the mode label ahead of its target", () => {
    const head = plain(
      layoutCard(
        [
          entryOf({
            label: "describe",
            command: "where",
            body: ['(name "where")'],
          }),
        ],
        80,
        theme,
      ),
    );

    expect(head[0]).toContain("describe  where");
  });

  it("drops the timing below the head when the width cannot hold both", () => {
    const entry = entryOf({
      label: "ls",
      command: "ls",
      body: ["a"],
      startedAt: 0,
      durationMs: 1200,
    });
    const thin = plain(layoutCard([entry], 14, theme));
    const wide = plain(layoutCard([entry], 60, theme));

    expect(thin[0]?.trim()).toBe("ls");
    expect(thin.some((line) => line.trim() === "Elapsed 1.2s")).toBe(true);
    expect(wide[0]).toContain("ls");
    expect(wide[0]?.trimEnd().endsWith("Elapsed 1.2s")).toBe(true);
  });
});
