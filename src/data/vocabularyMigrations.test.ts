import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CURRENT_VOCABULARY_STORAGE_VERSION,
  hasPendingVocabularyMigration,
  LEGACY_VOCABULARY_V1_KEY,
  loadVocabularyStorage,
  readVocabularyStorageSnapshot,
  VOCABULARY_STORAGE_KEY,
  VOCABULARY_V1_BACKUP_KEY,
  VocabularyMigrationError,
} from './vocabularyMigrations'
import * as vocabularyMigrationsModule from './vocabularyMigrations'
import type { KeyValueStorage } from './storage'
import {
  SRS_STORAGE_LOCK_NAME,
  StorageLockUnavailableError,
} from './storageLock'
import { createInMemoryLockManager } from './testUtils/inMemoryLockManager'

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

describe('vocabularyMigrations (v1 -> v2, pure snapshots & locked commit)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not export any *Unlocked functions on its public API', () => {
    const exportedNames = Object.keys(vocabularyMigrationsModule)
    expect(exportedNames.some((name) => /Unlocked/i.test(name))).toBe(false)
  })

  it('returns an empty v2 structure when storage is completely empty without writing', async () => {
    const storage = new MemoryStorage()
    const lockManager = createInMemoryLockManager()

    expect(readVocabularyStorageSnapshot(storage)).toEqual({
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: [],
    })
    expect(hasPendingVocabularyMigration(storage)).toBe(false)

    const result = await loadVocabularyStorage({ storage, lockManager })

    expect(result).toEqual({
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: [],
    })
    expect(storage.writeHistory).toHaveLength(0)
    expect(lockManager.acquisitions.map((a) => a.name)).toEqual([
      SRS_STORAGE_LOCK_NAME,
    ])
  })

  it('reads legacy v1 purely in memory via readVocabularyStorageSnapshot with zero storage writes', () => {
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })

    expect(hasPendingVocabularyMigration(storage)).toBe(true)
    const snapshot = readVocabularyStorageSnapshot(storage)

    expect(snapshot.version).toBe(2)
    expect(snapshot.items).toEqual([sampleV1Item])
    expect(storage.writeHistory).toHaveLength(0)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
  })

  it('fails closed with StorageLockUnavailableError when navigator.locks is absent', async () => {
    vi.stubGlobal('navigator', {})
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })

    await expect(loadVocabularyStorage({ storage })).rejects.toBeInstanceOf(
      StorageLockUnavailableError,
    )
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('migrates valid v1 data to v2 under the shared lock, writes a verbatim backup first, and preserves v1 unchanged', async () => {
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
    const lockManager = createInMemoryLockManager()

    const migrated = await loadVocabularyStorage({ storage, lockManager })

    expect(migrated.version).toBe(2)
    expect(migrated.items).toEqual([sampleV1Item])

    expect(storage.writeHistory.map((entry) => entry.key)).toEqual([
      VOCABULARY_V1_BACKUP_KEY,
      VOCABULARY_STORAGE_KEY,
    ])

    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawV1WithFormatting)
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBe(rawV1WithFormatting)

    const savedV2 = JSON.parse(storage.getItem(VOCABULARY_STORAGE_KEY)!)
    expect(savedV2).toEqual({
      version: 2,
      items: [sampleV1Item],
    })
    expect(hasPendingVocabularyMigration(storage)).toBe(false)
  })

  it('preserves existing v1 knowledge counters across all KnowledgeDimension values', async () => {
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
    const lockManager = createInMemoryLockManager()

    const migrated = await loadVocabularyStorage({ storage, lockManager })

    expect(migrated.version).toBe(2)
    expect(migrated.items[0]?.knowledge).toEqual(itemWithAllDimensions.knowledge)
  })

  it('is idempotent and never overwrites a valid v2 library with legacy v1 data', async () => {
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
    const lockManager = createInMemoryLockManager()

    const firstLoad = await loadVocabularyStorage({ storage, lockManager })
    const secondLoad = await loadVocabularyStorage({ storage, lockManager })

    expect(firstLoad.items).toEqual([v2Item])
    expect(secondLoad.items).toEqual([v2Item])
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('handles malformed JSON safely without modifying original data', async () => {
    const corruptedV1 = '{"version": 1, "items": [broken-json'
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: corruptedV1,
    })
    const lockManager = createInMemoryLockManager()

    await expect(
      loadVocabularyStorage({ storage, lockManager }),
    ).rejects.toThrowError(VocabularyMigrationError)

    try {
      await loadVocabularyStorage({ storage, lockManager })
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe('malformed-json')
    }

    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(corruptedV1)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
  })

  it('rejects invalid vocabulary entries explicitly instead of silently discarding them', async () => {
    const invalidSecondEntry = {
      ...sampleV1Item,
      id: 'broken-entry',
      translations: [],
    }
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item, invalidSecondEntry],
    })
    const storage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })
    const lockManager = createInMemoryLockManager()

    await expect(
      loadVocabularyStorage({ storage, lockManager }),
    ).rejects.toThrow(/Invalid vocabulary entry at index 1 \(id "broken-entry"\)/)

    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(rawV1)
    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()
    expect(storage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBeNull()
  })

  it('rejects unknown future storage versions in both canonical and legacy keys without modifying storage', async () => {
    const lockManager = createInMemoryLockManager()

    const rawFuture = JSON.stringify({
      version: 99,
      items: [sampleV1Item],
    })
    const canonicalFutureStorage = new MemoryStorage({
      [VOCABULARY_STORAGE_KEY]: rawFuture,
    })

    try {
      await loadVocabularyStorage({
        storage: canonicalFutureStorage,
        lockManager,
      })
      expect.unreachable('Expected future storage version to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'unknown-future-version',
      )
    }
    expect(canonicalFutureStorage.writeHistory).toHaveLength(0)

    const legacyFutureStorage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawFuture,
    })
    try {
      await loadVocabularyStorage({
        storage: legacyFutureStorage,
        lockManager,
      })
      expect.unreachable('Expected future version in legacy key to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'unknown-future-version',
      )
    }
    expect(legacyFutureStorage.writeHistory).toHaveLength(0)
  })

  it('never overwrites a corrupted v2 store with valid legacy v1 data', async () => {
    const corruptedV2 = '{"version": 2, "items": [corrupt'
    const validRawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const storage = new MemoryStorage({
      [VOCABULARY_STORAGE_KEY]: corruptedV2,
      [LEGACY_VOCABULARY_V1_KEY]: validRawV1,
    })
    const lockManager = createInMemoryLockManager()

    try {
      await loadVocabularyStorage({ storage, lockManager })
      expect.unreachable('Expected corrupted canonical v2 store to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe('malformed-json')
    }

    expect(storage.getItem(VOCABULARY_STORAGE_KEY)).toBe(corruptedV2)
    expect(storage.getItem(LEGACY_VOCABULARY_V1_KEY)).toBe(validRawV1)
    expect(storage.writeHistory).toHaveLength(0)
  })

  it('aborts safely if writing the verbatim backup fails and recovers cleanly if committing v2 fails', async () => {
    const rawV1 = JSON.stringify({
      version: 1,
      items: [sampleV1Item],
    })
    const lockManager = createInMemoryLockManager()

    const backupFailStorage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })
    backupFailStorage.failWritesForKeys.add(VOCABULARY_V1_BACKUP_KEY)

    try {
      await loadVocabularyStorage({ storage: backupFailStorage, lockManager })
      expect.unreachable('Expected backup write failure to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'backup-write-failed',
      )
    }
    expect(backupFailStorage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()

    const commitFailStorage = new MemoryStorage({
      [LEGACY_VOCABULARY_V1_KEY]: rawV1,
    })
    commitFailStorage.failWritesForKeys.add(VOCABULARY_STORAGE_KEY)

    try {
      await loadVocabularyStorage({ storage: commitFailStorage, lockManager })
      expect.unreachable('Expected v2 commit write failure to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyMigrationError)
      expect((error as VocabularyMigrationError).reason).toBe(
        'storage-write-failed',
      )
    }

    expect(commitFailStorage.getItem(VOCABULARY_V1_BACKUP_KEY)).toBe(rawV1)
    expect(commitFailStorage.getItem(VOCABULARY_STORAGE_KEY)).toBeNull()

    commitFailStorage.failWritesForKeys.delete(VOCABULARY_STORAGE_KEY)
    const recovered = await loadVocabularyStorage({
      storage: commitFailStorage,
      lockManager,
    })
    expect(recovered.version).toBe(2)
    expect(recovered.items).toEqual([sampleV1Item])
    // Original backup was NOT overwritten on retry
    expect(
      commitFailStorage.writeHistory.filter(
        (w) => w.key === VOCABULARY_V1_BACKUP_KEY,
      ),
    ).toHaveLength(1)
  })
})
