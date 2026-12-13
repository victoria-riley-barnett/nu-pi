# nu-pi

<img width="1558" height="395" alt="image" src="https://github.com/user-attachments/assets/c1b423d1-161b-4c36-b3d3-839ac4ff9bb1" />

```text
nu:11  run  pnpm test && pnpm lint
(problem bashism
  (hint "Nushell joins commands with `;`, not `&&`.")
  (line "pnpm test ; pnpm lint"))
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

## Your own config

`NU_PI_USER_CONFIG` names a nu config to load before nu-pi's rules. An empty value turns it off. This release still reads `PI_NU_USER_CONFIG`.

## Tests

Every spec asks the world a question: does `nu` accept this line, does the card land on disk, does the process stop. A test that restates this repo's source earns nothing, so the repo keeps none. The name marks the claim: `*.outside.spec.ts`.

```console
$ pnpm test
```

`nu` must be on PATH. The suite spawns the real binary and takes about 2 s.

A recorded answer is not a test here. The parser is a choice the source states; only a live `nu` answers for it. The specs stay out of the published tarball, so a package user gets code, not tests.

## Credits

Credit to Shelton louis [@louiss0](https://github.com/louiss0) for [Pi bash tooljack-nu](https://pi.dev/packages/@code-fixer-23/pi-bash-tooljack-nu), my addition is mostly realizing we don't even need to lie about Bash for passable LLM scripts.
