import {
  isKnowledgeDimension,
  isKnowledgeState,
  type FsrsPersistedState,
  type KnowledgeDimension,
  type KnowledgeState,
} from './srs'

export {
  isKnowledgeState,
  type FsrsPersistedState,
  type KnowledgeDimension,
  type KnowledgeState,
}

export type LanguageSpecificValue =
  | string
  | string[]
  | number
  | boolean
  | null
  | LanguageSpecificValue[]
  | LanguageSpecificData

export interface LanguageSpecificData {
  [key: string]: LanguageSpecificValue | undefined
}

export interface JapaneseVocabularyExample extends LanguageSpecificData {
  sentence: string
  reading: string
  translation: string
}

export interface JapaneseLanguageData extends LanguageSpecificData {
  romaji?: string
  partOfSpeech?: string
  explanation?: string
  jlptLevel?: 'N5' | 'N4' | 'N3' | 'N2' | 'N1' | null
  examples?: JapaneseVocabularyExample[]
}

export type VocabularyKnowledge = Partial<
  Record<KnowledgeDimension, KnowledgeState>
>

export interface VocabularyItem {
  id: string
  languageCode: string
  term: string
  translations: string[]
  reading?: string
  example?: string
  note?: string
  languageData?: LanguageSpecificData
  knowledge: VocabularyKnowledge
  createdAt: string
  updatedAt: string
}

export interface CreateVocabularyItemInput {
  languageCode: string
  term: string
  translations: string[]
  reading?: string
  example?: string
  note?: string
  languageData?: LanguageSpecificData
}

export type UpdateVocabularyItemInput = CreateVocabularyItemInput

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLanguageSpecificValue(value: unknown): value is LanguageSpecificValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    (Array.isArray(value) && value.every(isLanguageSpecificValue)) ||
    isLanguageSpecificData(value)
  )
}

function isLanguageSpecificData(
  value: unknown,
): value is LanguageSpecificData {
  if (!isRecord(value)) {
    return false
  }

  return Object.values(value).every(
    (entry) => entry === undefined || isLanguageSpecificValue(entry),
  )
}

export function isVocabularyKnowledge(
  value: unknown,
  expectedVocabularyId?: string,
): value is VocabularyKnowledge {
  if (!isRecord(value)) {
    return false
  }

  return Object.entries(value).every(([dimension, state]) => {
    if (!isKnowledgeDimension(dimension) || !isKnowledgeState(state)) {
      return false
    }

    if (
      state.fsrs?.direction !== undefined &&
      state.fsrs.direction !== dimension
    ) {
      return false
    }

    if (
      expectedVocabularyId !== undefined &&
      state.fsrs?.vocabularyId !== undefined &&
      state.fsrs.vocabularyId !== expectedVocabularyId
    ) {
      return false
    }

    return true
  })
}

export function isVocabularyItem(value: unknown): value is VocabularyItem {
  if (!isRecord(value)) {
    return false
  }

  return (
    typeof value.id === 'string' &&
    typeof value.languageCode === 'string' &&
    typeof value.term === 'string' &&
    Array.isArray(value.translations) &&
    value.translations.length > 0 &&
    value.translations.every((translation) => typeof translation === 'string') &&
    (value.reading === undefined || typeof value.reading === 'string') &&
    (value.example === undefined || typeof value.example === 'string') &&
    (value.note === undefined || typeof value.note === 'string') &&
    (value.languageData === undefined ||
      isLanguageSpecificData(value.languageData)) &&
    isVocabularyKnowledge(value.knowledge, value.id) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  )
}

export function isCreateVocabularyItemInput(
  value: unknown,
): value is CreateVocabularyItemInput {
  if (!isRecord(value)) {
    return false
  }

  return (
    typeof value.languageCode === 'string' &&
    typeof value.term === 'string' &&
    Array.isArray(value.translations) &&
    value.translations.length > 0 &&
    value.translations.every((translation) => typeof translation === 'string') &&
    (value.reading === undefined || typeof value.reading === 'string') &&
    (value.example === undefined || typeof value.example === 'string') &&
    (value.note === undefined || typeof value.note === 'string') &&
    (value.languageData === undefined ||
      isLanguageSpecificData(value.languageData))
  )
}
