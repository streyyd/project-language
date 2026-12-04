import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  getReviewLogs,
  REVIEW_LOG_STORAGE_KEY,
} from '../../data/reviewLogRepository'
import type { KeyValueStorage } from '../../data/storage'
import { createInMemoryLockManager } from '../../data/testUtils/inMemoryLockManager'
import { VOCABULARY_STORAGE_KEY } from '../../data/vocabularyMigrations'
import {
  createVocabularyItem,
  getVocabularyItems,
  recordVocabularyReview,
  VocabularyRepositoryError,
} from '../../data/vocabularyRepository'
import type { KnowledgeState } from '../../domain/srs'
import type { VocabularyItem } from '../../domain/vocabulary'
import { previewCardRatings, reviewCard } from './srs/fsrsAdapter'
import { StudyAnswer } from './StudyAnswer'
import { StudyFlashcard } from './StudyFlashcard'
import { StudySetup } from './StudySetup'
import { StudySummary } from './StudySummary'
import {
  buildRecallStudyQueue,
  classifyRecallCard,
  extractActiveRecallCardContent,
  formatFsrsInterval,
  formatRatingPreviewIntervals,
  previewRecallCardRatings,
} from './studyQueue'
import {
  calculateSessionSummary,
  createRepeatMissedSession,
  createStudySession,
  recordPersistedCardReview,
  revealAnswer,
} from './studySessionModel'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>()
  readonly writeHistory: Array<{ key: string; value: string }> = []
  failWritesForKeys = new Set<string>()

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

