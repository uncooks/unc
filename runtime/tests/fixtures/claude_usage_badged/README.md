# Claude `/usage` with badged rows

Claude Code 2.1.358 signed in to a subscription, 250 columns × 50 rows,
asciinema v2. The single `"i"` event at 4.05 s is the probe's `/usage\r`
write.

The panel opens with two rows, `Current session · 2x` (18% used) and
`Current week (all models) · 2x` (5% used), above `Refreshing usage…`: these
rows are cached. The frame at 4.55 s drops that line and adds the third row,
`Current week (Fable)` (0% used), which carries no badge. The rows and their
reset lines are as Claude drew them.

The working directory, prompt suggestion, notices, usage breakdown and MCP and
subagent names are synthetic text of the same width.
