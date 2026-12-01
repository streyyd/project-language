import {
  isCanonicalUtcTimestamp,
  isKnowledgeDimension,
  isReviewLogEntry,
  isSrsRating,
  isTrimmedId,
  orderReviewLogChain,
  ReviewChainConflictError,
  type KnowledgeDimension,
  type ReviewLogEntry,
  type SrsRating,
} from '../domain/srs'
import {
  readRawStorage,
  StorageError,
  writeStorageValue,
  type KeyValueStorage,
} from './storage'

export const REVIEW_LOG_STORAGE_KEY = 'project-language:review-logs'
export const CURRENT_REVIEW_LOG_STORAGE_VERSION = 1

export interface ReviewLogStorageV1 {
  version: 1
  logs: ReviewLogEntry[]
}

export interface ReviewLogRepositoryOptions {
  storage?: KeyValueStorage
}

export interface ReviewLogQuery {
  vocabularyId?: string
  cardId?: string
  direction?: KnowledgeDimension
  rating?: SrsRating
  reviewedAfter?: string
  reviewedBefore?: string
}

export class ReviewLogRepositoryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ReviewLogRepositoryError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneReviewLogEntry(entry: ReviewLogEntry): ReviewLogEntry {
  return structuredClone(entry)
}

function validateAndIndexReviewChains(
  logs: readonly ReviewLogEntry[],
): Map<string, number> {
  const byCardKey = new Map<string, ReviewLogEntry[]>()

  for (const entry of logs) {
    const key = `${entry.vocabularyId}::${entry.direction}`
    const group = byCardKey.get(key)
    if (group) {
      group.push(entry)
    } else {
      byCardKey.set(key, [entry])
    }
  }

  const chainPositions = new Map<string, number>()

  try {
    for (const group of byCardKey.values()) {
      const ordered = orderReviewLogChain(group)
      ordered.forEach((entry, position) => {
        chainPositions.set(entry.id, position)
      })
    }
  } catch (error) {
    if (error instanceof ReviewChainConflictError) {
      throw new ReviewLogRepositoryError(error.message, { cause: error })
    }
    throw error
  }

  return chainPositions
}

export function isReviewLogStorageV1(
  value: unknown,
): value is ReviewLogStorageV1 {
  if (!isRecord(value)) {
    return false
  }

  if (
    value.version !== CURRENT_REVIEW_LOG_STORAGE_VERSION ||
    !Array.isArray(value.logs) ||
    !value.logs.every(isReviewLogEntry)
  ) {
    return false
  }

  try {
    validateAndIndexReviewChains(value.logs)
    return true
  } catch {
    return false
  }
}

function readReviewLogStorage(storage?: KeyValueStorage): {
  storagePayload: ReviewLogStorageV1
  chainPositions: Map<string, number>
} {
  let raw: string | null

  try {
    raw = readRawStorage(REVIEW_LOG_STORAGE_KEY, storage)
  } catch (error) {
    if (error instanceof StorageError) {
      throw new ReviewLogRepositoryError('Unable to read review history.', {
        cause: error,
      })
    }
    throw error
  }

  if (raw === null) {
    return {
      storagePayload: {
        version: CURRENT_REVIEW_LOG_STORAGE_VERSION,
        logs: [],
      },
      chainPositions: new Map(),
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ReviewLogRepositoryError(
      'Saved review history contains malformed JSON.',
      { cause: error },
    )
  }

  if (!isRecord(parsed)) {
    throw new ReviewLogRepositoryError(
      'The saved review history has an unsupported format.',
    )
  }

  const { version, logs } = parsed

  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new ReviewLogRepositoryError(
      'The saved review history is missing a valid storage version.',
    )
  }

  if (version > CURRENT_REVIEW_LOG_STORAGE_VERSION) {
    throw new ReviewLogRepositoryError(
      `The saved review history uses storage version ${version}, which is newer than supported version ${CURRENT_REVIEW_LOG_STORAGE_VERSION}.`,
    )
  }

  if (version < 1) {
    throw new ReviewLogRepositoryError(
      `The saved review history uses an unsupported storage version (${version}).`,
    )
  }

  if (!Array.isArray(logs)) {
    throw new ReviewLogRepositoryError(
      'The saved review history does not contain a valid logs list.',
    )
  }

  const validatedLogs: ReviewLogEntry[] = []
  for (let index = 0; index < logs.length; index += 1) {
    const candidate = logs[index]

    if (!isReviewLogEntry(candidate)) {
      const entryHint =
        isRecord(candidate) && typeof candidate.id === 'string'
          ? ` (id "${candidate.id}")`
          : ''

      throw new ReviewLogRepositoryError(
        `Invalid review log entry at index ${index}${entryHint}.`,
      )
    }

    validatedLogs.push(cloneReviewLogEntry(candidate))
  }

  const chainPositions = validateAndIndexReviewChains(validatedLogs)

  return {
    storagePayload: {
      version: CURRENT_REVIEW_LOG_STORAGE_VERSION,
      logs: validatedLogs,
    },
    chainPositions,
  }
}