function makeItem(overrides: Partial<VocabularyItem> = {}): VocabularyItem {
  const id = overrides.id ?? 'vocab-1'
  return {
    id,
    languageCode: 'ja',
    term: '食べる',
    translations: ['to eat', 'to have a meal'],
    reading: 'たべる',
    note: 'Everyday verb used for meals',
    languageData: {
      romaji: 'taberu',
      partOfSpeech: 'ichidan verb, transitive verb',
      explanation:
        'Common verb meaning to eat food or have a meal in everyday Japanese.',
      examples: [
        {
          sentence: '朝ごはんを食べる。',
          reading: 'あさごはんをたべる。',
          translation: 'I eat breakfast.',
        },
        {
          sentence: '寿司を食べました。',
          reading: 'すしをたべました。',
          translation: 'I ate sushi.',
        },
      ],
    },
    knowledge: {},
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeReviewedKnowledge(
  vocabularyId: string,
  direction: 'recall' | 'recognition',
  reviewedAt: string,
  dueAt: string,
): KnowledgeState {
  return {
    correctCount: 1,
    incorrectCount: 0,
    lastReviewedAt: reviewedAt,
    lastReviewLogId: `op-${vocabularyId}-${direction}`,
    fsrs: {
      algorithm: 'fsrs-7',
      cardId: `${vocabularyId}:${direction}`,
      vocabularyId,
      direction,
      state: 'review',
      scheduleStatus: 'review',
      dueAt,
      lastReviewedAt: reviewedAt,
      stability: 3.9221,
      stabilityFast: 3.13768,
      difficulty: 3.53072398,
      scheduledDays: 4.777721809269842,
      learningStep: 0,
      reps: 1,
      lapses: 0,
    },
  }
}

describe('Phase 3.3 — FSRS Study Mode Integration', () => {
  it('builds a deterministic Recall queue with all Due and New cards, no daily cap, independent dimensions, deduplication, and invalid-state safety', () => {
    const now = '2026-12-10T12:00:00.000Z'

    const dueEarlier = makeItem({
      id: 'due-1',
      term: '水',
      translations: ['water'],
      knowledge: {
        recall: makeReviewedKnowledge(
          'due-1',
          'recall',
          '2026-12-01T10:00:00.000Z',
          '2026-12-08T10:00:00.000Z',
        ),
      },
    })
    const dueLater = makeItem({
      id: 'due-2',
      term: '火',
      translations: ['fire'],
      knowledge: {
        recall: makeReviewedKnowledge(
          'due-2',
          'recall',
          '2026-12-02T10:00:00.000Z',
          '2026-12-10T12:00:00.000Z', // exactly due now
        ),
      },
    })
    const scheduledFuture = makeItem({
      id: 'scheduled-1',
      term: '風',
      translations: ['wind'],
      knowledge: {
        recall: makeReviewedKnowledge(
          'scheduled-1',
          'recall',
          '2026-12-09T10:00:00.000Z',
          '2026-12-15T10:00:00.000Z',
        ),
      },
    })
    // Recognition is due, but Recall has NO FSRS state -> MUST be classified as New for Recall!
    const recognitionOnlyDue = makeItem({
      id: 'new-with-recog',
      term: '空',
      translations: ['sky', 'heavens', 'emptiness'],
      createdAt: '2026-12-01T00:00:00.000Z',
      knowledge: {
        recognition: makeReviewedKnowledge(
          'new-with-recog',
          'recognition',
          '2026-12-01T10:00:00.000Z',
          '2026-12-02T10:00:00.000Z',
        ),
      },
    })
    // Pre-FSRS legacy counters without FSRS state -> qualifies as New for Recall
    const preFsrsLegacyNew = makeItem({
      id: 'new-legacy-counters',
      term: '山',
      translations: ['mountain'],
      createdAt: '2026-12-02T00:00:00.000Z',
      knowledge: {
        recall: {
          correctCount: 3,
          incorrectCount: 1,
          lastReviewedAt: '2026-11-20T00:00:00.000Z',
        },
      },
    })
    // Invalid Recall FSRS state (belongs to another vocabularyId) -> excluded, never fabricated
    const invalidRecallState = makeItem({
      id: 'invalid-card',
      term: '石',
      translations: ['stone'],
      knowledge: {
        recall: makeReviewedKnowledge(
          'different-owner',
          'recall',
          '2026-12-01T10:00:00.000Z',
          '2026-12-05T10:00:00.000Z',
        ),
      },
    })

    const queue = buildRecallStudyQueue(
      [
        dueLater,
        scheduledFuture,
        preFsrsLegacyNew,
        dueEarlier,
        dueEarlier, // duplicate input item must appear at most once
        recognitionOnlyDue,
        invalidRecallState,
      ],
      { now, targetLanguageCode: 'ja' },
    )

    expect(queue.dueCount).toBe(2)
    expect(queue.newCount).toBe(2)
    expect(queue.totalEligibleCount).toBe(4)
    expect(queue.scheduledCount).toBe(1)
    expect(queue.invalidCount).toBe(1)
    expect(queue.nextDueAt).toBe('2026-12-15T10:00:00.000Z')
    expect(queue.cards.map((c) => `${c.kind}:${c.item.id}`)).toEqual([
      'due:due-1',
      'due:due-2',
      'new:new-with-recog',
      'new:new-legacy-counters',
    ])

    // Empty queue handling
    const emptyQueue = buildRecallStudyQueue([scheduledFuture], {
      now,
      targetLanguageCode: 'ja',
    })
    expect(emptyQueue.totalEligibleCount).toBe(0)
    expect(emptyQueue.dueCount).toBe(0)
    expect(emptyQueue.newCount).toBe(0)
    expect(emptyQueue.scheduledCount).toBe(1)

    // No artificial daily cap: 150 due + 150 new -> all 300 included
    const largeLibrary: VocabularyItem[] = []
    for (let i = 0; i < 150; i += 1) {
      largeLibrary.push(
        makeItem({
          id: `bulk-due-${i}`,
          knowledge: {
            recall: makeReviewedKnowledge(
              `bulk-due-${i}`,
              'recall',
              '2026-12-01T00:00:00.000Z',
              '2026-12-05T00:00:00.000Z',
            ),
          },
        }),
      )
      largeLibrary.push(makeItem({ id: `bulk-new-${i}` }))
    }
    const largeQueue = buildRecallStudyQueue(largeLibrary, { now })
    expect(largeQueue.dueCount).toBe(150)
    expect(largeQueue.newCount).toBe(150)
    expect(largeQueue.totalEligibleCount).toBe(300)

    expect(classifyRecallCard(invalidRecallState, Date.parse(now)).classification).toBe(
      'invalid',
    )
  })

  it('renders Active Recall Front strictly with English meaning (never leaking Japanese term/reading/romaji/examples) and Back with full Japanese details', () => {
    const richItem = makeItem({
      term: '図書館で勉強する',
      reading: 'としょかんでべんきょうする',
      translations: ['to study at the library', 'to do coursework quietly'],
      note: 'Used when describing a quiet study location',
      languageData: {
        romaji: 'toshokan de benkyou suru',
        partOfSpeech: 'expression, suru verb',
        explanation:
          'A longer English explanation describing how to combine a place with で and the verb 勉強する for studying at a specific venue.',
        examples: [
          {
            sentence: '毎日図書館で勉強する。',
            reading: 'まいにちとしょかんでべんきょうする。',
            translation: 'I study at the library every day.',
          },
          {
            sentence: '試験の前に図書館で勉強する予定です。',
            reading: 'しけんのまえにとしょかんでべんきょうするよていです。',
            translation: 'I plan to study at the library before the exam.',
          },
        ],
      },
    })

    const frontHtml = renderToStaticMarkup(
      createElement(StudyFlashcard, {
        item: richItem,
        queueKind: 'new',
        isAnswerRevealed: false,
        showContextHint: true,
        onToggleContextHint: () => {},
        onReveal: () => {},
        headingRef: { current: null },
        isTransitionCard: false,
      }),
    )

    // Front displays English meanings, parts of speech, and safe contextual hint
    expect(frontHtml).toContain('to study at the library')
    expect(frontHtml).toContain('to do coursework quietly')
    expect(frontHtml).toContain('expression')
    expect(frontHtml).toContain('suru verb')
    expect(frontHtml).toContain('Used when describing a quiet study location')

    // Front NEVER exposes Japanese term, reading, romaji, or Japanese examples
    expect(frontHtml).not.toContain('図書館で勉強する')
    expect(frontHtml).not.toContain('としょかんでべんきょうする')
    expect(frontHtml).not.toContain('toshokan de benkyou suru')
    expect(frontHtml).not.toContain('毎日図書館で勉強する。')

    // Note that accidentally contains Japanese answer or romaji is suppressed from Front hint
    const leakyNoteItem = makeItem({
      note: 'Remember taberu means eat',
    })
    expect(extractActiveRecallCardContent(leakyNoteItem).frontHint).toBeNull()

    // Back displays Japanese term, reading, romaji, English meanings, parts of speech, explanation, and all examples
    const backHtml = renderToStaticMarkup(
      createElement(StudyAnswer, { item: richItem }),
    )
    expect(backHtml).toContain('図書館で勉強する')
    expect(backHtml).toContain('としょかんでべんきょうする')
    expect(backHtml).toContain('toshokan de benkyou suru')
    expect(backHtml).toContain('to study at the library, to do coursework quietly')
    expect(backHtml).toContain('A longer English explanation')
    expect(backHtml).toContain('毎日図書館で勉強する。')
    expect(backHtml).toContain('I study at the library every day.')
    expect(backHtml).toContain('I plan to study at the library before the exam.')
  })

  it('computes side-effect-free FSRS-7 previews matching the adapter and formats intervals cleanly', () => {
    const item = makeItem({ id: 'preview-word' })
    const itemSnapshotBefore = structuredClone(item)
    const now = '2026-12-10T12:00:00.000Z'

    const previews = previewRecallCardRatings(item, now)
    const directPreviews = previewCardRatings({
      previousKnowledgeState: null,
      now,
      vocabularyId: item.id,
      direction: 'recall',
    })

    expect(previews).toEqual(directPreviews)
    expect(item).toEqual(itemSnapshotBefore)

    const formatted = formatRatingPreviewIntervals(previews)
    expect(formatted.again).toBe(formatFsrsInterval(directPreviews.again.intervalMs))
    expect(formatted.hard).toBe(formatFsrsInterval(directPreviews.hard.intervalMs))
    expect(formatted.good).toBe(formatFsrsInterval(directPreviews.good.intervalMs))
    expect(formatted.easy).toBe(formatFsrsInterval(directPreviews.easy.intervalMs))

    // Formatting sanity checks across time scales
    expect(formatFsrsInterval(20_000)).toBe('< 1m')
    expect(formatFsrsInterval(10 * 60_000)).toBe('10m')
    expect(formatFsrsInterval(3 * 3_600_000)).toBe('3h')
    expect(formatFsrsInterval(5 * 86_400_000)).toBe('5d')
    expect(formatFsrsInterval(45 * 86_400_000)).toBe('1.5mo')
    expect(formatFsrsInterval(400 * 86_400_000)).toBe('1.1y')
  })

  it('persists reviews immediately, recovers idempotently on retry, never reinserts Again, and creates a separate Repeat Missed session without altering original ReviewLog history', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    const word1 = await createVocabularyItem(
      {
        languageCode: 'ja',
        term: '食べる',
        translations: ['to eat'],
        reading: 'たべる',
      },
      { storage, lockManager },
    )
    const word2 = await createVocabularyItem(
      {
        languageCode: 'ja',
        term: '飲む',
        translations: ['to drink'],
        reading: 'のむ',
      },
      { storage, lockManager },
    )

    const queue = buildRecallStudyQueue(getVocabularyItems({ storage }), {
      now: '2026-12-10T10:00:00.000Z',
    })
    expect(queue.newCount).toBe(2)

    let session = createStudySession(queue.cards, 'standard')
    expect(session.phase).toBe('session')
    expect(session.cards).toHaveLength(2)

    // Reveal card 1 and simulate a Vocabulary write failure after WAL write
    session = revealAnswer(session)
    const firstCard = session.cards[session.currentIndex]!
    const op1 = 'study-op-1'
    const t1 = '2026-12-10T10:01:00.000Z'

    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)
    await expect(
      recordVocabularyReview({
        operationId: op1,
        vocabularyId: firstCard.item.id,
        direction: 'recall',
        rating: 'again',
        now: t1,
        storage,
        lockManager,
      }),
    ).rejects.toThrowError(VocabularyRepositoryError)

    // Failed persistence MUST NOT advance session or mark card reviewed
    expect(session.currentIndex).toBe(0)
    expect(session.cards[0]?.rating).toBeUndefined()

    // Unblock Vocabulary and retry with the EXACT SAME operationId -> recovers idempotently with 0 duplicate ReviewLog entries!
    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const rawLogsBeforeRetry = storage.getItem(REVIEW_LOG_STORAGE_KEY)

    const persisted1 = await recordVocabularyReview({
      operationId: op1,
      vocabularyId: firstCard.item.id,
      direction: 'recall',
      rating: 'again',
      now: t1,
      storage,
      lockManager,
    })

    expect(storage.getItem(REVIEW_LOG_STORAGE_KEY)).toBe(rawLogsBeforeRetry)
    expect(
      getReviewLogs(
        { vocabularyId: firstCard.item.id, direction: 'recall' },
        { storage },
      ),
    ).toHaveLength(1)

    // Committed FSRS state matches adapter output directly
    const expectedOutcome1 = reviewCard({
      operationId: op1,
      vocabularyId: firstCard.item.id,
      direction: 'recall',
      rating: 'again',
      now: t1,
      previousKnowledgeState: null,
    })
    expect(persisted1.item.knowledge.recall).toEqual(
      expectedOutcome1.nextKnowledgeState,
    )

    // Advance session after persistence succeeds: 'again' MUST NOT reinsert card 1 into current queue
    session = recordPersistedCardReview(
      session,
      'again',
      persisted1.item,
      persisted1.reviewLogEntry.id,
    )
    expect(session.phase).toBe('session')
    expect(session.cards).toHaveLength(2)
    expect(session.currentIndex).toBe(1)
    expect(session.isAnswerRevealed).toBe(false)

    // Rate card 2 as 'good' -> completes session and produces summary from persisted results
    session = revealAnswer(session)
    const secondCard = session.cards[session.currentIndex]!
    const persisted2 = await recordVocabularyReview({
      operationId: 'study-op-2',
      vocabularyId: secondCard.item.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-10T10:02:00.000Z',
      storage,
      lockManager,
    })
    session = recordPersistedCardReview(
      session,
      'good',
      persisted2.item,
      persisted2.reviewLogEntry.id,
    )

    expect(session.phase).toBe('summary')
    expect(session.summary).toEqual({
      mode: 'standard',
      totalCards: 2,
      completedCards: 2,
      againCount: 1,
      hardCount: 0,
      goodCount: 1,
      easyCount: 0,
      missedItems: [persisted1.item],
    })
    expect(calculateSessionSummary(session.cards, 'standard')).toEqual(
      session.summary,
    )

    // Start separate Repeat Missed Words session containing only word1
    let repeatSession = createRepeatMissedSession(session.summary!.missedItems)
    expect(repeatSession.phase).toBe('session')
    expect(repeatSession.mode).toBe('repeat-missed')
    expect(repeatSession.cards).toHaveLength(1)
    expect(repeatSession.cards[0]?.item.id).toBe(word1.id)

    repeatSession = revealAnswer(repeatSession)
    const persistedRepeat = await recordVocabularyReview({
      operationId: 'study-repeat-op-1',
      vocabularyId: word1.id,
      direction: 'recall',
      rating: 'good',
      now: '2026-12-10T10:05:00.000Z',
      storage,
      lockManager,
    })
    repeatSession = recordPersistedCardReview(
      repeatSession,
      'good',
      persistedRepeat.item,
      persistedRepeat.reviewLogEntry.id,
    )

    expect(repeatSession.phase).toBe('summary')
    expect(repeatSession.summary?.completedCards).toBe(1)
    expect(repeatSession.summary?.goodCount).toBe(1)
    expect(repeatSession.summary?.missedItems).toHaveLength(0)

    // Original ReviewLog history for word1 is preserved intact and new repeat review chains onto op1
    const word1Logs = getReviewLogs(
      { vocabularyId: word1.id, direction: 'recall', includeUndone: true },
      { storage },
    )
    expect(word1Logs.map((entry) => entry.id)).toEqual([
      'study-op-1',
      'study-repeat-op-1',
    ])
    expect(word1Logs[1]?.previousReviewLogId).toBe('study-op-1')
    expect(word2.id).not.toBe(word1.id)

    // Verify StudySetup and StudySummary render English UI with Due/New counts and Repeat Missed action
    const setupHtml = renderToStaticMarkup(
      createElement(StudySetup, {
        totalVocabularyCount: 2,
        queue: buildRecallStudyQueue(getVocabularyItems({ storage }), {
          now: '2026-12-10T10:06:00.000Z',
        }),
        onStart: () => {},
        onNavigateToAddWords: () => {},
        onNavigateToLibrary: () => {},
      }),
    )
    expect(setupHtml).toContain('You are all caught up.')

    const summaryHtml = renderToStaticMarkup(
      createElement(StudySummary, {
        summary: session.summary!,
        onRepeatMissed: () => {},
        onBackToSetup: () => {},
        onGoToLibrary: () => {},
      }),
    )
    expect(summaryHtml).toContain('Repeat missed words (1)')
    expect(summaryHtml).toContain('Again')
    expect(summaryHtml).toContain('Hard')
    expect(summaryHtml).toContain('Good')
    expect(summaryHtml).toContain('Easy')
  })
})
