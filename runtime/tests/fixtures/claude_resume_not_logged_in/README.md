# Claude resume while signed out

Claude Code 2.1.322, 250 columns × 50 rows, `claude --resume` of a session whose
earlier turns were answered with `⎿  Not logged in · Please run /login`. The
first seven output events are kept with their timestamps and event boundaries.
The replayed submitted instructions and banner worktree path contain synthetic
text with the original cursor geometry. The later 120-column repaint is dropped
because casts record no resize.

- 0.40s: the replay paints both historical credential banners and an idle `❯`
  composer.
- 10.36s: the running CLI paints the live footer `Not logged in · Run /login`
  on the bypass-permissions line, which proves that the replayed banner is
  current.