function writeReviewLogStorage(
  payload: ReviewLogStorageV1,
  storage?: KeyValueStorage,
): void {
  if (!isReviewLogStorageV1(payload)) {
    throw new ReviewLogRepositoryError(
      'Refusing to save invalid review history data.',
    )
  }

  try {
    writeStorageValue(REVIEW_LOG_STORAGE_KEY, payload, storage)
  } catch (error) {
    if (error instanceof StorageError) {
      throw new ReviewLogRepositoryError('Unable to save review history.', {
        cause: error,
      })
    }

    throw error
  }
}

function validateQuery(query: ReviewLogQuery): void {
  if (query.vocabularyId !== undefined && !isTrimmedId(query.vocabularyId)) {
    throw new ReviewLogRepositoryError('Invalid vocabularyId filter.')
  }

  if (query.cardId !== undefined && !isTrimmedId(query.cardId)) {
    throw new ReviewLogRepositoryError('Invalid cardId filter.')
  }

  if (query.direction !== undefined && !isKnowledgeDimension(query.direction)) {
    throw new ReviewLogRepositoryError('Invalid review log direction filter.')
  }

  if (query.rating !== undefined && !isSrsRating(query.rating)) {
    throw new ReviewLogRepositoryError('Invalid review log rating filter.')
  }

  if (
    query.reviewedAfter !== undefined &&
    !isCanonicalUtcTimestamp(query.reviewedAfter)
  ) {
    throw new ReviewLogRepositoryError(
      'Invalid reviewedAfter timestamp filter: expected canonical UTC ISO-8601 format.',
    )
  }

  if (
    query.reviewedBefore !== undefined &&
    !isCanonicalUtcTimestamp(query.reviewedBefore)
  ) {
    throw new ReviewLogRepositoryError(
      'Invalid reviewedBefore timestamp filter: expected canonical UTC ISO-8601 format.',
    )
  }

  if (
    query.reviewedAfter !== undefined &&
    query.reviewedBefore !== undefined &&
    Date.parse(query.reviewedAfter) > Date.parse(query.reviewedBefore)
  ) {
    throw new ReviewLogRepositoryError(
      'Invalid review log date range: reviewedAfter must not be later than reviewedBefore.',
    )
  }
}

export function appendReviewLog(
  entry: ReviewLogEntry,
  options?: ReviewLogRepositoryOptions,
): ReviewLogEntry {
  return appendReviewLogs([entry], options)[0]
}

