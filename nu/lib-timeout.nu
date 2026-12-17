# Stop a call after that many seconds: `timeout 120s <line>`.
export def --wrapped timeout [...args: string] {
    "(problem usage" + (char nl) + '  (say "Use `timeout <seconds>s <line>`.")' + (char nl) + ")"
}
