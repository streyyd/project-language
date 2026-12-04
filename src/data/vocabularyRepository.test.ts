import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FsrsPersistedState } from '../domain/srs'
import { isFsrsPersistedState } from '../domain/srs'
import type {
  CreateVocabularyItemInput,
  KnowledgeState,
} from '../domain/vocabulary'
import { reviewCard } from '../features/study/srs/fsrsAdapter'
import {
  getReviewLogs,
  REVIEW_LOG_STORAGE_KEY,
} from './reviewLogRepository'
import type { KeyValueStorage } from './storage'
import {
  SRS_STORAGE_LOCK_NAME,
  StorageLockUnavailableError,
} from './storageLock'
import { createInMemoryLockManager } from './testUtils/inMemoryLockManager'
import {
  LEGACY_VOCABULARY_V1_KEY,
  loadVocabularyStorage,
  VOCABULARY_STORAGE_KEY,
  VOCABULARY_V1_BACKUP_KEY,
} from './vocabularyMigrations'
import {
  createVocabularyItem,
  createVocabularyItems,
  deleteVocabularyItem,
  getVocabularyItems,
  migrateVocabularyStorage,
  reconcileVocabularyKnowledgeState,
  recordVocabularyReview,
  undoVocabularyKnowledgeState,
  updateVocabularyItem,
  updateVocabularyKnowledgeState,
  upgradeLegacyVocabularyKnowledgeState,
  VocabularyRepositoryError,
  VocabularyUndoError,
  type VocabularyUndoErrorReason,
} from './vocabularyRepository'
import * as vocabularyRepositoryModule from './vocabularyRepository'

async function expectUndoError(
  promise: Promise<unknown>,
  expectedReason: VocabularyUndoErrorReason,
): Promise<VocabularyUndoError> {
  try {
    await promise
    expect.unreachable(`Expected VocabularyUndoError("${expectedReason}")`)
  } catch (error) {
    expect(error).toBeInstanceOf(VocabularyRepositoryError)
    expect(error).toBeInstanceOf(VocabularyUndoError)
    expect((error as VocabularyUndoError).reason).toBe(expectedReason)
    return error as VocabularyUndoError
  }
}

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>()
  readonly writeHistory: Array<{ key: string; value: string }> = []
  failWritesForKeys = new Set<string>()

  constructor(initialEntries?: Record<string, string>) {
    if (initialEntries) {
      for (const [key, value] of Object.entries(initialEntries)) {
        this.data.set(key, value)
      }
    }
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    if (this.failWritesForKeys.has(key)) {
      const error = new Error(`QuotaExceededError: Failed to set '${key}'`)
      error.name = 'QuotaExceededError'
      throw error
    }
    this.writeHistory.push({ key, value })
    this.data.set(key, value)
  }
}

const sampleRecallFsrs: FsrsPersistedState = {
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
}

const sampleRecognitionState: KnowledgeState = {
  correctCount: 2,
  incorrectCount: 0,
  lastReviewedAt: '2026-11-29T12:00:00.000Z',
}