export function appendReviewLogs(
  entries: ReviewLogEntry[],
  options?: ReviewLogRepositoryOptions,
): ReviewLogEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ReviewLogRepositoryError(
      'At least one review log entry is required.',
    )
  }

  for (let index = 0; index < entries.length; index += 1) {
    if (!isReviewLogEntry(entries[index])) {
      throw new ReviewLogRepositoryError(
        `Invalid review log entry at batch index ${index}.`,
      )
    }
  }

  const batchIds = new Set<string>()
  for (const entry of entries) {
    if (batchIds.has(entry.id)) {
      throw new ReviewLogRepositoryError(
        `Duplicate review log id "${entry.id}" in batch.`,
      )
    }
    batchIds.add(entry.id)
  }

  const { storagePayload } = readReviewLogStorage(options?.storage)
  const existingIds = new Set(storagePayload.logs.map((item) => item.id))

  for (const entry of entries) {
    if (existingIds.has(entry.id)) {
      throw new ReviewLogRepositoryError(
        `A review log entry with id "${entry.id}" already exists.`,
      )
    }
  }

  const clonedEntries = entries.map(cloneReviewLogEntry)
  const combinedLogs = [...storagePayload.logs, ...clonedEntries]

  // Verify operation chain integrity across all cards before touching storage
  validateAndIndexReviewChains(combinedLogs)

  writeReviewLogStorage(
    {
      version: CURRENT_REVIEW_LOG_STORAGE_VERSION,
      logs: combinedLogs,
    },
    options?.storage,
  )

  return clonedEntries
}

export function getReviewLogById(
  id: string,
  options?: ReviewLogRepositoryOptions,
): ReviewLogEntry | null {
  if (!isTrimmedId(id)) {
    throw new ReviewLogRepositoryError('Invalid review log id.')
  }

  const { storagePayload } = readReviewLogStorage(options?.storage)
  return storagePayload.logs.find((entry) => entry.id === id) ?? null
}

export function getReviewLogs(
  query?: ReviewLogQuery,
  options?: ReviewLogRepositoryOptions,
): ReviewLogEntry[] {
  if (query) {
    validateQuery(query)
  }

  const { storagePayload, chainPositions } = readReviewLogStorage(
    options?.storage,
  )
  const afterMs =
    query?.reviewedAfter !== undefined
      ? Date.parse(query.reviewedAfter)
      : undefined
  const beforeMs =
    query?.reviewedBefore !== undefined
      ? Date.parse(query.reviewedBefore)
      : undefined

  const groupFirstIndex = new Map<string, number>()
  storagePayload.logs.forEach((entry, index) => {
    const groupKey = `${entry.vocabularyId}::${entry.direction}`
    if (!groupFirstIndex.has(groupKey)) {
      groupFirstIndex.set(groupKey, index)
    }
  })

  return storagePayload.logs
    .map((entry, index) => {
      const groupKey = `${entry.vocabularyId}::${entry.direction}`
      return {
        entry,
        groupOrder: groupFirstIndex.get(groupKey) ?? index,
        chainPosition: chainPositions.get(entry.id) ?? index,
      }
    })
    .filter(({ entry }) => {
      if (
        query?.vocabularyId !== undefined &&
        entry.vocabularyId !== query.vocabularyId
      ) {
        return false
      }
      if (
        query?.cardId !== undefined &&
        entry.nextKnowledgeState.fsrs?.cardId !== query.cardId
      ) {
        return false
      }
      if (
        query?.direction !== undefined &&
        entry.direction !== query.direction
      ) {
        return false
      }
      if (query?.rating !== undefined && entry.rating !== query.rating) {
        return false
      }
      if (afterMs !== undefined && Date.parse(entry.reviewedAt) < afterMs) {
        return false
      }
      if (beforeMs !== undefined && Date.parse(entry.reviewedAt) > beforeMs) {
        return false
      }
      return true
    })
    .sort((left, right) => {
      const timeDiff =
        Date.parse(left.entry.reviewedAt) - Date.parse(right.entry.reviewedAt)
      if (timeDiff !== 0) {
        return timeDiff
      }

      const groupDiff = left.groupOrder - right.groupOrder
      return groupDiff !== 0
        ? groupDiff
        : left.chainPosition - right.chainPosition
    })
    .map(({ entry }) => entry)
}
