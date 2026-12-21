# nu-pi
<img width="1558" height="395" alt="image" src="https://github.com/user-attachments/assets/c1b423d1-161b-4c36-b3d3-839ac4ff9bb1" />

```text
nu:11  run  pnpm test && pnpm lint
(problem bashism
  (hint "Join commands with `;`, not `&&`.")
  (line "pnpm test ; pnpm lint")
)
```
Agent generated Bash is annoying to read and reason about, however, LLMs do reasonably well at adjusting their actions when they learn by osmosis in a session.

nu-pi corrects a 'bashism' (a parse refusal) as thinly as possible, so your agent writes readable Nu. A tool result comes back as a nuon table displayed in Pi alongside a short line summary inferred by nu-pi. Our parsing strategy allows the tool summary and other pi chrome to be generated on demand and stay in Pi, recording only nuon to session transcripts.

Other pi extensions swap the bash tool for Nushell, but not cleanly. nu-pi adds hints, reconstructs tables cleanly, and raises the semantics of Nu for your agent so they can stop translating Bash.

## Install
1. You'll need [Nu](https://www.nushell.sh/book/installation.html) 0.117+ and [Pi](https://pi.dev/)
2. `pi install npm:nu-pi`

Adds `nu`, but leaves bash in place. To keep only Nushell, change your Pi config:

```json
{ "defaultTools": ["read", "edit", "write", "nu"] }
```

## Usage
- `mode: run` (default) runs `command` in Nushell.
- `mode: check` parses `command` without running it.
- `mode: outline` reads the `target` path as structured rows.
- `mode: describe` inspects the `target` name, or lists the scope.
- `mode: keep` stores `command` as the jet `keepName`.
- `timeout` (seconds) stops the call after that time.
- A `!` line in Pi also runs in Nushell. Pi still labels its errors `Bash command failed`.
- If a session folder moved, a leading `cd` resolves against the old folder. Other calls refuse with a clear message.

## Answer shape
The model gets one answer. A Nu value stays nuon. Bytes a command prints come back as one nuon string with literal line breaks. A note appears only when the call has something to report: `(problem bashism …)`, `(problem truncated (path "cards/12.txt") …)`, `(problem timeout …)`, `(problem exit (code 1))`.

The call row, the brief, the preview and `Elapsed …` are display only. One idea of time shows on the card: `Elapsed …`. The timeout appears only in a timed-out result.

## Env Vars
- `NU_PI_MAX_LINES`: max output lines injected into model context (default 80).
- `NU_PI_MAX_BYTES`: max output bytes injected into model context (default 8192).
- `NU_PI_USER_CONFIG`
- This release still reads `PI_NU_USER_CONFIG`.

## Credits
Credit to Shelton louis [@louiss0](https://github.com/louiss0) for [Pi bash tooljack-nu](https://pi.dev/packages/@code-fixer-23/pi-bash-tooljack-nu), my addition is mostly realizing we don't even need to lie about Bash for passable LLM scripts and extending Nu's parsing into Pi.
