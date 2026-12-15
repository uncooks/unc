# Claude `/usage` while signed out

Claude Code 2.1.346, 250 columns × 50 rows, asciinema v2. Recorded with the
probe's arguments, a cleared environment and a fresh config directory seeded
only with onboarding and workspace trust for `/tmp/usage-probe/project`: no
credentials. An expired OAuth login renders the same frames, because Claude
discards the tokens it cannot refresh.

The first frames draw the banner (`Opus 5.5 · API Usage Billing`) and the
footer `⏵⏵ bypass permissions on … · Not logged in · Run /login` at the far
right of its line. The single `"i"` event at 3.01 s is the probe's `/usage\r`
write. Claude then opens Settings on its Usage tab with the tab row
`Settings  Status   Config   Usage   Stats`, a `Session` cost section and no
quota labels; opening the panel erases the footer. The screen stays unchanged
until the recording ends.
