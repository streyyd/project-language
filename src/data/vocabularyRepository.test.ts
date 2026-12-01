import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FsrsPersistedState } from '../domain/srs'
import { isFsrsPersistedState } from '../domain/srs'
import type {
  CreateVocabularyItemInput,
  KnowledgeState,
} from '../domain/vocabulary'
import type { KeyValueStorage } from './storage'
import {
  LEGACY_VOCABULARY_V1_KEY,
  VOCABULARY_STORAGE_KEY,
} from './vocabularyMigrations'
import {
  createVocabularyItem,
  deleteVocabularyItem,
  getVocabularyItems,
  updateVocabularyItem,
  updateVocabularyKnowledgeState,
  VocabularyRepositoryError,
} from './vocabularyRepository'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>()

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  setItem(key: string, value: string): void {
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

describe('vocabularyRepository (v2 + FSRS preservation)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('validates FSRS-7 persisted state metadata strictly', () => {
    expect(isFsrsPersistedState(sampleRecallFsrs)).toBe(true)
    expect(
      isFsrsPersistedState({
        ...sampleRecallFsrs,
        algorithm: 'fsrs-6',
      }),
    ).toBe(false)
    expect(
      isFsrsPersistedState({
        ...sampleRecallFsrs,
        stabilityFast: undefined,
      }),
    ).toBe(false)
    expect(
      isFsrsPersistedState({
        ...sampleRecallFsrs,
        dueAt: '2026-12-06T09:39:55.164+05:00',
      }),
    ).toBe(false)
    expect(
      isFsrsPersistedState({
        ...sampleRecallFsrs,
        cardId: ' card-recall-1 ',
      }),
    ).toBe(false)
  })

  it('preserves FSRS scheduling state across content edits and supports resetting to null on first-review Undo', () => {
    const storage = new MemoryStorage()
    const created = createVocabularyItem(
      {
        languageCode: 'ja',
        term: '美しい',
        translations: ['красивый'],
        reading: 'うつくしい',
        example: '美しい夕日を見ました。',
        languageData: {
          romaji: 'utsukushii',
          partOfSpeech: 'i-adjective',
          explanation: 'Исходное объяснение.',
          jlptLevel: 'N4',
          examples: [
            {
              sentence: '美しい夕日を見ました。',
              reading: 'うつくしいゆうひをみました。',
              translation: 'Видел красивый закат.',
            },
            {
              sentence: '心が美しい。',
              reading: 'こころがうつくしい。',
              translation: 'Прекрасная душа.',
            },
          ],
        },
      },
      { storage },
    )

    const recallKnowledge: KnowledgeState = {
      correctCount: 4,
      incorrectCount: 1,
      lastReviewedAt: '2026-12-01T10:00:00.000Z',
      lastReviewLogId: 'op-recall-1',
      fsrs: sampleRecallFsrs,
    }

    updateVocabularyKnowledgeState(created.id, 'recall', recallKnowledge, {
      storage,
    })
    updateVocabularyKnowledgeState(
      created.id,
      'recognition',
      sampleRecognitionState,
      { storage },
    )

    // Simulate editing translations, explanation, and examples — and even passing a rogue `knowledge` field
    const sneakyEditInput = {
      languageCode: 'ja',
      term: '美しい',
      translations: ['красивый', 'прекрасный', 'живописный'],
      reading: 'うつくしい',
      example: '新しい例文です。',
      note: 'Updated personal note',
      languageData: {
        romaji: 'utsukushii',
        partOfSpeech: 'i-adjective',
        explanation: 'Обновлённое подробное объяснение.',
        jlptLevel: 'N4',
        examples: [
          {
            sentence: '新しい例文です。',
            reading: 'あたらしいれいぶんです。',
            translation: 'Это новый пример.',
          },
          {
            sentence: '美しい景色。',
            reading: 'うつくしいけしき。',
            translation: 'Красивый пейзаж.',
          },
        ],
      },
      knowledge: {},
    } as CreateVocabularyItemInput

    const updated = updateVocabularyItem(created.id, sneakyEditInput, {
      storage,
    })

    expect(updated.translations).toEqual([
      'красивый',
      'прекрасный',
      'живописный',
    ])
    expect(updated.note).toBe('Updated personal note')
    expect(updated.languageData?.explanation).toBe(
      'Обновлённое подробное объяснение.',
    )

    // Both recall FSRS-7 state and recognition state remain 100% intact
    expect(updated.knowledge.recall).toEqual(recallKnowledge)
    expect(updated.knowledge.recognition).toEqual(sampleRecognitionState)

    // Passing `null` removes only `recall` (restoring exact pre-first-review absence) while preserving `recognition`
    const afterUndoToNull = updateVocabularyKnowledgeState(
      created.id,
      'recall',
      null,
      { storage },
    )
    expect(afterUndoToNull.knowledge.recall).toBeUndefined()
    expect(afterUndoToNull.knowledge.recognition).toEqual(sampleRecognitionState)
  })

  it('supports default global localStorage transparently, including migrating v1 on CRUD', () => {
    const globalStore = new MemoryStorage()
    globalStore.setItem(
      LEGACY_VOCABULARY_V1_KEY,
      JSON.stringify({
        version: 1,
        items: [
          {
            id: 'v1-existing',
            languageCode: 'ja',
            term: '走る',
            translations: ['бежать'],
            reading: 'はしる',
            knowledge: {},
            createdAt: '2026-11-10T00:00:00.000Z',
            updatedAt: '2026-11-10T00:00:00.000Z',
          },
        ],
      }),
    )
    vi.stubGlobal('localStorage', globalStore)

    const added = createVocabularyItem({
      languageCode: 'ja',
      term: '今日',
      translations: ['сегодня'],
      reading: 'きょう',
    })

    const allItems = getVocabularyItems()
    expect(allItems.map((item) => item.term)).toEqual(['今日', '走る'])
    expect(
      JSON.parse(globalStore.getItem(VOCABULARY_STORAGE_KEY)!).version,
    ).toBe(2)

    deleteVocabularyItem(added.id)
    expect(getVocabularyItems().map((item) => item.term)).toEqual(['走る'])
  })

  it('rejects invalid or unsafe-integer knowledge states without corrupting stored items', () => {
    const storage = new MemoryStorage()
    const created = createVocabularyItem(
      {
        languageCode: 'ja',
        term: '静か',
        translations: ['тихий'],
      },
      { storage },
    )

    expect(() =>
      updateVocabularyKnowledgeState(
        created.id,
        'recall',
        { correctCount: -1, incorrectCount: 0 },
        { storage },
      ),
    ).toThrowError(VocabularyRepositoryError)

    expect(() =>
      updateVocabularyKnowledgeState(
        created.id,
        'recall',
        { correctCount: 1e20, incorrectCount: 0 },
        { storage },
      ),
    ).toThrowError(VocabularyRepositoryError)

    expect(getVocabularyItems({ storage })[0]?.knowledge).toEqual({})
  })
})
