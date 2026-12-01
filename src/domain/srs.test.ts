import { describe, expect, it } from 'vitest'
import {
  isCanonicalUtcTimestamp,
  isFsrsPersistedState,
  isKnowledgeState,
  isReviewLogEntry,
  isSafeNonNegativeInteger,
  isTrimmedId,
  orderReviewLogChain,
  reconcileKnowledgeState,
  resolveUndoKnowledgeState,
  ReviewChainConflictError,
  type FsrsPersistedState,
  type KnowledgeState,
  type ReviewLogEntry,
} from './srs'

function makeFsrsState(
  overrides: Partial<FsrsPersistedState> = {},
): FsrsPersistedState {
  return {
    algorithm: 'fsrs-7',
    cardId: 'card-recall-1',
    state: 'review',
    scheduleStatus: 'review',
    dueAt: '2026-12-06T04:39:55.164Z',
    lastReviewedAt: '2026-12-01T10:00:00.000Z',
    stability: 3.9221,
    stabilityFast: 3.13768,
    difficulty: 3.53072398,
    scheduledDays: 4.777721809269842,
    learningStep: 0,
    reps: 1,
    lapses: 0,
    ...overrides,
  }
}

function makeChainFixture() {
  const step1State: KnowledgeState = {
    correctCount: 1,
    incorrectCount: 0,
    lastReviewedAt: '2026-12-01T10:00:00.000Z',
    lastReviewLogId: 'op-1',
    fsrs: makeFsrsState({
      reps: 1,
      lapses: 0,
      lastReviewedAt: '2026-12-01T10:00:00.000Z',
      dueAt: '2026-12-06T04:39:55.164Z',
    }),
  }

  const log1: ReviewLogEntry = {
    id: 'op-1',
    vocabularyId: 'vocab-1',
    direction: 'recall',
    previousReviewLogId: null,
    rating: 'good',
    reviewedAt: '2026-12-01T10:00:00.000Z',
    elapsedDays: 0,
    previousKnowledgeState: null,
    nextKnowledgeState: step1State,
  }

  const step2State: KnowledgeState = {
    correctCount: 1,
    incorrectCount: 1,
    lastReviewedAt: '2026-12-03T10:00:00.000Z',
    lastReviewLogId: 'op-2',
    fsrs: makeFsrsState({
      state: 'relearning',
      scheduleStatus: 'learning',
      reps: 2,
      lapses: 1,
      stability: 1.19599978,
      stabilityFast: 0.24869487,
      difficulty: 8.86585507,
      scheduledDays: 0.006944444444444444,
      learningStep: 0,
      lastReviewedAt: '2026-12-03T10:00:00.000Z',
      dueAt: '2026-12-03T10:10:00.000Z',
    }),
  }

  const log2: ReviewLogEntry = {
    id: 'op-2',
    vocabularyId: 'vocab-1',
    direction: 'recall',
    previousReviewLogId: 'op-1',
    rating: 'again',
    reviewedAt: '2026-12-03T10:00:00.000Z',
    elapsedDays: 2,
    previousKnowledgeState: step1State,
    nextKnowledgeState: step2State,
  }

  return { log1, log2, step1State, step2State }
}

