import { isVocabularyItem, type VocabularyItem } from '../domain/vocabulary'
import {
  readRawStorage,
  StorageError,
  writeRawStorage,
  type KeyValueStorage,
} from './storage'
import {
  assertActiveStorageLockToken,
  bindInternalLockedCapability,
  withStorageLock,
  type StorageLockOptions,
  type StorageLockToken,
} from './storageLock'

export const VOCABULARY_STORAGE_KEY = 'project-language:vocabulary'
export const LEGACY_VOCABULARY_V1_KEY = 'project-language:vocabulary:v1'
export const VOCABULARY_V1_BACKUP_KEY = 'project-language:vocabulary:backup:v1'
export const CURRENT_VOCABULARY_STORAGE_VERSION = 2

export interface VocabularyStorageV1 {
  version: 1
  items: VocabularyItem[]
}

export interface VocabularyStorageV2 {
  version: 2
  items: VocabularyItem[]
}

export interface VocabularyMigrationOptions extends StorageLockOptions {
  storage?: KeyValueStorage
}

export type VocabularyMigrationLockedCapability = {
  loadUnlocked(
    lockToken: StorageLockToken,
    storage?: KeyValueStorage,
  ): VocabularyStorageV2
}

export type VocabularyMigrationFailureReason =
  | 'storage-read-failed'
  | 'malformed-json'
  | 'invalid-envelope'
  | 'unsupported-version'
  | 'unknown-future-version'
  | 'invalid-entry'
  | 'migration-validation-failed'
  | 'backup-write-failed'
  | 'storage-write-failed'

export class VocabularyMigrationError extends Error {
  readonly reason: VocabularyMigrationFailureReason

  constructor(
    message: string,
    reason: VocabularyMigrationFailureReason,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'VocabularyMigrationError'
    this.reason = reason
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneVocabularyItem(item: VocabularyItem): VocabularyItem {
  return {
    ...item,
    translations: [...item.translations],
    languageData: item.languageData
      ? structuredClone(item.languageData)
      : undefined,
    knowledge: structuredClone(item.knowledge),
  }
}

export function isVocabularyStorageV2(
  value: unknown,
): value is VocabularyStorageV2 {
  if (!isRecord(value)) {
    return false
  }

  return (
    value.version === CURRENT_VOCABULARY_STORAGE_VERSION &&
    Array.isArray(value.items) &&
    value.items.every(isVocabularyItem)
  )
}

function parseJsonOrThrow(raw: string, sourceLabel: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new VocabularyMigrationError(
      `Saved ${sourceLabel} contains malformed JSON.`,
      'malformed-json',
      { cause: error },
    )
  }
}

function validateEnvelopeAndVersion(
  parsed: unknown,
  sourceLabel: string,
): { version: number; items: unknown[] } {
  if (!isRecord(parsed)) {
    throw new VocabularyMigrationError(
      `The saved ${sourceLabel} has an unsupported format.`,
      'invalid-envelope',
    )
  }

  const { version, items } = parsed

  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new VocabularyMigrationError(
      `The saved ${sourceLabel} is missing a valid storage version.`,
      'invalid-envelope',
    )
  }

  if (version > CURRENT_VOCABULARY_STORAGE_VERSION) {
    throw new VocabularyMigrationError(
      `The saved ${sourceLabel} uses storage version ${version}, which is newer than supported version ${CURRENT_VOCABULARY_STORAGE_VERSION}.`,
      'unknown-future-version',
    )
  }

  if (version < 1) {
    throw new VocabularyMigrationError(
      `The saved ${sourceLabel} uses an unsupported storage version (${version}).`,
      'unsupported-version',
    )
  }

  if (!Array.isArray(items)) {
    throw new VocabularyMigrationError(
      `The saved ${sourceLabel} does not contain a valid items list.`,
      'invalid-envelope',
    )
  }

  return { version, items }
}

function validateVocabularyEntries(
  items: unknown[],
  sourceLabel: string,
): VocabularyItem[] {
  const validated: VocabularyItem[] = []

  for (let index = 0; index < items.length; index += 1) {
    const candidate = items[index]

    if (!isVocabularyItem(candidate)) {
      const entryHint =
        isRecord(candidate) && typeof candidate.id === 'string'
          ? ` (id "${candidate.id}")`
          : ''

      throw new VocabularyMigrationError(
        `Invalid vocabulary entry at index ${index}${entryHint} in ${sourceLabel}.`,
        'invalid-entry',
      )
    }

    validated.push(candidate)
  }

  return validated
}

export function migrateV1ToV2(v1: VocabularyStorageV1): VocabularyStorageV2 {
  const migrated: VocabularyStorageV2 = {
    version: 2,
    items: v1.items.map(cloneVocabularyItem),
  }

  if (!isVocabularyStorageV2(migrated)) {
    throw new VocabularyMigrationError(
      'Migrated v2 vocabulary failed validation before commit.',
      'migration-validation-failed',
    )
  }

  return migrated
}

type InspectedVocabularyState =
  | {
      readonly kind: 'empty' | 'v2-ready'
      readonly snapshot: VocabularyStorageV2
    }
  | {
      readonly kind: 'needs-migration'
      readonly rawV1: string
      readonly snapshot: VocabularyStorageV2
    }

/**
 * Pure read-only inspection of canonical v2 and legacy v1 storage keys.
 * Guaranteed never to write to `localStorage`.
 */
