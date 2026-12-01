import { DefaultScheduler, Rating, State, type Grade } from 'ts-fsrs'
import { describe, expect, it } from 'vitest'
import {
  SRS_RATINGS,
  isFsrsPersistedState,
  isKnowledgeState,
  isReviewLogEntry,
  orderReviewLogChain,
  reconcileKnowledgeState,
  resolveUndoKnowledgeState,
  type FsrsPersistedState,
  type KnowledgeState,
  type SrsRating,
} from '../../../domain/srs'
import {
  FsrsAdapterError,
  buildDefaultCardId,
  calculateElapsedDays,
  clampReviewTimestampToLastReview,
  createInitialFsrsCard,
  fromSchedulerCard,
  previewCardRatings,
  reviewCard,
  toSchedulerCard,
  type FsrsAdapterConfig,
} from './fsrsAdapter'

const T0 = '2026-12-01T10:00:00.000Z'
const T_PLUS_1M = '2026-12-01T10:01:00.000Z'
const T_PLUS_11M = '2026-12-01T10:11:00.000Z'
const T_PLUS_36H = '2026-12-02T22:00:00.000Z'
const T_PLUS_3D = '2026-12-04T10:00:00.000Z'
const EPOCH_ZERO = '1970-01-01T00:00:00.000Z'

const RATING_TO_GRADE: Record<SrsRating, Grade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
}