describe('srs domain validation and operation chains', () => {
  it('rejects untrimmed or blank IDs', () => {
    expect(isTrimmedId('op-1')).toBe(true)
    expect(isTrimmedId('')).toBe(false)
    expect(isTrimmedId('   ')).toBe(false)
    expect(isTrimmedId(' op-1')).toBe(false)
    expect(isTrimmedId('op-1 ')).toBe(false)
    expect(isTrimmedId('\top-1')).toBe(false)
    expect(isTrimmedId('op-1\n')).toBe(false)
  })

  it('rejects unsafe integers, negatives, floats, and non-finite numbers', () => {
    expect(isSafeNonNegativeInteger(0)).toBe(true)
    expect(isSafeNonNegativeInteger(42)).toBe(true)
    expect(isSafeNonNegativeInteger(Number.MAX_SAFE_INTEGER)).toBe(true)

    expect(isSafeNonNegativeInteger(Number.MAX_SAFE_INTEGER + 1)).toBe(false)
    expect(isSafeNonNegativeInteger(1e20)).toBe(false)
    expect(isSafeNonNegativeInteger(-1)).toBe(false)
    expect(isSafeNonNegativeInteger(1.5)).toBe(false)
    expect(isSafeNonNegativeInteger(Number.NaN)).toBe(false)
    expect(isSafeNonNegativeInteger(Number.POSITIVE_INFINITY)).toBe(false)
  })

  it('enforces canonical UTC ISO-8601 millisecond timestamps', () => {
    expect(isCanonicalUtcTimestamp('2026-12-01T10:00:00.000Z')).toBe(true)

    // Non-UTC offset, missing ms, extra microsecond digits, rolled-over calendar date, numeric string
    expect(isCanonicalUtcTimestamp('2026-12-01T15:00:00.000+05:00')).toBe(false)
    expect(isCanonicalUtcTimestamp('2026-12-01T10:00:00Z')).toBe(false)
    expect(isCanonicalUtcTimestamp('2026-12-01T10:00:00.000000Z')).toBe(false)
    expect(isCanonicalUtcTimestamp('2026-12-01T10:00:00.000z')).toBe(false)
    expect(isCanonicalUtcTimestamp('2026-02-31T10:00:00.000Z')).toBe(false)
    expect(isCanonicalUtcTimestamp('123')).toBe(false)
  })

  it('enforces ts-fsrs v6 FSRS-7 memory bounds and state invariants', () => {
    expect(isFsrsPersistedState(makeFsrsState())).toBe(true)

    // Valid new card state
    expect(
      isFsrsPersistedState({
        algorithm: 'fsrs-7',
        cardId: 'new-card-1',
        state: 'new',
        scheduleStatus: 'new',
        dueAt: '2026-12-01T10:00:00.000Z',
        lastReviewedAt: null,
        stability: 0,
        stabilityFast: 0,
        difficulty: 0,
        scheduledDays: 0,
        learningStep: 0,
        reps: 0,
        lapses: 0,
      }),
    ).toBe(true)

    // Out-of-bounds stability / difficulty / lapses > reps / dueAt < lastReviewedAt / non-zero learningStep on review
    expect(isFsrsPersistedState(makeFsrsState({ stability: 0 }))).toBe(false)
    expect(isFsrsPersistedState(makeFsrsState({ stability: 36_501 }))).toBe(
      false,
    )
    expect(isFsrsPersistedState(makeFsrsState({ stabilityFast: 0 }))).toBe(
      false,
    )
    expect(isFsrsPersistedState(makeFsrsState({ difficulty: 0.99 }))).toBe(
      false,
    )
    expect(isFsrsPersistedState(makeFsrsState({ difficulty: 10.01 }))).toBe(
      false,
    )
    expect(isFsrsPersistedState(makeFsrsState({ reps: 1, lapses: 2 }))).toBe(
      false,
    )
    expect(isFsrsPersistedState(makeFsrsState({ reps: 1e20 }))).toBe(false)
    expect(isFsrsPersistedState(makeFsrsState({ learningStep: 1 }))).toBe(false)
    expect(
      isFsrsPersistedState({
        ...makeFsrsState(),
        scheduleStatus: 'suspended',
      }),
    ).toBe(false)
    expect(
      isFsrsPersistedState(
        makeFsrsState({
          lastReviewedAt: '2026-12-05T10:00:00.000Z',
          dueAt: '2026-12-04T10:00:00.000Z',
        }),
      ),
    ).toBe(false)
  })

  it('restores exact null state before the very first FSRS review on Undo', () => {
    const { log1, step1State } = makeChainFixture()
    expect(isReviewLogEntry(log1)).toBe(true)

    const undoResult = resolveUndoKnowledgeState(step1State, [log1])
    expect(undoResult).toEqual({
      undoneLogId: 'op-1',
      restoredKnowledgeState: null,
    })
  })

  it('restores migrated v1 KnowledgeState with non-zero counters losslessly on Undo', () => {
    const migratedV1Knowledge: KnowledgeState = {
      correctCount: 5,
      incorrectCount: 2,
      lastReviewedAt: '2026-11-20T08:15:00.000Z',
    }
    expect(isKnowledgeState(migratedV1Knowledge)).toBe(true)

    const postFirstFsrsState: KnowledgeState = {
      correctCount: 6,
      incorrectCount: 2,
      lastReviewedAt: '2026-12-01T10:00:00.000Z',
      lastReviewLogId: 'op-migrated-1',
      fsrs: makeFsrsState({
        cardId: 'card-migrated-1',
        reps: 1,
        lapses: 0,
        lastReviewedAt: '2026-12-01T10:00:00.000Z',
      }),
    }

    const firstFsrsLog: ReviewLogEntry = {
      id: 'op-migrated-1',
      vocabularyId: 'vocab-migrated',
      direction: 'recall',
      previousReviewLogId: null,
      rating: 'good',
      reviewedAt: '2026-12-01T10:00:00.000Z',
      elapsedDays: 0,
      previousKnowledgeState: migratedV1Knowledge,
      nextKnowledgeState: postFirstFsrsState,
    }

    expect(isReviewLogEntry(firstFsrsLog)).toBe(true)

    // Reconcile from migrated v1 state
    const reconciled = reconcileKnowledgeState(migratedV1Knowledge, [
      firstFsrsLog,
    ])
    expect(reconciled).toEqual({
      status: 'reconciled',
      knowledgeState: postFirstFsrsState,
      appliedLogIds: ['op-migrated-1'],
    })

    // Undo restores exact migrated v1 counters & legacy timestamp with fsrs undefined
    const undone = resolveUndoKnowledgeState(postFirstFsrsState, [firstFsrsLog])
    expect(undone).toEqual({
      undoneLogId: 'op-migrated-1',
      restoredKnowledgeState: migratedV1Knowledge,
    })
    expect(undone.restoredKnowledgeState?.fsrs).toBeUndefined()
    expect(undone.restoredKnowledgeState?.lastReviewLogId).toBeUndefined()
  })

  it('reconciles idempotently and handles identical timestamps via chain links rather than clock order', () => {
    const sameTimestamp = '2026-12-01T10:00:00.000Z'

    const stateAfterOp1: KnowledgeState = {
      correctCount: 0,
      incorrectCount: 1,
      lastReviewedAt: sameTimestamp,
      lastReviewLogId: 'op-same-1',
      fsrs: makeFsrsState({
        state: 'learning',
        scheduleStatus: 'learning',
        reps: 1,
        lapses: 0,
        learningStep: 0,
        scheduledDays: 1 / 1440,
        lastReviewedAt: sameTimestamp,
        dueAt: '2026-12-01T10:01:00.000Z',
      }),
    }

    const op1: ReviewLogEntry = {
      id: 'op-same-1',
      vocabularyId: 'vocab-same-ts',
      direction: 'recall',
      previousReviewLogId: null,
      rating: 'again',
      reviewedAt: sameTimestamp,
      elapsedDays: 0,
      previousKnowledgeState: null,
      nextKnowledgeState: stateAfterOp1,
    }

    const stateAfterOp2: KnowledgeState = {
      correctCount: 1,
      incorrectCount: 1,
      lastReviewedAt: sameTimestamp,
      lastReviewLogId: 'op-same-2',
      fsrs: makeFsrsState({
        state: 'learning',
        scheduleStatus: 'learning',
        reps: 2,
        lapses: 0,
        learningStep: 1,
        scheduledDays: 10 / 1440,
        lastReviewedAt: sameTimestamp,
        dueAt: '2026-12-01T10:10:00.000Z',
      }),
    }

    const op2: ReviewLogEntry = {
      id: 'op-same-2',
      vocabularyId: 'vocab-same-ts',
      direction: 'recall',
      previousReviewLogId: 'op-same-1',
      rating: 'good',
      reviewedAt: sameTimestamp,
      elapsedDays: 0,
      previousKnowledgeState: stateAfterOp1,
      nextKnowledgeState: stateAfterOp2,
    }

    // Pass [op2, op1] in reverse array order with identical timestamps
    const ordered = orderReviewLogChain([op2, op1])
    expect(ordered.map((entry) => entry.id)).toEqual(['op-same-1', 'op-same-2'])

    // Card stopped at op1 while op2 hit the review log with identical timestamp
    const fromOp1 = reconcileKnowledgeState(stateAfterOp1, [op2, op1])
    expect(fromOp1).toEqual({
      status: 'reconciled',
      knowledgeState: stateAfterOp2,
      appliedLogIds: ['op-same-2'],
    })

    // Re-running reconciliation on already-applied state is a strict no-op
    const secondRun = reconcileKnowledgeState(fromOp1.knowledgeState, [
      op2,
      op1,
    ])
    expect(secondRun).toEqual({
      status: 'up-to-date',
      knowledgeState: stateAfterOp2,
      appliedLogIds: [],
    })
  })

  it('explicitly detects conflicting chains: forks, missing predecessors, snapshot mismatches, and unknown card IDs', () => {
    const { log1, log2, step1State, step2State } = makeChainFixture()

    // 1. Divergent branch (two conflicting reviews from op-1)
    const competingBranchFromOp1: ReviewLogEntry = {
      ...log2,
      id: 'op-2-competing',
      rating: 'easy',
      nextKnowledgeState: {
        ...step2State,
        correctCount: 2,
        incorrectCount: 0,
        lastReviewLogId: 'op-2-competing',
        fsrs: makeFsrsState({
          state: 'review',
          scheduleStatus: 'review',
          reps: 2,
          lapses: 0,
          lastReviewedAt: '2026-12-03T10:00:00.000Z',
          dueAt: '2026-12-20T10:00:00.000Z',
        }),
      },
    }

    try {
      orderReviewLogChain([log1, log2, competingBranchFromOp1])
      expect.unreachable('Expected divergent branch to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewChainConflictError)
      expect((error as ReviewChainConflictError).reason).toBe(
        'divergent-branch',
      )
    }

    // 2. Missing predecessor
    try {
      orderReviewLogChain([log2])
      expect.unreachable('Expected missing predecessor to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewChainConflictError)
      expect((error as ReviewChainConflictError).reason).toBe(
        'missing-predecessor',
      )
    }

    // 3. Snapshot continuity mismatch between log1.nextKnowledgeState and log2.previousKnowledgeState
    const tamperedLog2: ReviewLogEntry = {
      ...log2,
      previousKnowledgeState: {
        ...step1State,
        correctCount: 99,
      },
      nextKnowledgeState: {
        ...step2State,
        correctCount: 99,
      },
    }
    expect(isReviewLogEntry(tamperedLog2)).toBe(true)
    try {
      orderReviewLogChain([log1, tamperedLog2])
      expect.unreachable('Expected snapshot discontinuity to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewChainConflictError)
      expect((error as ReviewChainConflictError).reason).toBe(
        'snapshot-continuity-mismatch',
      )
    }

    // 4. Card points to unknown review operation ID
    const unknownCardState: KnowledgeState = {
      ...step1State,
      lastReviewLogId: 'op-ghost',
    }
    try {
      reconcileKnowledgeState(unknownCardState, [log1, log2])
      expect.unreachable('Expected unknown card review id to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewChainConflictError)
      expect((error as ReviewChainConflictError).reason).toBe(
        'unknown-card-review-id',
      )
    }

    // 5. Cycle detection (opA <-> opB)
    const cycleA: ReviewLogEntry = {
      ...log1,
      id: 'cycle-a',
      previousReviewLogId: 'cycle-b',
    }
    const cycleB: ReviewLogEntry = {
      ...log2,
      id: 'cycle-b',
      previousReviewLogId: 'cycle-a',
    }
    try {
      orderReviewLogChain([cycleA, cycleB])
      expect.unreachable('Expected cycle to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewChainConflictError)
      expect((error as ReviewChainConflictError).reason).toBe('cycle-detected')
    }

    // 6. Initial pre-FSRS card state mismatch against chain root
    try {
      reconcileKnowledgeState({ correctCount: 10, incorrectCount: 0 }, [
        log1,
        log2,
      ])
      expect.unreachable('Expected initial state mismatch to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewChainConflictError)
      expect((error as ReviewChainConflictError).reason).toBe(
        'initial-state-mismatch',
      )
    }
  })
})
