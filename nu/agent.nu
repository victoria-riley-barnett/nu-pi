# Config for one agent call: pi runs `nu --config <this file> -c '<command>'`.
# One value renders once, as text or NUON: no colour, no box tables.
$env.config.use_ansi_coloring = false
$env.config.error_style = "short"
$env.config.table.mode = "none"
$env.config.footer_mode = "never"
$env.config.show_banner = false

use lib-outline.nu *
use lib-check.nu *
use lib-keep.nu *
use lib-timeout.nu *
use lib-nupi.nu *

# The bytes a lone hex literal stands for, or null. `first` slices an external's
# byte stream into bytes, and `to nuon` writes those bytes as `0x[…]`.
def __hex_bytes [text: string] {
    let body = ($text | str trim | str replace --regex '^0x\[' '' | str replace --regex '\]$' '')

    if $body =~ '^[0-9A-Fa-f]{2}( ?[0-9A-Fa-f]{2})*$' {
        $body | str replace --all ' ' '' | decode hex
    } else {
        null
    }
}

# `nu -c` starts a new shell, so record where `cd` left us for the next call.
# The old name stays: a script may have been written against it.
def __save_cwd [] {
    let state = ($env.NU_PI_CWD_STATE? | default $env.PI_NU_CWD_STATE?)

    if $state != null {
        try { $env.PWD | path expand | save --force $state } catch { null }
    }
}

# Renders one value as text or NUON. The display hook uses it for the last value
# of a single-statement call, and the tool calls it once per statement.
# A long list renders as one row per line, so the line budget can cut it: a
# single wide line would slip under the byte limit and cost the model thousands
# of tokens it never asked for.
def __show [] {
    let x = $in
    let t = ($x | describe)

    if $t == "nothing" {
        null
    } else if ($t | str starts-with "binary") or $t == "byte stream" {
        # nu would print `0x[...]`, which is honest and useless. Decoded lossily, a screenshot, a lock file or a
        # grep over a mixed tree still answers; the count says how much of it was not text.
        let b = (try { $x | into binary } catch { $x })
        $"($b | decode utf-8)(char nl)[($b | bytes length) bytes were not text]"
    } else if ($t | str starts-with "string") {
        let bytes = (__hex_bytes $x)

        if $bytes == null {
            $"($x)"
        } else {
            $"($bytes | decode utf-8)(char nl)[($bytes | bytes length) bytes of hex, read as text]"
        }
    } else if ($t | str starts-with "list<string") {
        $x | str join (char nl)
    } else if ($t | str starts-with "table<") {
        # A table reads as a table: one row a line, columns aligned, no borders.
        $x | table | lines | each {|line| $line | str trim --right } | str join (char nl)
    } else if ($t | str starts-with "list<") {
        let rows = (try { $x | collect } catch { $x })

        if ($rows | length) > 20 {
            $rows | each {|item| $item | to nuon } | str join (char nl)
        } else {
            $x | to nuon
        }
    } else {
        try { $x | to nuon } catch { $x | table | to text }
    }
}

# One answer again, by the id its call printed: `recall 7`.
# A card is the handle an answer carries, so an old answer costs nothing until a
# later call asks for it. The value is the card's lines, so a verb narrows it
# before the bytes come back: `recall 7 | first 20`, `recall 7 | where $it =~ x`.
# `recall 7 --raw` gives the whole text back instead.
def recall [id: int, --raw (-r)] {
    let dir = ($env.NU_PI_CARDS? | default ($env.PI_NU_CARDS? | default ""))

    if $dir == "" {
        return ("(problem usage" + (char nl) + "  (say \"Set `NU_PI_CARDS` to read cards.\")" + (char nl) + ")")
    }

    let n = ($id | into string)
    let name = ($n + ".txt")
    let path = ($dir | path join $name)

    if not ($path | path exists) {
        let shown = ("cards/" + $name)
        let body = ("(problem missing" + (char nl) + "  (path " + (char dq) + $shown + (char dq) + ")" + (char nl) + ")")
        return $body
    }

    if $raw {
        return (open --raw $path)
    }

    let text = (open --raw $path)

    # A card that holds one JSON value parses, so `recall 7 | get name` works.
    if ($text | str trim | str substring 0..<1) in ["{" "["] {
        return ($text | from json)
    }

    # A list prints its own addresses, so a slice says where in the card it sits.
    $text | lines
}

$env.config.hooks.display_output = {||
    __save_cwd

    $in | __show
}
