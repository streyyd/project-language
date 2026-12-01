import { describe, expect, it } from 'vitest'
import {
  CURRENT_VOCABULARY_STORAGE_VERSION,
  LEGACY_VOCABULARY_V1_KEY,
  loadVocabularyStorage,
  VOCABULARY_STORAGE_KEY,
  VOCABULARY_V1_BACKUP_KEY,
  VocabularyMigrationError,
} from './vocabularyMigrations'
import type { KeyValueStorage } from './storage'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>()
  readonly writeHistory: Array<{ key: string; value: string }> = []
  failReadsForKeys = new Set<string>()
  failWritesForKeys = new Set<string>()

  constructor(initialEntries?: Record<string, string>) {
    if (initialEntries) {
      for (const [key, value] of Object.entries(initialEntries)) {
        this.data.set(key, value)
      }
    }
  }

  getItem(key: string): string | null {
    if (this.failReadsForKeys.has(key)) {
      throw new Error(`Simulated storage read failure for ${key}`)
    }
    return this.data.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    if (this.failWritesForKeys.has(key)) {
      const quotaError = new Error(
        `QuotaExceededError: Failed to set '${key}'`,
      )
      quotaError.name = 'QuotaExceededError'
      throw quotaError
    }
    this.writeHistory.push({ key, value })
    this.data.set(key, value)
  }
}

const sampleV1Item = {
  id: 'vocab-1',
  languageCode: 'ja',
  term: '食べる',
  translations: ['есть', 'кушать'],
  reading: 'たべる',
  example: '朝ごはんを食べる。',
  note: 'Ichidan verb',
  languageData: {
    romaji: 'taberu',
    partOfSpeech: 'verb',
    explanation: 'Базовый глагол приёма пищи.',
    jlptLevel: 'N5',
    examples: [
      {
        sentence: '朝ごはんを食べる。',
        reading: 'あさごはんをたべる。',
        translation: 'Я завтракаю.',
      },
      {
        sentence: '寿司を食べました。',
        reading: 'すしをたべました。',
        translation: 'Я поел суши.',
      },
    ],
  },
  knowledge: {},
  createdAt: '2026-11-15T10:00:00.000Z',
  updatedAt: '2026-11-15T10:00:00.000Z',
}

