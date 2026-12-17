# Parse a Nu line without running it.
export def check [...line: string] {
    let source = ($line | str join " " | str trim)

    if $source == "" {
        return "(problem usage\n  (say \"A check needs a line.\")\n)"
    }

    let parsed = (try { ast $source --json } catch { null })

    if $parsed == null {
        return {
            ok: false,
            source: $source,
            count: 0,
            statements: [],
            errors: ["could not parse source"],
            writes: [],
            paths: [],
        }
    }

    let block = (try { $parsed.block | from json } catch { null })
    let pipelines = if $block == null { [] } else { $block.pipelines | default [] }
    let statements = ($pipelines | each {|pipeline|
        $pipeline.elements
        | default []
        | each {|element|
            let span = ($element.expr?.span? | default {})
            $span.span_source? | default ""
        }
        | where {|text| $text != "" }
        | str join " | "
    })

    let raw_error = ($parsed.error? | default "null")
    let error_kind = ($raw_error | describe)
    let errors = if $error_kind == "string" and ($raw_error in ["" "null"]) {
        []
    } else if $error_kind == "string" {
        let detail = (try { $raw_error | from json } catch { null })
        let detail_cols = if $detail == null { [] } else { $detail | columns }
        if $detail != null and ("LabeledErrorWithHelp" in $detail_cols) {
            let entry = $detail.LabeledErrorWithHelp
            let head = $"($entry.error): ($entry.label)"
            if (($entry.help? | default "") | str length) > 0 {
                [$"($head) ($entry.help)"]
            } else {
                [$head]
            }
        } else {
            [$raw_error]
        }
    } else {
        [$raw_error]
    }

    let tokens = (try { ast $source --flatten --json | from json } catch { [] })
    let path_shapes = [shape_filepath shape_directory shape_globpattern]
    let paths = (try {
        $tokens
        | where {|row| ((($row | get -o shape) | default "") in $path_shapes) }
        | get -o content
        | where {|text| $text != null and $text != "" }
        | uniq
    } catch { [] })
    let write_pattern = '^\s*(?<cmd>rm|rmdir|mv|cp|mkdir|touch|truncate|save)\s+(?<target>\S+)'
    let writes = (try {
        $source
        | parse --regex $write_pattern
        | each {|row| $"($row.cmd) ($row.target)" }
        | uniq
    } catch { [] })

    {
        ok: (($errors | length) == 0),
        source: $source,
        count: ($pipelines | length),
        statements: $statements,
        errors: $errors,
        writes: $writes,
        paths: ($paths | uniq),
    }
}