describe('fsrsAdapter (FSRS-7 / ts-fsrs@6.0.1)', () => {
  it('matches official DefaultScheduler({ version: "FSRS-7" }) across all ratings, sequences, and configs', async () => {
    const configs: Array<{
      adapter: FsrsAdapterConfig | undefined
      official: Parameters<typeof DefaultScheduler<'FSRS-7'>>[0]
    }> = [
      {
        adapter: undefined,
        official: {
          version: 'FSRS-7',
          desiredRetention: 0.9,
          enableShortTerm: true,
          learningSteps: ['1m', '10m'],
          relearningSteps: ['10m'],
          enableFuzz: false,
          maximumInterval: 36_500,
        },
      },
      {
        adapter: {
          desiredRetention: 0.85,
          allowModelOverride: false,
          learningSteps: ['1m', '10m'],
          relearningSteps: ['10m'],
          enableFuzz: true,
          maximumInterval: 1000,
        },
        official: {
          version: 'FSRS-7',
          desiredRetention: 0.85,
          allowModelOverride: false,
          learningSteps: ['1m', '10m'],
          relearningSteps: ['10m'],
          enableFuzz: true,
          maximumInterval: 1000,
        },
      },
    ]

    for (const pair of configs) {
      const officialScheduler = await DefaultScheduler(pair.official)
      const cardId = 'vocab-parity:recall'
      const now0 = new Date(T0)

      // 1. New card parity
      const officialNew = officialScheduler.newCard({ now: now0, cardId })
      const adapterNew = createInitialFsrsCard(
        { now: T0, vocabularyId: 'vocab-parity' },
        pair.adapter,
      )
      expect(adapterNew).toEqual(fromSchedulerCard(officialNew))

      // 2. Preview parity across all 4 ratings
      const adapterPreviews = previewCardRatings(
        { now: T0, vocabularyId: 'vocab-parity' },
        pair.adapter,
      )
      const officialPreviews = Array.from(
        officialScheduler.preview({ card: officialNew, now: now0 }),
      )
      for (const rating of SRS_RATINGS) {
        const match = officialPreviews.find(
          (item) => item.grade === RATING_TO_GRADE[rating],
        )!
        expect(adapterPreviews[rating].nextFsrsState).toEqual(
          fromSchedulerCard(match.card),
        )
      }

      // 3. Multi-step sequence parity: Again -> Good -> Good -> Again -> Easy
      const sequence: Array<{ rating: SrsRating; at: string }> = [
        { rating: 'again', at: T0 },
        { rating: 'good', at: T_PLUS_1M },
        { rating: 'good', at: T_PLUS_11M },
        { rating: 'again', at: T_PLUS_3D },
        { rating: 'easy', at: '2026-12-04T10:15:00.000Z' },
      ]

      let officialCard = officialNew
      let adapterKnowledge: KnowledgeState | null = null

      for (const [index, step] of sequence.entries()) {
        const officialResult = officialScheduler.review({
          card: officialCard,
          grade: RATING_TO_GRADE[step.rating],
          now: new Date(step.at),
        })
        officialCard = officialResult.card

        const adapterResult = reviewCard(
          {
            operationId: `op-parity-${index + 1}`,
            vocabularyId: 'vocab-parity',
            rating: step.rating,
            now: step.at,
            previousKnowledgeState: adapterKnowledge,
          },
          pair.adapter,
        )
        adapterKnowledge = adapterResult.nextKnowledgeState

        expect(adapterKnowledge.fsrs).toEqual(fromSchedulerCard(officialCard))
      }
    }
  })

  it('creates a new FSRS-7 card exclusively via scheduler.newCard with deterministic or explicit cardId', () => {
    const byVocab = createInitialFsrsCard({
      now: T0,
      vocabularyId: 'word-42',
    })

    expect(isFsrsPersistedState(byVocab)).toBe(true)
    expect(byVocab).toEqual({
      algorithm: 'fsrs-7',
      cardId: 'word-42:recall',
      state: 'new',
      scheduleStatus: 'new',
      dueAt: T0,
      lastReviewedAt: null,
      stability: 0,
      stabilityFast: 0,
      difficulty: 0,
      scheduledDays: 0,
      learningStep: 0,
      reps: 0,
      lapses: 0,
    })

    expect(buildDefaultCardId('word-42')).toBe('word-42:recall')
    expect(buildDefaultCardId('word-42', 'writing')).toBe('word-42:writing')

    const explicit = createInitialFsrsCard({
      now: new Date(T0),
      cardId: 'custom-card-id',
    })
    expect(explicit.cardId).toBe('custom-card-id')

    const generated = createInitialFsrsCard({ now: T0 })
    expect(generated.cardId.length).toBeGreaterThan(0)
  })

  it('round-trips all four card states (new, learning, review, relearning) and maps lastReviewedAt <-> lastReviewAt', () => {
    const newPersisted = createInitialFsrsCard({
      now: T0,
      vocabularyId: 'vocab-rt',
    })
    const learningPersisted = reviewCard({
      operationId: 'rt-1',
      vocabularyId: 'vocab-rt',
      rating: 'again',
      now: T0,
    }).nextKnowledgeState.fsrs!
    const reviewPersisted = reviewCard({
      operationId: 'rt-2',
      vocabularyId: 'vocab-rt',
      rating: 'good',
      now: T0,
    }).nextKnowledgeState.fsrs!
    const relearningPersisted = reviewCard({
      operationId: 'rt-3',
      vocabularyId: 'vocab-rt',
      rating: 'again',
      now: T_PLUS_3D,
      previousKnowledgeState: {
        correctCount: 1,
        incorrectCount: 0,
        lastReviewedAt: T0,
        lastReviewLogId: 'rt-2',
        fsrs: reviewPersisted,
      },
    }).nextKnowledgeState.fsrs!

    expect(newPersisted.state).toBe('new')
    expect(learningPersisted.state).toBe('learning')
    expect(reviewPersisted.state).toBe('review')
    expect(relearningPersisted.state).toBe('relearning')

    const expectedEnums: Record<FsrsPersistedState['state'], State> = {
      new: State.New,
      learning: State.Learning,
      review: State.Review,
      relearning: State.Relearning,
    }

    for (const persisted of [
      newPersisted,
      learningPersisted,
      reviewPersisted,
      relearningPersisted,
    ]) {
      const schedulerCard = toSchedulerCard(persisted)

      // Domain-only `algorithm` and `lastReviewedAt` are not placed on library card
      expect('algorithm' in schedulerCard).toBe(false)
      expect('lastReviewedAt' in schedulerCard).toBe(false)
      expect(schedulerCard.state).toBe(expectedEnums[persisted.state])
      expect(schedulerCard.dueAt).toBeInstanceOf(Date)
      expect(schedulerCard.dueAt.toISOString()).toBe(persisted.dueAt)

      if (persisted.lastReviewedAt === null) {
        expect(schedulerCard.lastReviewAt).toBeNull()
      } else {
        expect(schedulerCard.lastReviewAt).toBeInstanceOf(Date)
        expect(schedulerCard.lastReviewAt?.toISOString()).toBe(
          persisted.lastReviewedAt,
        )
      }

      // Full lossless round-trip back to FsrsPersistedState
      const restored = fromSchedulerCard(schedulerCard)
      expect(restored).toEqual(persisted)
    }
  })

  it('evaluates all four ratings, preserves FSRS-7 stabilityFast, and guarantees preview === review parity', () => {
    // 1. Parity on a brand-new card (shared deterministic cardId via vocabularyId)
    const newPreviews = previewCardRatings({
      now: T0,
      vocabularyId: 'vocab-preview',
    })

    for (const rating of SRS_RATINGS) {
      const reviewed = reviewCard({
        operationId: `op-new-${rating}`,
        vocabularyId: 'vocab-preview',
        rating,
        now: T0,
      })

      expect(isKnowledgeState(reviewed.nextKnowledgeState)).toBe(true)
      expect(isReviewLogEntry(reviewed.reviewLogEntry)).toBe(true)
      expect(reviewed.elapsedDays).toBe(0)

      const fsrs = reviewed.nextKnowledgeState.fsrs!
      expect(fsrs.stability).toBeGreaterThan(0)
      expect(fsrs.stabilityFast).toBeGreaterThan(0)
      expect(fsrs.difficulty).toBeGreaterThanOrEqual(1)
      expect(fsrs.difficulty).toBeLessThanOrEqual(10)

      expect(newPreviews[rating].nextFsrsState).toEqual(fsrs)
      expect(newPreviews[rating].dueAt).toBe(fsrs.dueAt)
      expect(newPreviews[rating].scheduledDays).toBe(fsrs.scheduledDays)
      expect(newPreviews[rating].nextState).toBe(fsrs.state)
      expect(newPreviews[rating].intervalMs).toBe(
        Date.parse(fsrs.dueAt) - Date.parse(T0),
      )

      if (rating === 'again') {
        expect(reviewed.nextKnowledgeState.correctCount).toBe(0)
        expect(reviewed.nextKnowledgeState.incorrectCount).toBe(1)
      } else {
        expect(reviewed.nextKnowledgeState.correctCount).toBe(1)
        expect(reviewed.nextKnowledgeState.incorrectCount).toBe(0)
      }
    }

    // 2. Parity on an already-reviewed card after 36 hours
    const baseReview = reviewCard({
      operationId: 'op-base',
      vocabularyId: 'vocab-preview',
      rating: 'good',
      now: T0,
    })

    const followUpPreviews = previewCardRatings({
      now: T_PLUS_36H,
      previousKnowledgeState: baseReview.nextKnowledgeState,
    })

    for (const rating of SRS_RATINGS) {
      const followUpReview = reviewCard({
        operationId: `op-followup-${rating}`,
        vocabularyId: 'vocab-preview',
        rating,
        now: T_PLUS_36H,
        previousKnowledgeState: baseReview.nextKnowledgeState,
      })

      expect(followUpPreviews[rating].nextFsrsState).toEqual(
        followUpReview.nextKnowledgeState.fsrs,
      )
      expect(followUpReview.elapsedDays).toBe(1.5)
    }
  })

  it('tracks New -> Learning -> Review -> Relearning transitions and allowModelOverride behavior', () => {
    // Under default FSRS-7 allowModelOverride: true, Good on New graduates directly to Review (> 1d),
    // whereas under allowModelOverride: false, Good on New stays in Learning at 10m (step 1).
    const defaultGood = reviewCard({
      operationId: 'op-override-on',
      vocabularyId: 'vocab-mode',
      rating: 'good',
      now: T0,
    })
    expect(defaultGood.nextKnowledgeState.fsrs?.state).toBe('review')
    expect(defaultGood.nextKnowledgeState.fsrs?.scheduledDays).toBeGreaterThan(
      1,
    )

    const strictStepsGood = reviewCard(
      {
        operationId: 'op-override-off',
        vocabularyId: 'vocab-mode',
        rating: 'good',
        now: T0,
      },
      { allowModelOverride: false },
    )
    expect(strictStepsGood.nextKnowledgeState.fsrs?.state).toBe('learning')
    expect(strictStepsGood.nextKnowledgeState.fsrs?.learningStep).toBe(1)
    expect(strictStepsGood.nextKnowledgeState.fsrs?.scheduledDays).toBeCloseTo(
      10 / 1440,
      10,
    )

    // Full lifecycle chain under default FSRS-7: New --(Again)--> Learning --(Good)--> Learning --(Good)--> Review --(Again)--> Relearning
    const r1 = reviewCard({
      operationId: 'lc-1',
      vocabularyId: 'vocab-lc',
      rating: 'again',
      now: T0,
      previousKnowledgeState: undefined,
    })
    expect(r1.nextKnowledgeState.fsrs?.state).toBe('learning')
    expect(r1.nextKnowledgeState.fsrs?.scheduleStatus).toBe('learning')
    expect(r1.nextKnowledgeState.fsrs?.learningStep).toBe(0)
    expect(r1.nextKnowledgeState.fsrs?.lapses).toBe(0)

    const r2 = reviewCard({
      operationId: 'lc-2',
      vocabularyId: 'vocab-lc',
      rating: 'good',
      now: T_PLUS_1M,
      previousKnowledgeState: r1.nextKnowledgeState,
    })
    expect(r2.nextKnowledgeState.fsrs?.state).toBe('learning')
    expect(r2.nextKnowledgeState.fsrs?.learningStep).toBe(1)

    const r3 = reviewCard({
      operationId: 'lc-3',
      vocabularyId: 'vocab-lc',
      rating: 'good',
      now: T_PLUS_11M,
      previousKnowledgeState: r2.nextKnowledgeState,
    })
    expect(r3.nextKnowledgeState.fsrs?.state).toBe('review')
    expect(r3.nextKnowledgeState.fsrs?.scheduleStatus).toBe('review')
    expect(r3.nextKnowledgeState.fsrs?.learningStep).toBe(0)
    expect(r3.nextKnowledgeState.fsrs?.lapses).toBe(0)

    const r4 = reviewCard({
      operationId: 'lc-4',
      vocabularyId: 'vocab-lc',
      rating: 'again',
      now: T_PLUS_3D,
      previousKnowledgeState: r3.nextKnowledgeState,
    })
    expect(r4.nextKnowledgeState.fsrs?.state).toBe('relearning')
    expect(r4.nextKnowledgeState.fsrs?.scheduleStatus).toBe('learning')
    expect(r4.nextKnowledgeState.fsrs?.reps).toBe(4)
    expect(r4.nextKnowledgeState.fsrs?.lapses).toBe(1)

    // Generated log entries form a valid, reconcilable, undoable domain chain
    const chain = [
      r1.reviewLogEntry,
      r2.reviewLogEntry,
      r3.reviewLogEntry,
      r4.reviewLogEntry,
    ]
    expect(orderReviewLogChain(chain).map((entry) => entry.id)).toEqual([
      'lc-1',
      'lc-2',
      'lc-3',
      'lc-4',
    ])
    expect(reconcileKnowledgeState(undefined, chain).knowledgeState).toEqual(
      r4.nextKnowledgeState,
    )
    expect(
      resolveUndoKnowledgeState(r4.nextKnowledgeState, chain)
        .restoredKnowledgeState,
    ).toEqual(r3.nextKnowledgeState)
  })

  it('preserves pre-FSRS migrated counters, handles null/undefined previousKnowledgeState, and never mutates inputs', () => {
    const fromNull = reviewCard({
      operationId: 'op-from-null',
      vocabularyId: 'vocab-null',
      rating: 'hard',
      now: T0,
      previousKnowledgeState: null,
    })
    expect(fromNull.reviewLogEntry.previousKnowledgeState).toBeNull()
    expect(fromNull.reviewLogEntry.previousReviewLogId).toBeNull()
    expect(fromNull.nextKnowledgeState.correctCount).toBe(1)
    expect(fromNull.nextKnowledgeState.incorrectCount).toBe(0)

    const legacyKnowledge: KnowledgeState = Object.freeze({
      correctCount: 7,
      incorrectCount: 3,
      lastReviewedAt: '2026-11-10T08:00:00.000Z',
    })

    const migratedReview = reviewCard({
      operationId: 'op-migrated',
      vocabularyId: 'vocab-legacy',
      rating: 'good',
      now: T0,
      previousKnowledgeState: legacyKnowledge,
    })

    expect(migratedReview.elapsedDays).toBe(0)
    expect(migratedReview.nextKnowledgeState.correctCount).toBe(8)
    expect(migratedReview.nextKnowledgeState.incorrectCount).toBe(3)
    expect(migratedReview.reviewLogEntry.previousReviewLogId).toBeNull()
    expect(migratedReview.reviewLogEntry.previousKnowledgeState).toEqual(
      legacyKnowledge,
    )

    // Mutating returned objects must not affect the reviewLogEntry snapshots or input
    const secondInputSnapshot = structuredClone(
      migratedReview.nextKnowledgeState,
    )
    const frozenInput: KnowledgeState = {
      ...migratedReview.nextKnowledgeState,
      fsrs: Object.freeze({ ...migratedReview.nextKnowledgeState.fsrs! }),
    }
    Object.freeze(frozenInput)

    const followUp = reviewCard({
      operationId: 'op-migrated-2',
      vocabularyId: 'vocab-legacy',
      rating: 'easy',
      now: T_PLUS_3D,
      previousKnowledgeState: frozenInput,
    })

    expect(frozenInput).toEqual(secondInputSnapshot)
    expect(followUp.reviewLogEntry.previousKnowledgeState).toEqual(
      secondInputSnapshot,
    )
  })

  it('calculates fractional UTC elapsedDays and handles negative clock skew explicitly', () => {
    expect(calculateElapsedDays(undefined, T0)).toBe(0)
    expect(calculateElapsedDays(null, T0)).toBe(0)

    const reviewed = reviewCard({
      operationId: 'op-time-1',
      vocabularyId: 'vocab-time',
      rating: 'good',
      now: T0,
    })

    // 36 hours = 1.5 UTC days; 15 minutes = 15 / 1440 UTC days
    expect(calculateElapsedDays(reviewed.nextKnowledgeState, T_PLUS_36H)).toBe(
      1.5,
    )
    expect(
      calculateElapsedDays(
        reviewed.nextKnowledgeState.fsrs,
        '2026-12-01T10:15:00.000Z',
      ),
    ).toBeCloseTo(15 / 1440, 12)

    // Clock skew: 500ms earlier than lastReviewedAt
    const skewedEarlier = '2026-12-01T09:59:59.500Z'

    for (const fn of [
      () => calculateElapsedDays(reviewed.nextKnowledgeState, skewedEarlier),
      () =>
        previewCardRatings({
          now: skewedEarlier,
          previousKnowledgeState: reviewed.nextKnowledgeState,
        }),
      () =>
        reviewCard({
          operationId: 'op-skew',
          vocabularyId: 'vocab-time',
          rating: 'good',
          now: skewedEarlier,
          previousKnowledgeState: reviewed.nextKnowledgeState,
        }),
    ]) {
      try {
        fn()
        expect.unreachable('Expected clock skew to throw FsrsAdapterError')
      } catch (error) {
        expect(error).toBeInstanceOf(FsrsAdapterError)
        expect((error as FsrsAdapterError).reason).toBe(
          'review-time-before-last-review',
        )
      }
    }

    // Live clock clamping resolves negative clock drift safely to lastReviewedAt (elapsedDays = 0)
    const clampedNow = clampReviewTimestampToLastReview(
      reviewed.nextKnowledgeState,
      skewedEarlier,
    )
    expect(clampedNow.toISOString()).toBe(T0)

    const afterClamped = reviewCard({
      operationId: 'op-after-clamp',
      vocabularyId: 'vocab-time',
      rating: 'good',
      now: clampedNow,
      previousKnowledgeState: reviewed.nextKnowledgeState,
    })
    expect(afterClamped.elapsedDays).toBe(0)
    expect(afterClamped.nextKnowledgeState.lastReviewedAt).toBe(T0)
  })

  it('rejects epoch-zero timestamps, malformed dates, corrupted states, and cardId mismatches with typed FsrsAdapterError', () => {
    const expectAdapterError = (
      fn: () => unknown,
      expectedReason: FsrsAdapterError['reason'],
    ) => {
      try {
        fn()
        expect.unreachable(`Expected FsrsAdapterError("${expectedReason}")`)
      } catch (error) {
        expect(error).toBeInstanceOf(FsrsAdapterError)
        expect((error as FsrsAdapterError).reason).toBe(expectedReason)
      }
    }

    // Epoch-zero (string and Date(0))
    expectAdapterError(
      () => createInitialFsrsCard({ now: EPOCH_ZERO }),
      'invalid-timestamp',
    )
    expectAdapterError(
      () => createInitialFsrsCard({ now: new Date(0) }),
      'invalid-timestamp',
    )
    expectAdapterError(
      () =>
        toSchedulerCard({
          algorithm: 'fsrs-7',
          cardId: 'epoch-card',
          state: 'new',
          scheduleStatus: 'new',
          dueAt: EPOCH_ZERO,
          lastReviewedAt: null,
          stability: 0,
          stabilityFast: 0,
          difficulty: 0,
          scheduledDays: 0,
          learningStep: 0,
          reps: 0,
          lapses: 0,
        }),
      'invalid-timestamp',
    )

    // Invalid dates (NaN Date, non-UTC offset, missing milliseconds)
    expectAdapterError(
      () => createInitialFsrsCard({ now: new Date('invalid') }),
      'invalid-timestamp',
    )
    expectAdapterError(
      () => createInitialFsrsCard({ now: '2026-12-01T15:00:00.000+05:00' }),
      'invalid-timestamp',
    )
    expectAdapterError(
      () => createInitialFsrsCard({ now: '2026-12-01T10:00:00Z' }),
      'invalid-timestamp',
    )

    // Corrupted persisted state & KnowledgeState
    expectAdapterError(
      () =>
        toSchedulerCard({
          algorithm: 'fsrs-7',
          cardId: 'bad-card',
          state: 'review',
          scheduleStatus: 'review',
          dueAt: T_PLUS_3D,
          lastReviewedAt: T0,
          stability: 0, // invalid for state === 'review'
          stabilityFast: 1,
          difficulty: 5,
          scheduledDays: 3,
          learningStep: 0,
          reps: 1,
          lapses: 0,
        }),
      'invalid-persisted-state',
    )

    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-corrupt',
          vocabularyId: 'vocab-corrupt',
          rating: 'good',
          now: T0,
          previousKnowledgeState: {
            correctCount: -1,
            incorrectCount: 0,
          },
        }),
      'invalid-knowledge-state',
    )

    // Explicit cardId mismatch against existing card
    const existing = reviewCard({
      operationId: 'op-1',
      vocabularyId: 'vocab-1',
      rating: 'good',
      now: T0,
    })

    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-2',
          vocabularyId: 'vocab-1',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: existing.nextKnowledgeState,
          cardId: 'different-card-id',
        }),
      'card-id-mismatch',
    )

    // Invalid untrimmed IDs, rating, direction, and scheduler config
    expectAdapterError(
      () => createInitialFsrsCard({ now: T0, cardId: ' untrimmed ' }),
      'invalid-card-id',
    )
    expectAdapterError(
      () =>
        reviewCard({
          operationId: ' op-space ',
          vocabularyId: 'vocab-1',
          rating: 'good',
          now: T0,
        }),
      'invalid-operation-input',
    )
    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-bad-rating',
          vocabularyId: 'vocab-1',
          rating: 'perfect' as SrsRating,
          now: T0,
        }),
      'invalid-rating',
    )
    expectAdapterError(
      () =>
        createInitialFsrsCard(
          { now: T0 },
          { desiredRetention: 1.5 },
        ),
      'invalid-config',
    )
  })
})
