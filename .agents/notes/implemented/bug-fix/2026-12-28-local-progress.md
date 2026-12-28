# Keep progress out of replies on the local branch

Implemented locally · English | [中文](2026-12-28-local-progress.zh.md)

## Scope

The private build restores per-item progress separation for external harnesses with explicit commentary. Progress keeps the native message IDs, original block positions and text in `replayState.progress`. Handoff export can reconstruct it. The normal answer, its copy action and the digest use the reply text. Existing sessions and global DSH preferences stay untouched.

## Cases

- When a second distinct, nonempty Codex final answer supersedes a pending final in the same turn, the earlier item becomes progress. A duplicate ID or empty replacement cannot displace a valid answer.
- An ACP redirect explicitly continues the turn. Its preceding narration can be progress even without a tool call. When a turn has no other answer and no continuation, the projector keeps its only text readable.
- DSH keeps work open around interleaved user input. In a completed steered turn with an answer, the first progress row hosts one disclosure shared by all progress rows in the loaded turn. Expanding restores each row in place. The control leaves the user input, tool rows and answer alone. Other turns retain DSH's normal disclosure behavior. Live, failed and interrupted work stays readable.

The extra disclosure uses Chat's process presentation and the ordered per-turn node collection. Recheck the assembler and UI tests when changing DSH versions. The change is local to Together and independent of the quota ring.
