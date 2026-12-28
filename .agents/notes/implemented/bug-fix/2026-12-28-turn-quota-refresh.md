# Refresh native quota after a turn

Implemented · English | [中文](2026-12-28-turn-quota-refresh.zh.md)

## Behavior

The composer model control can remain unlocked for an entire turn. The selector now watches the session's running state and records the session and harness at turn start. When it returns to idle, the selector requests a fresh native model probe for that same route. Hidden, invalidated, unsupported and native DSH routes skip the request.

Reading native quota alone only returns the last observation. The existing shared model loader starts quota collection and coalesces concurrent probes. After it returns, the selector reads quota and follows the host's refreshing flag with bounded retries. Manual and hover refreshes use the same ordering. A transient failure preserves the timestamped reading. A provider change or an explicit unavailable reason clears it.

## Verification

The composer tests exercise turns with an unlocked control, consecutive turns, a delayed native request, session and route changes, hidden quotas, transient errors and manual refresh. The background probe runs without blocking input and adds no periodic polling.
