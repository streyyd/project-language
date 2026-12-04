import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgeState, ReviewLogEntry } from '../domain/srs'
import { ReviewChainConflictError } from '../domain/srs'
import {
  allocateNextCardSequence,
  appendReviewLog,
  appendReviewLogs,
  getCardSequenceBaseline,
  getMaxCardEventSequence,
  getReviewLogById,
  getReviewLogs,
  markTailReviewLogUndone,
  REVIEW_LOG_STORAGE_KEY,
  ReviewLogRepositoryError,
} from './reviewLogRepository'
import * as reviewLogRepositoryModule from './reviewLogRepository'
import type { KeyValueStorage } from './storage'
import {
  SRS_STORAGE_LOCK_NAME,
  StorageLockUnavailableError,
} from './storageLock'
import { createInMemoryLockManager } from './testUtils/inMemoryLockManager'
import { VOCABULARY_STORAGE_KEY } from './vocabularyMigrations'
import {
  createVocabularyItem,
  recordVocabularyReview,
  VocabularyRepositoryError,
} from './vocabularyRepository'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>()
  readonly writeHistory: Array<{ key: string; value: string }> = []
  failWrites = false

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) {
      throw new Error('QuotaExceededError')
    }
    this.writeHistory.push({ key, value })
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
  unboundLegacy?: boolean
}): ReviewLogEntry {
  const direction = options.direction ?? 'recall'
  const rating = options.rating ?? 'good'
  const dueAt = options.dueAt ?? '2026-12-06T04:39:55.164Z'
  const prev = options.previousKnowledgeState ?? null
  const isAgain = rating === 'again'

  return {
    id: options.id,
    vocabularyId: options.vocabularyId,
    direction,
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
        ...(options.unboundLegacy
          ? {}
          : {
              vocabularyId: options.vocabularyId,
              direction,
            }),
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
        vocabularyId: options.previousLog.vocabularyId,
        direction: options.previousLog.direction,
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

describe('reviewLogRepository (locked WAL, strict writes, historical reads & soft-undo)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not export any *Unlocked functions and performs zero writes on read queries', () => {
    const exportedNames = Object.keys(reviewLogRepositoryModule)
    expect(exportedNames.some((name) => /Unlocked/i.test(name))).toBe(false)

    const storage = new MemoryStorage()
    expect(getReviewLogs(undefined, { storage })).toEqual([])
    expect(getReviewLogById('missing', { storage })).toBeNull()
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('fails closed with StorageLockUnavailableError when navigator.locks is unavailable', async () => {
    vi.stubGlobal('navigator', {})
    const storage = new MemoryStorage()
    const entry = makeFirstReviewLog({
      id: 'log-1',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })

    await expect(appendReviewLog(entry, { storage })).rejects.toBeInstanceOf(
      StorageLockUnavailableError,
    )
    await expect(appendReviewLogs([entry], { storage })).rejects.toBeInstanceOf(
      StorageLockUnavailableError,
    )
    await expect(
      markTailReviewLogUndone('vocab-1', 'recall', {
        targetReviewLogId: 'log-fail-closed',
        undoOperationId: 'undo-fail-closed',
        undoneAt: '2026-12-01T10:05:00.000Z',
        storage,
      }),
    ).rejects.toBeInstanceOf(StorageLockUnavailableError)
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('appends and queries FSRS-7 review logs under a single lock acquisition without self-deadlock', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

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

    const persistedRecognition = await appendReviewLog(recognitionLog, {
      storage,
      lockManager,
    })
    const [persistedFirst, persistedSecond] = await appendReviewLogs(
      [first, second],
      { storage, lockManager },
    )

    expect(persistedRecognition.createdSequence).toBe(1)
    expect(persistedFirst.createdSequence).toBe(1)
    expect(persistedSecond.createdSequence).toBe(2)

    // appendReviewLog must NOT call appendReviewLogs (exact 1 lock per public call)
    expect(lockManager.acquisitions.map((a) => a.name)).toEqual([
      SRS_STORAGE_LOCK_NAME,
      SRS_STORAGE_LOCK_NAME,
    ])

    const writeCountBeforeReads = storage.writeHistory.length
    const allLogs = getReviewLogs(undefined, { storage })
    expect(allLogs.map((entry) => entry.id)).toEqual(['log-1', 'log-3', 'log-2'])
    expect(getReviewLogById('log-2', { storage })).toEqual({
      ...second,
      createdSequence: 2,
    })
    expect(storage.writeHistory.length).toBe(writeCountBeforeReads)

    // Soft-undo marks tail log with undoneAt, undoneSequence, and undoOperationId, hides it by default, and exposes it with includeUndone: true
    const undoRes = await markTailReviewLogUndone('vocab-1', 'recall', {
      targetReviewLogId: 'log-2',
      undoOperationId: 'undo-op-1',
      undoneAt: '2026-12-03T10:02:00.000Z',
      storage,
      lockManager,
    })
    expect(undoRes.undoneEntry.id).toBe('log-2')
    expect(undoRes.undoneEntry.undoneAt).toBe('2026-12-03T10:02:00.000Z')
    expect(undoRes.undoneEntry.undoneSequence).toBe(5)
    expect(undoRes.undoneEntry.undoOperationId).toBe('undo-op-1')
    expect(undoRes.activeTailEntry?.id).toBe('log-1')

    expect(
      getReviewLogs(
        { vocabularyId: 'vocab-1', direction: 'recall' },
        { storage },
      ).map((entry) => entry.id),
    ).toEqual(['log-1'])

    expect(
      getReviewLogs(
        { vocabularyId: 'vocab-1', direction: 'recall', includeUndone: true },
        { storage },
      ).map((entry) => entry.id),
    ).toEqual(['log-1', 'log-2'])
  })

  it('reads historical unbound logs for backward compatibility while rejecting unbound or pre-undone new writes', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const historicalUnbound = makeFirstReviewLog({
      id: 'log-legacy-unbound',
      vocabularyId: 'vocab-legacy',
      cardId: 'legacy-card-1',
      reviewedAt: '2026-11-25T10:00:00.000Z',
      unboundLegacy: true,
    })

    // Seed historical v1 storage directly
    storage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: [historicalUnbound],
      }),
    )

    // Reading historical unbound logs works seamlessly
    expect(getReviewLogs(undefined, { storage })).toEqual([historicalUnbound])

    // Attempting to append a NEW unbound log is strictly rejected
    const newUnbound = makeFirstReviewLog({
      id: 'log-new-unbound',
      vocabularyId: 'vocab-2',
      cardId: 'card-2',
      reviewedAt: '2026-12-01T10:00:00.000Z',
      unboundLegacy: true,
    })
    await expect(
      appendReviewLog(newUnbound, { storage, lockManager }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    // Attempting to append a NEW entry with pre-populated undoneAt is strictly rejected
    const preUndone: ReviewLogEntry = {
      ...makeFirstReviewLog({
        id: 'log-pre-undone',
        vocabularyId: 'vocab-2',
        cardId: 'card-2',
        reviewedAt: '2026-12-01T10:00:00.000Z',
      }),
      undoneAt: '2026-12-01T10:01:00.000Z',
    }
    await expect(
      appendReviewLog(preUndone, { storage, lockManager }),
    ).rejects.toThrowError(ReviewLogRepositoryError)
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

    const storage = new MemoryStorage()
    storage.data.set(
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

  it('rejects duplicate IDs, conflicting chain forks, and invalid queries without overwriting history', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const first = makeFirstReviewLog({
      id: 'log-1',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })
    await appendReviewLog(first, { storage, lockManager })

    await expect(
      appendReviewLog(first, { storage, lockManager }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    const competingRoot = makeFirstReviewLog({
      id: 'log-competing-root',
      vocabularyId: 'vocab-1',
      cardId: 'card-1',
      reviewedAt: '2026-12-01T11:00:00.000Z',
    })
    try {
      await appendReviewLog(competingRoot, { storage, lockManager })
      expect.unreachable('Expected competing root operation to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewLogRepositoryError)
      expect((error as ReviewLogRepositoryError).cause).toBeInstanceOf(
        ReviewChainConflictError,
      )
    }

    expect(() =>
      getReviewLogs(
        {
          reviewedAfter: '2026-12-05T00:00:00.000Z',
          reviewedBefore: '2026-12-01T00:00:00.000Z',
        },
        { storage },
      ),
    ).toThrow(/reviewedAfter must not be later than reviewedBefore/)

    expect(getReviewLogs(undefined, { storage })).toEqual([
      { ...first, createdSequence: 1 },
    ])
  })

  it('rejects review log entries whose snapshot FSRS ownership contradicts vocabularyId or direction', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const wrongVocabSnapshot = makeFirstReviewLog({
      id: 'log-wrong-vocab',
      vocabularyId: 'vocab-2',
      cardId: 'card-1',
      direction: 'recall',
      reviewedAt: '2026-12-02T10:00:00.000Z',
    })
    wrongVocabSnapshot.nextKnowledgeState.fsrs = {
      ...wrongVocabSnapshot.nextKnowledgeState.fsrs!,
      vocabularyId: 'vocab-1',
      direction: 'recall',
    }

    await expect(
      appendReviewLog(wrongVocabSnapshot, { storage, lockManager }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    const wrongDirectionSnapshot = makeFirstReviewLog({
      id: 'log-wrong-dir',
      vocabularyId: 'vocab-1',
      cardId: 'card-recog',
      direction: 'recognition',
      reviewedAt: '2026-12-02T10:00:00.000Z',
    })
    wrongDirectionSnapshot.nextKnowledgeState.fsrs = {
      ...wrongDirectionSnapshot.nextKnowledgeState.fsrs!,
      vocabularyId: 'vocab-1',
      direction: 'recall',
    }

    await expect(
      appendReviewLog(wrongDirectionSnapshot, { storage, lockManager }),
    ).rejects.toThrowError(ReviewLogRepositoryError)
  })

  it('preserves stored legacy active and undone entries while rejecting invalid sequence/undo combinations and cross-card duplicate undoOperationId', async () => {
    const legacyActive = makeFirstReviewLog({
      id: 'legacy-active-1',
      vocabularyId: 'vocab-legacy-a',
      cardId: 'card-legacy-a',
      reviewedAt: '2026-11-20T10:00:00.000Z',
    })
    const legacyUndone: ReviewLogEntry = {
      ...makeFirstReviewLog({
        id: 'legacy-undone-1',
        vocabularyId: 'vocab-legacy-b',
        cardId: 'card-legacy-b',
        reviewedAt: '2026-11-21T10:00:00.000Z',
      }),
      undoneAt: '2026-11-21T10:05:00.000Z',
    }

    const validLegacyStorage = new MemoryStorage()
    validLegacyStorage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: [legacyActive, legacyUndone],
      }),
    )

    expect(
      getReviewLogs({ includeUndone: true }, { storage: validLegacyStorage }),
    ).toEqual([legacyActive, legacyUndone])

    // Rejects pre-assigned createdSequence on new append
    const lockManager = createInMemoryLockManager()
    const preSequenced: ReviewLogEntry = {
      ...makeFirstReviewLog({
        id: 'log-pre-seq',
        vocabularyId: 'vocab-new',
        cardId: 'card-new',
        reviewedAt: '2026-12-01T10:00:00.000Z',
      }),
      createdSequence: 1,
    }
    await expect(
      appendReviewLog(preSequenced, {
        storage: validLegacyStorage,
        lockManager,
      }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    // Corrupted persisted storage cases:
    const corruptedPayloads: ReviewLogEntry[][] = [
      // 1. Undone entry with undoOperationId but missing undoneSequence
      [
        {
          ...legacyUndone,
          undoOperationId: 'u-missing-seq',
        },
      ],
      // 2. Active entry with undoneSequence or undoOperationId
      [
        {
          ...legacyActive,
          undoneSequence: 2,
        },
      ],
      [
        {
          ...legacyActive,
          undoOperationId: 'u-on-active',
        },
      ],
      // 3. Duplicate undoOperationId across TWO DIFFERENT cards
      [
        {
          ...legacyUndone,
          createdSequence: 1,
          undoneSequence: 2,
          undoOperationId: 'shared-undo-op',
        },
        {
          ...makeFirstReviewLog({
            id: 'other-card-undone',
            vocabularyId: 'vocab-other-card',
            cardId: 'card-other',
            reviewedAt: '2026-11-22T10:00:00.000Z',
          }),
          createdSequence: 1,
          undoneAt: '2026-11-22T10:05:00.000Z',
          undoneSequence: 2,
          undoOperationId: 'shared-undo-op',
        },
      ],
      // 4. Duplicate sequence within same card
      [
        { ...legacyActive, createdSequence: 4 },
        {
          ...makeFollowUpReviewLog({
            id: 'legacy-active-2',
            previousLog: legacyActive,
            rating: 'good',
            reviewedAt: '2026-11-25T10:00:00.000Z',
            dueAt: '2026-12-05T10:00:00.000Z',
            elapsedDays: 5,
          }),
          createdSequence: 4,
        },
      ],
      // 5. child.createdSequence <= parent.createdSequence
      [
        { ...legacyActive, createdSequence: 5 },
        {
          ...makeFollowUpReviewLog({
            id: 'legacy-active-2',
            previousLog: legacyActive,
            rating: 'good',
            reviewedAt: '2026-11-25T10:00:00.000Z',
            dueAt: '2026-12-05T10:00:00.000Z',
            elapsedDays: 5,
          }),
          createdSequence: 3,
        },
      ],
      // 6. parent.undoneSequence <= child.undoneSequence
      [
        {
          ...legacyActive,
          createdSequence: 1,
          undoneAt: '2026-11-26T10:06:00.000Z',
          undoneSequence: 3,
        },
        {
          ...makeFollowUpReviewLog({
            id: 'legacy-active-2',
            previousLog: legacyActive,
            rating: 'good',
            reviewedAt: '2026-11-25T10:00:00.000Z',
            dueAt: '2026-12-05T10:00:00.000Z',
            elapsedDays: 5,
          }),
          createdSequence: 2,
          undoneAt: '2026-11-26T10:05:00.000Z',
          undoneSequence: 4,
        },
      ],
    ]

    for (const badLogs of corruptedPayloads) {
      const badStorage = new MemoryStorage()
      badStorage.data.set(
        REVIEW_LOG_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          logs: badLogs,
        }),
      )
      expect(() => getReviewLogs({ includeUndone: true }, { storage: badStorage })).toThrowError(
        ReviewLogRepositoryError,
      )
    }
  })

  it('allocates monotonic sequences in causal order on out-of-order batch [child, parent] and applies cardLogs.length * 2 legacy baseline', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    // 1. Out-of-order batch [child, parent] -> parent gets 1, child gets 2
    const parent = makeFirstReviewLog({
      id: 'batch-parent',
      vocabularyId: 'vocab-batch',
      cardId: 'card-batch',
      reviewedAt: '2026-12-01T10:00:00.000Z',
    })
    const child = makeFollowUpReviewLog({
      id: 'batch-child',
      previousLog: parent,
      rating: 'good',
      reviewedAt: '2026-12-05T10:00:00.000Z',
      dueAt: '2026-12-15T10:00:00.000Z',
      elapsedDays: 4,
    })

    const [returnedChild, returnedParent] = await appendReviewLogs(
      [child, parent],
      { storage, lockManager },
    )
    expect(returnedParent.id).toBe('batch-parent')
    expect(returnedParent.createdSequence).toBe(1)
    expect(returnedChild.id).toBe('batch-child')
    expect(returnedChild.createdSequence).toBe(2)

    const storedBatch = getReviewLogs(
      { vocabularyId: 'vocab-batch' },
      { storage },
    )
    expect(
      storedBatch.map((e) => ({ id: e.id, seq: e.createdSequence })),
    ).toEqual([
      { id: 'batch-parent', seq: 1 },
      { id: 'batch-child', seq: 2 },
    ])

    // 2. Legacy baseline: 2 unsequenced historical entries -> baseline = 2 * 2 = 4 -> next gets 5;
    //    then with 3 entries (maxSequence = 5, countBaseline = 3 * 2 = 6) -> baseline = 6 -> next gets 7
    const legacy1 = makeFirstReviewLog({
      id: 'leg-1',
      vocabularyId: 'vocab-leg',
      cardId: 'card-leg',
      reviewedAt: '2026-11-10T10:00:00.000Z',
    })
    const legacy2 = makeFollowUpReviewLog({
      id: 'leg-2',
      previousLog: legacy1,
      rating: 'good',
      reviewedAt: '2026-11-15T10:00:00.000Z',
      dueAt: '2026-11-25T10:00:00.000Z',
      elapsedDays: 5,
    })

    const legacyStorage = new MemoryStorage()
    legacyStorage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: [legacy1, legacy2],
      }),
    )

    expect(getMaxCardEventSequence([legacy1, legacy2])).toBe(0)
    expect(getCardSequenceBaseline([legacy1, legacy2])).toBe(4)

    const followUp3 = makeFollowUpReviewLog({
      id: 'leg-3',
      previousLog: legacy2,
      rating: 'easy',
      reviewedAt: '2026-12-01T10:00:00.000Z',
      dueAt: '2026-12-20T10:00:00.000Z',
      elapsedDays: 16,
    })
    const followUp4 = makeFollowUpReviewLog({
      id: 'leg-4',
      previousLog: followUp3,
      rating: 'good',
      reviewedAt: '2026-12-21T10:00:00.000Z',
      dueAt: '2027-01-20T10:00:00.000Z',
      elapsedDays: 20,
    })

    const appended3 = await appendReviewLog(followUp3, {
      storage: legacyStorage,
      lockManager,
    })
    expect(appended3.createdSequence).toBe(5)
    expect(getCardSequenceBaseline([legacy1, legacy2, appended3])).toBe(6)

    const appended4 = await appendReviewLog(followUp4, {
      storage: legacyStorage,
      lockManager,
    })

    expect(appended4.createdSequence).toBe(7)
  })

  it('computes baseline 20 on a 10-entry mixed history (1 legacy + 9 sequenced 1..9) and allocates starting at 21 for single and causal batch appends', async () => {
    const lockManager = createInMemoryLockManager()

    const legacyRoot = makeFirstReviewLog({
      id: 'mix-0-legacy',
      vocabularyId: 'vocab-mixed',
      cardId: 'card-mixed',
      reviewedAt: '2026-10-01T10:00:00.000Z',
      dueAt: '2026-10-02T10:00:00.000Z',
    })
    expect(legacyRoot.createdSequence).toBeUndefined()

    const mixedChain: ReviewLogEntry[] = [legacyRoot]
    for (let seq = 1; seq <= 9; seq += 1) {
      const prev = mixedChain[mixedChain.length - 1]
      const reviewedDay = String(1 + seq).padStart(2, '0')
      const dueDay = String(2 + seq).padStart(2, '0')
      mixedChain.push({
        ...makeFollowUpReviewLog({
          id: `mix-${seq}`,
          previousLog: prev,
          rating: 'good',
          reviewedAt: `2026-10-${reviewedDay}T10:00:00.000Z`,
          dueAt: `2026-10-${dueDay}T10:00:00.000Z`,
          elapsedDays: 1,
        }),
        createdSequence: seq,
      })
    }

    expect(mixedChain).toHaveLength(10)
    expect(getMaxCardEventSequence(mixedChain)).toBe(9)
    expect(getCardSequenceBaseline(mixedChain)).toBe(20)

    // 1. Single appendReviewLog on top of the 10-entry mixed history -> createdSequence = 21
    const singleStorage = new MemoryStorage()
    singleStorage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: mixedChain,
      }),
    )

    const tail9 = mixedChain[9]
    const nextReview11 = makeFollowUpReviewLog({
      id: 'mix-10-single',
      previousLog: tail9,
      rating: 'good',
      reviewedAt: '2026-10-15T10:00:00.000Z',
      dueAt: '2026-10-25T10:00:00.000Z',
      elapsedDays: 5,
    })

    const appendedSingle = await appendReviewLog(nextReview11, {
      storage: singleStorage,
      lockManager,
    })
    expect(appendedSingle.createdSequence).toBe(21)
    expect(
      getReviewLogById('mix-10-single', { storage: singleStorage })
        ?.createdSequence,
    ).toBe(21)

    // 2. Batch appendReviewLogs (out-of-order [child, parent]) on top of the 10-entry mixed history -> 21, 22 in causal order
    const batchStorage = new MemoryStorage()
    batchStorage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: mixedChain,
      }),
    )

    const batchParent = makeFollowUpReviewLog({
      id: 'mix-batch-parent',
      previousLog: tail9,
      rating: 'good',
      reviewedAt: '2026-10-15T10:00:00.000Z',
      dueAt: '2026-10-25T10:00:00.000Z',
      elapsedDays: 5,
    })
    const batchChild = makeFollowUpReviewLog({
      id: 'mix-batch-child',
      previousLog: batchParent,
      rating: 'easy',
      reviewedAt: '2026-10-26T10:00:00.000Z',
      dueAt: '2026-11-15T10:00:00.000Z',
      elapsedDays: 11,
    })

    const [returnedBatchChild, returnedBatchParent] = await appendReviewLogs(
      [batchChild, batchParent],
      { storage: batchStorage, lockManager },
    )
    expect(returnedBatchParent.id).toBe('mix-batch-parent')
    expect(returnedBatchParent.createdSequence).toBe(21)
    expect(returnedBatchChild.id).toBe('mix-batch-child')
    expect(returnedBatchChild.createdSequence).toBe(22)

    const storedMixedAfterBatch = getReviewLogs(
      { vocabularyId: 'vocab-mixed' },
      { storage: batchStorage },
    )
    expect(storedMixedAfterBatch).toHaveLength(12)
    expect(
      storedMixedAfterBatch.slice(-2).map((e) => ({
        id: e.id,
        seq: e.createdSequence,
      })),
    ).toEqual([
      { id: 'mix-batch-parent', seq: 21 },
      { id: 'mix-batch-child', seq: 22 },
    ])
  })

  it('aborts before the first write on Number.MAX_SAFE_INTEGER overflow (single, batch, and full recordVocabularyReview) leaving ReviewLog and Vocabulary byte-for-byte unchanged', async () => {
    expect(() => allocateNextCardSequence(Number.MAX_SAFE_INTEGER)).toThrowError(
      ReviewLogRepositoryError,
    )

    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word = await createVocabularyItem(
      { languageCode: 'ja', term: '限界', translations: ['предел'] },
      { storage, lockManager },
    )

    // Seed a valid first review at Number.MAX_SAFE_INTEGER - 1 so a 2-item batch overflows on the 2nd item
    const nearMaxRoot: ReviewLogEntry = {
      ...makeFirstReviewLog({
        id: 'op-near-max-1',
        vocabularyId: word.id,
        cardId: `${word.id}:recall`,
        reviewedAt: '2026-12-01T10:00:00.000Z',
      }),
      createdSequence: Number.MAX_SAFE_INTEGER - 1,
    }
    storage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: [nearMaxRoot],
      }),
    )

    const rawVocabBeforeBatch = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsBeforeBatch = storage.getItem(REVIEW_LOG_STORAGE_KEY)
    const writeCountBeforeBatch = storage.writeHistory.length

    const batchStep2 = makeFollowUpReviewLog({
      id: 'op-near-max-2',
      previousLog: nearMaxRoot,
      rating: 'good',
      reviewedAt: '2026-12-06T10:00:00.000Z',
      dueAt: '2026-12-16T10:00:00.000Z',
      elapsedDays: 5,
    })
    const batchStep3Overflow = makeFollowUpReviewLog({
      id: 'op-near-max-3',
      previousLog: batchStep2,
      rating: 'good',
      reviewedAt: '2026-12-16T10:00:00.000Z',
      dueAt: '2027-01-10T10:00:00.000Z',
      elapsedDays: 10,
    })

    // Batch of 2: first would fit MAX_SAFE_INTEGER, second overflows -> ZERO partial writes!
    await expect(
      appendReviewLogs([batchStep2, batchStep3Overflow], {
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    expect(storage.writeHistory.length).toBe(writeCountBeforeBatch)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsBeforeBatch)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabBeforeBatch)

    // Single append at MAX_SAFE_INTEGER succeeds, then full recordVocabularyReview at MAX_SAFE_INTEGER + 1 fails atomically
    const atMax = await appendReviewLog(batchStep2, { storage, lockManager })
    expect(atMax.createdSequence).toBe(Number.MAX_SAFE_INTEGER)

    const rawVocabBeforeReview = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsBeforeReview = storage.getItem(REVIEW_LOG_STORAGE_KEY)
    const writeCountBeforeReview = storage.writeHistory.length

    await expect(
      recordVocabularyReview({
        operationId: 'op-overflow-review',
        vocabularyId: word.id,
        direction: 'recall',
        rating: 'good',
        now: '2026-12-20T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    expect(storage.writeHistory.length).toBe(writeCountBeforeReview)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsBeforeReview)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabBeforeReview)

    // Undo WAL at MAX_SAFE_INTEGER also aborts before any write
    await expect(
      markTailReviewLogUndone(word.id, 'recall', {
        targetReviewLogId: 'op-near-max-2',
        undoOperationId: 'undo-overflow-1',
        undoneAt: '2026-12-20T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    expect(storage.writeHistory.length).toBe(writeCountBeforeReview)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsBeforeReview)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabBeforeReview)
  })

  it('[B.2 Undo WAL] persists undoneAt/undoneSequence/undoOperationId across active, legacy, and previously-undone card history while rejecting invalid inputs and duplicates with zero writes', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    // 1. Seed a legacy 2-entry chain without createdSequence + an already-undone entry on another card
    const legacy1 = makeFirstReviewLog({
      id: 'leg-wal-1',
      vocabularyId: 'vocab-leg-wal',
      cardId: 'card-leg-wal',
      reviewedAt: '2026-11-10T10:00:00.000Z',
    })
    const legacy2 = makeFollowUpReviewLog({
      id: 'leg-wal-2',
      previousLog: legacy1,
      rating: 'good',
      reviewedAt: '2026-11-15T10:00:00.000Z',
      dueAt: '2026-11-25T10:00:00.000Z',
      elapsedDays: 5,
    })
    const otherCardLog = makeFirstReviewLog({
      id: 'other-card-wal-1',
      vocabularyId: 'vocab-other-wal',
      cardId: 'card-other-wal',
      reviewedAt: '2026-11-12T10:00:00.000Z',
    })

    storage.data.set(
      REVIEW_LOG_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        logs: [legacy1, legacy2, otherCardLog],
      }),
    )

    // Invalid timestamp or timestamp earlier than reviewedAt -> rejected with zero writes
    const writesBeforeInvalid = storage.writeHistory.length
    const rawBeforeInvalid = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    for (const badUndoneAt of [
      'not-a-timestamp',
      '1970-01-01T00:00:00.000Z',
      '2026-11-15T15:00:00.000+05:00',
      '2026-11-15T09:59:59.999Z', // earlier than legacy2.reviewedAt (10:00:00.000Z)
    ]) {
      await expect(
        markTailReviewLogUndone('vocab-leg-wal', 'recall', {
          targetReviewLogId: 'leg-wal-2',
          undoOperationId: 'u-bad-ts',
          undoneAt: badUndoneAt,
          storage,
          lockManager,
        }),
      ).rejects.toThrowError(ReviewLogRepositoryError)
    }

    // Wrong targetReviewLogId (ancestor leg-wal-1 while leg-wal-2 is tail) -> rejected with zero writes
    await expect(
      markTailReviewLogUndone('vocab-leg-wal', 'recall', {
        targetReviewLogId: 'leg-wal-1',
        undoOperationId: 'u-wrong-target',
        undoneAt: '2026-11-15T10:05:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    expect(storage.writeHistory).toHaveLength(writesBeforeInvalid)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawBeforeInvalid)

    // 2. Undo legacy tail leg-wal-2 -> preserves createdSequence: undefined, allocates undoneSequence = max(0, 2*2) + 1 = 5
    const undoneLegacy2 = await markTailReviewLogUndone(
      'vocab-leg-wal',
      'recall',
      {
        targetReviewLogId: 'leg-wal-2',
        undoOperationId: 'u-leg-2',
        undoneAt: '2026-11-15T10:00:00.000Z', // exact equality undoneAt === reviewedAt is valid
        storage,
        lockManager,
      },
    )
    expect(undoneLegacy2.undoneEntry.createdSequence).toBeUndefined()
    expect(undoneLegacy2.undoneEntry.undoneSequence).toBe(5)
    expect(undoneLegacy2.undoneEntry.undoOperationId).toBe('u-leg-2')
    expect(undoneLegacy2.activeTailEntry?.id).toBe('leg-wal-1')

    // 3. Duplicate undoOperationId is rejected globally (both on same card and on a DIFFERENT card) with zero writes
    const writesBeforeDup = storage.writeHistory.length
    const rawBeforeDup = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    await expect(
      markTailReviewLogUndone('vocab-leg-wal', 'recall', {
        targetReviewLogId: 'leg-wal-1',
        undoOperationId: 'u-leg-2',
        undoneAt: '2026-11-15T10:06:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    await expect(
      markTailReviewLogUndone('vocab-other-wal', 'recall', {
        targetReviewLogId: 'other-card-wal-1',
        undoOperationId: 'u-leg-2',
        undoneAt: '2026-11-15T10:06:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(ReviewLogRepositoryError)

    expect(storage.writeHistory).toHaveLength(writesBeforeDup)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawBeforeDup)

    // 4. Undo leg-wal-1 MUST consider ALL cardLogs (including canceled leg-wal-2 with undoneSequence = 5):
    //    baseline = max(5, 2*2) = 5 -> leg-wal-1 gets undoneSequence = 6 (> 5, NOT active-only 3!)
    const undoneLegacy1 = await markTailReviewLogUndone(
      'vocab-leg-wal',
      'recall',
      {
        targetReviewLogId: 'leg-wal-1',
        undoOperationId: 'u-leg-1',
        undoneAt: '2026-11-15T10:07:00.000Z',
        storage,
        lockManager,
      },
    )
    expect(undoneLegacy1.undoneEntry.createdSequence).toBeUndefined()
    expect(undoneLegacy1.undoneEntry.undoneSequence).toBe(6)
    expect(undoneLegacy1.undoneEntry.undoOperationId).toBe('u-leg-1')
    expect(undoneLegacy1.activeTailEntry).toBeNull()

    // 5. All sequences on the card remain strictly unique and causally ordered after subsequent active review
    const freshRoot = makeFirstReviewLog({
      id: 'leg-wal-3',
      vocabularyId: 'vocab-leg-wal',
      cardId: 'card-leg-wal',
      reviewedAt: '2026-11-20T10:00:00.000Z',
    })
    const persistedFresh = await appendReviewLog(freshRoot, {
      storage,
      lockManager,
    })
    expect(persistedFresh.createdSequence).toBe(7)
  })
})
