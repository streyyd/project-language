import {
  DefaultScheduler,
  Rating,
  State,
  dateChrono,
  defaultLearningSteps,
  defaultRelearningSteps,
  defineScheduler,
} from 'ts-fsrs'
import {
  schedulerDesiredRetentionMiddleware,
  schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware,
  schedulerMonotonicIntervalMiddleware,
  schedulerScheduledDaysMiddleware,
  schedulerStatsMiddleware,
} from 'ts-fsrs/middlewares'
import { FSRS7_DEFAULT_WEIGHTS, FSRS7Model } from 'ts-fsrs/models/fsrs-7'
import { describe, expect, it } from 'vitest'

describe('ts-fsrs v6 FSRS-7 smoke test', () => {
  it('schedules and previews all four ratings via DefaultScheduler (FSRS-7)', async () => {
    const now = new Date('2026-12-01T10:00:00.000Z')
    const scheduler = await DefaultScheduler({
      version: 'FSRS-7',
      desiredRetention: 0.9,
      enableShortTerm: true,
      learningSteps: ['1m', '10m'],
      relearningSteps: ['10m'],
      enableFuzz: false,
      maximumInterval: 36_500,
    })

    expect(scheduler.definition.model.name).toBe('fsrs-7')

    const initialCard = scheduler.newCard({ now })
    expect(initialCard.state).toBe(State.New)
    expect(initialCard.reps).toBe(0)
    expect(initialCard.lapses).toBe(0)

    const previewItems = Array.from(scheduler.preview({ card: initialCard, now }))
    expect(previewItems.map((entry) => entry.grade)).toEqual([
      Rating.Again,
      Rating.Hard,
      Rating.Good,
      Rating.Easy,
    ])

    const result = scheduler.review({
      card: initialCard,
      grade: Rating.Good,
      now,
    })

    // Immutability check: input card is untouched
    expect(initialCard.state).toBe(State.New)
    expect(initialCard.reps).toBe(0)

    // Updated card carries FSRS-7 dual-trace memory fields
    expect(result.card.reps).toBe(1)
    expect(result.card.stability).toBeGreaterThan(0)
    expect(result.card.stabilityFast).toBeGreaterThan(0)
    expect(result.card.difficulty).toBeGreaterThanOrEqual(1)
    expect(result.card.difficulty).toBeLessThanOrEqual(10)
    expect(result.card.dueAt.getTime()).toBeGreaterThan(now.getTime())
    expect(result.card.lastReviewAt?.toISOString()).toBe(now.toISOString())

    // Review log preserves full reconstruction metadata
    expect(result.revlog.rating).toBe(Rating.Good)
    expect(result.revlog.reviewTime.toISOString()).toBe(now.toISOString())
  })

  it('supports synchronous FSRS-7 composition via defineScheduler', () => {
    const definition = defineScheduler({
      model: FSRS7Model,
      chrono: dateChrono,
    }).use(
      schedulerDesiredRetentionMiddleware,
      schedulerStatsMiddleware,
      schedulerScheduledDaysMiddleware,
      schedulerLearningStepsMiddleware,
      schedulerMaximumIntervalMiddleware,
      schedulerMonotonicIntervalMiddleware,
    )

    const syncScheduler = definition.create({
      config: {
        weights: FSRS7_DEFAULT_WEIGHTS,
        fractionalDays: true,
        desiredRetention: 0.9,
        enableShortTerm: true,
        learningSteps: Array.from(defaultLearningSteps),
        relearningSteps: Array.from(defaultRelearningSteps),
        allowModelOverride: true,
        maximumInterval: 36_500,
      },
    })

    const now = new Date('2026-12-01T10:00:00.000Z')
    const card = syncScheduler.newCard({ now })
    const reviewed = syncScheduler.review({ card, grade: Rating.Good, now })

    expect(syncScheduler.definition.model.name).toBe('fsrs-7')
    expect(reviewed.card.stability).toBeGreaterThan(0)
    expect(reviewed.card.stabilityFast).toBeGreaterThan(0)
    expect(reviewed.card.dueAt.getTime()).toBeGreaterThan(now.getTime())
  })
})
