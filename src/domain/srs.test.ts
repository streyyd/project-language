import { describe, expect, it } from 'vitest'
import {
  isCanonicalUtcTimestamp,
  isCommittedNewReviewLogEntry,
  isCommittedUndoneReviewLogEntry,
  isFsrsPersistedState,
  isKnowledgeState,
  isNewReviewLogEntry,
  isReviewLogEntry,
  isSafeNonNegativeInteger,
  isSafePositiveInteger,
  isStoredReviewLogEntry,
  isTrimmedId,
  orderReviewLogChain,
  reconcileKnowledgeState,
  resolveUndoKnowledgeState,
  ReviewChainConflictError,
  validateCardReviewLogGroup,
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
      vocabularyId: 'vocab-1',
      direction: 'recall',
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
      vocabularyId: 'vocab-1',
      direction: 'recall',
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

    const undoResult = resolveUndoKnowledgeState(step1State, [log1], 'op-1')
    expect(undoResult).toEqual({
      status: 'ready',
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
        vocabularyId: 'vocab-migrated',
        direction: 'recall',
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
    const undone = resolveUndoKnowledgeState(
      postFirstFsrsState,
      [firstFsrsLog],
      'op-migrated-1',
    )
    expect(undone).toEqual({
      status: 'ready',
      undoneLogId: 'op-migrated-1',
      restoredKnowledgeState: migratedV1Knowledge,
    })
    if (undone.status !== 'ready') {
      expect.unreachable('Expected ready undo result')
    }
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
        vocabularyId: 'vocab-same-ts',
        direction: 'recall',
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
        vocabularyId: 'vocab-same-ts',
        direction: 'recall',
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
          vocabularyId: 'vocab-1',
          direction: 'recall',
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

  it('enforces atomic card ownership pair and rejects partial ownership or New-card timestamp contradictions', () => {
    // Valid bound ownership pair
    expect(
      isFsrsPersistedState(
        makeFsrsState({
          vocabularyId: 'vocab-1',
          direction: 'recall',
        }),
      ),
    ).toBe(true)

    // Partial ownership is always invalid
    expect(
      isFsrsPersistedState(
        makeFsrsState({
          vocabularyId: 'vocab-1',
        }),
      ),
    ).toBe(false)
    expect(
      isFsrsPersistedState(
        makeFsrsState({
          direction: 'recall',
        }),
      ),
    ).toBe(false)
    expect(
      isFsrsPersistedState(
        makeFsrsState({
          vocabularyId: ' vocab-1 ',
          direction: 'recall',
        }),
      ),
    ).toBe(false)

    // New FSRS card (lastReviewedAt: null) must not coexist with KnowledgeState.lastReviewedAt or lastReviewLogId
    const newCard: FsrsPersistedState = {
      algorithm: 'fsrs-7',
      cardId: 'new-card-1',
      vocabularyId: 'vocab-1',
      direction: 'recall',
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
    }
    expect(
      isKnowledgeState({
        correctCount: 0,
        incorrectCount: 0,
        fsrs: newCard,
      }),
    ).toBe(true)
    expect(
      isKnowledgeState({
        correctCount: 0,
        incorrectCount: 0,
        lastReviewedAt: '2026-12-01T10:00:00.000Z',
        fsrs: newCard,
      }),
    ).toBe(false)
    expect(
      isKnowledgeState({
        correctCount: 0,
        incorrectCount: 0,
        lastReviewLogId: 'op-1',
        fsrs: newCard,
      }),
    ).toBe(false)
  })

  it('verifies card ownership across ReviewLogEntry, orderReviewLogChain, reconcileKnowledgeState, and Undo', () => {
    const { log1, step1State } = makeChainFixture()

    const boundStep1: KnowledgeState = {
      ...step1State,
      fsrs: makeFsrsState({
        vocabularyId: 'vocab-1',
        direction: 'recall',
        reps: 1,
        lapses: 0,
      }),
    }
    const boundLog1: ReviewLogEntry = {
      ...log1,
      nextKnowledgeState: boundStep1,
    }
    expect(isReviewLogEntry(boundLog1)).toBe(true)

    // Snapshot with wrong vocabularyId or direction is rejected by isReviewLogEntry and orderReviewLogChain
    const mismatchedSnapshotLog: ReviewLogEntry = {
      ...boundLog1,
      vocabularyId: 'vocab-other',
    }
    expect(isReviewLogEntry(mismatchedSnapshotLog)).toBe(false)
    expect(() => orderReviewLogChain([mismatchedSnapshotLog])).toThrowError(
      ReviewChainConflictError,
    )

    // Dropping bound ownership in a follow-up review is rejected
    const droppedOwnershipLog2: ReviewLogEntry = {
      id: 'op-drop-2',
      vocabularyId: 'vocab-1',
      direction: 'recall',
      previousReviewLogId: 'op-1',
      rating: 'good',
      reviewedAt: '2026-12-07T10:00:00.000Z',
      elapsedDays: 6,
      previousKnowledgeState: boundStep1,
      nextKnowledgeState: {
        correctCount: 2,
        incorrectCount: 0,
        lastReviewedAt: '2026-12-07T10:00:00.000Z',
        lastReviewLogId: 'op-drop-2',
        fsrs: makeFsrsState({
          // missing vocabularyId / direction despite boundStep1 having them
          reps: 2,
          lapses: 0,
          lastReviewedAt: '2026-12-07T10:00:00.000Z',
          dueAt: '2026-12-20T10:00:00.000Z',
        }),
      },
    }
    expect(isReviewLogEntry(droppedOwnershipLog2)).toBe(false)

    // Foreign bound card passed to reconcileKnowledgeState throws card-ownership-mismatch,
    // and resolveUndoKnowledgeState surfaces chain-conflict with card-ownership-mismatch
    const foreignState: KnowledgeState = {
      ...boundStep1,
      fsrs: makeFsrsState({
        vocabularyId: 'vocab-foreign',
        direction: 'recall',
      }),
    }

    for (const fn of [
      () => reconcileKnowledgeState(foreignState, [boundLog1]),
      () =>
        reconcileKnowledgeState(boundStep1, [boundLog1], {
          vocabularyId: 'vocab-foreign',
          direction: 'recall',
        }),
    ]) {
      try {
        fn()
        expect.unreachable('Expected card-ownership-mismatch')
      } catch (error) {
        expect(error).toBeInstanceOf(ReviewChainConflictError)
        expect((error as ReviewChainConflictError).reason).toBe(
          'card-ownership-mismatch',
        )
      }
    }

    for (const undoConflict of [
      resolveUndoKnowledgeState(foreignState, [boundLog1], 'op-1'),
      resolveUndoKnowledgeState(boundStep1, [boundLog1], 'op-1', {
        vocabularyId: 'vocab-1',
        direction: 'writing',
      }),
    ]) {
      expect(undoConflict).toMatchObject({
        status: 'chain-conflict',
        reason: 'card-ownership-mismatch',
      })
    }
  })

  it('distinguishes isStoredReviewLogEntry vs isNewReviewLogEntry, enforces expectedOwner for unbound legacy history, and reconciles interrupted Undo WAL entries', () => {
    const { log1, log2, step1State, step2State } = makeChainFixture()

    expect(isStoredReviewLogEntry(log1)).toBe(true)
    expect(isNewReviewLogEntry(log1)).toBe(true)

    // Historical unbound review log: valid on read, rejected for new writes and requires expectedOwner in reconcile/undo
    const unboundState: KnowledgeState = {
      ...step1State,
      fsrs: makeFsrsState({ cardId: 'legacy-card-99' }),
    }
    const unboundLog: ReviewLogEntry = {
      ...log1,
      nextKnowledgeState: unboundState,
    }
    expect(isStoredReviewLogEntry(unboundLog)).toBe(true)
    expect(isNewReviewLogEntry(unboundLog)).toBe(false)

    expect(() => reconcileKnowledgeState(unboundState, [unboundLog])).toThrowError(
      ReviewChainConflictError,
    )
    expect(
      reconcileKnowledgeState(unboundState, [unboundLog], {
        vocabularyId: 'vocab-1',
        direction: 'recall',
        cardId: 'legacy-card-99',
      }).status,
    ).toBe('up-to-date')

    // Soft-undone entry: valid on read, rejected by isNewReviewLogEntry
    const undoneLog2: ReviewLogEntry = {
      ...log2,
      undoneAt: '2026-12-03T10:05:00.000Z',
    }
    expect(isStoredReviewLogEntry(undoneLog2)).toBe(true)
    expect(isNewReviewLogEntry(undoneLog2)).toBe(false)

    // Reconcile heals interrupted Undo (Vocabulary still at step2State while op-2 has undoneAt in WAL)
    const healedUndo = reconcileKnowledgeState(step2State, [log1, undoneLog2])
    expect(healedUndo).toEqual({
      status: 'reconciled',
      knowledgeState: step1State,
      appliedLogIds: ['op-2'],
    })

    // Reconcile heals interrupted Undo of very first review back to undefined
    const undoneLog1: ReviewLogEntry = {
      ...log1,
      undoneAt: '2026-12-01T10:02:00.000Z',
    }
    const healedFirstUndo = reconcileKnowledgeState(step1State, [undoneLog1])
    expect(healedFirstUndo).toEqual({
      status: 'reconciled',
      knowledgeState: undefined,
      appliedLogIds: ['op-1'],
    })
  })

  it('enforces per-entry sequence rules across stored, new, committed-new, and committed-undone validators', () => {
    const { log1 } = makeChainFixture()

    expect(isSafePositiveInteger(0)).toBe(false)
    expect(isSafePositiveInteger(-1)).toBe(false)
    expect(isSafePositiveInteger(1.5)).toBe(false)
    expect(isSafePositiveInteger(Number.MAX_SAFE_INTEGER + 1)).toBe(false)
    expect(isSafePositiveInteger(1)).toBe(true)
    expect(isSafePositiveInteger(Number.MAX_SAFE_INTEGER)).toBe(true)

    // 1. Historical active entry without createdSequence
    expect(isStoredReviewLogEntry(log1)).toBe(true)
    expect(isNewReviewLogEntry(log1)).toBe(true)
    expect(isCommittedNewReviewLogEntry(log1)).toBe(false)

    // 2. Pre-assigned createdSequence is rejected by input isNewReviewLogEntry, accepted by committed validator
    const sequencedLog1: ReviewLogEntry = { ...log1, createdSequence: 1 }
    expect(isStoredReviewLogEntry(sequencedLog1)).toBe(true)
    expect(isNewReviewLogEntry(sequencedLog1)).toBe(false)
    expect(isCommittedNewReviewLogEntry(sequencedLog1)).toBe(true)

    // 3. Historical undone entry without undoneSequence and without undoOperationId is valid on read
    const legacyUndone: ReviewLogEntry = {
      ...log1,
      undoneAt: '2026-12-01T10:05:00.000Z',
    }
    expect(isStoredReviewLogEntry(legacyUndone)).toBe(true)
    expect(isCommittedUndoneReviewLogEntry(legacyUndone)).toBe(false)

    // 4. Undone entry over historical unsequenced review (createdSequence: undefined)
    //    is valid on read without undoOperationId, and valid as newly committed when undoOperationId is present
    const undoneLegacyWithSeqOnly: ReviewLogEntry = {
      ...log1,
      undoneAt: '2026-12-01T10:05:00.000Z',
      undoneSequence: 3,
    }
    expect(isStoredReviewLogEntry(undoneLegacyWithSeqOnly)).toBe(true)
    expect(isCommittedUndoneReviewLogEntry(undoneLegacyWithSeqOnly)).toBe(false)

    const committedUndoneLegacy: ReviewLogEntry = {
      ...log1,
      undoneAt: '2026-12-01T10:05:00.000Z',
      undoneSequence: 3,
      undoOperationId: 'undo-legacy-1',
    }
    expect(isStoredReviewLogEntry(committedUndoneLegacy)).toBe(true)
    expect(isCommittedUndoneReviewLogEntry(committedUndoneLegacy)).toBe(true)

    // 4b. undoneAt earlier than reviewedAt is rejected; undoneAt === reviewedAt is accepted
    expect(
      isStoredReviewLogEntry({
        ...log1,
        undoneAt: '2026-12-01T09:59:59.999Z',
        undoneSequence: 3,
        undoOperationId: 'undo-before-review',
      }),
    ).toBe(false)
    expect(
      isCommittedUndoneReviewLogEntry({
        ...log1,
        undoneAt: log1.reviewedAt,
        undoneSequence: 3,
        undoOperationId: 'undo-same-ms',
      }),
    ).toBe(true)

    // 5. Undone entry with undoOperationId MUST have undoneSequence
    expect(
      isStoredReviewLogEntry({
        ...log1,
        undoneAt: '2026-12-01T10:05:00.000Z',
        undoOperationId: 'undo-op-1',
      }),
    ).toBe(false)
    expect(
      isStoredReviewLogEntry({
        ...sequencedLog1,
        undoneAt: '2026-12-01T10:05:00.000Z',
        undoneSequence: 2,
        undoOperationId: 'undo-op-1',
      }),
    ).toBe(true)

    // 6. Active entry (undoneAt === undefined) with undoneSequence or undoOperationId is rejected
    expect(isStoredReviewLogEntry({ ...log1, undoneSequence: 2 })).toBe(false)
    expect(
      isStoredReviewLogEntry({ ...log1, undoOperationId: 'undo-op-1' }),
    ).toBe(false)

    // 7. undoneSequence <= createdSequence is rejected
    expect(
      isStoredReviewLogEntry({
        ...log1,
        createdSequence: 3,
        undoneAt: '2026-12-01T10:05:00.000Z',
        undoneSequence: 3,
      }),
    ).toBe(false)
    expect(
      isStoredReviewLogEntry({
        ...log1,
        createdSequence: 4,
        undoneAt: '2026-12-01T10:05:00.000Z',
        undoneSequence: 2,
      }),
    ).toBe(false)
  })

  it('enforces causal chain sequence invariants: uniqueness, child.createdSequence > parent.createdSequence, and parent.undoneSequence > child.undoneSequence', () => {
    const { log1, log2 } = makeChainFixture()

    // Historical unsequenced chain remains valid
    expect(validateCardReviewLogGroup([log1, log2]).activeOrdered).toHaveLength(
      2,
    )

    // Valid LIFO cascade: A(created: 1) -> B(created: 2) -> Undo B(undone: 3) -> Undo A(undone: 4)
    const validCascadeParent: ReviewLogEntry = {
      ...log1,
      createdSequence: 1,
      undoneAt: '2026-12-03T10:06:00.000Z',
      undoneSequence: 4,
      undoOperationId: 'u2',
    }
    const validCascadeChild: ReviewLogEntry = {
      ...log2,
      createdSequence: 2,
      undoneAt: '2026-12-03T10:05:00.000Z',
      undoneSequence: 3,
      undoOperationId: 'u1',
    }
    expect(
      validateCardReviewLogGroup([validCascadeParent, validCascadeChild])
        .activeOrdered,
    ).toHaveLength(0)

    const invalidSequenceChains: ReviewLogEntry[][] = [
      // Duplicate createdSequence across entries
      [
        { ...log1, createdSequence: 1 },
        { ...log2, createdSequence: 1 },
      ],
      // Duplicate between parent.undoneSequence and child.createdSequence
      [
        {
          ...log1,
          createdSequence: 1,
          undoneAt: '2026-12-03T10:06:00.000Z',
          undoneSequence: 2,
        },
        {
          ...log2,
          createdSequence: 2,
          undoneAt: '2026-12-03T10:05:00.000Z',
          undoneSequence: 3,
        },
      ],
      // child.createdSequence <= parent.createdSequence (active chain)
      [
        { ...log1, createdSequence: 5 },
        { ...log2, createdSequence: 3 },
      ],
      // child.createdSequence <= parent.createdSequence (undone child)
      [
        { ...log1, createdSequence: 5 },
        {
          ...log2,
          createdSequence: 3,
          undoneAt: '2026-12-03T10:05:00.000Z',
          undoneSequence: 6,
        },
      ],
      // parent.undoneSequence <= child.undoneSequence
      [
        {
          ...log1,
          createdSequence: 1,
          undoneAt: '2026-12-03T10:06:00.000Z',
          undoneSequence: 3,
        },
        {
          ...log2,
          createdSequence: 2,
          undoneAt: '2026-12-03T10:05:00.000Z',
          undoneSequence: 4,
        },
      ],
      // Single-entry undoneSequence <= createdSequence passed directly to chain validator
      [
        {
          ...log1,
          createdSequence: 2,
          undoneAt: '2026-12-01T10:05:00.000Z',
          undoneSequence: 2,
        },
      ],
    ]

    for (const badChain of invalidSequenceChains) {
      try {
        validateCardReviewLogGroup(badChain)
        expect.unreachable('Expected invalid-event-sequence conflict')
      } catch (error) {
        expect(error).toBeInstanceOf(ReviewChainConflictError)
        expect((error as ReviewChainConflictError).reason).toBe(
          'invalid-event-sequence',
        )
      }
    }
  })

  it('enforces the target-aware Undo domain contract across empty, undone, non-tail, ready, chain-conflict, legacy, and invalid-target cases without mutating inputs', () => {
    const { log1, log2, step1State, step2State } = makeChainFixture()

    // 1. Empty chain without state -> nothing-to-undo
    expect(resolveUndoKnowledgeState(undefined, [], 'op-1')).toEqual({
      status: 'nothing-to-undo',
    })

    // 2. Empty chain with legacy pre-FSRS state (no lastReviewLogId) -> nothing-to-undo
    const legacyPreFsrsState: KnowledgeState = {
      correctCount: 4,
      incorrectCount: 1,
      lastReviewedAt: '2026-11-10T09:00:00.000Z',
    }
    expect(resolveUndoKnowledgeState(legacyPreFsrsState, [], 'op-1')).toEqual({
      status: 'nothing-to-undo',
    })

    // Empty chain with dangling lastReviewLogId -> chain-conflict (unknown-card-review-id)
    expect(resolveUndoKnowledgeState(step1State, [], 'op-1')).toMatchObject({
      status: 'chain-conflict',
      reason: 'unknown-card-review-id',
    })

    // 3. Target entry is already undone -> undo-target-conflict (not nothing-to-undo)
    const undoneOnlyA: ReviewLogEntry = {
      ...log1,
      createdSequence: 1,
      undoneAt: '2026-12-01T10:05:00.000Z',
      undoneSequence: 2,
      undoOperationId: 'u1',
    }
    expect(
      resolveUndoKnowledgeState(undefined, [undoneOnlyA], 'op-1'),
    ).toEqual({
      status: 'undo-target-conflict',
      targetReviewLogId: 'op-1',
      activeTailLogId: null,
    })

    const seqLog1: ReviewLogEntry = { ...log1, createdSequence: 1 }
    const undoneTailB: ReviewLogEntry = {
      ...log2,
      createdSequence: 2,
      undoneAt: '2026-12-03T10:05:00.000Z',
      undoneSequence: 3,
      undoOperationId: 'u1',
    }
    expect(
      resolveUndoKnowledgeState(step1State, [seqLog1, undoneTailB], 'op-2'),
    ).toEqual({
      status: 'undo-target-conflict',
      targetReviewLogId: 'op-2',
      activeTailLogId: 'op-1',
    })

    // 4. Root A undone, new root B active; request targeting A -> undo-target-conflict (B untouched)
    const rootAUndone: ReviewLogEntry = {
      ...log1,
      id: 'op-a',
      nextKnowledgeState: {
        ...step1State,
        lastReviewLogId: 'op-a',
      },
      createdSequence: 1,
      undoneAt: '2026-12-01T10:05:00.000Z',
      undoneSequence: 2,
      undoOperationId: 'u-a',
    }
    const stateB: KnowledgeState = {
      ...step1State,
      lastReviewedAt: '2026-12-02T10:00:00.000Z',
      lastReviewLogId: 'op-b',
      fsrs: makeFsrsState({
        vocabularyId: 'vocab-1',
        direction: 'recall',
        reps: 1,
        lapses: 0,
        lastReviewedAt: '2026-12-02T10:00:00.000Z',
        dueAt: '2026-12-07T10:00:00.000Z',
      }),
    }
    const rootBActive: ReviewLogEntry = {
      ...log1,
      id: 'op-b',
      reviewedAt: '2026-12-02T10:00:00.000Z',
      nextKnowledgeState: stateB,
      createdSequence: 3,
    }
    expect(
      resolveUndoKnowledgeState(stateB, [rootAUndone, rootBActive], 'op-a'),
    ).toEqual({
      status: 'undo-target-conflict',
      targetReviewLogId: 'op-a',
      activeTailLogId: 'op-b',
    })

    // 5. A and B active; request targeting A -> undo-target-conflict
    const seqLog2: ReviewLogEntry = { ...log2, createdSequence: 2 }
    expect(
      resolveUndoKnowledgeState(step2State, [seqLog1, seqLog2], 'op-1'),
    ).toEqual({
      status: 'undo-target-conflict',
      targetReviewLogId: 'op-1',
      activeTailLogId: 'op-2',
    })

    // 6. A and B active; request targeting B -> ready with deep-cloned state A and zero input mutation
    const logsSnapshotBefore = structuredClone([seqLog1, seqLog2])
    const stateSnapshotBefore = structuredClone(step2State)
    const inputLogs = [seqLog1, seqLog2]

    const readyResult = resolveUndoKnowledgeState(
      step2State,
      inputLogs,
      'op-2',
    )
    expect(readyResult).toEqual({
      status: 'ready',
      undoneLogId: 'op-2',
      restoredKnowledgeState: step1State,
    })
    expect(inputLogs).toEqual(logsSnapshotBefore)
    expect(step2State).toEqual(stateSnapshotBefore)
    if (readyResult.status !== 'ready') {
      expect.unreachable('Expected ready result')
    }
    expect(readyResult.restoredKnowledgeState).not.toBe(
      seqLog2.previousKnowledgeState,
    )
    expect(readyResult.restoredKnowledgeState?.fsrs).not.toBe(
      seqLog2.previousKnowledgeState?.fsrs,
    )

    // 7. Mismatched lastReviewLogId (or missing currentState) against activeTail -> chain-conflict
    expect(
      resolveUndoKnowledgeState(step1State, [seqLog1, seqLog2], 'op-2'),
    ).toMatchObject({
      status: 'chain-conflict',
      reason: 'unknown-card-review-id',
    })
    expect(
      resolveUndoKnowledgeState(undefined, [seqLog1, seqLog2], 'op-2'),
    ).toMatchObject({
      status: 'chain-conflict',
      reason: 'unknown-card-review-id',
    })

    // 8. Mismatched snapshot on matching lastReviewLogId -> chain-conflict (snapshot-continuity-mismatch)
    const divergingStep2: KnowledgeState = {
      ...step2State,
      correctCount: 99,
    }
    expect(
      resolveUndoKnowledgeState(divergingStep2, [seqLog1, seqLog2], 'op-2'),
    ).toMatchObject({
      status: 'chain-conflict',
      reason: 'snapshot-continuity-mismatch',
    })

    // 9. Legacy ReviewLog without createdSequence remains valid and undoable
    expect(log1.createdSequence).toBeUndefined()
    expect(log2.createdSequence).toBeUndefined()
    expect(resolveUndoKnowledgeState(step2State, [log1, log2], 'op-2')).toEqual(
      {
        status: 'ready',
        undoneLogId: 'op-2',
        restoredKnowledgeState: step1State,
      },
    )

    // 10. Invalid targetReviewLogId values are rejected synchronously as TypeError (never masked)
    for (const badTarget of ['', '   ', ' op-1 ', '\top-1', 'op-1\n']) {
      expect(() =>
        resolveUndoKnowledgeState(step1State, [seqLog1], badTarget),
      ).toThrowError(TypeError)
    }
  })
})
