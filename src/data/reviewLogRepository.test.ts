import { describe, expect, it } from 'vitest'
import type { KnowledgeState, ReviewLogEntry } from '../domain/srs'
import { ReviewChainConflictError } from '../domain/srs'
import {
  appendReviewLog,
  appendReviewLogs,
  getReviewLogById,
  getReviewLogs,
  REVIEW_LOG_STORAGE_KEY,
  ReviewLogRepositoryError,
} from './reviewLogRepository'
import type { KeyValueStorage } from './storage'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>()
  failWrites = false

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) {
      throw new Error('QuotaExceededError')
    }
    this.data.set(key, value)
  }
}

function makeFirstReviewLog(options: {
  id: string
  vocabularyId: string
  cardId: string
  direction?: ReviewLogEntry['direction']
  rating?: ReviewLogEntry['rating']
  reviewedAt: string
  dueAt?: string
  previousKnowledgeState?: KnowledgeState | null
}): ReviewLogEntry {
  const rating = options.rating ?? 'good'
  const dueAt = options.dueAt ?? '2026-12-06T04:39:55.164Z'
  const prev = options.previousKnowledgeState ?? null
  const isAgain = rating === 'again'

  return {
    id: options.id,
    vocabularyId: options.vocabularyId,
    direction: options.direction ?? 'recall',
    previousReviewLogId: null,
    rating,
    reviewedAt: options.reviewedAt,
    elapsedDays: 0,
    previousKnowledgeState: prev,
    nextKnowledgeState: {
      correctCount: (prev?.correctCount ?? 0) + (isAgain ? 0 : 1),
      incorrectCount: (prev?.incorrectCount ?? 0) + (isAgain ? 1 : 0),
      lastReviewedAt: options.reviewedAt,
      lastReviewLogId: options.id,
      fsrs: {
        algorithm: 'fsrs-7',
        cardId: options.cardId,
        state: isAgain ? 'learning' : 'review',
        scheduleStatus: isAgain ? 'learning' : 'review',
        dueAt,
        lastReviewedAt: options.reviewedAt,
        stability: 3.9221,
        stabilityFast: 3.13768,
        difficulty: 3.53072398,
        scheduledDays: isAgain ? 1 / 1440 : 4.777721809269842,
        learningStep: 0,
        reps: 1,
        lapses: 0,
      },
    },
  }
}

function makeFollowUpReviewLog(options: {
  id: string
  previousLog: ReviewLogEntry
  rating: ReviewLogEntry['rating']
  reviewedAt: string
  dueAt: string
  elapsedDays: number
}): ReviewLogEntry {
  const prevState = options.previousLog.nextKnowledgeState
  const prevFsrs = prevState.fsrs!
  const isAgain = options.rating === 'again'
  const isLapse = isAgain && prevFsrs.state === 'review'

  return {
    id: options.id,
    vocabularyId: options.previousLog.vocabularyId,
    direction: options.previousLog.direction,
    previousReviewLogId: options.previousLog.id,
    rating: options.rating,
    reviewedAt: options.reviewedAt,
    elapsedDays: options.elapsedDays,
    previousKnowledgeState: structuredClone(prevState),
    nextKnowledgeState: {
      correctCount: prevState.correctCount + (isAgain ? 0 : 1),
      incorrectCount: prevState.incorrectCount + (isAgain ? 1 : 0),
      lastReviewedAt: options.reviewedAt,
      lastReviewLogId: options.id,
      fsrs: {
        algorithm: 'fsrs-7',
        cardId: prevFsrs.cardId,
        state: isAgain ? 'relearning' : 'review',
        scheduleStatus: isAgain ? 'learning' : 'review',
        dueAt: options.dueAt,
        lastReviewedAt: options.reviewedAt,
        stability: isAgain ? 1.19599978 : 8.5,
        stabilityFast: isAgain ? 0.24869487 : 6.8,
        difficulty: isAgain ? 8.86585507 : 3.4,
        scheduledDays: isAgain ? 10 / 1440 : 8.5,
        learningStep: 0,
        reps: prevFsrs.reps + 1,
        lapses: prevFsrs.lapses + (isLapse ? 1 : 0),
      },
    },
  }
}

