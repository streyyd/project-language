import { isKnowledgeDimension } from '../domain/srs'
import {
  isCreateVocabularyItemInput,
  isKnowledgeState,
  type CreateVocabularyItemInput,
  type KnowledgeDimension,
  type KnowledgeState,
  type UpdateVocabularyItemInput,
  type VocabularyItem,
} from '../domain/vocabulary'
import {
  StorageError,
  writeStorageValue,
  type KeyValueStorage,
} from './storage'
import {
  CURRENT_VOCABULARY_STORAGE_VERSION,
  isVocabularyStorageV2,
  loadVocabularyStorage,
  VOCABULARY_STORAGE_KEY,
  VocabularyMigrationError,
  type VocabularyStorageV2,
} from './vocabularyMigrations'

export interface VocabularyRepositoryOptions {
  storage?: KeyValueStorage
}

export class VocabularyRepositoryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'VocabularyRepositoryError'
  }
}

function readStorage(storage?: KeyValueStorage): VocabularyStorageV2 {
  try {
    return loadVocabularyStorage(storage)
  } catch (error) {
    if (error instanceof VocabularyRepositoryError) {
      throw error
    }

    if (error instanceof VocabularyMigrationError) {
      throw new VocabularyRepositoryError(error.message, { cause: error })
    }

    throw new VocabularyRepositoryError('Unable to load your vocabulary.', {
      cause: error,
    })
  }
}

function writeStorage(
  payload: VocabularyStorageV2,
  storage?: KeyValueStorage,
): void {
  if (!isVocabularyStorageV2(payload)) {
    throw new VocabularyRepositoryError(
      'Refusing to save invalid vocabulary data.',
    )
  }

  try {
    writeStorageValue(VOCABULARY_STORAGE_KEY, payload, storage)
  } catch (error) {
    if (error instanceof StorageError) {
      throw new VocabularyRepositoryError('Unable to save your vocabulary.', {
        cause: error,
      })
    }

    throw error
  }
}

function createId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function cleanInput(
  input: CreateVocabularyItemInput | UpdateVocabularyItemInput,
): CreateVocabularyItemInput {
  if (!isCreateVocabularyItemInput(input)) {
    throw new VocabularyRepositoryError('The vocabulary entry is invalid.')
  }

  return {
    languageCode: input.languageCode.trim(),
    term: input.term.trim(),
    translations: input.translations
      .map((translation) => translation.trim())
      .filter(Boolean),
    reading: input.reading?.trim() || undefined,
    example: input.example?.trim() || undefined,
    note: input.note?.trim() || undefined,
    languageData: input.languageData
      ? structuredClone(input.languageData)
      : undefined,
  }
}

export function getVocabularyItems(
  options?: VocabularyRepositoryOptions,
): VocabularyItem[] {
  return readStorage(options?.storage).items
}

export function createVocabularyItem(
  input: CreateVocabularyItemInput,
  options?: VocabularyRepositoryOptions,
): VocabularyItem {
  return createVocabularyItems([input], options)[0]
}

export function createVocabularyItems(
  inputs: CreateVocabularyItemInput[],
  options?: VocabularyRepositoryOptions,
): VocabularyItem[] {
  const cleanEntries = inputs.map(cleanInput)

  if (
    cleanEntries.some(
      (entry) =>
        !entry.languageCode || !entry.term || !entry.translations.length,
    )
  ) {
    throw new VocabularyRepositoryError(
      'Every vocabulary entry needs a language, word, and translation.',
    )
  }

  const now = new Date().toISOString()
  const currentStorage = readStorage(options?.storage)
  const items: VocabularyItem[] = cleanEntries.map((cleanEntry) => ({
    ...cleanEntry,
    id: createId(),
    knowledge: {},
    createdAt: now,
    updatedAt: now,
  }))

  writeStorage(
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: [...items, ...currentStorage.items],
    },
    options?.storage,
  )
  return items
}

export function updateVocabularyItem(
  id: string,
  input: UpdateVocabularyItemInput,
  options?: VocabularyRepositoryOptions,
): VocabularyItem {
  const cleanEntry = cleanInput(input)

  if (
    !cleanEntry.languageCode ||
    !cleanEntry.term ||
    !cleanEntry.translations.length
  ) {
    throw new VocabularyRepositoryError(
      'A language, word, and translation are required.',
    )
  }

  const currentStorage = readStorage(options?.storage)
  const item = currentStorage.items.find((entry) => entry.id === id)

  if (!item) {
    throw new VocabularyRepositoryError('The vocabulary entry was not found.')
  }

  const updatedItem: VocabularyItem = {
    id: item.id,
    languageCode: cleanEntry.languageCode,
    term: cleanEntry.term,
    translations: cleanEntry.translations,
    reading: cleanEntry.reading,
    example: cleanEntry.example,
    note: cleanEntry.note,
    languageData: cleanEntry.languageData,
    knowledge: structuredClone(item.knowledge),
    createdAt: item.createdAt,
    updatedAt: new Date().toISOString(),
  }

  writeStorage(
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.map((entry) =>
        entry.id === id ? updatedItem : entry,
      ),
    },
    options?.storage,
  )

  return updatedItem
}

export function updateVocabularyKnowledgeState(
  id: string,
  direction: KnowledgeDimension,
  state: KnowledgeState | null,
  options?: VocabularyRepositoryOptions,
): VocabularyItem {
  if (
    !isKnowledgeDimension(direction) ||
    (state !== null && !isKnowledgeState(state))
  ) {
    throw new VocabularyRepositoryError(
      'The vocabulary knowledge state is invalid.',
    )
  }

  const currentStorage = readStorage(options?.storage)
  const item = currentStorage.items.find((entry) => entry.id === id)

  if (!item) {
    throw new VocabularyRepositoryError('The vocabulary entry was not found.')
  }

  const nextKnowledge = structuredClone(item.knowledge)
  if (state === null) {
    delete nextKnowledge[direction]
  } else {
    nextKnowledge[direction] = structuredClone(state)
  }

  const updatedItem: VocabularyItem = {
    ...item,
    translations: [...item.translations],
    languageData: item.languageData
      ? structuredClone(item.languageData)
      : undefined,
    knowledge: nextKnowledge,
    updatedAt: new Date().toISOString(),
  }

  writeStorage(
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.map((entry) =>
        entry.id === id ? updatedItem : entry,
      ),
    },
    options?.storage,
  )

  return updatedItem
}

export function deleteVocabularyItem(
  id: string,
  options?: VocabularyRepositoryOptions,
): void {
  const currentStorage = readStorage(options?.storage)

  if (!currentStorage.items.some((item) => item.id === id)) {
    throw new VocabularyRepositoryError('The vocabulary entry was not found.')
  }

  writeStorage(
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.filter((item) => item.id !== id),
    },
    options?.storage,
  )
}
