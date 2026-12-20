# Show nu-pi help.
export def nupi [topic?: string] {
    let lines = [
        "shell commands: outline <path>, check <line>, keep <name> <line>, recall <id>, nupi"
        "pi tool fields: mode (run, check, outline, describe, keep), command, target, keepName, timeout"
        "examples: ls | select name | to md; open --raw README.md | lines | first 3; cd /tmp"
    ]

    let key = ($topic | default "" | str lowercase | str trim)

    if $key == "" or $key == "help" {
        $lines | str join (char nl)
    } else if $key in ["commands" "shell"] {
        $lines.0
    } else if $key in ["modes" "fields" "pi" "tools"] {
        $lines.1
    } else if $key == "examples" {
        $lines.2
    } else {
        $"No nupi topic `($topic)`. Topics: commands, modes, examples."
    }
}

# Show nu-pi help.
export def "nu-pi" [topic?: string] {
    nupi $topic
}