describe('reviewLogRepository (self-contained snapshots & chain integrity)', () => {
  it('returns an empty list when no review logs exist yet', () => {
    const storage = new MemoryStorage()
    expect(getReviewLogs(undefined, { storage })).toEqual([])
    expect(getReviewLogById('missing', { storage })).toBeNull()
  })

  it('appends and queries FSRS-7 review logs with full before/after KnowledgeState snapshots', () => {
    const storage = new MemoryStorage()

    const first = makeFirstReviewLog({
      id: 'log-1',
      vocabularyId: 'vocab-1',
      cardId: 'card-recall-1',
      direction: 'recall',
      rating: 'good',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })
    const second = makeFollowUpReviewLog({
      id: 'log-2',
      previousLog: first,
      rating: 'again',
      reviewedAt: '2026-12-03T10:00:00.000Z',
      dueAt: '2026-12-03T10:10:00.000Z',
      elapsedDays: 2,
    })
    const recognitionLog = makeFirstReviewLog({
      id: 'log-3',
      vocabularyId: 'vocab-2',
      cardId: 'card-recog-2',
      direction: 'recognition',
      rating: 'easy',
      reviewedAt: '2026-12-02T12:00:00.000Z',
    })

    appendReviewLog(recognitionLog, { storage })
    appendReviewLogs([first, second], { storage })

    const allLogs = getReviewLogs(undefined, { storage })
    expect(allLogs.map((entry) => entry.id)).toEqual(['log-1', 'log-3', 'log-2'])
    expect(getReviewLogById('log-2', { storage })).toEqual(second)
    expect(second.previousKnowledgeState).toEqual(first.nextKnowledgeState)

    expect(
      getReviewLogs(
        { vocabularyId: 'vocab-1', direction: 'recall' },
        { storage },
      ).map((entry) => entry.id),
    ).toEqual(['log-1', 'log-2'])

    expect(
      getReviewLogs({ cardId: 'card-recog-2' }, { storage }).map(
        (entry) => entry.id,
      ),
    ).toEqual(['log-3'])

    expect(
      getReviewLogs(
        {
          reviewedAfter: '2026-12-01T15:00:00.000Z',
          reviewedBefore: '2026-12-02T18:00:00.000Z',
        },
        { storage },
      ).map((entry) => entry.id),
    ).toEqual(['log-3'])
  })

  it('orders reviews with identical timestamps deterministically by operation chain order', () => {
    const sameTimestamp = '2026-12-01T10:00:00.000Z'
    const first = makeFirstReviewLog({
      id: 'log-same-1',
      vocabularyId: 'vocab-same',
      cardId: 'card-same',
      rating: 'again',
      reviewedAt: sameTimestamp,
      dueAt: '2026-12-01T10:01:00.000Z',
    })
    const second = makeFollowUpReviewLog({
      id: 'log-same-2',
      previousLog: first,
      rating: 'good',
      reviewedAt: sameTimestamp,
      dueAt: '2026-12-01T10:10:00.000Z',
      elapsedDays: 0,
    })

    // Seed raw storage with [second, first] in reversed JSON order at identical timestamp
    const storage = new MemoryStorage()
    storage.setItem(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: [second, first],
      }),
    )

    const queried = getReviewLogs({ vocabularyId: 'vocab-same' }, { storage })
    expect(queried.map((entry) => entry.id)).toEqual([
      'log-same-1',
      'log-same-2',
    ])
  })

  it('rejects reviewedAfter > reviewedBefore, non-canonical timestamps, and untrimmed IDs', () => {
    const storage = new MemoryStorage()
    const valid = makeFirstReviewLog({
      id: 'log-1',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })
    appendReviewLog(valid, { storage })

    // Inverted date range
    expect(() =>
      getReviewLogs(
        {
          reviewedAfter: '2026-12-05T00:00:00.000Z',
          reviewedBefore: '2026-12-01T00:00:00.000Z',
        },
        { storage },
      ),
    ).toThrow(/reviewedAfter must not be later than reviewedBefore/)

    // Non-canonical offset timestamp in query
    expect(() =>
      getReviewLogs(
        { reviewedAfter: '2026-12-01T15:00:00.000+05:00' },
        { storage },
      ),
    ).toThrow(/canonical UTC ISO-8601/)

    // Untrimmed ID in getReviewLogById / query / appendReviewLog
    expect(() => getReviewLogById(' log-1 ', { storage })).toThrowError(
      ReviewLogRepositoryError,
    )
    expect(() =>
      getReviewLogs({ vocabularyId: ' vocab-1' }, { storage }),
    ).toThrowError(ReviewLogRepositoryError)
    expect(() =>
      appendReviewLog(
        makeFirstReviewLog({
          id: ' log-whitespace ',
          vocabularyId: 'vocab-2',
          cardId: 'card-2',
          reviewedAt: '2026-12-01T10:00:00.000Z',
        }),
        { storage },
      ),
    ).toThrowError(ReviewLogRepositoryError)
  })

  it('rejects duplicate IDs and conflicting chain forks without overwriting existing history', () => {
    const storage = new MemoryStorage()
    const first = makeFirstReviewLog({
      id: 'log-1',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })
    appendReviewLog(first, { storage })

    // Duplicate ID rejected
    expect(() => appendReviewLog(first, { storage })).toThrowError(
      ReviewLogRepositoryError,
    )

    // Second root operation (fork from null) on the same (vocabularyId, direction) rejected
    const competingRoot = makeFirstReviewLog({
      id: 'log-competing-root',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T11:00:00.000Z',
    })
    try {
      appendReviewLog(competingRoot, { storage })
      expect.unreachable('Expected competing root operation to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewLogRepositoryError)
      expect((error as ReviewLogRepositoryError).cause).toBeInstanceOf(
        ReviewChainConflictError,
      )
    }

    // Stored history remains completely untouched
    expect(getReviewLogs(undefined, { storage })).toEqual([first])
  })

  it('handles malformed JSON, future storage versions, and write quota failures explicitly', () => {
    const malformedStorage = new MemoryStorage()
    malformedStorage.setItem(REVIEW_LOG_STORAGE_KEY, '{corrupt-json')
    expect(() => getReviewLogs(undefined, { storage: malformedStorage })).toThrow(
      /malformed JSON/,
    )

    const futureVersionStorage = new MemoryStorage()
    futureVersionStorage.setItem(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({ version: 5, logs: [] }),
    )
    expect(() =>
      getReviewLogs(undefined, { storage: futureVersionStorage }),
    ).toThrow(/newer than supported version/)

    const quotaStorage = new MemoryStorage()
    const first = makeFirstReviewLog({
      id: 'log-persisted',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })
    appendReviewLog(first, { storage: quotaStorage })

    quotaStorage.failWrites = true
    const second = makeFollowUpReviewLog({
      id: 'log-quota-fail',
      previousLog: first,
      rating: 'good',
      reviewedAt: '2026-12-07T10:00:00.000Z',
      dueAt: '2026-12-15T10:00:00.000Z',
      elapsedDays: 6,
    })

    expect(() =>
      appendReviewLog(second, { storage: quotaStorage }),
    ).toThrowError(ReviewLogRepositoryError)

    // Original log history is untouched after failed write
    expect(getReviewLogs(undefined, { storage: quotaStorage })).toEqual([first])
  })
})
