# Claude resume of a prompt that quotes the sign-in footer

Claude Code 2.1.358, 250 columns × 50 rows, asciinema v2. Both files resume the
same session with an isolated home and a closed loopback port for the API; no
request is made. Its only prompt is the two lines `Why does the terminal say` /
`Not logged in · Run /login`, answered with
`⎿  Not logged in · Please run /login`. The second line of the prompt is a row
of its own in the transcript.

- `signed_in.cast`: resumed with a dummy API key. No sign-in footer.
- `signed_out.cast`: resumed without credentials. The CLI also draws the footer
  `Not logged in · run /login` at the right end of the row above the composer.

The recordings end before the CLI is closed.
