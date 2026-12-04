import {
  isCanonicalUtcTimestamp,
  isCommittedNewReviewLogEntry,
  isCommittedUndoneReviewLogEntry,
  isKnowledgeDimension,
  isNewReviewLogEntry,
  isSafePositiveInteger,
  isSrsRating,
  isStoredReviewLogEntry,
  isTrimmedId,
  orderReviewLogChain,
  ReviewChainConflictError,
  validateCardReviewLogGroup,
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
import {
  assertActiveStorageLockToken,
  bindInternalLockedCapability,
  StorageLockUnavailableError,
  withStorageLock,
  type StorageLockOptions,
  type StorageLockToken,
} from './storageLock'

export const REVIEW_LOG_STORAGE_KEY = 'project-language:review-logs'
export const CURRENT_REVIEW_LOG_STORAGE_VERSION = 1

export interface ReviewLogStorageV1 {
  version: 1
  logs: ReviewLogEntry[]
}

export interface ReviewLogReadOptions {
  storage?: KeyValueStorage
}

export interface ReviewLogRepositoryOptions extends StorageLockOptions {
  storage?: KeyValueStorage
}

export interface ReviewLogQuery {
  vocabularyId?: string
  cardId?: string
  direction?: KnowledgeDimension
  rating?: SrsRating
  reviewedAfter?: string
  reviewedBefore?: string
  includeUndone?: boolean
}

export interface MarkTailReviewLogUndoneInput {
  vocabularyId: string
  direction: KnowledgeDimension
  targetReviewLogId: string
  undoOperationId: string
  undoneAt: Date | string
}

export interface MarkTailReviewLogUndoneOptions
  extends ReviewLogRepositoryOptions {
  targetReviewLogId: string
  undoOperationId: string
  undoneAt: Date | string
}

export interface MarkTailReviewLogUndoneResult {
  undoneEntry: ReviewLogEntry
  activeTailEntry: ReviewLogEntry | null
}

export type ReviewLogLockedCapability = {
  readAllUnlocked(
    lockToken: StorageLockToken,
    storage?: KeyValueStorage,
  ): ReviewLogEntry[]
  appendUnlocked(
    lockToken: StorageLockToken,
    entries: ReviewLogEntry[],
    storage?: KeyValueStorage,
  ): ReviewLogEntry[]
  markTailUndoneUnlocked(
    lockToken: StorageLockToken,
    input: MarkTailReviewLogUndoneInput,
    storage?: KeyValueStorage,
  ): MarkTailReviewLogUndoneResult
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

function normalizeTimestampInput(
  input: Date | string,
  fieldLabel: string,
): string {
  let iso: string
  if (input instanceof Date) {
    const ms = input.getTime()
    if (!Number.isFinite(ms)) {
      throw new ReviewLogRepositoryError(`Invalid ${fieldLabel} Date value.`)
    }
    iso = input.toISOString()
  } else if (typeof input === 'string') {
    iso = input
  } else {
    throw new ReviewLogRepositoryError(
      `Invalid ${fieldLabel}: expected a Date or canonical UTC ISO-8601 string.`,
    )
  }

  if (!isCanonicalUtcTimestamp(iso) || Date.parse(iso) === 0) {
    throw new ReviewLogRepositoryError(
      `Invalid ${fieldLabel}: expected a non-epoch-zero canonical UTC ISO-8601 timestamp.`,
    )
  }

  return iso
}

/**
 * Returns the maximum present event sequence (`createdSequence` or `undoneSequence`)
 * across all log entries of a single `(vocabularyId, direction)` card, or `0` when
 * no sequence numbers are present yet.
 */
export function getMaxCardEventSequence(
  cardLogs: readonly ReviewLogEntry[],
): number {
  let maxSequence = 0

  for (const entry of cardLogs) {
    if (entry.createdSequence !== undefined) {
      if (!isSafePositiveInteger(entry.createdSequence)) {
        throw new ReviewLogRepositoryError(
          `Invalid createdSequence on review log entry "${entry.id}".`,
        )
      }
      if (entry.createdSequence > maxSequence) {
        maxSequence = entry.createdSequence
      }
    }

    if (entry.undoneSequence !== undefined) {
      if (!isSafePositiveInteger(entry.undoneSequence)) {
        throw new ReviewLogRepositoryError(
          `Invalid undoneSequence on review log entry "${entry.id}".`,
        )
      }
      if (entry.undoneSequence > maxSequence) {
        maxSequence = entry.undoneSequence
      }
    }
  }

  return maxSequence
}

/**
 * Computes the starting sequence baseline for a card prior to allocating new event
 * numbers via `Math.max(maxSequence, cardLogs.length * 2)`, reserving up to two
 * historical event slots (create + undo) per existing card log entry.
 */
export function getCardSequenceBaseline(
  cardLogs: readonly ReviewLogEntry[],
): number {
  const maxSequence = getMaxCardEventSequence(cardLogs)
  const countBaseline = cardLogs.length * 2

  if (!Number.isSafeInteger(countBaseline)) {
    throw new ReviewLogRepositoryError(
      'Card review log count exceeds safe sequence bounds.',
    )
  }

  return Math.max(maxSequence, countBaseline)
}

/**
 * Allocates the next monotonic per-card event sequence number, failing before
 * any storage mutation if `currentMax + 1` would exceed `Number.MAX_SAFE_INTEGER`.
 */
export function allocateNextCardSequence(currentMax: number): number {
  if (
    typeof currentMax !== 'number' ||
    !Number.isSafeInteger(currentMax) ||
    currentMax < 0 ||
    !Number.isSafeInteger(currentMax + 1)
  ) {
    throw new ReviewLogRepositoryError(
      'Card event sequence limit exceeded Number.MAX_SAFE_INTEGER.',
    )
  }

  return currentMax + 1
}

function validateAndIndexReviewChains(
  logs: readonly ReviewLogEntry[],
): Map<string, number> {
  const globalIds = new Set<string>()
  const globalUndoOperationIds = new Set<string>()
  const byCardKey = new Map<string, ReviewLogEntry[]>()

  for (const entry of logs) {
    if (globalIds.has(entry.id)) {
      throw new ReviewLogRepositoryError(
        `Duplicate review log id "${entry.id}" in storage.`,
      )
    }
    globalIds.add(entry.id)

    if (entry.undoOperationId !== undefined) {
      if (globalUndoOperationIds.has(entry.undoOperationId)) {
        throw new ReviewLogRepositoryError(
          `Duplicate undoOperationId "${entry.undoOperationId}" in storage.`,
          {
            cause: new ReviewChainConflictError(
              `Duplicate undoOperationId "${entry.undoOperationId}" across review logs.`,
              'duplicate-operation-id',
            ),
          },
        )
      }
      globalUndoOperationIds.add(entry.undoOperationId)
    }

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
      const { activeOrdered, undoneById } = validateCardReviewLogGroup(group)
      const byId = new Map<string, ReviewLogEntry>()
      for (const entry of group) {
        byId.set(entry.id, entry)
      }

      activeOrdered.forEach((entry, position) => {
        chainPositions.set(entry.id, position)
      })

      for (const undone of undoneById.values()) {
        let cursor = undone
        let depth = 0
        while (cursor.previousReviewLogId !== null) {
          cursor = byId.get(cursor.previousReviewLogId)!
          depth += 1
        }
        chainPositions.set(undone.id, activeOrdered.length + depth)
      }
    }
  } catch (error) {
    if (error instanceof ReviewLogRepositoryError) {
      throw error
    }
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
    !value.logs.every(isStoredReviewLogEntry)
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

    if (!isStoredReviewLogEntry(candidate)) {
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

function writeReviewLogStorageUnlocked(
  lockToken: StorageLockToken,
  payload: ReviewLogStorageV1,
  storage?: KeyValueStorage,
): void {
  assertActiveStorageLockToken(lockToken)

  if (!isReviewLogStorageV1(payload)) {
    throw new ReviewLogRepositoryError(
      'Refusing to save invalid review history data.',
    )
  }

  try {
    writeStorageValue(REVIEW_LOG_STORAGE_KEY, payload, storage)
  } catch (error) {
    if (error instanceof StorageLockUnavailableError) {
      throw error
    }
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

  if (
    query.includeUndone !== undefined &&
    typeof query.includeUndone !== 'boolean'
  ) {
    throw new ReviewLogRepositoryError('Invalid includeUndone filter.')
  }
}

function appendReviewLogsUnlocked(
  lockToken: StorageLockToken,
  entries: ReviewLogEntry[],
  storage?: KeyValueStorage,
): ReviewLogEntry[] {
  assertActiveStorageLockToken(lockToken)

  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ReviewLogRepositoryError(
      'At least one review log entry is required.',
    )
  }

  for (let index = 0; index < entries.length; index += 1) {
    if (!isNewReviewLogEntry(entries[index])) {
      throw new ReviewLogRepositoryError(
        `Invalid new review log entry at batch index ${index}: explicit (vocabularyId, direction) ownership, active status, and unassigned createdSequence are required.`,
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

  const { storagePayload } = readReviewLogStorage(storage)
  const existingIds = new Set(storagePayload.logs.map((item) => item.id))

  for (const entry of entries) {
    if (existingIds.has(entry.id)) {
      throw new ReviewLogRepositoryError(
        `A review log entry with id "${entry.id}" already exists.`,
      )
    }
  }

  const existingByCardKey = new Map<string, ReviewLogEntry[]>()
  for (const existing of storagePayload.logs) {
    const cardKey = `${existing.vocabularyId}::${existing.direction}`
    const group = existingByCardKey.get(cardKey)
    if (group) {
      group.push(existing)
    } else {
      existingByCardKey.set(cardKey, [existing])
    }
  }

  const incomingByCardKey = new Map<string, ReviewLogEntry[]>()
  const clonedIncoming = entries.map(cloneReviewLogEntry)
  for (const entry of clonedIncoming) {
    const cardKey = `${entry.vocabularyId}::${entry.direction}`
    const group = incomingByCardKey.get(cardKey)
    if (group) {
      group.push(entry)
    } else {
      incomingByCardKey.set(cardKey, [entry])
    }
  }

  const allocatedById = new Map<string, ReviewLogEntry>()

  for (const [cardKey, incomingGroup] of incomingByCardKey.entries()) {
    const existingCardLogs = existingByCardKey.get(cardKey) ?? []
    const existingActiveLogs = existingCardLogs.filter(
      (entry) => entry.undoneAt === undefined,
    )
    const incomingIds = new Set(incomingGroup.map((entry) => entry.id))

    let orderedActive: ReviewLogEntry[]
    try {
      orderedActive = orderReviewLogChain([
        ...existingActiveLogs,
        ...incomingGroup,
      ])
    } catch (error) {
      if (error instanceof ReviewChainConflictError) {
        throw new ReviewLogRepositoryError(error.message, { cause: error })
      }
      throw error
    }

    let currentMax = getCardSequenceBaseline(existingCardLogs)

    for (const activeEntry of orderedActive) {
      if (!incomingIds.has(activeEntry.id)) {
        continue
      }

      currentMax = allocateNextCardSequence(currentMax)
      const committedEntry: ReviewLogEntry = {
        ...cloneReviewLogEntry(activeEntry),
        createdSequence: currentMax,
      }

      if (!isCommittedNewReviewLogEntry(committedEntry)) {
        throw new ReviewLogRepositoryError(
          `Allocated review log entry "${activeEntry.id}" failed committed validation.`,
        )
      }

      allocatedById.set(committedEntry.id, committedEntry)
    }
  }

  const allocatedEntries = clonedIncoming.map((entry) => {
    const allocated = allocatedById.get(entry.id)
    if (!allocated) {
      throw new ReviewLogRepositoryError(
        `Failed to allocate event sequence for review log entry "${entry.id}".`,
      )
    }
    return allocated
  })

  const combinedLogs = [...storagePayload.logs, ...allocatedEntries]

  // Verify operation chain and sequence integrity across all cards before touching storage
  validateAndIndexReviewChains(combinedLogs)

  writeReviewLogStorageUnlocked(
    lockToken,
    {
      version: CURRENT_REVIEW_LOG_STORAGE_VERSION,
      logs: combinedLogs,
    },
    storage,
  )

  return allocatedEntries.map(cloneReviewLogEntry)
}

function markTailReviewLogUndoneUnlocked(
  lockToken: StorageLockToken,
  input: MarkTailReviewLogUndoneInput,
  storage?: KeyValueStorage,
): MarkTailReviewLogUndoneResult {
  assertActiveStorageLockToken(lockToken)

  if (!input || typeof input !== 'object') {
    throw new ReviewLogRepositoryError('Invalid undo input.')
  }

  const {
    vocabularyId,
    direction,
    targetReviewLogId,
    undoOperationId,
    undoneAt,
  } = input

  if (!isTrimmedId(vocabularyId)) {
    throw new ReviewLogRepositoryError('Invalid vocabularyId.')
  }

  if (!isKnowledgeDimension(direction)) {
    throw new ReviewLogRepositoryError('Invalid review log direction.')
  }

  if (!isTrimmedId(targetReviewLogId)) {
    throw new ReviewLogRepositoryError('Invalid targetReviewLogId.')
  }

  if (!isTrimmedId(undoOperationId)) {
    throw new ReviewLogRepositoryError('Invalid undoOperationId.')
  }

  const undoneAtIso = normalizeTimestampInput(undoneAt, 'undoneAt')
  const { storagePayload } = readReviewLogStorage(storage)

  const existingByUndoOp = storagePayload.logs.find(
    (entry) => entry.undoOperationId === undoOperationId,
  )
  if (existingByUndoOp !== undefined) {
    throw new ReviewLogRepositoryError(
      `Duplicate undoOperationId "${undoOperationId}" in storage.`,
      {
        cause: new ReviewChainConflictError(
          `Duplicate undoOperationId "${undoOperationId}" across review logs.`,
          'duplicate-operation-id',
        ),
      },
    )
  }

  const cardLogs = storagePayload.logs.filter(
    (entry) =>
      entry.vocabularyId === vocabularyId && entry.direction === direction,
  )

  let orderedActive: ReviewLogEntry[]
  let undoneById: Map<string, ReviewLogEntry>
  try {
    const validatedGroup = validateCardReviewLogGroup(cardLogs)
    orderedActive = validatedGroup.activeOrdered
    undoneById = validatedGroup.undoneById
  } catch (error) {
    if (error instanceof ReviewChainConflictError) {
      throw new ReviewLogRepositoryError(error.message, { cause: error })
    }
    throw error
  }

  if (undoneById.has(targetReviewLogId)) {
    throw new ReviewLogRepositoryError(
      `Cannot undo review "${targetReviewLogId}": entry is already undone.`,
    )
  }

  if (orderedActive.length === 0) {
    throw new ReviewLogRepositoryError(
      `Cannot undo review "${targetReviewLogId}": no active review log entry exists for "${vocabularyId}" (${direction}).`,
    )
  }

  const tailEntry = orderedActive[orderedActive.length - 1]
  if (tailEntry.id !== targetReviewLogId) {
    throw new ReviewLogRepositoryError(
      `Cannot undo review "${targetReviewLogId}": active review tail is "${tailEntry.id}".`,
    )
  }

  if (Date.parse(undoneAtIso) < Date.parse(tailEntry.reviewedAt)) {
    throw new ReviewLogRepositoryError(
      `Invalid undoneAt "${undoneAtIso}": must not be earlier than reviewedAt "${tailEntry.reviewedAt}".`,
    )
  }

  const baseline = getCardSequenceBaseline(cardLogs)
  const undoneSequence = allocateNextCardSequence(baseline)

  const activeTailEntry =
    orderedActive.length >= 2
      ? cloneReviewLogEntry(orderedActive[orderedActive.length - 2])
      : null

  const undoneEntry: ReviewLogEntry = {
    ...cloneReviewLogEntry(tailEntry),
    undoneAt: undoneAtIso,
    undoneSequence,
    undoOperationId,
  }

  if (!isCommittedUndoneReviewLogEntry(undoneEntry)) {
    throw new ReviewLogRepositoryError(
      `Allocated undone review log entry "${tailEntry.id}" failed committed validation.`,
    )
  }

  const updatedCardLogs = cardLogs.map((entry) =>
    entry.id === tailEntry.id ? undoneEntry : entry,
  )
  try {
    validateCardReviewLogGroup(updatedCardLogs)
  } catch (error) {
    if (error instanceof ReviewChainConflictError) {
      throw new ReviewLogRepositoryError(error.message, { cause: error })
    }
    throw error
  }

  const updatedLogs = storagePayload.logs.map((entry) =>
    entry.id === tailEntry.id ? undoneEntry : entry,
  )

  validateAndIndexReviewChains(updatedLogs)

  writeReviewLogStorageUnlocked(
    lockToken,
    {
      version: CURRENT_REVIEW_LOG_STORAGE_VERSION,
      logs: updatedLogs,
    },
    storage,
  )

  return {
    undoneEntry: cloneReviewLogEntry(undoneEntry),
    activeTailEntry,
  }
}

export async function appendReviewLog(
  entry: ReviewLogEntry,
  options?: ReviewLogRepositoryOptions,
): Promise<ReviewLogEntry> {
  return withStorageLock(
    (lockToken) => appendReviewLogsUnlocked(lockToken, [entry], options?.storage)[0],
    { lockManager: options?.lockManager },
  )
}

export async function appendReviewLogs(
  entries: ReviewLogEntry[],
  options?: ReviewLogRepositoryOptions,
): Promise<ReviewLogEntry[]> {
  return withStorageLock(
    (lockToken) => appendReviewLogsUnlocked(lockToken, entries, options?.storage),
    { lockManager: options?.lockManager },
  )
}

export async function markTailReviewLogUndone(
  vocabularyId: string,
  direction: KnowledgeDimension,
  options: MarkTailReviewLogUndoneOptions,
): Promise<MarkTailReviewLogUndoneResult> {
  if (!options || typeof options !== 'object') {
    throw new ReviewLogRepositoryError('Invalid undo options.')
  }

  return withStorageLock(
    (lockToken) =>
      markTailReviewLogUndoneUnlocked(
        lockToken,
        {
          vocabularyId,
          direction,
          targetReviewLogId: options.targetReviewLogId,
          undoOperationId: options.undoOperationId,
          undoneAt: options.undoneAt,
        },
        options.storage,
      ),
    { lockManager: options.lockManager },
  )
}

export function getReviewLogById(
  id: string,
  options?: ReviewLogReadOptions,
): ReviewLogEntry | null {
  if (!isTrimmedId(id)) {
    throw new ReviewLogRepositoryError('Invalid review log id.')
  }

  const { storagePayload } = readReviewLogStorage(options?.storage)
  return storagePayload.logs.find((entry) => entry.id === id) ?? null
}

export function getReviewLogs(
  query?: ReviewLogQuery,
  options?: ReviewLogReadOptions,
): ReviewLogEntry[] {
  if (query) {
    validateQuery(query)
  }

  const includeUndone = query?.includeUndone ?? false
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
      if (!includeUndone && entry.undoneAt !== undefined) {
        return false
      }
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

bindInternalLockedCapability<typeof appendReviewLogs, ReviewLogLockedCapability>(
  appendReviewLogs,
  {
    readAllUnlocked(
      lockToken: StorageLockToken,
      storage?: KeyValueStorage,
    ): ReviewLogEntry[] {
      assertActiveStorageLockToken(lockToken)
      return readReviewLogStorage(storage).storagePayload.logs
    },
    appendUnlocked: appendReviewLogsUnlocked,
    markTailUndoneUnlocked: markTailReviewLogUndoneUnlocked,
  },
)
