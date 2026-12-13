# nu-pi

<img width="1558" height="395" alt="image" src="https://github.com/user-attachments/assets/c1b423d1-161b-4c36-b3d3-839ac4ff9bb1" />

```text
nu:11  run  pnpm test && pnpm lint
(problem bashism
  (hint "Nushell joins commands with `;`, not `&&`.")
  (line "pnpm test ; pnpm lint"))
```
Agent generated Bash is annoying to read and reason about, however, LLMs do reasonably well at adjusting their actions when they learn by osmosis in a session.

Pi-nu supports this process, correcting 'bashism' moments as thinly as possible so your agent writes human-readable Nu & tool results use rich, non-tabular output (nuon).

Other pi extension can swap the bash tool for Nushell, but do not do so cleanly. By adding line sources (ie sh:, py:, nu:, show, text) and hints, your agent writes Nu by osmosis and stops translating Bash.

## Install

1. You'll need [Nu](https://www.nushell.sh/book/installation.html) and [Pi](https://pi.dev/)
2. `pi install npm:nu-pi`

Adds `nu`, but leaves bash in place. To keep only Nushell, change your Pi config:

```json
{ "defaultTools": ["read", "edit", "write", "nu"] }
```

## Credits

Credit to Shelton louis [@louiss0](https://github.com/louiss0) for [Pi bash tooljack-nu](https://pi.dev/packages/@code-fixer-23/pi-bash-tooljack-nu), my addition is mostly realizing we don't even need to lie about Bash for passable LLM scripts.
