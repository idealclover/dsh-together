import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandId, type CommandId as CommandIdType } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { FederatedStateStore } from '../src/state.ts'
import { clearInheritedForkInbox, inheritedHarnessSelection, inheritedPendingInboxIds } from '../src/runtime.ts'
import { testSession } from './harness.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-fork-'))
  roots.push(root)
  return root
}

let commandCounter = 0

/** Append one logged /harness selection record, the shape the command service writes. */
function runHarnessCommand(session: ReturnType<typeof testSession>, args: string): CommandIdType {
  commandCounter += 1
  const commandId = CommandId(`harness-${String(commandCounter)}`)
  session.append('command/run', {
    commandId,
    name: 'harness',
    args,
    source: { kind: 'user' },
  })
  return commandId
}

describe('fork inheritance', () => {
  it('reduces the logged /harness commands into the selection the menu renders', () => {
    const cwd = '/tmp'
    const session = testSession(cwd, 'fork-reduction')
    expect(inheritedHarnessSelection(session, new Map())).toBeUndefined()

    runHarnessCommand(session, 'codex plan')
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'codex',
      mode: 'plan',
    })

    runHarnessCommand(session, 'claude default claude-opus high')
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'claude',
      mode: 'default',
      model: 'claude-opus',
      effort: 'high',
      previousHarness: 'codex',
    })

    // A dsh selection drops the external model, exactly like the projection.
    runHarnessCommand(session, 'dsh')
    expect(inheritedHarnessSelection(session, new Map())).toEqual({
      harness: 'dsh',
      mode: 'default',
      previousHarness: 'claude',
    })
  })

  it('keeps a command-unnamed mode and lets logged plan/mode events move it', () => {
    const cwd = '/tmp'
    const session = testSession(cwd, 'fork-plan-modes')

    runHarnessCommand(session, 'codex plan gpt-5.3')
    // A mode-less model pick keeps the mode so far, mirroring select().
    runHarnessCommand(session, 'codex gpt-5.3 max')
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'codex',
      mode: 'plan',
      model: 'gpt-5.3',
      effort: 'max',
    })

    // The native plan command owns the mode the same way: its logged state
    // moves the inherited selection, and a later named mode overrides again.
    session.append('plan/mode', { active: false })
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'codex',
      mode: 'default',
    })
    runHarnessCommand(session, 'claude plan')
    const switched = inheritedHarnessSelection(session, new Map())
    expect(switched).toMatchObject({
      harness: 'claude',
      mode: 'plan',
    })
    // A harness switch with no named model drops the previous harness's model.
    expect(switched?.model).toBeUndefined()
  })

  it('marks a Session without a sidecar unpersisted, and adoption persists the inherited selection without bindings', async () => {
    const cwd = await workspace()
    const parent = testSession(cwd, 'fork-parent')
    const store = new FederatedStateStore('.federated', 'dsh', 'default')

    await store.read(parent)
    expect(store.isUnpersisted(parent)).toBe(true)

    await store.select(parent, 'codex', 'default', 'gpt-5.3')
    expect(store.isUnpersisted(parent)).toBe(false)

    // The fork inherits the parent's events but owns no sidecar.
    const fork = testSession(cwd, 'fork-child')
    await expect(store.read(fork)).resolves.toMatchObject({ selected: { harness: 'dsh' } })
    expect(store.isUnpersisted(fork)).toBe(true)

    const adopted = await store.adoptInheritedSelection(fork, {
      harness: 'codex',
      mode: 'default',
      model: 'gpt-5.3',
      previousHarness: 'dsh',
    })
    expect(adopted.selected).toMatchObject({ harness: 'codex', model: 'gpt-5.3' })
    expect(adopted.bindings).toEqual({})
    expect(store.isUnpersisted(fork)).toBe(false)

    // The adopted sidecar survives a fresh store, keyed to the fork's own id.
    const reloaded = new FederatedStateStore('.federated', 'dsh', 'default')
    await expect(reloaded.read(fork)).resolves.toMatchObject({
      dshSessionId: 'fork-child',
      selected: { harness: 'codex', model: 'gpt-5.3' },
      bindings: {},
    })
  })

  it('clears parent-queued inbox items leaked across session/end-seed while preserving child-queued items', () => {
    const turn1Msg = createUserMessage('输出1', { kind: 'user' })
    const leakedMsg = createUserMessage('输出2', { kind: 'user' })
    const childMsg = createUserMessage('新消息', { kind: 'user' })

    const events: SessionEvent[] = [
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(0),
        time: 1000,
        data: { target: 'next-turn', start: 0, inserted: [turn1Msg] },
      },
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(1),
        time: 1001,
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      },
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(2),
        time: 1002,
        data: { target: 'next-turn', start: 0, inserted: [leakedMsg] },
      },
      {
        type: 'session/end-seed',
        seq: SessionSeq(3),
        time: 1003,
        data: { inherited: true },
      },
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(4),
        time: 2000,
        data: { target: 'next-turn', start: 1, inserted: [childMsg] },
      },
    ]

    const seededSession = {
      id: 'fork-child-inbox',
      header: { id: 'fork-child-inbox', isSeeded: true },
      snapshotEvents: () => events,
    } as unknown as Session

    const leakedIds = inheritedPendingInboxIds(seededSession)
    expect([...leakedIds]).toEqual([leakedMsg.id])

    let nextTurn: UserMessage[] = [leakedMsg, childMsg]
    const removedIds: string[] = []
    const agent = {
      status: 'idle',
      session: seededSession,
      inbox: {
        get nextTurn() { return nextTurn },
        nextStep: [],
        remove(id: UserMessage['id']) {
          const idx = nextTurn.findIndex(m => m.id === id)
          if (idx < 0) return false
          nextTurn = nextTurn.toSpliced(idx, 1)
          removedIds.push(id)
          return true
        },
      },
    } as unknown as Agent

    expect(clearInheritedForkInbox(agent)).toBe(1)
    expect(removedIds).toEqual([leakedMsg.id])
    expect(nextTurn.map(m => m.id)).toEqual([childMsg.id])

    // Calling again is an idempotent no-op.
    expect(clearInheritedForkInbox(agent)).toBe(0)
  })

  it('does not remove inherited inbox items when edited after end-seed, or on non-seeded/running agents', () => {
    const editedMsg = createUserMessage('编辑后的输出2', { kind: 'user' })
    const events: SessionEvent[] = [
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(0),
        time: 1000,
        data: { target: 'next-turn', start: 0, inserted: [editedMsg] },
      },
      {
        type: 'session/end-seed',
        seq: SessionSeq(1),
        time: 1001,
        data: { inherited: true },
      },
      {
        type: 'agent/inbox/spliced',
        seq: SessionSeq(2),
        time: 1500,
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [editedMsg], outcome: 'canceled' },
      },
    ]

    const editedSession = {
      id: 'fork-edited',
      header: { id: 'fork-edited', isSeeded: true },
      snapshotEvents: () => events,
    } as unknown as Session
    expect(inheritedPendingInboxIds(editedSession).size).toBe(0)

    const ordinarySession = {
      id: 'ordinary',
      header: { id: 'ordinary', isSeeded: false },
      snapshotEvents: () => events.slice(0, 1),
    } as unknown as Session
    expect(inheritedPendingInboxIds(ordinarySession).size).toBe(0)

    const runningSession = {
      id: 'fork-running',
      header: { id: 'fork-running', isSeeded: true },
      snapshotEvents: () => events.slice(0, 2),
    } as unknown as Session
    const removed: string[] = []
    const runningAgent = {
      status: 'running',
      session: runningSession,
      inbox: {
        nextTurn: [editedMsg],
        nextStep: [],
        remove(id: string) { removed.push(id); return true },
      },
    } as unknown as Agent
    expect(clearInheritedForkInbox(runningAgent)).toBe(0)
    expect(removed).toEqual([])
  })
})
