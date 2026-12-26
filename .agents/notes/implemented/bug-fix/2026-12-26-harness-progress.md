# Separate external-harness progress from the final answer

Implemented · English | [中文](2026-12-26-harness-progress.zh.md)

## Problem

External harnesses that report explicit `commentary` updates — including Codex (`agentMessage.phase === 'commentary'`) and ACP routes such as Antigravity (which flush commentary before tool calls and steering redirects) — persisted those progress lines as ordinary text blocks. In Codex, several items could also share one DSH step so copying the closing answer included earlier progress. Under the default "keep all replies" preference, pre-tool commentary stayed outside the collapsed work steps.

## Behavior

The projector identifies explicit `phase: 'commentary'` items across federated harnesses before combining them, streaming each text item at its own block index. When the step also contains a tool call or reply text, the projector stores progress in `source.replayState.progress` with each native ID and original block index (and reads legacy `codexProgress` records without migration). The normal message retains the answer, reasoning, tool calls and usage. A step with only commentary keeps its text so an interrupted, steered, or incomplete answer remains readable.

Together registers a `conversation.chat.node` (`federated-harness-progress`) with `groupTree: 'process'` for `federated/*` assistant messages. DSH controls folding, expansion and interruption. When a tool-call step has reasoning before commentary (as Antigravity emits), progress anchors between the reasoning block and its following tool call; otherwise it anchors between the host's disclosure (−0.1) and the first visible event. Recheck the ordering tests if those host conventions change.

Codex reconnect includes saved progress IDs. Full transcript export restores the original item order. The handoff digest and Chat copy action use the reply alone. Older records without these annotations keep their original presentation. No session migration or global preference change is required.

## Verification

Projector, ACP, protocol and Chat assembler tests cover Codex, Antigravity and other ACP routes: strict restore, tool pairing, usage, mixed phases, reasoning-then-progress-then-tool ordering (replay and live), interrupted output, steering, copy text, legacy `codexProgress` records and untagged harnesses such as Claude.