describe('vocabularyRepository (Web Locks, WAL, Recoverable Undo & Concurrency)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not export any *Unlocked functions and executes composite mutations with a single lock acquisition (no self-deadlock)', async () => {
    const exportedNames = Object.keys(vocabularyRepositoryModule)
    expect(exportedNames.some((name) => /Unlocked/i.test(name))).toBe(false)

    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const created = await createVocabularyItem(
      {
        languageCode: 'ja',
        term: '食べる',
        translations: ['есть'],
      },
      { storage, lockManager },
    )
    expect(lockManager.acquisitions).toHaveLength(1)
    expect(lockManager.acquisitions[0]?.name).toBe(SRS_STORAGE_LOCK_NAME)

    await recordVocabularyReview({
      operationId: 'op-single-lock-1',
      vocabularyId: created.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    expect(lockManager.acquisitions).toHaveLength(2)

    const singleLockUndo = await undoVocabularyKnowledgeState(
      created.id,
      'recall',
      {
        targetReviewLogId: 'op-single-lock-1',
        operationId: 'undo-single-lock-1',
        now: '2026-12-01T10:01:00.000Z',
        storage,
        lockManager,
      },
    )
    expect(singleLockUndo.status).toBe('completed')
    expect(singleLockUndo.operationId).toBe('undo-single-lock-1')
    expect(singleLockUndo.targetReviewLogId).toBe('op-single-lock-1')
    expect(lockManager.acquisitions).toHaveLength(3)

    await reconcileVocabularyKnowledgeState(created.id, 'recall', {
      storage,
      lockManager,
    })
    expect(lockManager.acquisitions).toHaveLength(4)
  })

  it('fails closed with StorageLockUnavailableError across all public mutations when Web Locks are absent', async () => {
    vi.stubGlobal('navigator', {})
    const storage = new MemoryStorage()

    const mutations: Array<() => Promise<unknown>> = [
      () =>
        createVocabularyItem(
          { languageCode: 'ja', term: '猫', translations: ['кошка'] },
          { storage },
        ),
      () =>
        createVocabularyItems(
          [{ languageCode: 'ja', term: '猫', translations: ['кошка'] }],
          { storage },
        ),
      () =>
        updateVocabularyItem(
          'vocab-1',
          { languageCode: 'ja', term: '猫', translations: ['кошка'] },
          { storage },
        ),
      () => deleteVocabularyItem('vocab-1', { storage }),
      () =>
        updateVocabularyKnowledgeState('vocab-1', 'recall', null, { storage }),
      () =>
        recordVocabularyReview({
          operationId: 'op-fail-closed',
          vocabularyId: 'vocab-1',
          rating: 'good',
          now: '2026-12-01T10:00:00.000Z',
          storage,
        }),
      () =>
        undoVocabularyKnowledgeState('vocab-1', 'recall', {
          targetReviewLogId: 'op-fail-closed',
          operationId: 'undo-fail-closed',
          now: '2026-12-01T10:05:00.000Z',
          storage,
        }),
      () =>
        reconcileVocabularyKnowledgeState('vocab-1', 'recall', { storage }),
      () => migrateVocabularyStorage({ storage }),
    ]

    for (const runMutation of mutations) {
      await expect(runMutation()).rejects.toBeInstanceOf(
        StorageLockUnavailableError,
      )
    }

    expect(storage.writeHistory).toHaveLength(0)
  })

  it('guarantees getVocabularyItems performs zero writes even when legacy v1 data is present', () => {
    const rawV1 = JSON.stringify({
      version: 1,
      items: [
        {
          id: 'v1-word',
          languageCode: 'ja',
          term: '走る',
          translations: ['бежать'],
          knowledge: {},
          createdAt: '2026-11-10T00:00:00.000Z',
          updatedAt: '2026-11-10T00:00:00.000Z',
        },
      ],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })

    const items = getVocabularyItems({ storage })
    expect(items.map((item) => item.term)).toEqual(['走る'])
    expect(storage.writeHistory).toHaveLength(0)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
  })

  it('preserves FSRS scheduling state across content edits, rejects unbound FSRS cards in updateVocabularyKnowledgeState, and supports upgradeLegacyVocabularyKnowledgeState', async () => {
    expect(isFsrsPersistedState(sampleRecallFsrs)).toBe(true)

    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const created = await createVocabularyItem(
      {
        languageCode: 'ja',
        term: '美しい',
        translations: ['красивый'],
        reading: 'うつくしい',
      },
      { storage, lockManager },
    )

    // Unbound FSRS card in updateVocabularyKnowledgeState is strictly rejected
    await expect(
      updateVocabularyKnowledgeState(
        created.id,
        'recall',
        {
          correctCount: 1,
          incorrectCount: 0,
          lastReviewedAt: '2026-12-01T10:00:00.000Z',
          lastReviewLogId: 'op-unbound',
          fsrs: sampleRecallFsrs,
        },
        { storage, lockManager },
      ),
    ).rejects.toThrowError(VocabularyRepositoryError)

    const boundRecallKnowledge: KnowledgeState = {
      correctCount: 4,
      incorrectCount: 1,
      lastReviewedAt: '2026-12-01T10:00:00.000Z',
      lastReviewLogId: 'op-recall-1',
      fsrs: {
        ...sampleRecallFsrs,
        vocabularyId: created.id,
        direction: 'recall',
      },
    }

    await updateVocabularyKnowledgeState(
      created.id,
      'recall',
      boundRecallKnowledge,
      { storage, lockManager },
    )
    await updateVocabularyKnowledgeState(
      created.id,
      'recognition',
      sampleRecognitionState,
      { storage, lockManager },
    )

    const sneakyEditInput = {
      languageCode: 'ja',
      term: '美しい',
      translations: ['красивый', 'прекрасный'],
      note: 'Updated note',
      knowledge: {},
    } as CreateVocabularyItemInput

    const updated = await updateVocabularyItem(created.id, sneakyEditInput, {
      storage,
      lockManager,
    })

    expect(updated.knowledge.recall).toEqual(boundRecallKnowledge)
    expect(updated.knowledge.recognition).toEqual(sampleRecognitionState)

    // Controlled legacy upgrade from pre-FSRS counters
    const upgradeOutcome = reviewCard({
      operationId: 'op-upgrade-recog-1',
      vocabularyId: created.id,
      direction: 'recognition',
      rating: 'good',
      now: '2026-12-02T10:00:00.000Z',
      previousKnowledgeState: sampleRecognitionState,
    })

    // Mismatched previousKnowledgeState continuity is rejected
    const forgedUpgrade = reviewCard({
      operationId: 'op-forged-recog',
      vocabularyId: created.id,
      direction: 'recognition',
      rating: 'good',
      now: '2026-12-02T10:00:00.000Z',
      previousKnowledgeState: { correctCount: 99, incorrectCount: 0 },
    })
    await expect(
      upgradeLegacyVocabularyKnowledgeState(
        created.id,
        'recognition',
        forgedUpgrade.reviewLogEntry,
        { storage, lockManager },
      ),
    ).rejects.toThrowError(VocabularyRepositoryError)

    const upgradedItem = await upgradeLegacyVocabularyKnowledgeState(
      created.id,
      'recognition',
      upgradeOutcome.reviewLogEntry,
      { storage, lockManager },
    )
    expect(upgradedItem.knowledge.recognition?.fsrs?.vocabularyId).toBe(
      created.id,
    )
    expect(upgradedItem.knowledge.recognition?.fsrs?.direction).toBe(
      'recognition',
    )
  })

  it('[Concurrency 1: Undo vs Review] serializes concurrent Undo (Tab A) and Review (Tab B) on the same card without losing undoneAt or corrupting the chain', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word = await createVocabularyItem(
      { languageCode: 'ja', term: '静か', translations: ['тихий'] },
      { storage, lockManager },
    )

    const r1 = await recordVocabularyReview({
      operationId: 'op-1',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    await recordVocabularyReview({
      operationId: 'op-2',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'again',
      now: '2026-12-02T10:00:00.000Z',
      storage,
      lockManager,
    })

    // Launch Tab A Undo (undoes op-2 -> restores op-1) and Tab B Review (op-3) simultaneously
    const [undoResult, reviewResult] = await Promise.all([
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-2',
        operationId: 'undo-concurrent-1',
        now: '2026-12-02T10:05:00.000Z',
        storage,
        lockManager,
      }),
      recordVocabularyReview({
        operationId: 'op-3',
        vocabularyId: word.id,
        direction: 'recall',
        rating: 'easy',
        now: '2026-12-04T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ])

    // Confirm genuine queue contention occurred on the shared lock
    expect(lockManager.maxObservedQueueDepth).toBeGreaterThanOrEqual(1)

    expect(undoResult.status).toBe('completed')
    expect(undoResult.operationId).toBe('undo-concurrent-1')
    expect(undoResult.targetReviewLogId).toBe('op-2')
    expect(undoResult.undoneLogEntry.id).toBe('op-2')
    expect(undoResult.undoneLogEntry.undoneAt).toBe(
      '2026-12-02T10:05:00.000Z',
    )
    expect(undoResult.undoneLogEntry.undoOperationId).toBe('undo-concurrent-1')
    expect(undoResult.undoneLogEntry.undoneSequence).toBeGreaterThan(
      undoResult.undoneLogEntry.createdSequence!,
    )
    expect(undoResult.restoredKnowledgeState).toEqual(
      r1.reviewLogEntry.nextKnowledgeState,
    )

    // Tab B's op-3 re-read fresh storage inside the lock and chained onto op-1 (NOT undone op-2!)
    expect(reviewResult.reviewLogEntry.previousReviewLogId).toBe('op-1')
    expect(reviewResult.reviewLogEntry.createdSequence).toBeGreaterThan(
      undoResult.undoneLogEntry.undoneSequence!,
    )
    expect(reviewResult.reviewLogEntry.previousKnowledgeState).toEqual(
      r1.reviewLogEntry.nextKnowledgeState,
    )

    // Active logs contain [op-1, op-3]; full history preserves op-2 with undoneAt intact!
    const activeLogs = getReviewLogs(
      { vocabularyId: word.id, direction: 'recall' },
      { storage },
    )
    expect(activeLogs.map((l) => l.id)).toEqual(['op-1', 'op-3'])

    const allLogs = getReviewLogs(
      { vocabularyId: word.id, direction: 'recall', includeUndone: true },
      { storage },
    )
    const persistedOp2 = allLogs.find((l) => l.id === 'op-2')
    expect(persistedOp2?.undoneAt).toBe('2026-12-02T10:05:00.000Z')

    // Vocabulary projection matches op-3 and reconciliation is up-to-date
    const reconciled = await reconcileVocabularyKnowledgeState(
      word.id,
      'recall',
      { storage, lockManager },
    )
    expect(reconciled.status).toBe('up-to-date')
    expect(reconciled.item.knowledge.recall?.lastReviewLogId).toBe('op-3')
  })

  it('[Concurrency 2: Parallel writes across different cards] preserves every review when multiple cards are reviewed concurrently', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const [wordA, wordB, wordC] = await createVocabularyItems(
      [
        { languageCode: 'ja', term: '猫', translations: ['кошка'] },
        { languageCode: 'ja', term: '犬', translations: ['собака'] },
        { languageCode: 'ja', term: '鳥', translations: ['птица'] },
      ],
      { storage, lockManager },
    )

    await Promise.all([
      recordVocabularyReview({
        operationId: 'op-card-a-recall',
        vocabularyId: wordA.id,
        direction: 'recall',
        rating: 'good',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
      recordVocabularyReview({
        operationId: 'op-card-a-recog',
        vocabularyId: wordA.id,
        direction: 'recognition',
        rating: 'easy',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
      recordVocabularyReview({
        operationId: 'op-card-b-recall',
        vocabularyId: wordB.id,
        direction: 'recall',
        rating: 'hard',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
      recordVocabularyReview({
        operationId: 'op-card-c-recall',
        vocabularyId: wordC.id,
        direction: 'recall',
        rating: 'again',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ])

    expect(lockManager.maxObservedQueueDepth).toBeGreaterThanOrEqual(3)

    const items = getVocabularyItems({ storage })
    const savedA = items.find((i) => i.id === wordA.id)!
    const savedB = items.find((i) => i.id === wordB.id)!
    const savedC = items.find((i) => i.id === wordC.id)!

    expect(savedA.knowledge.recall?.lastReviewLogId).toBe('op-card-a-recall')
    expect(savedA.knowledge.recognition?.lastReviewLogId).toBe(
      'op-card-a-recog',
    )
    expect(savedB.knowledge.recall?.lastReviewLogId).toBe('op-card-b-recall')
    expect(savedC.knowledge.recall?.lastReviewLogId).toBe('op-card-c-recall')
    expect(getReviewLogs(undefined, { storage })).toHaveLength(4)
  })

  it('[Concurrency 3: CRUD vs Review] prevents CRUD operations from clobbering concurrent SRS reviews and vice versa', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const [wordToReview, wordToEdit, wordToDelete] =
      await createVocabularyItems(
        [
          { languageCode: 'ja', term: '水', translations: ['вода'] },
          { languageCode: 'ja', term: '火', translations: ['огонь'] },
          { languageCode: 'ja', term: '風', translations: ['ветер'] },
        ],
        { storage, lockManager },
      )

    const [, createdWord] = await Promise.all([
      recordVocabularyReview({
        operationId: 'op-crud-race-1',
        vocabularyId: wordToReview.id,
        direction: 'recall',
        rating: 'good',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
      createVocabularyItem(
        { languageCode: 'ja', term: '空', translations: ['небо'] },
        { storage, lockManager },
      ),
      updateVocabularyItem(
        wordToEdit.id,
        {
          languageCode: 'ja',
          term: '火',
          translations: ['огонь', 'пламя'],
          note: 'Edited concurrently',
        },
        { storage, lockManager },
      ),
      deleteVocabularyItem(wordToDelete.id, { storage, lockManager }),
    ])

    expect(lockManager.maxObservedQueueDepth).toBeGreaterThanOrEqual(3)

    const items = getVocabularyItems({ storage })
    expect(items.map((i) => i.id)).toEqual([
      createdWord.id,
      wordToReview.id,
      wordToEdit.id,
    ])

    const persistedReviewed = items.find((i) => i.id === wordToReview.id)!
    expect(persistedReviewed.knowledge.recall?.lastReviewLogId).toBe(
      'op-crud-race-1',
    )

    const persistedEdited = items.find((i) => i.id === wordToEdit.id)!
    expect(persistedEdited.translations).toEqual(['огонь', 'пламя'])
    expect(persistedEdited.note).toBe('Edited concurrently')
  })

  it('[Concurrency 4: Double Undo] handles concurrent Undo calls safely without damaging previous active records', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word = await createVocabularyItem(
      { languageCode: 'ja', term: '山', translations: ['гора'] },
      { storage, lockManager },
    )

    // Case A: Only 1 review exists -> first Undo succeeds (restoring null), second concurrent Undo fails cleanly
    await recordVocabularyReview({
      operationId: 'op-single-1',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })

    const singleResults = await Promise.allSettled([
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-single-1',
        operationId: 'undo-single-tab-1',
        now: '2026-12-01T10:01:00.000Z',
        storage,
        lockManager,
      }),
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-single-1',
        operationId: 'undo-single-tab-2',
        now: '2026-12-01T10:01:01.000Z',
        storage,
        lockManager,
      }),
    ])

    expect(singleResults[0]?.status).toBe('fulfilled')
    expect(singleResults[1]?.status).toBe('rejected')
    if (singleResults[1]?.status === 'rejected') {
      expect(singleResults[1].reason).toBeInstanceOf(VocabularyUndoError)
      expect((singleResults[1].reason as VocabularyUndoError).reason).toBe(
        'undo-target-conflict',
      )
    }
    expect(
      getVocabularyItems({ storage }).find((i) => i.id === word.id)?.knowledge
        .recall,
    ).toBeUndefined()

    // Case B: 2 active reviews exist -> undoes tail op-b2, and stale target op-b2 does NOT undo op-b1
    const rB1 = await recordVocabularyReview({
      operationId: 'op-b1',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-02T10:00:00.000Z',
      storage,
      lockManager,
    })
    await recordVocabularyReview({
      operationId: 'op-b2',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'hard',
      now: '2026-12-05T10:00:00.000Z',
      storage,
      lockManager,
    })

    const firstUndo = await undoVocabularyKnowledgeState(word.id, 'recall', {
      targetReviewLogId: 'op-b2',
      operationId: 'undo-b2-first',
      now: '2026-12-05T10:02:00.000Z',
      storage,
      lockManager,
    })
    expect(firstUndo.status).toBe('completed')
    expect(firstUndo.undoneLogEntry.id).toBe('op-b2')
    expect(firstUndo.item.knowledge.recall).toEqual(
      rB1.reviewLogEntry.nextKnowledgeState,
    )
    expect(
      getReviewLogs(
        { vocabularyId: word.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['op-b1'])

    // Repeating stale target 'op-b2' with a NEW operationId is rejected as undo-target-conflict without touching 'op-b1' or storage
    const writeCountAfterFirstUndo = storage.writeHistory.length
    const rawVocabAfterFirstUndo = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsAfterFirstUndo = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    await expectUndoError(
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-b2',
        operationId: 'undo-b2-stale-new-op',
        now: '2026-12-05T10:02:05.000Z',
        storage,
        lockManager,
      }),
      'undo-target-conflict',
    )

    expect(storage.writeHistory).toHaveLength(writeCountAfterFirstUndo)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabAfterFirstUndo)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAfterFirstUndo)
    expect(
      getReviewLogs(
        { vocabularyId: word.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['op-b1'])
  })

  it('rejects missing/invalid targetReviewLogId or operationId before lock/storage writes and aborts without mutating storage on resolver conflicts', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word = await createVocabularyItem(
      { languageCode: 'ja', term: '川', translations: ['река'] },
      { storage, lockManager },
    )

    const baselineAcquisitions = lockManager.acquisitions.length
    const baselineWrites = storage.writeHistory.length

    // 1. Missing or invalid targetReviewLogId / operationId / now rejected before acquiring Web Lock or writing
    for (const invalidTarget of [
      undefined as unknown as string,
      '',
      '   ',
      ' op-1 ',
    ]) {
      await expect(
        undoVocabularyKnowledgeState(word.id, 'recall', {
          targetReviewLogId: invalidTarget,
          operationId: 'undo-valid-op',
          now: '2026-12-01T10:00:00.000Z',
          storage,
          lockManager,
        }),
      ).rejects.toThrowError(VocabularyRepositoryError)
    }

    for (const invalidOpId of [
      undefined as unknown as string,
      '',
      '   ',
      ' u-1 ',
    ]) {
      await expect(
        undoVocabularyKnowledgeState(word.id, 'recall', {
          targetReviewLogId: 'op-1',
          operationId: invalidOpId,
          now: '2026-12-01T10:00:00.000Z',
          storage,
          lockManager,
        }),
      ).rejects.toThrowError(VocabularyRepositoryError)
    }

    for (const invalidNow of [
      'not-a-date',
      '1970-01-01T00:00:00.000Z',
      '2026-12-01T15:00:00.000+05:00',
      new Date('invalid'),
    ]) {
      await expect(
        undoVocabularyKnowledgeState(word.id, 'recall', {
          targetReviewLogId: 'op-1',
          operationId: 'undo-bad-now',
          now: invalidNow,
          storage,
          lockManager,
        }),
      ).rejects.toThrowError(VocabularyRepositoryError)
    }

    expect(lockManager.acquisitions).toHaveLength(baselineAcquisitions)
    expect(storage.writeHistory).toHaveLength(baselineWrites)

    // 2. nothing-to-undo on unreviewed card leaves storage untouched
    const rawVocabEmpty = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsEmpty = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    await expectUndoError(
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-nonexistent',
        operationId: 'undo-empty-card',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
      'nothing-to-undo',
    )

    expect(storage.writeHistory).toHaveLength(baselineWrites)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabEmpty)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsEmpty)

    // 3. Build 2-entry chain [op-r1, op-r2] and verify non-tail target, chain-conflict, timestamp < reviewedAt & concurrent same-target Undo never touch op-r1
    const r1 = await recordVocabularyReview({
      operationId: 'op-r1',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    await recordVocabularyReview({
      operationId: 'op-r2',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-06T10:00:00.000Z',
      storage,
      lockManager,
    })

    const writesBeforeConflicts = storage.writeHistory.length
    const rawVocabAtR2 = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsAtR2 = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    // Targeting ancestor op-r1 while op-r2 is active -> undo-target-conflict, zero writes
    await expectUndoError(
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-r1',
        operationId: 'undo-ancestor',
        now: '2026-12-06T10:05:00.000Z',
        storage,
        lockManager,
      }),
      'undo-target-conflict',
    )

    // Chain/owner conflict via mismatched confirmedLegacyCardId -> chain-conflict, zero writes
    await expectUndoError(
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-r2',
        operationId: 'undo-bad-owner',
        confirmedLegacyCardId: 'wrong-card-id',
        now: '2026-12-06T10:05:00.000Z',
        storage,
        lockManager,
      }),
      'chain-conflict',
    )

    // Timestamp earlier than reviewedAt -> rejected with zero writes
    await expect(
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-r2',
        operationId: 'undo-before-review-ts',
        now: '2026-12-06T09:59:59.999Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    expect(storage.writeHistory).toHaveLength(writesBeforeConflicts)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabAtR2)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAtR2)

    // Concurrent Undo from two tabs both targeting 'op-r2' with distinct operationIds:
    // exactly one completes, the other gets undo-target-conflict, op-r1 stays active!
    const concurrentTwoChain = await Promise.allSettled([
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-r2',
        operationId: 'undo-tab-1',
        now: '2026-12-06T10:06:00.000Z',
        storage,
        lockManager,
      }),
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-r2',
        operationId: 'undo-tab-2',
        now: '2026-12-06T10:06:01.000Z',
        storage,
        lockManager,
      }),
    ])

    expect(lockManager.maxObservedQueueDepth).toBeGreaterThanOrEqual(1)
    const fulfilled = concurrentTwoChain.filter((r) => r.status === 'fulfilled')
    const rejected = concurrentTwoChain.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    if (fulfilled[0]?.status === 'fulfilled') {
      expect(fulfilled[0].value.status).toBe('completed')
      expect(fulfilled[0].value.targetReviewLogId).toBe('op-r2')
    }
    if (rejected[0]?.status === 'rejected') {
      expect(rejected[0].reason).toBeInstanceOf(VocabularyUndoError)
      expect((rejected[0].reason as VocabularyUndoError).reason).toBe(
        'undo-target-conflict',
      )
    }
    expect(
      getVocabularyItems({ storage }).find((i) => i.id === word.id)?.knowledge
        .recall,
    ).toEqual(r1.reviewLogEntry.nextKnowledgeState)
    expect(
      getReviewLogs(
        { vocabularyId: word.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['op-r1'])
  })

  it('[Concurrency 5: v1 -> v2 Migration vs Create Word] serializes concurrent migration and item creation with zero data loss and a single verbatim backup', async () => {
    const rawV1 = JSON.stringify(
      {
        version: 1,
        items: [
          {
            id: 'v1-word-1',
            languageCode: 'ja',
            term: '古い',
            translations: ['старый'],
            knowledge: {
              recall: { correctCount: 3, incorrectCount: 1 },
            },
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
          },
        ],
      },
      null,
      2,
    )

    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })
    const lockManager = createInMemoryLockManager()

    const [, created] = await Promise.all([
      loadVocabularyStorage({ storage, lockManager }),
      createVocabularyItem(
        { languageCode: 'ja', term: '新しい', translations: ['новый'] },
        { storage, lockManager },
      ),
    ])

    expect(lockManager.maxObservedQueueDepth).toBeGreaterThanOrEqual(1)

    const finalItems = getVocabularyItems({ storage })
    expect(finalItems.map((i) => i.id)).toEqual([created.id, 'v1-word-1'])
    expect(finalItems[1]?.knowledge.recall).toEqual({
      correctCount: 3,
      incorrectCount: 1,
    })

    // Verbatim backup matches original raw v1 byte-for-byte and was written once
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBe(rawV1)
    expect(
      storage.writeHistory.filter((w) => w.key === VOCABULARY_V1_BACKUP_KEY),
    ).toHaveLength(1)
  })

  it('[WAL Crash Recovery] enforces WAL write ordering and heals Vocabulary after simulated crashes following Review WAL and Undo WAL writes', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word = await createVocabularyItem(
      { languageCode: 'ja', term: '海', translations: ['море'] },
      { storage, lockManager },
    )

    // 1. Crash AFTER Review WAL write (ReviewLog succeeds, Vocabulary throws QuotaExceededError)
    const historyStart = storage.writeHistory.length
    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)

    await expect(
      recordVocabularyReview({
        operationId: 'op-wal-review-1',
        vocabularyId: word.id,
        direction: 'recall',
        rating: 'good',
        now: '2026-12-01T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    // Verify ReviewLog was written FIRST while Vocabulary remained untouched
    expect(storage.writeHistory.slice(historyStart).map((w) => w.key)).toEqual([
      REVIEW_LOG_STORAGE_KEY,
    ])
    expect(
      getReviewLogs(
        { vocabularyId: word.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['op-wal-review-1'])
    expect(
      getVocabularyItems({ storage }).find((i) => i.id === word.id)?.knowledge
        .recall,
    ).toBeUndefined()

    // Restore Vocabulary writes and reconcile -> heals Vocabulary forward to op-wal-review-1
    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const healedReview = await reconcileVocabularyKnowledgeState(
      word.id,
      'recall',
      { storage, lockManager },
    )
    expect(healedReview.status).toBe('reconciled')
    expect(healedReview.appliedLogIds).toEqual(['op-wal-review-1'])
    expect(healedReview.item.knowledge.recall?.lastReviewLogId).toBe(
      'op-wal-review-1',
    )

    // Idempotent second reconciliation
    const secondReviewCheck = await reconcileVocabularyKnowledgeState(
      word.id,
      'recall',
      { storage, lockManager },
    )
    expect(secondReviewCheck.status).toBe('up-to-date')

    // 2. Append a second review, then simulate crash AFTER Undo WAL write
    await recordVocabularyReview({
      operationId: 'op-wal-review-2',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'again',
      now: '2026-12-03T10:00:00.000Z',
      storage,
      lockManager,
    })

    const undoHistoryStart = storage.writeHistory.length
    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)

    await expect(
      undoVocabularyKnowledgeState(word.id, 'recall', {
        targetReviewLogId: 'op-wal-review-2',
        operationId: 'undo-wal-crash-1',
        now: '2026-12-03T10:05:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    // Verify Undo WAL wrote ReviewLog FIRST (`undoneAt` set on op-wal-review-2), Vocabulary still at op-wal-review-2
    expect(
      storage.writeHistory.slice(undoHistoryStart).map((w) => w.key),
    ).toEqual([REVIEW_LOG_STORAGE_KEY])
    expect(
      getReviewLogs(
        { vocabularyId: word.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['op-wal-review-1'])
    expect(
      getVocabularyItems({ storage }).find((i) => i.id === word.id)?.knowledge
        .recall?.lastReviewLogId,
    ).toBe('op-wal-review-2')

    // Restore Vocabulary writes and reconcile -> heals Vocabulary backward to op-wal-review-1
    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const healedUndo = await reconcileVocabularyKnowledgeState(
      word.id,
      'recall',
      { storage, lockManager },
    )
    expect(healedUndo.status).toBe('reconciled')
    expect(healedUndo.appliedLogIds).toEqual(['op-wal-review-2'])
    expect(healedUndo.item.knowledge.recall?.lastReviewLogId).toBe(
      'op-wal-review-1',
    )

    const secondUndoCheck = await reconcileVocabularyKnowledgeState(
      word.id,
      'recall',
      { storage, lockManager },
    )
    expect(secondUndoCheck.status).toBe('up-to-date')
  })

  it('rejects saving or loading FSRS cards bound to a different vocabularyId or direction', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const [wordA, wordB] = await createVocabularyItems(
      [
        { languageCode: 'ja', term: '猫', translations: ['кошка'] },
        { languageCode: 'ja', term: '犬', translations: ['собака'] },
      ],
      { storage, lockManager },
    )

    const wordARecallState: KnowledgeState = {
      correctCount: 1,
      incorrectCount: 0,
      lastReviewedAt: '2026-12-01T10:00:00.000Z',
      lastReviewLogId: 'op-a-1',
      fsrs: {
        ...sampleRecallFsrs,
        vocabularyId: wordA.id,
        direction: 'recall',
      },
    }

    await updateVocabularyKnowledgeState(wordA.id, 'recall', wordARecallState, {
      storage,
      lockManager,
    })

    await expect(
      updateVocabularyKnowledgeState(wordB.id, 'recall', wordARecallState, {
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    await expect(
      updateVocabularyKnowledgeState(
        wordA.id,
        'recognition',
        wordARecallState,
        { storage, lockManager },
      ),
    ).rejects.toThrowError(VocabularyRepositoryError)

    const tamperedStorage = new MemoryStorage({
      [VOCABULARY_STORAGE_KEY]: JSON.stringify({
        version: 2,
        items: [
          {
            ...wordB,
            knowledge: {
              recall: wordARecallState,
            },
          },
        ],
      }),
    })
    expect(() => getVocabularyItems({ storage: tamperedStorage })).toThrowError(
      VocabularyRepositoryError,
    )
  })

  it('[B.3 Idempotency & ABA] handles duplicate-operation, duplicate-operation-id across target/direction/item, and sequence-based ABA stale-undo-operation with zero writes', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const [word1, word2] = await createVocabularyItems(
      [
        { languageCode: 'ja', term: '森', translations: ['лес'] },
        { languageCode: 'ja', term: '花', translations: ['цветок'] },
      ],
      { storage, lockManager },
    )

    // 1. A -> B -> Undo B (U1) -> retry Undo B (U1) returns duplicate-operation without touching A or storage
    const revA = await recordVocabularyReview({
      operationId: 'rev-a',
      vocabularyId: word1.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    await recordVocabularyReview({
      operationId: 'rev-b',
      vocabularyId: word1.id,
      direction: 'recall',
      rating: 'again',
      now: '2026-12-03T10:00:00.000Z',
      storage,
      lockManager,
    })

    const undoB = await undoVocabularyKnowledgeState(word1.id, 'recall', {
      targetReviewLogId: 'rev-b',
      operationId: 'u-b-1',
      now: '2026-12-03T10:05:00.000Z',
      storage,
      lockManager,
    })
    expect(undoB.status).toBe('completed')
    expect(undoB.operationId).toBe('u-b-1')
    expect(undoB.targetReviewLogId).toBe('rev-b')
    expect(undoB.undoneLogEntry.undoOperationId).toBe('u-b-1')
    expect(undoB.undoneLogEntry.undoneSequence).toBeGreaterThan(
      undoB.undoneLogEntry.createdSequence!,
    )

    const writesAfterUndoB = storage.writeHistory.length
    const rawVocabAfterUndoB = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsAfterUndoB = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    const retryUndoB = await undoVocabularyKnowledgeState(word1.id, 'recall', {
      targetReviewLogId: 'rev-b',
      operationId: 'u-b-1',
      now: '2026-12-03T10:06:00.000Z',
      storage,
      lockManager,
    })
    expect(retryUndoB.status).toBe('duplicate-operation')
    expect(retryUndoB.operationId).toBe('u-b-1')
    expect(retryUndoB.targetReviewLogId).toBe('rev-b')
    expect(retryUndoB.restoredKnowledgeState).toEqual(
      revA.reviewLogEntry.nextKnowledgeState,
    )
    expect(retryUndoB.undoneLogEntry.undoneAt).toBe('2026-12-03T10:05:00.000Z')
    expect(storage.writeHistory).toHaveLength(writesAfterUndoB)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabAfterUndoB)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAfterUndoB)

    // 2. Reusing 'u-b-1' with a different target (rev-a), different direction (recognition), or different item (word2, even unreviewed!)
    //    MUST fail with duplicate-operation-id (global lookup takes precedence over nothing-to-undo) and zero writes
    await expectUndoError(
      undoVocabularyKnowledgeState(word1.id, 'recall', {
        targetReviewLogId: 'rev-a',
        operationId: 'u-b-1',
        now: '2026-12-03T10:07:00.000Z',
        storage,
        lockManager,
      }),
      'duplicate-operation-id',
    )
    await expectUndoError(
      undoVocabularyKnowledgeState(word1.id, 'recognition', {
        targetReviewLogId: 'rev-b',
        operationId: 'u-b-1',
        now: '2026-12-03T10:07:00.000Z',
        storage,
        lockManager,
      }),
      'duplicate-operation-id',
    )
    await expectUndoError(
      undoVocabularyKnowledgeState(word2.id, 'recall', {
        targetReviewLogId: 'rev-b',
        operationId: 'u-b-1',
        now: '2026-12-03T10:07:00.000Z',
        storage,
        lockManager,
      }),
      'duplicate-operation-id',
    )
    expect(storage.writeHistory).toHaveLength(writesAfterUndoB)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabAfterUndoB)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAfterUndoB)

    // 3. Section 5.5 ABA: A -> B -> Undo B (u-b-1) -> Review C -> Undo C (u-c-1) -> retry old Undo B (u-b-1)
    //    Active tail is A again AND Vocabulary state is stateA again, yet u-b-1 MUST be rejected as stale-undo-operation!
    await recordVocabularyReview({
      operationId: 'rev-c',
      vocabularyId: word1.id,
      direction: 'recall',
      rating: 'easy',
      now: '2026-12-04T10:00:00.000Z',
      storage,
      lockManager,
    })
    const undoC = await undoVocabularyKnowledgeState(word1.id, 'recall', {
      targetReviewLogId: 'rev-c',
      operationId: 'u-c-1',
      now: '2026-12-04T10:05:00.000Z',
      storage,
      lockManager,
    })
    expect(undoC.status).toBe('completed')

    const writesBeforeAba = storage.writeHistory.length
    const rawVocabBeforeAba = storage.getItem(VOCABULARY_STORAGE_KEY)
    const rawLogsBeforeAba = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    await expectUndoError(
      undoVocabularyKnowledgeState(word1.id, 'recall', {
        targetReviewLogId: 'rev-b',
        operationId: 'u-b-1',
        now: '2026-12-04T10:06:00.000Z',
        storage,
        lockManager,
      }),
      'stale-undo-operation',
    )
    expect(storage.writeHistory).toHaveLength(writesBeforeAba)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawVocabBeforeAba)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsBeforeAba)
    expect(
      getReviewLogs(
        { vocabularyId: word1.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['rev-a'])

    // 4. Root-chain ABA: Review R1 -> Undo R1 (u-r1) -> Review R2 -> Undo R2 (u-r2) -> retry u-r1 => stale-undo-operation
    await recordVocabularyReview({
      operationId: 'root-1',
      vocabularyId: word2.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    const undoR1 = await undoVocabularyKnowledgeState(word2.id, 'recall', {
      targetReviewLogId: 'root-1',
      operationId: 'u-root-1',
      now: '2026-12-01T10:05:00.000Z',
      storage,
      lockManager,
    })
    expect(undoR1.status).toBe('completed')

    // Immediate retry of completed root Undo returns duplicate-operation (restores null) with 0 writes
    const writesAfterRootUndo = storage.writeHistory.length
    const retryRoot1 = await undoVocabularyKnowledgeState(word2.id, 'recall', {
      targetReviewLogId: 'root-1',
      operationId: 'u-root-1',
      now: '2026-12-01T10:06:00.000Z',
      storage,
      lockManager,
    })
    expect(retryRoot1.status).toBe('duplicate-operation')
    expect(retryRoot1.restoredKnowledgeState).toBeNull()
    expect(storage.writeHistory).toHaveLength(writesAfterRootUndo)

    await recordVocabularyReview({
      operationId: 'root-2',
      vocabularyId: word2.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-02T10:00:00.000Z',
      storage,
      lockManager,
    })
    await undoVocabularyKnowledgeState(word2.id, 'recall', {
      targetReviewLogId: 'root-2',
      operationId: 'u-root-2',
      now: '2026-12-02T10:05:00.000Z',
      storage,
      lockManager,
    })

    const writesBeforeRootAba = storage.writeHistory.length
    await expectUndoError(
      undoVocabularyKnowledgeState(word2.id, 'recall', {
        targetReviewLogId: 'root-1',
        operationId: 'u-root-1',
        now: '2026-12-02T10:06:00.000Z',
        storage,
        lockManager,
      }),
      'stale-undo-operation',
    )
    expect(storage.writeHistory).toHaveLength(writesBeforeRootAba)
  })

  it('[B.3 Crash Recovery] recovers interrupted Undo WAL without writing ReviewLog, survives repeated Vocabulary failures, and returns duplicate-operation after standalone reconcile', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const [wordA, wordB, wordLegacy] = await createVocabularyItems(
      [
        { languageCode: 'ja', term: '星', translations: ['звезда'] },
        { languageCode: 'ja', term: '月', translations: ['луна'] },
        { languageCode: 'ja', term: '太陽', translations: ['солнце'] },
      ],
      { storage, lockManager },
    )

    // --- Path 1: Crash after Undo WAL -> repeated Vocabulary failure -> successful retry returns 'recovered' -> next retry returns 'duplicate-operation' ---
    const rev1 = await recordVocabularyReview({
      operationId: 'cr-1',
      vocabularyId: wordA.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    await recordVocabularyReview({
      operationId: 'cr-2',
      vocabularyId: wordA.id,
      direction: 'recall',
      rating: 'again',
      now: '2026-12-03T10:00:00.000Z',
      storage,
      lockManager,
    })

    const historyBeforeCrash = storage.writeHistory.length
    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)

    await expect(
      undoVocabularyKnowledgeState(wordA.id, 'recall', {
        targetReviewLogId: 'cr-2',
        operationId: 'u-crash-1',
        now: '2026-12-03T10:05:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    // Verify ReviewLog persisted undoneAt, undoneSequence, undoOperationId; Vocabulary still at cr-2
    expect(
      storage.writeHistory.slice(historyBeforeCrash).map((w) => w.key),
    ).toEqual([REVIEW_LOG_STORAGE_KEY])
    const rawLogsAfterWal = storage.getItem(REVIEW_LOG_STORAGE_KEY)
    const writesAfterWal = storage.writeHistory.length
    const persistedCr2 = getReviewLogs(
      { vocabularyId: wordA.id, direction: 'recall', includeUndone: true },
      { storage },
    ).find((l) => l.id === 'cr-2')
    expect(persistedCr2?.undoneAt).toBe('2026-12-03T10:05:00.000Z')
    expect(persistedCr2?.undoOperationId).toBe('u-crash-1')
    expect(persistedCr2?.undoneSequence).toBeGreaterThan(
      persistedCr2!.createdSequence!,
    )
    expect(
      getVocabularyItems({ storage }).find((i) => i.id === wordA.id)?.knowledge
        .recall?.lastReviewLogId,
    ).toBe('cr-2')

    // Repeated Vocabulary write failure during retry MUST NOT create any additional ReviewLog writes or undo cr-1
    await expect(
      undoVocabularyKnowledgeState(wordA.id, 'recall', {
        targetReviewLogId: 'cr-2',
        operationId: 'u-crash-1',
        now: '2026-12-03T10:05:30.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)
    expect(storage.writeHistory).toHaveLength(writesAfterWal)
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAfterWal)

    // Unblock Vocabulary writes and retry same Undo -> 'recovered', ONLY Vocabulary written, cr-1 stays active
    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const recovered = await undoVocabularyKnowledgeState(wordA.id, 'recall', {
      targetReviewLogId: 'cr-2',
      operationId: 'u-crash-1',
      now: '2026-12-03T10:06:00.000Z',
      storage,
      lockManager,
    })

    expect(recovered.status).toBe('recovered')
    expect(recovered.operationId).toBe('u-crash-1')
    expect(recovered.targetReviewLogId).toBe('cr-2')
    expect(recovered.undoneLogEntry.undoneAt).toBe('2026-12-03T10:05:00.000Z')
    expect(recovered.undoneLogEntry.undoneSequence).toBe(
      persistedCr2?.undoneSequence,
    )
    expect(recovered.restoredKnowledgeState).toEqual(
      rev1.reviewLogEntry.nextKnowledgeState,
    )
    expect(recovered.item.knowledge.recall).toEqual(
      rev1.reviewLogEntry.nextKnowledgeState,
    )
    // Exactly 1 write (VOCABULARY_STORAGE_KEY), 0 ReviewLog writes
    expect(storage.writeHistory.slice(writesAfterWal).map((w) => w.key)).toEqual([
      VOCABULARY_STORAGE_KEY,
    ])
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAfterWal)
    expect(
      getReviewLogs(
        { vocabularyId: wordA.id, direction: 'recall' },
        { storage },
      ).map((l) => l.id),
    ).toEqual(['cr-1'])

    // Subsequent retry returns 'duplicate-operation' with 0 writes to either key
    const writesAfterRecovery = storage.writeHistory.length
    const duplicateAfterRecovery = await undoVocabularyKnowledgeState(
      wordA.id,
      'recall',
      {
        targetReviewLogId: 'cr-2',
        operationId: 'u-crash-1',
        now: '2026-12-03T10:07:00.000Z',
        storage,
        lockManager,
      },
    )
    expect(duplicateAfterRecovery.status).toBe('duplicate-operation')
    expect(storage.writeHistory).toHaveLength(writesAfterRecovery)

    // --- Path 2: Crash after Undo WAL -> independent reconcileVocabularyKnowledgeState -> retry Undo returns 'duplicate-operation' (0 writes) ---
    const b1 = await recordVocabularyReview({
      operationId: 'rec-b1',
      vocabularyId: wordB.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })
    await recordVocabularyReview({
      operationId: 'rec-b2',
      vocabularyId: wordB.id,
      direction: 'recall',
      rating: 'hard',
      now: '2026-12-03T10:00:00.000Z',
      storage,
      lockManager,
    })

    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)
    await expect(
      undoVocabularyKnowledgeState(wordB.id, 'recall', {
        targetReviewLogId: 'rec-b2',
        operationId: 'u-rec-b2',
        now: '2026-12-03T10:05:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const writesBeforeReconcile = storage.writeHistory.length
    const rawLogsBeforeReconcile = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    const reconciledB = await reconcileVocabularyKnowledgeState(
      wordB.id,
      'recall',
      { storage, lockManager },
    )
    expect(reconciledB.status).toBe('reconciled')
    expect(reconciledB.item.knowledge.recall).toEqual(
      b1.reviewLogEntry.nextKnowledgeState,
    )
    expect(
      storage.writeHistory.slice(writesBeforeReconcile).map((w) => w.key),
    ).toEqual([VOCABULARY_STORAGE_KEY])
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsBeforeReconcile)

    const writesAfterReconcile = storage.writeHistory.length
    const retryAfterReconcile = await undoVocabularyKnowledgeState(
      wordB.id,
      'recall',
      {
        targetReviewLogId: 'rec-b2',
        operationId: 'u-rec-b2',
        now: '2026-12-03T10:06:00.000Z',
        storage,
        lockManager,
      },
    )
    expect(retryAfterReconcile.status).toBe('duplicate-operation')
    expect(retryAfterReconcile.restoredKnowledgeState).toEqual(
      b1.reviewLogEntry.nextKnowledgeState,
    )
    expect(storage.writeHistory).toHaveLength(writesAfterReconcile)

    // --- Path 3: Crash recovery restores exact pre-FSRS migrated KnowledgeState losslessly ---
    const preFsrsCounters: KnowledgeState = {
      correctCount: 5,
      incorrectCount: 2,
      lastReviewedAt: '2026-11-20T08:15:00.000Z',
    }
    await updateVocabularyKnowledgeState(
      wordLegacy.id,
      'recall',
      preFsrsCounters,
      { storage, lockManager },
    )
    await recordVocabularyReview({
      operationId: 'leg-first-fsrs',
      vocabularyId: wordLegacy.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-01T10:00:00.000Z',
      storage,
      lockManager,
    })

    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)
    await expect(
      undoVocabularyKnowledgeState(wordLegacy.id, 'recall', {
        targetReviewLogId: 'leg-first-fsrs',
        operationId: 'u-leg-first-fsrs',
        now: '2026-12-01T10:05:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const recoveredLegacy = await undoVocabularyKnowledgeState(
      wordLegacy.id,
      'recall',
      {
        targetReviewLogId: 'leg-first-fsrs',
        operationId: 'u-leg-first-fsrs',
        now: '2026-12-01T10:06:00.000Z',
        storage,
        lockManager,
      },
    )
    expect(recoveredLegacy.status).toBe('recovered')
    expect(recoveredLegacy.restoredKnowledgeState).toEqual(preFsrsCounters)
    expect(recoveredLegacy.item.knowledge.recall).toEqual(preFsrsCounters)
    expect(recoveredLegacy.item.knowledge.recall?.fsrs).toBeUndefined()
  })

  it('[Phase 3.3 Review Idempotency] recovers a crashed Review WAL write idempotently on retry with the same operationId without duplicating ReviewLog entries', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word = await createVocabularyItem(
      { languageCode: 'ja', term: '本', translations: ['book'] },
      { storage, lockManager },
    )

    // 1. Crash after Review WAL write before Vocabulary update
    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)
    await expect(
      recordVocabularyReview({
        operationId: 'op-idemp-review-1',
        vocabularyId: word.id,
        direction: 'recall',
        rating: 'good',
        now: '2026-12-10T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    const rawLogsAfterWal = storage.getItem(REVIEW_LOG_STORAGE_KEY)
    const writesAfterWal = storage.writeHistory.length

    // 2. Unblock Vocabulary and retry same operationId -> heals Vocabulary ONLY (0 ReviewLog writes)
    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const recovered = await recordVocabularyReview({
      operationId: 'op-idemp-review-1',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-10T10:00:00.000Z',
      storage,
      lockManager,
    })

    expect(recovered.reviewLogEntry.id).toBe('op-idemp-review-1')
    expect(recovered.item.knowledge.recall?.lastReviewLogId).toBe(
      'op-idemp-review-1',
    )
    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsAfterWal)
    expect(storage.writeHistory.slice(writesAfterWal).map((w) => w.key)).toEqual([
      VOCABULARY_STORAGE_KEY,
    ])

    // 3. Second retry after completion performs 0 writes to either storage key
    const writesAfterRecovery = storage.writeHistory.length
    const duplicate = await recordVocabularyReview({
      operationId: 'op-idemp-review-1',
      vocabularyId: word.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-10T10:00:00.000Z',
      storage,
      lockManager,
    })
    expect(duplicate.reviewLogEntry.id).toBe('op-idemp-review-1')
    expect(storage.writeHistory).toHaveLength(writesAfterRecovery)

    // 4. Reusing same operationId with a different rating is rejected with 0 writes
    await expect(
      recordVocabularyReview({
        operationId: 'op-idemp-review-1',
        vocabularyId: word.id,
        direction: 'recall',
        rating: 'again',
        now: '2026-12-10T10:00:00.000Z',
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)
    expect(storage.writeHistory).toHaveLength(writesAfterRecovery)
  })
})
