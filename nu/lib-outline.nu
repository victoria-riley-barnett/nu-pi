# The outline of a path: a folder's rows, or a file's structure.
export def outline [path?: string] {
    let target = ($path | default ".")

    if not ($target | path exists) {
        error make { msg: $"path not found: ($target)" }
    }

    if ($target | path type) == "dir" {
        __outline_dir $target
    } else {
        __outline_file $target
    }
}

def __outline_size [bytes: int] {
    if $bytes < 1024 {
        $"($bytes)b"
    } else if $bytes < 1048576 {
        $"($bytes / 1024 | math round)kb"
    } else {
        $"($bytes / 1048576 | math round --precision 1)mb"
    }
}

def __outline_dir [path: string] {
    let entries = (ls --all $path | each {|entry|
        let is_dir = ($entry.type == "dir")
        let name = ($entry.name | path basename)
        let date = (try { $entry.modified | format date "%Y-%m-%d" } catch { "1970-01-01" })
        let size_text = (try { __outline_size ($entry.size | into int) } catch { "0b" })

        {
            kind: (if $is_dir { "dir" } else { "file" }),
            name: (if $is_dir { $"($name)/" } else { $name }),
            note: (if $is_dir { $date } else { $"($size_text) ($date)" }),
        }
    } | sort-by name)

    let total = ($entries | length)
    let rows = (if $total > 60 { $entries | first 60 } else { $entries })

    if $total > 60 {
        $rows | append { kind: "text", name: $"… ($total - 60) more", note: "" }
    } else {
        $rows
    }
}

def __outline_first_match [line: string, patterns: list<string>] {
    let first = ($line | parse --regex ($patterns | get 0) | first)
    let second = (if $first != null { $first } else { $line | parse --regex ($patterns | get 1) | first })
    let third = (if $second != null { $second } else { $line | parse --regex ($patterns | get 2) | first })

    if $third != null {
        $third
    } else {
        $line | parse --regex ($patterns | get 3) | first
    }
}

def __outline_file [path: string] {
    let text = (try {
        let raw = (open --raw $path)
        let kind = ($raw | describe)

        let decoded = if ($kind | str starts-with "string") {
            $raw
        } else if ($kind | str starts-with "binary") {
            $raw | decode utf-8
        } else {
            ""
        }

        if ($decoded | str length) > 262144 {
            $decoded | str substring 0..<262144
        } else {
            $decoded
        }
    } catch { "" })

    let lines = (if $text == "" { [] } else { $text | split row (char nl) })

    let found = ($lines | enumerate | each {|item|
        let line = $item.item
        let at = (($item.index + 1) | into string)
        let heading = ($line | parse --regex '^(?<marks>#{1,6})\s+(?<name>.*)$' | first)

        if $heading != null {
            {
                span: $at,
                kind: "heading",
                name: ($heading.name | str trim),
                note: $"($heading.marks | str length) deep",
            }
        } else {
            let org = ($line | parse --regex '^(?<marks>\*{1,6})\s+(?<name>.*)$' | first)

            if $org != null {
                {
                    span: $at,
                    kind: "heading",
                    name: ($org.name | str trim),
                    note: $"($org.marks | str length) deep",
                }
            } else {
                let defined = (__outline_first_match $line [
                    '^\s*(?:export\s+)?def\s+(?<name>[^\s\[{\(]+)'
                    '^\s*(?:export\s+)?(?:async\s+)?function\s+(?<name>[^\s<\{\(]+)'
                    '^\s*(?:export\s+)?(?:type|interface|class|struct|enum)\s+(?<name>[^\s<\{\(]+)'
                    '^\s*(?:export\s+)?(?:const|let|var)\s+(?<name>[^\s=:]+)'
                ])

                if $defined != null {
                    { span: $at, kind: "def", name: ($defined.name | default ""), note: "" }
                } else {
                    let module = ($line | parse --regex '^\s*(?:export\s+)?module\s+(?<name>[^\s\{]+)' | first)

                    if $module != null {
                        { span: $at, kind: "use", name: ($module.name | default ""), note: "module" }
                    } else {
                        let used = ($line | parse --regex '^\s*(?:export\s+)?use\s+(?<name>.+)$' | first)

                        if $used != null {
                            { span: $at, kind: "use", name: ($used.name | str trim), note: "" }
                        } else {
                            null
                        }
                    }
                }
            }
        }
    } | where {|row| $row != null })

    let rows = (if ($found | length) > 0 {
        $found
    } else {
        let first_line = ($lines | where {|line| ($line | str trim) != ""} | first)
        let first_text = (if $first_line == null { "" } else { $first_line | str trim | str substring 0..<80 })
        [{ span: "1", kind: "text", name: $first_text, note: "" }]
    })

    if ($rows | length) > 60 {
        let shown = ($rows | first 60)
        $shown | append { span: "", kind: "text", name: $"… ($rows | length) - 60 more", note: "" }
    } else {
        $rows
    }
}
