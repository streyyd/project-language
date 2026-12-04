import {
  DEFAULT_MAXIMUM_INTERVAL,
  DefaultScheduler,
  Rating,
  State,
  type Grade,
} from 'ts-fsrs'
import { migrateFSRS7Parameters } from 'ts-fsrs/models/fsrs-7'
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
  extractCardOwnership,
  fromSchedulerCard,
  previewCardRatings,
  reviewCard,
  toSchedulerCard,
  type ConfirmedLegacyCardOwner,
  type FsrsAdapterConfig,
  type FsrsSchedulerCard,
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

function expectAdapterError(
  fn: () => unknown,
  expectedReason: FsrsAdapterError['reason'],
): void {
  try {
    fn()
    expect.unreachable(`Expected FsrsAdapterError("${expectedReason}")`)
  } catch (error) {
    expect(error).toBeInstanceOf(FsrsAdapterError)
    expect((error as FsrsAdapterError).reason).toBe(expectedReason)
  }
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

    const parityOwner = {
      vocabularyId: 'vocab-parity',
      direction: 'recall',
    } as const

    for (const pair of configs) {
      const officialScheduler = await DefaultScheduler(pair.official)
      const cardId = 'vocab-parity:recall'
      const now0 = new Date(T0)

      // 1. New card parity (bound to vocab-parity / recall)
      const officialNew = officialScheduler.newCard({ now: now0, cardId })
      const adapterNew = createInitialFsrsCard(
        { now: T0, vocabularyId: 'vocab-parity' },
        pair.adapter,
      )
      expect(adapterNew).toEqual(fromSchedulerCard(officialNew, parityOwner))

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
          fromSchedulerCard(match.card, parityOwner),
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

        expect(adapterKnowledge.fsrs).toEqual(
          fromSchedulerCard(officialCard, parityOwner),
        )
      }
    }
  })

  it('creates a new FSRS-7 card exclusively via scheduler.newCard with atomic ownership on word-bound cards', () => {
    const byVocab = createInitialFsrsCard({
      now: T0,
      vocabularyId: 'word-42',
    })

    expect(isFsrsPersistedState(byVocab)).toBe(true)
    expect(byVocab).toEqual({
      algorithm: 'fsrs-7',
      cardId: 'word-42:recall',
      vocabularyId: 'word-42',
      direction: 'recall',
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

    const byVocabWithCustomId = createInitialFsrsCard({
      now: T0,
      vocabularyId: 'word-42',
      direction: 'writing',
      cardId: 'custom-writing-card',
    })
    expect(byVocabWithCustomId.cardId).toBe('custom-writing-card')
    expect(byVocabWithCustomId.vocabularyId).toBe('word-42')
    expect(byVocabWithCustomId.direction).toBe('writing')

    expect(buildDefaultCardId('word-42')).toBe('word-42:recall')
    expect(buildDefaultCardId('word-42', 'writing')).toBe('word-42:writing')

    const explicit = createInitialFsrsCard({
      now: new Date(T0),
      cardId: 'custom-card-id',
    })
    expect(explicit.cardId).toBe('custom-card-id')
    expect(explicit.vocabularyId).toBeUndefined()
    expect(explicit.direction).toBeUndefined()

    const generated = createInitialFsrsCard({ now: T0 })
    expect(generated.cardId.length).toBeGreaterThan(0)
    expect(generated.vocabularyId).toBeUndefined()
    expect(generated.direction).toBeUndefined()
  })

  it('round-trips all four card states, strips domain/owner fields on toSchedulerCard, and restores ownership on fromSchedulerCard', () => {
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
      const ownership = extractCardOwnership(persisted)
      expect(ownership).toEqual({
        vocabularyId: 'vocab-rt',
        direction: 'recall',
      })

      const schedulerCard = toSchedulerCard(persisted)

      // Domain-only `algorithm`, `vocabularyId`, `direction`, and `lastReviewedAt` are separated from library card
      expect('algorithm' in schedulerCard).toBe(false)
      expect('vocabularyId' in schedulerCard).toBe(false)
      expect('direction' in schedulerCard).toBe(false)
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

      // Full lossless round-trip back to FsrsPersistedState including ownership metadata
      const restored = fromSchedulerCard(schedulerCard, ownership)
      expect(restored).toEqual(persisted)
    }
  })

  it('evaluates all four ratings, preserves FSRS-7 stabilityFast, and guarantees preview === review parity', () => {
    // 1. Parity on a brand-new card (shared deterministic cardId & ownership via vocabularyId)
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
      resolveUndoKnowledgeState(r4.nextKnowledgeState, chain, 'lc-4'),
    ).toEqual({
      status: 'ready',
      undoneLogId: 'lc-4',
      restoredKnowledgeState: r3.nextKnowledgeState,
    })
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
    expect(migratedReview.nextKnowledgeState.fsrs?.vocabularyId).toBe(
      'vocab-legacy',
    )
    expect(migratedReview.nextKnowledgeState.fsrs?.direction).toBe('recall')
    expect(migratedReview.reviewLogEntry.previousReviewLogId).toBeNull()
    expect(migratedReview.reviewLogEntry.previousKnowledgeState).toEqual(
      legacyKnowledge,
    )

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

    expect(calculateElapsedDays(reviewed.nextKnowledgeState, T_PLUS_36H)).toBe(
      1.5,
    )
    expect(
      calculateElapsedDays(
        reviewed.nextKnowledgeState.fsrs,
        '2026-12-01T10:15:00.000Z',
      ),
    ).toBeCloseTo(15 / 1440, 12)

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
      expectAdapterError(fn, 'review-time-before-last-review')
    }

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

    expectAdapterError(
      () =>
        toSchedulerCard({
          algorithm: 'fsrs-7',
          cardId: 'bad-card',
          state: 'review',
          scheduleStatus: 'review',
          dueAt: T_PLUS_3D,
          lastReviewedAt: T0,
          stability: 0,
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
      () => createInitialFsrsCard({ now: T0 }, { desiredRetention: 1.5 }),
      'invalid-config',
    )
  })

  // --- Stage C: Integrity & Validation Test Suite ---

  it('[Stage C 1-3] enforces vocabularyId, direction, explicit cardId, and confirmedOwner legacy upgrade rules', () => {
    // 1. Cross-vocabulary mismatch (both default cardId and custom explicit cardId)
    const wordADefault = reviewCard({
      operationId: 'op-a-default',
      vocabularyId: 'word-a',
      direction: 'recall',
      rating: 'good',
      now: T0,
    })
    const wordACustom = reviewCard({
      operationId: 'op-a-custom',
      vocabularyId: 'word-a',
      direction: 'recall',
      cardId: 'custom-card-777',
      rating: 'good',
      now: T0,
    })

    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-cross-vocab-1',
          vocabularyId: 'word-b',
          direction: 'recall',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: wordADefault.nextKnowledgeState,
        }),
      'card-vocabulary-mismatch',
    )
    expectAdapterError(
      () =>
        previewCardRatings({
          now: T_PLUS_3D,
          vocabularyId: 'word-b',
          direction: 'recall',
          previousKnowledgeState: wordADefault.nextKnowledgeState,
        }),
      'card-vocabulary-mismatch',
    )
    // Even if caller supplies matching custom cardId, wrong vocabularyId is rejected
    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-cross-vocab-2',
          vocabularyId: 'word-b',
          direction: 'recall',
          cardId: 'custom-card-777',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: wordACustom.nextKnowledgeState,
        }),
      'card-vocabulary-mismatch',
    )

    // 2. Cross-direction mismatch
    const wordARecognition = reviewCard({
      operationId: 'op-a-recog',
      vocabularyId: 'word-a',
      direction: 'recognition',
      rating: 'good',
      now: T0,
    })

    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-cross-dir-1',
          vocabularyId: 'word-a',
          direction: 'recall',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: wordARecognition.nextKnowledgeState,
        }),
      'card-direction-mismatch',
    )
    // Omitting direction on reviewCard defaults to 'recall', so 'recognition' card is rejected
    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-cross-dir-2',
          vocabularyId: 'word-a',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: wordARecognition.nextKnowledgeState,
        }),
      'card-direction-mismatch',
    )
    expectAdapterError(
      () =>
        previewCardRatings({
          now: T_PLUS_3D,
          vocabularyId: 'word-a',
          direction: 'writing',
          previousKnowledgeState: wordARecognition.nextKnowledgeState,
        }),
      'card-direction-mismatch',
    )

    // Partial binding (direction without vocabularyId) on card creation/preview is rejected
    expectAdapterError(
      () => createInitialFsrsCard({ now: T0, direction: 'writing' }),
      'invalid-operation-input',
    )
    expectAdapterError(
      () => previewCardRatings({ now: T0, direction: 'writing' }),
      'invalid-operation-input',
    )

    // 3. Explicit cardId conflict vs matching explicit cardId on bound card
    expectAdapterError(
      () =>
        previewCardRatings({
          now: T_PLUS_3D,
          vocabularyId: 'word-a',
          direction: 'recall',
          cardId: 'wrong-explicit-id',
          previousKnowledgeState: wordACustom.nextKnowledgeState,
        }),
      'card-id-mismatch',
    )

    const validCustomFollowUp = reviewCard({
      operationId: 'op-a-custom-2',
      vocabularyId: 'word-a',
      direction: 'recall',
      cardId: 'custom-card-777',
      rating: 'easy',
      now: T_PLUS_3D,
      previousKnowledgeState: wordACustom.nextKnowledgeState,
    })
    expect(validCustomFollowUp.nextKnowledgeState.fsrs?.cardId).toBe(
      'custom-card-777',
    )
    expect(validCustomFollowUp.nextKnowledgeState.fsrs?.vocabularyId).toBe(
      'word-a',
    )
    expect(validCustomFollowUp.nextKnowledgeState.fsrs?.direction).toBe(
      'recall',
    )

    // Legacy unbound card: NEVER inferred from cardId (even if cardId looks like "word-legacy:recall")!
    const unboundLegacyState: KnowledgeState = {
      correctCount: 1,
      incorrectCount: 0,
      lastReviewedAt: T0,
      lastReviewLogId: 'op-legacy-0',
      fsrs: {
        algorithm: 'fsrs-7',
        cardId: 'word-legacy:recall',
        state: 'review',
        scheduleStatus: 'review',
        dueAt: T_PLUS_3D,
        lastReviewedAt: T0,
        stability: 3.9221,
        stabilityFast: 3.13768,
        difficulty: 3.53072398,
        scheduledDays: 3,
        learningStep: 0,
        reps: 1,
        lapses: 0,
      },
    }
    const legacyRootLog = {
      id: 'op-legacy-0',
      vocabularyId: 'word-legacy',
      direction: 'recall' as const,
      previousReviewLogId: null,
      rating: 'good' as const,
      reviewedAt: T0,
      elapsedDays: 0,
      previousKnowledgeState: null,
      nextKnowledgeState: structuredClone(unboundLegacyState),
    }

    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-legacy-no-confirm',
          vocabularyId: 'word-legacy',
          direction: 'recall',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: unboundLegacyState,
        }),
      'unverified-card-ownership',
    )
    expectAdapterError(
      () =>
        previewCardRatings({
          now: T_PLUS_3D,
          previousKnowledgeState: unboundLegacyState,
        }),
      'unverified-card-ownership',
    )

    const confirmedOwner: ConfirmedLegacyCardOwner = {
      vocabularyId: 'word-legacy',
      direction: 'recall',
      cardId: 'word-legacy:recall',
    }

    // Mismatched confirmedOwner fields are rejected
    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-legacy-wrong-id',
          vocabularyId: 'word-legacy',
          direction: 'recall',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: unboundLegacyState,
          confirmedOwner: { ...confirmedOwner, cardId: 'other-card' },
        }),
      'card-id-mismatch',
    )
    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-legacy-wrong-vocab',
          vocabularyId: 'other-word',
          direction: 'recall',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: unboundLegacyState,
          confirmedOwner,
        }),
      'card-vocabulary-mismatch',
    )
    expectAdapterError(
      () =>
        reviewCard({
          operationId: 'op-legacy-wrong-dir',
          vocabularyId: 'word-legacy',
          direction: 'recognition',
          rating: 'good',
          now: T_PLUS_3D,
          previousKnowledgeState: unboundLegacyState,
          confirmedOwner,
        }),
      'card-direction-mismatch',
    )

    // Valid confirmedOwner upgrades the legacy card to carry permanent ownership
    const upgradedLegacy = reviewCard({
      operationId: 'op-legacy-upgraded',
      vocabularyId: 'word-legacy',
      direction: 'recall',
      rating: 'good',
      now: T_PLUS_3D,
      previousKnowledgeState: unboundLegacyState,
      confirmedOwner,
    })
    expect(upgradedLegacy.nextKnowledgeState.fsrs?.vocabularyId).toBe(
      'word-legacy',
    )
    expect(upgradedLegacy.nextKnowledgeState.fsrs?.direction).toBe('recall')
    // Previous snapshot retains exact unbound legacy state for lossless Undo
    expect(
      upgradedLegacy.reviewLogEntry.previousKnowledgeState?.fsrs?.vocabularyId,
    ).toBeUndefined()
    expect(
      resolveUndoKnowledgeState(
        upgradedLegacy.nextKnowledgeState,
        [legacyRootLog, upgradedLegacy.reviewLogEntry],
        'op-legacy-upgraded',
        confirmedOwner,
      ),
    ).toEqual({
      status: 'ready',
      undoneLogId: 'op-legacy-upgraded',
      restoredKnowledgeState: unboundLegacyState,
    })
  })

  it('[Stage C 4-5] validates fromSchedulerCard strictly: rejects lastReviewAt: undefined and invalid state, scheduleStatus, cardId, dates, and numbers', () => {
    const validReviewed = reviewCard({
      operationId: 'op-sched-valid',
      vocabularyId: 'vocab-sched',
      rating: 'good',
      now: T0,
    }).nextKnowledgeState.fsrs!
    const baseCard = toSchedulerCard(validReviewed)

    // 4. lastReviewAt: undefined -> invalid-scheduler-card
    expectAdapterError(
      () =>
        fromSchedulerCard({
          ...baseCard,
          lastReviewAt: undefined as unknown as Date | null,
        }),
      'invalid-scheduler-card',
    )

    const newSchedulerCard = toSchedulerCard(
      createInitialFsrsCard({ now: T0, vocabularyId: 'vocab-sched' }),
    )
    expectAdapterError(
      () =>
        fromSchedulerCard({
          ...newSchedulerCard,
          lastReviewAt: undefined as unknown as Date | null,
        }),
      'invalid-scheduler-card',
    )

    // 5. Invalid state, scheduleStatus, cardId, dates, and numeric fields
    const invalidCards: unknown[] = [
      null,
      'not-an-object',
      { ...baseCard, state: 99 },
      { ...baseCard, state: 'review' },
      { ...baseCard, state: Number.NaN },
      { ...baseCard, scheduleStatus: 'suspended' },
      { ...baseCard, scheduleStatus: 'unknown' },
      { ...baseCard, scheduleStatus: undefined },
      { ...baseCard, cardId: '' },
      { ...baseCard, cardId: ' untrimmed ' },
      { ...baseCard, cardId: Number.NaN },
      { ...baseCard, cardId: Number.POSITIVE_INFINITY },
      { ...baseCard, dueAt: T_PLUS_3D },
      { ...baseCard, dueAt: new Date('invalid') },
      { ...baseCard, dueAt: new Date(0) },
      { ...baseCard, lastReviewAt: T0 },
      { ...baseCard, lastReviewAt: new Date('invalid') },
      { ...baseCard, lastReviewAt: new Date(0) },
      { ...baseCard, stability: Number.NaN },
      { ...baseCard, stability: Number.POSITIVE_INFINITY },
      { ...baseCard, stability: -1 },
      { ...baseCard, stability: 0 },
      { ...baseCard, stability: 36_501 },
      { ...baseCard, stabilityFast: Number.NaN },
      { ...baseCard, stabilityFast: 0 },
      { ...baseCard, difficulty: Number.NaN },
      { ...baseCard, difficulty: 0.5 },
      { ...baseCard, difficulty: 10.5 },
      { ...baseCard, scheduledDays: -0.1 },
      { ...baseCard, scheduledDays: Number.NaN },
      { ...baseCard, learningStep: -1 },
      { ...baseCard, learningStep: 1.5 },
      { ...baseCard, learningStep: Number.MAX_SAFE_INTEGER + 1 },
      { ...baseCard, reps: -1 },
      { ...baseCard, reps: 1.2 },
      { ...baseCard, reps: Number.MAX_SAFE_INTEGER + 1 },
      { ...baseCard, lapses: -1 },
      { ...baseCard, lapses: 0.5 },
      { ...baseCard, reps: 1, lapses: 2 },
    ]

    for (const badCard of invalidCards) {
      expectAdapterError(
        () => fromSchedulerCard(badCard as FsrsSchedulerCard),
        'invalid-scheduler-card',
      )
    }
  })

  it('[Stage C 6] detects timestamp inconsistencies between KnowledgeState.lastReviewedAt and fsrs.lastReviewedAt while preserving legacy KnowledgeState', () => {
    const validReviewed = reviewCard({
      operationId: 'op-ts-1',
      vocabularyId: 'vocab-ts',
      rating: 'good',
      now: T0,
    }).nextKnowledgeState

    const divergentTimestamps: KnowledgeState = {
      ...validReviewed,
      lastReviewedAt: T_PLUS_1M, // disagrees with validReviewed.fsrs.lastReviewedAt (T0)
    }

    const newCardWithOuterTimestamp: KnowledgeState = {
      correctCount: 0,
      incorrectCount: 0,
      lastReviewedAt: T0, // contradicts fsrs.lastReviewedAt === null
      fsrs: createInitialFsrsCard({ now: T0, vocabularyId: 'vocab-ts' }),
    }

    const missingOuterTimestamp: KnowledgeState = {
      correctCount: 1,
      incorrectCount: 0,
      lastReviewLogId: 'op-ts-1',
      fsrs: validReviewed.fsrs,
    }

    for (const inconsistent of [
      divergentTimestamps,
      newCardWithOuterTimestamp,
      missingOuterTimestamp,
    ]) {
      expectAdapterError(
        () => calculateElapsedDays(inconsistent, T_PLUS_3D),
        'timestamp-mismatch',
      )
      expectAdapterError(
        () => clampReviewTimestampToLastReview(inconsistent, T_PLUS_3D),
        'timestamp-mismatch',
      )
      expectAdapterError(
        () =>
          previewCardRatings({
            now: T_PLUS_3D,
            previousKnowledgeState: inconsistent,
          }),
        'timestamp-mismatch',
      )
      expectAdapterError(
        () =>
          reviewCard({
            operationId: 'op-ts-2',
            vocabularyId: 'vocab-ts',
            rating: 'good',
            now: T_PLUS_3D,
            previousKnowledgeState: inconsistent,
          }),
        'timestamp-mismatch',
      )
    }

    // Legacy KnowledgeState without fsrs continues to work cleanly
    const legacyState: KnowledgeState = {
      correctCount: 3,
      incorrectCount: 1,
      lastReviewedAt: '2026-11-01T12:00:00.000Z',
    }
    expect(calculateElapsedDays(legacyState, T0)).toBe(0)
    expect(clampReviewTimestampToLastReview(legacyState, T0).toISOString()).toBe(
      T0,
    )
    expect(
      reviewCard({
        operationId: 'op-ts-legacy',
        vocabularyId: 'vocab-ts',
        rating: 'good',
        now: T0,
        previousKnowledgeState: legacyState,
      }).nextKnowledgeState.correctCount,
    ).toBe(4)
  })

  it('[Stage C 7-8] validates all 10 FsrsAdapterConfig parameters for both value ranges and runtime types without silent normalization', () => {
    const validWeights = migrateFSRS7Parameters(undefined)

    // Valid configuration exercising all 10 fields explicitly
    const fullValidConfig: FsrsAdapterConfig = {
      weights: validWeights,
      desiredRetention: 0.88,
      maximumInterval: 1825,
      enableShortTerm: true,
      learningSteps: ['2m', '15m', '1h'],
      relearningSteps: ['10m', '1d'],
      graduatingInterval: 2,
      allowModelOverride: false,
      enableFuzz: true,
      clearStatsOnForget: false,
    }
    const configuredReview = reviewCard(
      {
        operationId: 'op-cfg-valid',
        vocabularyId: 'vocab-cfg',
        rating: 'good',
        now: T0,
      },
      fullValidConfig,
    )
    expect(configuredReview.nextKnowledgeState.fsrs?.state).toBe('learning')

    // Empty learningSteps / relearningSteps arrays are explicitly valid in FSRS
    expect(
      createInitialFsrsCard(
        { now: T0, vocabularyId: 'vocab-empty-steps' },
        { learningSteps: [], relearningSteps: [] },
      ).state,
    ).toBe('new')

    // 7. Invalid values (out-of-range, empty weights, 0m step, sparse arrays, etc.)
    const sparseSteps = new Array<string>(2)
    sparseSteps[1] = '10m'

    const outOfBoundsWeights = [...validWeights]
    outOfBoundsWeights[4] = 99 // dInit must be in [1, 10]

    const nanWeights = [...validWeights]
    nanWeights[0] = Number.NaN

    const invalidValueConfigs: FsrsAdapterConfig[] = [
      { weights: [] }, // must NOT silently normalize to default weights
      { weights: validWeights.slice(0, 21) },
      { weights: [...validWeights, 0.5] },
      { weights: outOfBoundsWeights },
      { weights: nanWeights },
      { desiredRetention: 0 },
      { desiredRetention: 1 },
      { desiredRetention: -0.2 },
      { desiredRetention: 1.1 },
      { desiredRetention: Number.NaN },
      { maximumInterval: 0 },
      { maximumInterval: -30 },
      { maximumInterval: 30.5 },
      { maximumInterval: Number.NaN },
      { maximumInterval: Number.MAX_SAFE_INTEGER + 1 },
      { graduatingInterval: 0 },
      { graduatingInterval: -1 },
      { graduatingInterval: Number.NaN },
      { graduatingInterval: Number.POSITIVE_INFINITY },
      { graduatingInterval: DEFAULT_MAXIMUM_INTERVAL + 1 },
      { learningSteps: ['0m' as never] },
      { learningSteps: ['-5m' as never] },
      { learningSteps: [' 1m ' as never] },
      { learningSteps: ['10s' as never] },
      { learningSteps: ['1M' as never] },
      { learningSteps: ['1e2m' as never] },
      { learningSteps: sparseSteps as never },
      { relearningSteps: ['0h' as never] },
      { relearningSteps: ['bad' as never] },
      { maximumInterval: 5, graduatingInterval: 10 },
    ]

    for (const badConfig of invalidValueConfigs) {
      expectAdapterError(
        () => createInitialFsrsCard({ now: T0 }, badConfig),
        'invalid-config',
      )
    }

    // 8. Invalid runtime types for config container and each of the 10 fields
    const invalidTypeConfigs: unknown[] = [
      null,
      [],
      'config-string',
      42,
      new Date(T0),
      new Map(),
      { weights: '0.1,0.2' },
      { weights: new Set(validWeights) },
      { weights: [...validWeights.slice(0, 33), '0.3048'] },
      { desiredRetention: '0.9' },
      { desiredRetention: { 1: 0.9, 2: 0.9, 3: 0.9, 4: 0.9 } },
      { desiredRetention: null },
      { maximumInterval: '36500' },
      { maximumInterval: true },
      { enableShortTerm: 1 },
      { enableShortTerm: 'true' },
      { enableShortTerm: null },
      { learningSteps: '1m' },
      { learningSteps: [10] },
      { relearningSteps: 10 },
      { relearningSteps: { 0: '10m', length: 1 } },
      { graduatingInterval: '1' },
      { graduatingInterval: false },
      { allowModelOverride: 'false' },
      { allowModelOverride: 0 },
      { enableFuzz: 'true' },
      { enableFuzz: 1 },
      { clearStatsOnForget: 'false' },
      { clearStatsOnForget: 0 },
      { clearStatsOnForget: null },
      { unknownOption: true },
      { desiredRetention: 0.9, extraField: 'unexpected' },
      { [Symbol('secretConfigFlag')]: true },
    ]

    for (const badTypeConfig of invalidTypeConfigs) {
      expectAdapterError(
        () =>
          previewCardRatings(
            { now: T0, vocabularyId: 'vocab-cfg' },
            badTypeConfig as FsrsAdapterConfig,
          ),
        'invalid-config',
      )
    }
  })

  it('[Stage C 9] handles unusual, forged, and out-of-bounds Date objects safely with invalid-timestamp', () => {
    class ValidDateSubclass extends Date {}
    const subDate = new ValidDateSubclass(T0)
    expect(
      createInitialFsrsCard({ now: subDate, vocabularyId: 'vocab-subdate' })
        .dueAt,
    ).toBe(T0)

    const fakePrototypeDate = Object.create(Date.prototype) as Date

    const throwingIsoDate = new Date(T0)
    Object.defineProperty(throwingIsoDate, 'toISOString', {
      value: () => {
        throw new RangeError('Simulated toISOString failure')
      },
    })

    const throwingGetTimeDate = new Date(T0)
    Object.defineProperty(throwingGetTimeDate, 'getTime', {
      value: () => {
        throw new TypeError('Simulated getTime failure')
      },
    })

    const tamperedGetTimeDate = new Date(T0)
    Object.defineProperty(tamperedGetTimeDate, 'getTime', {
      value: () => Date.parse(T_PLUS_3D),
    })

    const tamperedIsoDate = new Date(T0)
    Object.defineProperty(tamperedIsoDate, 'toISOString', {
      value: () => T_PLUS_3D,
    })

    const extendedPositiveYear = new Date('+010000-01-01T00:00:00.000Z')
    const negativeYear = new Date('-000001-01-01T00:00:00.000Z')
    const maxEcmaDate = new Date(8_640_000_000_000_000)

    const unusualBadDates: unknown[] = [
      fakePrototypeDate,
      throwingIsoDate,
      throwingGetTimeDate,
      tamperedGetTimeDate,
      tamperedIsoDate,
      extendedPositiveYear,
      negativeYear,
      maxEcmaDate,
      new Date(0),
      new Date(Number.NaN),
      1764583200000,
      null,
      undefined,
    ]

    for (const badDate of unusualBadDates) {
      expectAdapterError(
        () => createInitialFsrsCard({ now: badDate as Date }),
        'invalid-timestamp',
      )
      expectAdapterError(
        () => calculateElapsedDays(null, badDate as Date),
        'invalid-timestamp',
      )
      expectAdapterError(
        () =>
          reviewCard({
            operationId: 'op-bad-date',
            vocabularyId: 'vocab-date',
            rating: 'good',
            now: badDate as Date,
          }),
        'invalid-timestamp',
      )
    }
  })

  it('[Stage C 10] never mutates input options, Dates, states, scheduler cards, or config arrays', () => {
    const weights = [...migrateFSRS7Parameters(undefined)]
    const learningSteps: Array<'1m' | '10m'> = ['1m', '10m']
    const relearningSteps: Array<'10m'> = ['10m']
    const config: FsrsAdapterConfig = Object.freeze({
      weights: Object.freeze([...weights]),
      desiredRetention: 0.9,
      maximumInterval: 1000,
      enableShortTerm: true,
      learningSteps: Object.freeze([...learningSteps]),
      relearningSteps: Object.freeze([...relearningSteps]),
      graduatingInterval: 1,
      allowModelOverride: true,
      enableFuzz: false,
      clearStatsOnForget: true,
    })

    const inputNow = new Date(T0)
    const initialMs = inputNow.getTime()

    const firstReview = reviewCard(
      Object.freeze({
        operationId: 'op-immut-1',
        vocabularyId: 'vocab-immut',
        direction: 'recall' as const,
        rating: 'good' as const,
        now: inputNow,
      }),
      config,
    )
    expect(inputNow.getTime()).toBe(initialMs)

    const frozenPrevFsrs = Object.freeze({
      ...firstReview.nextKnowledgeState.fsrs!,
    })
    const frozenPrevState: KnowledgeState = Object.freeze({
      ...firstReview.nextKnowledgeState,
      fsrs: frozenPrevFsrs,
    })
    const snapshotBefore = structuredClone(frozenPrevState)

    const schedulerCard = toSchedulerCard(frozenPrevFsrs)
    const frozenSchedulerCard = Object.freeze({
      ...schedulerCard,
    })
    const restored = fromSchedulerCard(frozenSchedulerCard, {
      vocabularyId: 'vocab-immut',
      direction: 'recall',
    })
    expect(restored).toEqual(frozenPrevFsrs)

    const followUpNow = new Date(T_PLUS_3D)
    const followUpMs = followUpNow.getTime()

    previewCardRatings(
      Object.freeze({
        now: followUpNow,
        vocabularyId: 'vocab-immut',
        direction: 'recall' as const,
        previousKnowledgeState: frozenPrevState,
      }),
      config,
    )
    reviewCard(
      Object.freeze({
        operationId: 'op-immut-2',
        vocabularyId: 'vocab-immut',
        direction: 'recall' as const,
        rating: 'again' as const,
        now: followUpNow,
        previousKnowledgeState: frozenPrevState,
      }),
      config,
    )

    expect(followUpNow.getTime()).toBe(followUpMs)
    expect(frozenPrevState).toEqual(snapshotBefore)
  })
})
