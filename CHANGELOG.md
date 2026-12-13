# Changelog

## [2.1.0] - 2026-12-13

A habit names its own case, and a repair is a line `nu` runs.

### Fixed

- An internal command has no stderr redirect. `2>/dev/null` and `2>&1 |` answer
  `do -i { … }`, and a `^program` keeps `err>` and `out+err>|`.
- `2>$null` maps to `/dev/null`, because `$null` is no value.
- The `echo` habit is gone: `nu` has `echo`, and `print` returns nothing to a
  pipe.
- `1>` and `2>` name their own word, so each hint is true.
- `check` repairs a habit as `run` does, so one line gets one answer.
- Exit 1 with no output names two readings: a search that matched nothing, and
  a command that failed.
- A byte answer names `lines`, the read that gives rows.

### Added

- Habits for `$x = 1`, `$x?.b`, `=~ -i` and a `sleep` without a unit.
- An error outranks a deprecation warning, and `(problem nu …)` keeps the
  sentence `nu` printed.

### Tests

- One lane, and it asks the world: 89 tests, each a real `nu`, the disk, or a
  process. The name says so: `*.outside.spec.ts`.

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
