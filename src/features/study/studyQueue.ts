import {
  isFsrsPersistedState,
  isKnowledgeState,
  type KnowledgeDimension,
  type KnowledgeState,
  type SrsRating,
} from '../../domain/srs'
import type {
  JapaneseLanguageData,
  JapaneseVocabularyExample,
  VocabularyItem,
} from '../../domain/vocabulary'
import {
  previewCardRatings,
  type ConfirmedLegacyCardOwner,
  type FsrsAdapterConfig,
  type FsrsPreviewMap,
} from './srs/fsrsAdapter'

export const ACTIVE_RECALL_DIRECTION: KnowledgeDimension = 'recall'

export type RecallCardClassification = 'due' | 'new' | 'scheduled' | 'invalid'

export interface RecallQueueCard {
  readonly item: VocabularyItem
  readonly kind: 'due' | 'new'
  readonly dueAt: string | null
}

export interface RecallStudyQueue {
  readonly cards: RecallQueueCard[]
  readonly dueCards: RecallQueueCard[]
  readonly newCards: RecallQueueCard[]
  readonly dueCount: number
  readonly newCount: number
  readonly totalEligibleCount: number
  readonly scheduledCount: number
  readonly invalidCount: number
  readonly nextDueAt: string | null
}

export interface BuildRecallQueueOptions {
  readonly now?: Date | string
  readonly targetLanguageCode?: string
}

export interface ActiveRecallCardContent {
  readonly translations: string[]
  readonly partsOfSpeech: string[]
  readonly frontHint: string | null
  readonly term: string
  readonly reading: string | null
  readonly romaji: string | null
  readonly explanation: string | null
  readonly note: string | null
  readonly examples: JapaneseVocabularyExample[]
  readonly fallbackExample: string | null
}

function resolveNowMs(now?: Date | string): number {
  if (now === undefined) {
    return Date.now()
  }

  const ms = now instanceof Date ? now.getTime() : Date.parse(now)
  if (!Number.isFinite(ms)) {
    throw new RangeError('Invalid reference timestamp for Recall queue.')
  }
  return ms
}

function compareIsoStrings(left: string, right: string): number {
  const leftMs = Date.parse(left)
  const rightMs = Date.parse(right)
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs
  }
  return left.localeCompare(right)
}

/**
 * Classifies a vocabulary item strictly by its persisted `knowledge.recall` FSRS state.
 * Recognition or other knowledge dimensions never influence Recall classification,
 * and missing or invalid states are never fabricated into fake FSRS cards.
 */
export function classifyRecallCard(
  item: VocabularyItem,
  nowMs: number,
): { classification: RecallCardClassification; dueAt: string | null } {
  const recallState: KnowledgeState | undefined = item.knowledge?.[ACTIVE_RECALL_DIRECTION]

  if (recallState === undefined) {
    return { classification: 'new', dueAt: null }
  }

  if (!isKnowledgeState(recallState)) {
    return { classification: 'invalid', dueAt: null }
  }

  const fsrs = recallState.fsrs
  if (fsrs === undefined) {
    // Legacy pre-FSRS counters without an FSRS state qualify as New Recall cards
    return { classification: 'new', dueAt: null }
  }

  if (!isFsrsPersistedState(fsrs)) {
    return { classification: 'invalid', dueAt: null }
  }

  if (
    (fsrs.vocabularyId !== undefined && fsrs.vocabularyId !== item.id) ||
    (fsrs.direction !== undefined && fsrs.direction !== ACTIVE_RECALL_DIRECTION)
  ) {
    return { classification: 'invalid', dueAt: null }
  }

  if (fsrs.state === 'new') {
    return { classification: 'new', dueAt: null }
  }

  const dueMs = Date.parse(fsrs.dueAt)
  if (!Number.isFinite(dueMs)) {
    return { classification: 'invalid', dueAt: null }
  }

  if (dueMs <= nowMs) {
    return { classification: 'due', dueAt: fsrs.dueAt }
  }

  return { classification: 'scheduled', dueAt: fsrs.dueAt }
}

