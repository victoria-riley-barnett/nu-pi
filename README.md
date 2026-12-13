# nu-pi

<img width="1558" height="395" alt="image" src="https://github.com/user-attachments/assets/c1b423d1-161b-4c36-b3d3-839ac4ff9bb1" />

```text
nu:11  run  pnpm test && pnpm lint
(problem bashism
  (hint "Nushell joins commands with `;`, not `&&`.")
  (line "pnpm test ; pnpm lint"))
```
Agent generated Bash is annoying to read and reason about, however, LLMs do reasonably well at adjusting their actions when they learn by osmosis in a session.

Pi-nu supports this process, correcting 'bashism' moments as thinly as possible so your agent writes human-readable Nu. Values render as Nu writes them: a table as a table.

## Install

```bash
pi install npm:@victoria-rb/pi-nu
```

Needs Nushell 0.117 or newer on `PATH`.

Adds `nu` and leaves bash in place. To keep only the Nu tool:

```json
{ "defaultTools": ["read", "edit", "write", "nu"] }
```
## Credits

Credit to Shelton louis [@louiss0](https://github.com/louiss0) for [Pi bash tooljack-nu](https://pi.dev/packages/@code-fixer-23/pi-bash-tooljack-nu), my addition is mostly realizing we don't even need to lie about Bash for passable LLM scripts.
