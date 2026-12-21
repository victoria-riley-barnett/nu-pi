/**
 * Outside fact: the answer comes from outside this repo — the width pi hands a
 * card, and the terminal cell each character takes.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

import {
  blankEntry,
  type CardTheme,
  displayLine,
  layoutCard,
  type NuEntry,
} from "./entry";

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

  it("keeps escape sequences and control bytes out of every card row", () => {
    const entry = entryOf({
      label: "ls",
      command: "ls \x1b[2J\x07\x00",
      brief: "Run \x1b[31mls\x1b[0m.",
      body: [
        "ok \x1b[31mred\x1b[0m text",
        "zero\x00 nul\x08 bs",
        "a\tb",
        "osc\x1b]8;;https://example.com\x07link\x1b]8;;\x07",
      ],
      startedAt: 0,
      durationMs: 1200,
    });
    const lines = layoutCard([entry], 60, theme);
    const text = lines.join("\n");

    expect(text).toContain("Run ls.");
    expect(text).toContain("ok red text");
    expect(text).toContain("zero nul bs");
    expect(text).toContain("a       b");
    expect(text).toContain("osclink");
    for (const line of lines) {
      const bad = Array.from(line).filter((char) => {
        const code = char.codePointAt(0) ?? 0;

        return (
          (code < 0x20 && code !== 0x0a) ||
          code === 0x7f ||
          (code >= 0x80 && code <= 0x9f)
        );
      });

      expect(bad).toEqual([]);
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  it("splits a multi-line body element into rows and counts the preview", () => {
    const body = Array.from(
      { length: 24 },
      (_, index) => `row ${index}\nnext ${index}`,
    ).join("\n");
    const lines = plain(
      layoutCard([entryOf({ command: "ls", body: [body] })], 60, theme),
    );

    expect(lines).toContain("   row 0");
    expect(lines).toContain("   next 0");
    expect(lines).toHaveLength(1 + 20 + 1);
    expect(lines[lines.length - 1]).toContain("28 more lines");
  });

  it("omits an empty brief instead of repeating the call name", () => {
    const lines = plain(
      layoutCard(
        [entryOf({ command: "^rg x", brief: "", about: "`rg`.", body: ["x"] })],
        60,
        theme,
      ),
    );

    expect(lines[0]).toContain("^rg x");
    expect(lines.join("\n")).not.toContain("`rg`");
  });

  it("shows an external program once, without the caret marker", () => {
    const rg = plain(
      layoutCard(
        [
          entryOf({
            label: "rg",
            command: "^rg -a -n needle /tmp/blob.bin",
            body: ["x"],
          }),
        ],
        60,
        theme,
      ),
    );
    const path = plain(
      layoutCard(
        [
          entryOf({
            label: "floor/target/vau",
            command: "^floor/target/vau --root . --steps",
            body: ["x"],
          }),
        ],
        60,
        theme,
      ),
    );

    expect(rg[0]?.trim()).toBe("rg  -a -n needle /tmp/blob.bin");
    expect(path[0]?.trim()).toBe("floor/target/vau  --root . --steps");
  });

  it("cleans one display line of escape sequences and controls", () => {
    expect(displayLine("a \x1b[31mred\x1b[0m b")).toBe("a red b");
    expect(displayLine("x\x1b]0;title")).toBe("x");
    expect(displayLine("a\rb\nc")).toBe("a b c");
    expect(displayLine("\x9b31mc1\x9b0m")).toBe("c1");
    expect(displayLine("a\x1b]8;;u\x1b\\link\x1b]8;;\x1b\\b")).toBe("alinkb");
    expect(displayLine("a\x9dosc\x9cb")).toBe("ab");
    expect(displayLine("a\u202eb\u2066c")).toBe("abc");
  });

  it("sanitizes outside text before adding its own colors", () => {
    const marked: CardTheme = {
      ...theme,
      bg: (color, text) => `<${color}>${text}</${color}>`,
    };
    const lines = layoutCard(
      [
        entryOf({
          command: "echo x",
          body: ["raw\x1b[2J\x07bytes"],
        }),
      ],
      40,
      marked,
    );
    const text = lines.join("\n");

    expect(text).toContain("<toolSuccessBg>   rawbytes");
    expect(text).not.toContain("\x1b");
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
