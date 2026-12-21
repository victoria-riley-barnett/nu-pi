# Extent of nu-pi (2.6.0, locked)

## Intent
One Nushell tool for pi. Correct Bash habits and give the model clean Nu results. Reduce what goes back to the provider while the agent gets better at Nu.

## In scope
- One tool, `nu`. Five modes: `run`, `check`, `outline`, `describe`, `keep`. Optional `timeout` in seconds.
- `cd` persists. A stale cwd gives a clear refusal.
- A parse refusal becomes `(problem …)` with a hint and the Nu line. This applies to model calls and `!` lines.
- Output cap: 80 lines and 8 KB by default. Every mode answers inside this cap. A long answer keeps its two ends.
- Full display text stays as a card in the state dir. `recall <id>` reads it back.
- One card per call. The card shows the brief, the call row, the preview and `Elapsed …`.
- Journal, jets (`keep`), `recall`, `nupi`.

## Out of scope
- No Bash translation. Refuse, hint, stop.
- No type checker or language server. `outline` and `describe` read what Nu reports.
- No output formatter beyond `to nuon`.
- No sandbox or policy layer beyond the timeout.
- No new summaries or prose.

## Answer shape
Two channels, one source of truth:
- Model channel: the tool result text. A Nu value is nuon. Bytes a command prints become one nuon string. A note appears only when the call has something to report.
- Display channel: `details.body`. The card draws this text. It never goes to the provider.
- The answer does not repeat the call. The call lives in the card head.

## Invariants
1. One idea of time: the card head shows `Elapsed …` only. The timeout appears only in a timed-out result.
2. Every answer, in every mode, passes one line and byte cap.
3. `outline` keeps its own row cap before the injected cap.
4. A fix needs a crash, data loss, or a wrong exit status. A fix is done only when a spec pins it.
5. No new surface until vau subsumes nu-pi.
