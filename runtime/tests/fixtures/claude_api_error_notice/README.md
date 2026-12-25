# Claude `∷ API Error` notices

Claude Code 2.1.358, 250 columns × 50 rows, asciinema v2. Recorded against a
local stub that answers every request with HTTP 500, 529 or 402, with a fresh
config directory, retries off and a dummy key. Each session types `continue`
once.

Claude draws the failure as `∷ API Error: …` (U+2237) under the prompt and
returns to an empty composer. It names the gateway in the 500 and 529 texts
because of the stub's base URL; its port is replaced by `18080`. The recordings
end before the CLI is closed.
