# Claude split paste

The first eight output events of a Claude Code 2.1.266 session. The workspace path and visible pasted suffix contain synthetic text. Each file is a delta and requires all preceding files.

- `0000.bin` through `0005.bin` establish the empty composer.
- `0006.bin` displays `[Pasted text #1 +12 lines]`.
- `0007.bin` appends the raw suffix starting at byte 2048 of a 2425-byte input. The complete input contains 16 newlines.

The partial placeholder is valid syntax. Only framing the input prevents that partial paste from becoming eligible for submission. The replay tests document both screen states; `claude_paste_delivery` tests framing and complete-message delivery.
