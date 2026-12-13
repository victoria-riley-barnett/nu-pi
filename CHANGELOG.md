# Changelog

## [2.1.0] - 2026-12-13

Each hint names one habit, and each repair gives a line that `nu` runs.

### Fixed

- The tool rewrites `2>/dev/null` and `2>&1 |` to `do -i { … }` for an internal
  command, which cannot redirect stderr. For a program, it writes `err>` and
  `out+err>|`.
- The tool rewrites `2>$null` to `/dev/null`. `nu` has no `$null` value.
- The tool no longer refuses `echo`. `nu` has `echo`, and `print` returns no
  value to a pipe.
- The tool gives `1>` a hint that names stdout, and gives `2>` a hint that
  names stderr.
- `check` repairs a habit as `run` does. A check and a run give the same answer
  for one line.
- The tool names two cases for an exit code 1 with no output: a search that
  found nothing, and a command that failed.
- The tool adds one line to a byte answer. The line names `lines`, which gives
  the rows.

### Added

- The tool refuses four more bash forms: `$x = 1`, `$x?.b`, `=~ -i`, and
  `sleep` with no unit.
- The tool reports the error, not the earlier deprecation warning.
  `(problem nu …)` keeps the sentence that `nu` printed.

### Tests

- The suite holds 89 tests. Each test asks a real `nu`, the disk, or a process
  for the answer. The file name shows the rule: `*.outside.spec.ts`.

## [2.0.4] - 2026-12-12

The npm name is `nu-pi`, unscoped. The readme is the repository's readme.

## [2.0.3] - 2026-12-11

The readme is the repository's readme. No npm description. The licence names
the upstream copyright line beside this one's.

## [2.0.2] - 2026-12-11

Documentation only. The same facts, in fewer words.

## [2.0.1] - 2026-12-11

Documentation only. The install lines name the npm package and a checkout, not
one machine's path.

## [2.0.0] - 2026-12-11

The `nu` tool: one Nushell line, answered as a value.

### Added

- `run`, `check`, `outline` and `describe` modes, plus `keep` for a line you
  call by name later.
- A journal and a card for every call. `recall <id>` reads a card as lines.
- A `(problem <kind> ...)` value for a line that cannot mean anything. The
  value carries the repair when nu names one.
- A saved working directory, so a `cd` reaches the next call.
- A table answer reads as a table: one row a line, columns aligned.
- One repair per bash habit, with the line to copy.
- A tool row drawn the way pi draws its own shell: the call as the title, the
  answer under it, and the id alone for `recall`.

### Changed

- The package adds one tool and removes none. Name `nu` in your tool setting to
  make it the only shell; then a `!` line runs nu too.
- A `!` line reads the same cards and the same saved directory as a call.

### Packaging

- The package declares the `pi-package` keyword, its `files`, and the host
  packages as peers with a `*` range.
- No runtime dependency: the tool uses pi's own output bounds.
- The default dev dependency is pi 1.9.1.