/**
 * Builds the deterministic Active Recall study queue from all eligible Due and New cards
 * without imposing any artificial daily limit or session cap.
 */
export function buildRecallStudyQueue(
  items: readonly VocabularyItem[],
  options?: BuildRecallQueueOptions,
): RecallStudyQueue {
  const nowMs = resolveNowMs(options?.now)
  const targetLanguage = options?.targetLanguageCode?.trim().toLowerCase()

  const seenIds = new Set<string>()
  const dueCards: RecallQueueCard[] = []
  const newCards: RecallQueueCard[] = []
  let scheduledCount = 0
  let invalidCount = 0
  let nextDueAt: string | null = null

  for (const item of items) {
    if (!item || typeof item.id !== 'string' || seenIds.has(item.id)) {
      continue
    }

    if (
      targetLanguage !== undefined &&
      targetLanguage.length > 0 &&
      item.languageCode.trim().toLowerCase() !== targetLanguage
    ) {
      continue
    }

    seenIds.add(item.id)

    const { classification, dueAt } = classifyRecallCard(item, nowMs)
    if (classification === 'due') {
      dueCards.push({ item, kind: 'due', dueAt })
    } else if (classification === 'new') {
      newCards.push({ item, kind: 'new', dueAt: null })
    } else if (classification === 'scheduled') {
      scheduledCount += 1
      if (
        dueAt !== null &&
        (nextDueAt === null || compareIsoStrings(dueAt, nextDueAt) < 0)
      ) {
        nextDueAt = dueAt
      }
    } else {
      invalidCount += 1
    }
  }

  dueCards.sort((left, right) => {
    const dueDiff = compareIsoStrings(left.dueAt ?? '', right.dueAt ?? '')
    if (dueDiff !== 0) {
      return dueDiff
    }
    const createdDiff = compareIsoStrings(left.item.createdAt, right.item.createdAt)
    return createdDiff !== 0 ? createdDiff : left.item.id.localeCompare(right.item.id)
  })

  newCards.sort((left, right) => {
    const createdDiff = compareIsoStrings(left.item.createdAt, right.item.createdAt)
    return createdDiff !== 0 ? createdDiff : left.item.id.localeCompare(right.item.id)
  })

  const cards = [...dueCards, ...newCards]

  return {
    cards,
    dueCards,
    newCards,
    dueCount: dueCards.length,
    newCount: newCards.length,
    totalEligibleCount: cards.length,
    scheduledCount,
    invalidCount,
    nextDueAt,
  }
}

/**
 * Resolves explicit legacy card ownership attestation only when a persisted Recall
 * FSRS card lacks bound `(vocabularyId, direction)` metadata.
 */
export function resolveLegacyRecallConfirmedOwner(
  item: VocabularyItem,
): ConfirmedLegacyCardOwner | undefined {
  const fsrs = item.knowledge?.[ACTIVE_RECALL_DIRECTION]?.fsrs
  if (
    fsrs !== undefined &&
    fsrs.vocabularyId === undefined &&
    fsrs.direction === undefined
  ) {
    return {
      vocabularyId: item.id,
      direction: ACTIVE_RECALL_DIRECTION,
      cardId: fsrs.cardId,
    }
  }

  return undefined
}

/**
 * Computes side-effect-free FSRS-7 scheduling previews for all four ratings
 * of a Recall card using the existing FSRS adapter.
 */
export function previewRecallCardRatings(
  item: VocabularyItem,
  now: Date | string,
  config?: FsrsAdapterConfig,
): FsrsPreviewMap {
  const recallState = item.knowledge?.[ACTIVE_RECALL_DIRECTION] ?? null
  const confirmedOwner = resolveLegacyRecallConfirmedOwner(item)

  return previewCardRatings(
    {
      previousKnowledgeState: recallState,
      now,
      vocabularyId: item.id,
      direction: ACTIVE_RECALL_DIRECTION,
      ...(confirmedOwner ? { confirmedOwner } : {}),
    },
    config,
  )
}