describe('vocabularyMigrations (v1 -> v2)', () => {
  it('returns an empty v2 structure when storage is completely empty', () => {
    const storage = new MemoryStorage()
    const result = loadVocabularyStorage(storage)

    expect(result).toEqual({
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: [],
    })
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('migrates valid v1 data to v2, writes a verbatim backup first, and preserves v1 unchanged', () => {
    // Include deliberate indentation/whitespace to verify byte-for-byte verbatim backup
    const rawV1WithFormatting = JSON.stringify(
      {
        version: 1,
        items: [sampleV1Item],
      },
      null,
      4,
    )

    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1WithFormatting,
    })

    const migrated = loadVocabularyStorage(storage)

    expect(migrated.version).toBe(2)
    expect(migrated.items).toEqual([sampleV1Item])

    // Backup must be written BEFORE canonical v2
    expect(storage.writeHistory.map((entry) => entry.key)).toEqual([
      VOCABULARY_V1_BACKUP_KEY,
      VOCABULARY_STORAGE_KEY,
    ])

    // Both legacy v1 and backup must match the exact original raw string byte-for-byte
    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawV1WithFormatting)
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBe(rawV1WithFormatting)

    // Canonical key holds valid v2 JSON
    const savedV2 = JSON.parse(storage.getItem(VOCABULARY_STORAGE_KEY)!)
    expect(savedV2).toEqual({
      version: 2,
      items: [sampleV1Item],
    })
  })

  it('preserves existing v1 knowledge counters across all KnowledgeDimension values', () => {
    const itemWithAllDimensions = {
      ...sampleV1Item,
      id: 'vocab-dimensions',
      knowledge: {
        recognition: {
          correctCount: 5,
          incorrectCount: 1,
          lastReviewedAt: '2026-11-20T08:00:00.000Z',
        },
        recall: {
          correctCount: 3,
          incorrectCount: 2,
          lastReviewedAt: '2026-11-21T09:30:00.000Z',
        },
        reading: { correctCount: 4, incorrectCount: 0 },
        listening: { correctCount: 1, incorrectCount: 1 },
        writing: { correctCount: 2, incorrectCount: 3 },
      },
    }

    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: JSON.stringify({
        version: 1,
        items: [itemWithAllDimensions],
      }),
    })

    const migrated = loadVocabularyStorage(storage)

    expect(migrated.version).toBe(2)
    expect(migrated.items[0]?.knowledge).toEqual(itemWithAllDimensions.knowledge)
  })

  it('is idempotent and never overwrites a valid v2 library with legacy v1 data', () => {
    const v2Item = {
      ...sampleV1Item,
      id: 'v2-newer-item',
      term: '静か',
      translations: ['тихий'],
    }
    const legacyOnlyItem = {
      ...sampleV1Item,
      id: 'legacy-older-item',
      term: '古い',
      translations: ['старый'],
    }

    const storage = new MemoryStorage({
      [VOCABULARY_STORAGE_KEY]: JSON.stringify({
        version: 2,
        items: [v2Item],
      }),
      [LEGACY_VOCABULARY_V1_KEY]: JSON.stringify({
        version: 1,
        items: [legacyOnlyItem],
      }),
    })

    const firstLoad = loadVocabularyStorage(storage)
    const secondLoad = loadVocabularyStorage(storage)

    expect(firstLoad.items).toEqual([v2Item])
    expect(secondLoad.items).toEqual([v2Item])
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('handles malformed JSON safely without modifying original data', () => {
    const corruptedV1 = '{"version": 1, "items": [broken-json'
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: corruptedV1,
    })

    expect(() => loadVocabularyStorage(storage)).toThrowError(
      VocabularyMigrationError,
    )
    try {
      loadVocabularyStorage(storage)
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe('malformed-json')
    }

    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(corruptedV1)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
  })

  it('rejects invalid vocabulary entries explicitly instead of silently discarding them', () => {
    const invalidSecondEntry = {
      ...sampleV1Item,
      id: 'broken-entry',
      translations: [], // invalid: empty translations array
    }
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item, invalidSecondEntry],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })

    expect(() => loadVocabularyStorage(storage)).toThrow(
      /Invalid vocabulary entry at index 1 \(id "broken-entry"\)/,
    )

    // Original data preserved untouched; partial valid items were NOT written to v2
    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawV1)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
  })

  it('rejects unknown future storage versions without modifying storage', () => {
    const rawFuture = JSON.stringify({
      version: 99,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [VOCABULARY_STORAGE_KEY]: rawFuture,
    })

    try {
      loadVocabularyStorage(storage)
      expect.unreachable('Expected future storage version to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'unknown-future-version',
      )
    }

    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(rawFuture)
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('rejects unknown future storage versions in the legacy v1 key without modifying storage', () => {
    const rawLegacyFuture = JSON.stringify({
      version: 99,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawLegacyFuture,
    })

    try {
      loadVocabularyStorage(storage)
      expect.unreachable('Expected future version in legacy key to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'unknown-future-version',
      )
    }

    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawLegacyFuture)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('never overwrites a corrupted v2 store with valid legacy v1 data', () => {
    const corruptedV2 = '{"version": 2, "items": [corrupt'
    const validRawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [VOCABULARY_STORAGE_KEY]: corruptedV2,
      [LEGACY_VOCABULARY_V1_KEY]: validRawV1,
    })

    try {
      loadVocabularyStorage(storage)
      expect.unreachable('Expected corrupted canonical v2 store to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe('malformed-json')
    }

    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(corruptedV2)
    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(validRawV1)
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('aborts safely if writing the verbatim backup fails (e.g. QuotaExceededError)', () => {
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })
    storage.failWritesForKeys.add(VOCABULARY_V1_BACKUP_KEY)

    try {
      loadVocabularyStorage(storage)
      expect.unreachable('Expected backup write failure to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'backup-write-failed',
      )
    }

    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawV1)
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
  })

  it('preserves v1 and backup if committing v2 fails, and recovers cleanly on retry', () => {
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })
    storage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)

    try {
      loadVocabularyStorage(storage)
      expect.unreachable('Expected v2 commit write failure to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'storage-write-failed',
      )
    }

    // Both v1 and verbatim backup are intact; v2 was not written
    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawV1)
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBe(rawV1)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()

    // Restore write availability and retry: succeeds idempotently without overwriting backup
    storage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const recovered = loadVocabularyStorage(storage)

    expect(recovered.version).toBe(2)
    expect(recovered.items).toEqual([sampleV1Item])
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBe(rawV1)
  })
})
