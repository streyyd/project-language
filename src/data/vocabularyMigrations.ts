import { isVocabularyItem, type VocabularyItem } from '../domain/vocabulary'
import {
  readRawStorage,
  StorageError,
  writeRawStorage,
  type KeyValueStorage,
} from './storage'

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

function ensureVerbatimV1Backup(
  rawV1: string,
  storage?: KeyValueStorage,
): void {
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

function commitVocabularyStorageV2(
  payload: VocabularyStorageV2,
  storage?: KeyValueStorage,
): void {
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

export function loadVocabularyStorage(
  storage?: KeyValueStorage,
): VocabularyStorageV2 {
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
        version: 2,
        items: validItems.map(cloneVocabularyItem),
      }
    }

    // In-place v1 envelope under canonical key: validate migration, back up verbatim, then commit v2
    const migrated = migrateV1ToV2({ version: 1, items: validItems })
    ensureVerbatimV1Backup(rawCanonical, storage)
    commitVocabularyStorageV2(migrated, storage)
    return migrated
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
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: [],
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
  const migrated = migrateV1ToV2({
    version: 1,
    items: validLegacyItems,
  })

  // Write verbatim v1 backup first, then commit validated v2; leave legacy v1 untouched.
  ensureVerbatimV1Backup(rawLegacyV1, storage)
  commitVocabularyStorageV2(migrated, storage)

  return migrated
}