/**
 * Formats an FSRS adapter `intervalMs` duration into a concise, human-readable English label.
 */
export function formatFsrsInterval(intervalMs: number): string {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return '< 1m'
  }

  const totalMinutes = Math.round(intervalMs / 60_000)
  if (totalMinutes < 1) {
    return '< 1m'
  }
  if (totalMinutes < 60) {
    return `${totalMinutes}m`
  }

  const totalHours = Math.round(intervalMs / 3_600_000)
  if (totalHours < 24) {
    return `${totalHours}h`
  }

  const totalDays = Math.round(intervalMs / 86_400_000)
  if (totalDays < 30) {
    return `${totalDays}d`
  }

  if (totalDays < 365) {
    const months = Math.round((totalDays / 30) * 10) / 10
    return Number.isInteger(months) ? `${months}mo` : `${months.toFixed(1)}mo`
  }

  const years = Math.round((totalDays / 365) * 10) / 10
  return Number.isInteger(years) ? `${years}y` : `${years.toFixed(1)}y`
}

export function formatRatingPreviewIntervals(
  previews: FsrsPreviewMap,
): Record<SrsRating, string> {
  return {
    again: formatFsrsInterval(previews.again.intervalMs),
    hard: formatFsrsInterval(previews.hard.intervalMs),
    good: formatFsrsInterval(previews.good.intervalMs),
    easy: formatFsrsInterval(previews.easy.intervalMs),
  }
}

function getJapaneseData(item: VocabularyItem): JapaneseLanguageData {
  const data = item.languageData
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {}
  }
  return data as JapaneseLanguageData
}

function getExamples(data: JapaneseLanguageData): JapaneseVocabularyExample[] {
  return Array.isArray(data.examples)
    ? data.examples.filter(
        (example): example is JapaneseVocabularyExample =>
          typeof example === 'object' &&
          example !== null &&
          typeof example.sentence === 'string' &&
          typeof example.reading === 'string' &&
          typeof example.translation === 'string',
      )
    : []
}

function parsePartsOfSpeech(raw: unknown): string[] {
  if (typeof raw !== 'string') {
    return []
  }

  return raw
    .split(/[,;/]+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function containsAnswerLeak(
  candidate: string,
  term: string,
  reading: string | null,
  romaji: string | null,
): boolean {
  const normalizedCandidate = candidate.toLocaleLowerCase()
  const forbidden = [term, reading, romaji]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim().toLocaleLowerCase())

  return forbidden.some((token) => normalizedCandidate.includes(token))
}

/**
 * Extracts structured Active Recall content for Front (English meaning only, never
 * exposing Japanese term/reading/romaji/examples) and Back (Japanese answer + full details).
 */
export function extractActiveRecallCardContent(
  item: VocabularyItem,
): ActiveRecallCardContent {
  const data = getJapaneseData(item)
  const translations = item.translations
    .map((entry) => entry.trim())
    .filter(Boolean)
  const partsOfSpeech = parsePartsOfSpeech(data.partOfSpeech)
  const reading = item.reading?.trim() || null
  const romaji = typeof data.romaji === 'string' && data.romaji.trim() ? data.romaji.trim() : null
  const explanation =
    typeof data.explanation === 'string' && data.explanation.trim()
      ? data.explanation.trim()
      : null
  const note = item.note?.trim() || null
  const examples = getExamples(data)
  const fallbackExample = !examples.length && item.example?.trim() ? item.example.trim() : null

  const frontHint =
    note !== null && !containsAnswerLeak(note, item.term, reading, romaji)
      ? note
      : null

  return {
    translations,
    partsOfSpeech,
    frontHint,
    term: item.term,
    reading,
    romaji,
    explanation,
    note,
    examples,
    fallbackExample,
  }
}