function inspectVocabularyStorage(
  storage?: KeyValueStorage,
): InspectedVocabularyState {
  let rawCanonical: string | null

  try {
    rawCanonical = readRawStorage(VOCABULARY_STORAGE_KEY, storage)
  } catch (error) {
    if (error instanceof StorageError) {
      throw new VocabularyMigrationError(
        'Unable to read saved vocabulary.',
        'storage-read-failed',
        { cause: error },
      )
    }
    throw error
  }

  if (rawCanonical !== null) {
    const parsedCanonical = parseJsonOrThrow(rawCanonical, 'vocabulary')
    const { version, items } = validateEnvelopeAndVersion(
      parsedCanonical,
      'vocabulary',
    )
    const validItems = validateVocabularyEntries(items, 'vocabulary')

    if (version === 2) {
      return {
        kind: 'v2-ready',
        snapshot: {
          version: 2,
          items: validItems.map(cloneVocabularyItem),
        },
      }
    }

    return {
      kind: 'needs-migration',
      rawV1: rawCanonical,
      snapshot: migrateV1ToV2({ version: 1, items: validItems }),
    }
  }

  let rawLegacyV1: string | null

  try {
    rawLegacyV1 = readRawStorage(LEGACY_VOCABULARY_V1_KEY, storage)
  } catch (error) {
    if (error instanceof StorageError) {
      throw new VocabularyMigrationError(
        'Unable to read legacy v1 vocabulary.',
        'storage-read-failed',
        { cause: error },
      )
    }
    throw error
  }

  if (rawLegacyV1 === null) {
    return {
      kind: 'empty',
      snapshot: {
        version: CURRENT_VOCABULARY_STORAGE_VERSION,
        items: [],
      },
    }
  }

  const parsedLegacy = parseJsonOrThrow(rawLegacyV1, 'v1 vocabulary')
  const { version: legacyVersion, items: legacyItems } =
    validateEnvelopeAndVersion(parsedLegacy, 'v1 vocabulary')

  if (legacyVersion !== 1) {
    throw new VocabularyMigrationError(
      `Expected legacy storage version 1, but found version ${legacyVersion}.`,
      'unsupported-version',
    )
  }

  const validLegacyItems = validateVocabularyEntries(
    legacyItems,
    'v1 vocabulary',
  )

  return {
    kind: 'needs-migration',
    rawV1: rawLegacyV1,
    snapshot: migrateV1ToV2({
      version: 1,
      items: validLegacyItems,
    }),
  }
}

function ensureVerbatimV1BackupUnlocked(
  lockToken: StorageLockToken,
  rawV1: string,
  storage?: KeyValueStorage,
): void {
  assertActiveStorageLockToken(lockToken)

  let existingBackup: string | null

  try {
    existingBackup = readRawStorage(VOCABULARY_V1_BACKUP_KEY, storage)
  } catch (error) {
    throw new VocabularyMigrationError(
      'Unable to inspect the v1 vocabulary backup before migration.',
      'storage-read-failed',
      { cause: error },
    )
  }

  if (existingBackup === null) {
    try {
      writeRawStorage(VOCABULARY_V1_BACKUP_KEY, rawV1, storage)
    } catch (error) {
      throw new VocabularyMigrationError(
        'Unable to write verbatim v1 backup before migrating vocabulary.',
        'backup-write-failed',
        { cause: error },
      )
    }
  }
}

function commitVocabularyStorageV2Unlocked(
  lockToken: StorageLockToken,
  payload: VocabularyStorageV2,
  storage?: KeyValueStorage,
): void {
  assertActiveStorageLockToken(lockToken)

  if (!isVocabularyStorageV2(payload)) {
    throw new VocabularyMigrationError(
      'Refusing to write invalid v2 vocabulary payload.',
      'migration-validation-failed',
    )
  }

  try {
    writeRawStorage(VOCABULARY_STORAGE_KEY, JSON.stringify(payload), storage)
  } catch (error) {
    throw new VocabularyMigrationError(
      'Unable to save migrated v2 vocabulary data.',
      'storage-write-failed',
      { cause: error },
    )
  }
}

function loadVocabularyStorageUnlocked(
  lockToken: StorageLockToken,
  storage?: KeyValueStorage,
): VocabularyStorageV2 {
  assertActiveStorageLockToken(lockToken)

  const state = inspectVocabularyStorage(storage)
  if (state.kind === 'needs-migration') {
    ensureVerbatimV1BackupUnlocked(lockToken, state.rawV1, storage)
    commitVocabularyStorageV2Unlocked(lockToken, state.snapshot, storage)
  }

  return state.snapshot
}

/**
 * Pure synchronous read-only snapshot reader.
 * Returns validated v2 items (migrating legacy v1 strictly in memory if needed)
 * without performing any writes to `localStorage`.
 */
export function readVocabularyStorageSnapshot(
  storage?: KeyValueStorage,
): VocabularyStorageV2 {
  return inspectVocabularyStorage(storage).snapshot
}

/**
 * Pure synchronous check indicating whether persistent v1 -> v2 migration
 * has not yet been committed to `VOCABULARY_STORAGE_KEY`.
 */
export function hasPendingVocabularyMigration(
  storage?: KeyValueStorage,
): boolean {
  return inspectVocabularyStorage(storage).kind === 'needs-migration'
}

/**
 * Loads vocabulary storage and persistently commits any pending v1 -> v2 migration
 * (verbatim backup first, then canonical v2) under the shared exclusive Web Lock.
 * Re-inspects storage after acquiring the lock so concurrent tabs never overwrite v2.
 */
export async function loadVocabularyStorage(
  options?: VocabularyMigrationOptions,
): Promise<VocabularyStorageV2> {
  return withStorageLock(
    (lockToken) => loadVocabularyStorageUnlocked(lockToken, options?.storage),
    { lockManager: options?.lockManager },
  )
}

bindInternalLockedCapability<
  typeof loadVocabularyStorage,
  VocabularyMigrationLockedCapability
>(loadVocabularyStorage, {
  loadUnlocked: loadVocabularyStorageUnlocked,
})
