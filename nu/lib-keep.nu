# Save one line as a named jet for the agent.
export def keep [name: string, line: string] {
    if not ($name =~ '(?i)^[a-z][a-z0-9-]*$') {
        error make { msg: $"A jet name is one word of letters, digits and dashes. `($name)` is not." }
    }

    if ($line | str trim) == "" {
        error make { msg: "A jet needs a line to keep." }
    }

    let primary = ($env.NU_PI_JETS? | default "")
    let target = if $primary == "" { ($env.PI_NU_JETS? | default "") } else { $primary }

    if $target == "" {
        error make { msg: "Set `NU_PI_JETS` to save a jet." }
    }

    let path = ($target | path expand)
    let parent = ($path | path dirname)

    if not ($parent | path exists) {
        mkdir $parent
    }

    let jet = {
        name: $name
        at: (((date now | into int) // 1_000_000))
        by: "agent"
        cwd: ($env.PWD | into string)
        text: $line
    }

    (($jet | to json -r) + (char nl)) | save --append $path

    { jet: $name, line: $line }
}
