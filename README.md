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

nu-pi corrects a 'bashism' as thinly as possible, so your agent writes readable Nu. A tool result comes back as rich nuon, not a wide table.

Other pi extensions swap the bash tool for Nushell, but not cleanly. nu-pi adds hints, and it answers a shell word with the nu command that does the same work. Your agent writes Nu, and stops translating Bash.

## Install
1. You'll need [Nu](https://www.nushell.sh/book/installation.html) and [Pi](https://pi.dev/)
2. `pi install npm:nu-pi`

Adds `nu`, but leaves bash in place. To keep only Nushell, change your Pi config:

```json
{ "defaultTools": ["read", "edit", "write", "nu"] }
```

## Usage
- `nu` runs one Nushell line. The answer holds its value.
- `mode: check` shows what a line means. It does not run the line.
- `mode: outline` reads a path as rows.
- `mode: describe` asks the scope about one name.
- `keep: <name>` stores a line. A later call writes the name, and the line runs.

## Env Vars
- `NU_PI_USER_CONFIG`
- This release still reads `PI_NU_USER_CONFIG`.

## Credits
Credit to Shelton louis [@louiss0](https://github.com/louiss0) for [Pi bash tooljack-nu](https://pi.dev/packages/@code-fixer-23/pi-bash-tooljack-nu), my addition is mostly realizing we don't even need to lie about Bash for passable LLM scripts.
