import {
  areKnowledgeStatesEqual,
  isCanonicalUtcTimestamp,
  isKnowledgeDimension,
  isNewReviewLogEntry,
  isSrsRating,
  isTrimmedId,
  reconcileKnowledgeState,
  resolveUndoKnowledgeState,
  ReviewChainConflictError,
  validateCardReviewLogGroup,
  type KnowledgeDimension,
  type KnowledgeState,
  type ReviewLogEntry,
  type SrsCardOwner,
  type SrsRating,
} from '../domain/srs'
import {
  isCreateVocabularyItemInput,
  isKnowledgeState,
  type CreateVocabularyItemInput,
  type UpdateVocabularyItemInput,
  type VocabularyItem,
} from '../domain/vocabulary'
import {
  FsrsAdapterError,
  reviewCard,
  type ConfirmedLegacyCardOwner,
  type FsrsAdapterConfig,
} from '../features/study/srs/fsrsAdapter'
import {
  appendReviewLogs,
  getMaxCardEventSequence,
  ReviewLogRepositoryError,
  type ReviewLogLockedCapability,
} from './reviewLogRepository'
import {
  StorageError,
  writeStorageValue,
  type KeyValueStorage,
} from './storage'
import {
  assertActiveStorageLockToken,
  getInternalLockedCapability,
  StorageLockUnavailableError,
  withStorageLock,
  type StorageLockOptions,
  type StorageLockToken,
} from './storageLock'
import {
  CURRENT_VOCABULARY_STORAGE_VERSION,
  isVocabularyStorageV2,
  loadVocabularyStorage,
  readVocabularyStorageSnapshot,
  VOCABULARY_STORAGE_KEY,
  VocabularyMigrationError,
  type VocabularyMigrationLockedCapability,
  type VocabularyStorageV2,
} from './vocabularyMigrations'

export interface VocabularyReadOptions {
  storage?: KeyValueStorage
}

export interface VocabularyRepositoryOptions extends StorageLockOptions {
  storage?: KeyValueStorage
}

export interface RecordVocabularyReviewOptions
  extends VocabularyRepositoryOptions {
  operationId: string
  vocabularyId: string
  direction?: KnowledgeDimension
  rating: SrsRating
  now: Date | string
  cardId?: string
  confirmedOwner?: ConfirmedLegacyCardOwner
  config?: FsrsAdapterConfig
}

export interface RecordVocabularyReviewResult {
  item: VocabularyItem
  reviewLogEntry: ReviewLogEntry
  elapsedDays: number
}

export type UndoVocabularyKnowledgeStatus =
  | 'completed'
  | 'recovered'
  | 'duplicate-operation'

export type VocabularyUndoErrorReason =
  | 'nothing-to-undo'
  | 'undo-target-conflict'
  | 'duplicate-operation-id'
  | 'stale-undo-operation'
  | 'chain-conflict'

export interface UndoVocabularyKnowledgeOptions
  extends VocabularyRepositoryOptions {
  targetReviewLogId: string
  operationId: string
  now: Date | string
  confirmedLegacyCardId?: string
}

export interface UndoVocabularyKnowledgeResult {
  status: UndoVocabularyKnowledgeStatus
  operationId: string
  targetReviewLogId: string
  item: VocabularyItem
  undoneLogEntry: ReviewLogEntry
  restoredKnowledgeState: KnowledgeState | null
}

export interface ReconcileVocabularyKnowledgeOptions
  extends VocabularyRepositoryOptions {
  confirmedLegacyCardId?: string
}

export interface ReconcileVocabularyKnowledgeResult {
  status: 'up-to-date' | 'reconciled'
  item: VocabularyItem
  appliedLogIds: string[]
}

export class VocabularyRepositoryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'VocabularyRepositoryError'
  }
}

export class VocabularyUndoError extends VocabularyRepositoryError {
  readonly reason: VocabularyUndoErrorReason

  constructor(
    message: string,
    reason: VocabularyUndoErrorReason,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'VocabularyUndoError'
    this.reason = reason
  }
}

function wrapRepositoryError(error: unknown, fallbackMessage: string): never {
  if (
    error instanceof StorageLockUnavailableError ||
    error instanceof VocabularyRepositoryError
  ) {
    throw error
  }

  if (
    error instanceof VocabularyMigrationError ||
    error instanceof ReviewLogRepositoryError ||
    error instanceof ReviewChainConflictError ||
    error instanceof FsrsAdapterError
  ) {
    throw new VocabularyRepositoryError(error.message, { cause: error })
  }

  throw new VocabularyRepositoryError(fallbackMessage, { cause: error })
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

function readStorageSnapshot(storage?: KeyValueStorage): VocabularyStorageV2 {
  try {
    return readVocabularyStorageSnapshot(storage)
  } catch (error) {
    wrapRepositoryError(error, 'Unable to load your vocabulary.')
  }
}

function loadAndMigrateStorageUnlocked(
  lockToken: StorageLockToken,
  storage?: KeyValueStorage,
): VocabularyStorageV2 {
  assertActiveStorageLockToken(lockToken)
  const migrationOps =
    getInternalLockedCapability<VocabularyMigrationLockedCapability>(
      lockToken,
      loadVocabularyStorage,
    )

  try {
    return migrationOps.loadUnlocked(lockToken, storage)
  } catch (error) {
    wrapRepositoryError(error, 'Unable to load your vocabulary.')
  }
}

function writeVocabularyStorageUnlocked(
  lockToken: StorageLockToken,
  payload: VocabularyStorageV2,
  storage?: KeyValueStorage,
): void {
  assertActiveStorageLockToken(lockToken)

  if (!isVocabularyStorageV2(payload)) {
    throw new VocabularyRepositoryError(
      'Refusing to save invalid vocabulary data.',
    )
  }

  try {
    writeStorageValue(VOCABULARY_STORAGE_KEY, payload, storage)
  } catch (error) {
    if (error instanceof StorageLockUnavailableError) {
      throw error
    }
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

function buildUpdatedItemWithKnowledge(
  item: VocabularyItem,
  direction: KnowledgeDimension,
  nextState: KnowledgeState | null | undefined,
): VocabularyItem {
  const nextKnowledge = structuredClone(item.knowledge)
  if (nextState === null || nextState === undefined) {
    delete nextKnowledge[direction]
  } else {
    nextKnowledge[direction] = structuredClone(nextState)
  }

  return {
    ...item,
    translations: [...item.translations],
    languageData: item.languageData
      ? structuredClone(item.languageData)
      : undefined,
    knowledge: nextKnowledge,
    updatedAt: new Date().toISOString(),
  }
}

function createVocabularyItemsUnlocked(
  lockToken: StorageLockToken,
  inputs: CreateVocabularyItemInput[],
  storage?: KeyValueStorage,
): VocabularyItem[] {
  assertActiveStorageLockToken(lockToken)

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

  const currentStorage = loadAndMigrateStorageUnlocked(lockToken, storage)
  const now = new Date().toISOString()
  const items: VocabularyItem[] = cleanEntries.map((cleanEntry) => ({
    ...cleanEntry,
    id: createId(),
    knowledge: {},
    createdAt: now,
    updatedAt: now,
  }))

  writeVocabularyStorageUnlocked(
    lockToken,
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: [...items, ...currentStorage.items],
    },
    storage,
  )

  return items.map(cloneVocabularyItem)
}

function updateVocabularyItemUnlocked(
  lockToken: StorageLockToken,
  id: string,
  input: UpdateVocabularyItemInput,
  storage?: KeyValueStorage,
): VocabularyItem {
  assertActiveStorageLockToken(lockToken)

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

  const currentStorage = loadAndMigrateStorageUnlocked(lockToken, storage)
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

  writeVocabularyStorageUnlocked(
    lockToken,
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.map((entry) =>
        entry.id === id ? updatedItem : entry,
      ),
    },
    storage,
  )

  return cloneVocabularyItem(updatedItem)
}

function deleteVocabularyItemUnlocked(
  lockToken: StorageLockToken,
  id: string,
  storage?: KeyValueStorage,
): void {
  assertActiveStorageLockToken(lockToken)

  const currentStorage = loadAndMigrateStorageUnlocked(lockToken, storage)

  if (!currentStorage.items.some((item) => item.id === id)) {
    throw new VocabularyRepositoryError('The vocabulary entry was not found.')
  }

  writeVocabularyStorageUnlocked(
    lockToken,
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.filter((item) => item.id !== id),
    },
    storage,
  )
}

function updateVocabularyKnowledgeStateUnlocked(
  lockToken: StorageLockToken,
  id: string,
  direction: KnowledgeDimension,
  state: KnowledgeState | null,
  storage?: KeyValueStorage,
): VocabularyItem {
  assertActiveStorageLockToken(lockToken)

  if (
    !isTrimmedId(id) ||
    !isKnowledgeDimension(direction) ||
    (state !== null && !isKnowledgeState(state))
  ) {
    throw new VocabularyRepositoryError(
      'The vocabulary knowledge state is invalid.',
    )
  }

  if (state?.fsrs !== undefined) {
    if (
      state.fsrs.vocabularyId === undefined ||
      state.fsrs.direction === undefined
    ) {
      throw new VocabularyRepositoryError(
        'Cannot save an unbound FSRS card via updateVocabularyKnowledgeState; explicit (vocabularyId, direction) ownership is required.',
      )
    }

    if (
      state.fsrs.vocabularyId !== id ||
      state.fsrs.direction !== direction
    ) {
      throw new VocabularyRepositoryError(
        `Cannot save FSRS card owned by "${state.fsrs.vocabularyId}" (${state.fsrs.direction}) under vocabulary entry "${id}" (${direction}).`,
      )
    }
  }

  const currentStorage = loadAndMigrateStorageUnlocked(lockToken, storage)
  const item = currentStorage.items.find((entry) => entry.id === id)

  if (!item) {
    throw new VocabularyRepositoryError('The vocabulary entry was not found.')
  }

  const updatedItem = buildUpdatedItemWithKnowledge(item, direction, state)

  writeVocabularyStorageUnlocked(
    lockToken,
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.map((entry) =>
        entry.id === id ? updatedItem : entry,
      ),
    },
    storage,
  )

  return cloneVocabularyItem(updatedItem)
}

function upgradeLegacyVocabularyKnowledgeStateUnlocked(
  lockToken: StorageLockToken,
  id: string,
  direction: KnowledgeDimension,
  reviewLogEntry: ReviewLogEntry,
  storage?: KeyValueStorage,
): VocabularyItem {
  assertActiveStorageLockToken(lockToken)

  if (
    !isTrimmedId(id) ||
    !isKnowledgeDimension(direction) ||
    !isNewReviewLogEntry(reviewLogEntry)
  ) {
    throw new VocabularyRepositoryError(
      'Invalid legacy upgrade parameters: expected a bound new ReviewLogEntry.',
    )
  }

  if (
    reviewLogEntry.vocabularyId !== id ||
    reviewLogEntry.direction !== direction
  ) {
    throw new VocabularyRepositoryError(
      `Review log entry belongs to "${reviewLogEntry.vocabularyId}" (${reviewLogEntry.direction}), expected "${id}" (${direction}).`,
    )
  }

  const currentStorage = loadAndMigrateStorageUnlocked(lockToken, storage)
  const item = currentStorage.items.find((entry) => entry.id === id)

  if (!item) {
    throw new VocabularyRepositoryError('The vocabulary entry was not found.')
  }

  const currentState = item.knowledge[direction] ?? null
  if (!areKnowledgeStatesEqual(currentState, reviewLogEntry.previousKnowledgeState)) {
    throw new VocabularyRepositoryError(
      'Stored legacy knowledge state does not match reviewLogEntry.previousKnowledgeState.',
    )
  }

  if (
    currentState?.fsrs !== undefined &&
    currentState.fsrs.cardId !== reviewLogEntry.nextKnowledgeState.fsrs?.cardId
  ) {
    throw new VocabularyRepositoryError(
      'Upgraded legacy FSRS cardId does not match the stored legacy cardId.',
    )
  }

  const updatedItem = buildUpdatedItemWithKnowledge(
    item,
    direction,
    reviewLogEntry.nextKnowledgeState,
  )

  writeVocabularyStorageUnlocked(
    lockToken,
    {
      version: CURRENT_VOCABULARY_STORAGE_VERSION,
      items: currentStorage.items.map((entry) =>
        entry.id === id ? updatedItem : entry,
      ),
    },
    storage,
  )

  return cloneVocabularyItem(updatedItem)
}

function buildExpectedOwner(
  vocabularyId: string,
  direction: KnowledgeDimension,
  confirmedCardId?: string,
): SrsCardOwner {
  if (confirmedCardId !== undefined && !isTrimmedId(confirmedCardId)) {
    throw new VocabularyRepositoryError(
      'Invalid confirmed legacy cardId: expected a non-empty trimmed string.',
    )
  }

  return {
    vocabularyId,
    direction,
    ...(confirmedCardId !== undefined ? { cardId: confirmedCardId } : {}),
  }
}

/**
 * Pure synchronous read-only query.
 * Guaranteed never to write to `localStorage` (even when legacy v1 data is present).
 */
export function getVocabularyItems(
  options?: VocabularyReadOptions,
): VocabularyItem[] {
  return readStorageSnapshot(options?.storage).items
}

/**
 * Persistently commits any pending v1 -> v2 migration under the shared exclusive Web Lock.
 */
export async function migrateVocabularyStorage(
  options?: VocabularyRepositoryOptions,
): Promise<VocabularyStorageV2> {
  return withStorageLock(
    (lockToken) => loadAndMigrateStorageUnlocked(lockToken, options?.storage),
    { lockManager: options?.lockManager },
  )
}

export async function createVocabularyItem(
  input: CreateVocabularyItemInput,
  options?: VocabularyRepositoryOptions,
): Promise<VocabularyItem> {
  return withStorageLock(
    (lockToken) =>
      createVocabularyItemsUnlocked(lockToken, [input], options?.storage)[0],
    { lockManager: options?.lockManager },
  )
}

export async function createVocabularyItems(
  inputs: CreateVocabularyItemInput[],
  options?: VocabularyRepositoryOptions,
): Promise<VocabularyItem[]> {
  return withStorageLock(
    (lockToken) =>
      createVocabularyItemsUnlocked(lockToken, inputs, options?.storage),
    { lockManager: options?.lockManager },
  )
}

export async function updateVocabularyItem(
  id: string,
  input: UpdateVocabularyItemInput,
  options?: VocabularyRepositoryOptions,
): Promise<VocabularyItem> {
  return withStorageLock(
    (lockToken) =>
      updateVocabularyItemUnlocked(lockToken, id, input, options?.storage),
    { lockManager: options?.lockManager },
  )
}

export async function deleteVocabularyItem(
  id: string,
  options?: VocabularyRepositoryOptions,
): Promise<void> {
  return withStorageLock(
    (lockToken) => deleteVocabularyItemUnlocked(lockToken, id, options?.storage),
    { lockManager: options?.lockManager },
  )
}

export async function updateVocabularyKnowledgeState(
  id: string,
  direction: KnowledgeDimension,
  state: KnowledgeState | null,
  options?: VocabularyRepositoryOptions,
): Promise<VocabularyItem> {
  return withStorageLock(
    (lockToken) =>
      updateVocabularyKnowledgeStateUnlocked(
        lockToken,
        id,
        direction,
        state,
        options?.storage,
      ),
    { lockManager: options?.lockManager },
  )
}

export async function upgradeLegacyVocabularyKnowledgeState(
  id: string,
  direction: KnowledgeDimension,
  reviewLogEntry: ReviewLogEntry,
  options?: VocabularyRepositoryOptions,
): Promise<VocabularyItem> {
  return withStorageLock(
    (lockToken) =>
      upgradeLegacyVocabularyKnowledgeStateUnlocked(
        lockToken,
        id,
        direction,
        reviewLogEntry,
        options?.storage,
      ),
    { lockManager: options?.lockManager },
  )
}

/**
 * Serializes a complete SRS review under the single exclusive Web Lock:
 * 1. Re-reads fresh Vocabulary and ReviewLog snapshots inside the lock;
 * 2. Reconciles any lagging projection from prior interrupted WAL operations;
 * 3. Computes the FSRS-7 review outcome;
 * 4. Writes ReviewLog FIRST (WAL source of truth);
 * 5. Updates Vocabulary SECOND (materialized projection).
 */
export async function recordVocabularyReview(
  options: RecordVocabularyReviewOptions,
): Promise<RecordVocabularyReviewResult> {
  if (!options || typeof options !== 'object') {
    throw new VocabularyRepositoryError('Invalid review options.')
  }

  const direction = options.direction ?? 'recall'
  if (
    !isTrimmedId(options.vocabularyId) ||
    !isTrimmedId(options.operationId) ||
    !isKnowledgeDimension(direction) ||
    !isSrsRating(options.rating)
  ) {
    throw new VocabularyRepositoryError('Invalid review parameters.')
  }

  return withStorageLock(
    (lockToken) => {
      try {
        const currentStorage = loadAndMigrateStorageUnlocked(
          lockToken,
          options.storage,
        )
        const item = currentStorage.items.find(
          (entry) => entry.id === options.vocabularyId,
        )
        if (!item) {
          throw new VocabularyRepositoryError(
            'The vocabulary entry was not found.',
          )
        }

        const reviewLogOps =
          getInternalLockedCapability<ReviewLogLockedCapability>(
            lockToken,
            appendReviewLogs,
          )
        const allLogs = reviewLogOps.readAllUnlocked(lockToken, options.storage)
        const cardLogs = allLogs.filter(
          (entry) =>
            entry.vocabularyId === options.vocabularyId &&
            entry.direction === direction,
        )

        const expectedOwner = buildExpectedOwner(
          options.vocabularyId,
          direction,
          options.confirmedOwner?.cardId,
        )
        const reconciled = reconcileKnowledgeState(
          item.knowledge[direction],
          cardLogs,
          expectedOwner,
        )

        // Idempotent retry / crash-recovery for an already-committed review operationId
        const existingByOp = allLogs.find(
          (entry) => entry.id === options.operationId,
        )
        if (existingByOp !== undefined) {
          if (
            existingByOp.vocabularyId !== options.vocabularyId ||
            existingByOp.direction !== direction ||
            existingByOp.rating !== options.rating ||
            existingByOp.undoneAt !== undefined ||
            reconciled.knowledgeState?.lastReviewLogId !== existingByOp.id
          ) {
            throw new VocabularyRepositoryError(
              `A review log entry with id "${options.operationId}" already exists.`,
            )
          }

          if (reconciled.status === 'up-to-date') {
            return {
              item: cloneVocabularyItem(item),
              reviewLogEntry: structuredClone(existingByOp),
              elapsedDays: existingByOp.elapsedDays,
            }
          }

          // WAL already has this review; repair Vocabulary projection ONLY (zero ReviewLog writes)
          const repairedItem = buildUpdatedItemWithKnowledge(
            item,
            direction,
            existingByOp.nextKnowledgeState,
          )

          writeVocabularyStorageUnlocked(
            lockToken,
            {
              version: CURRENT_VOCABULARY_STORAGE_VERSION,
              items: currentStorage.items.map((entry) =>
                entry.id === options.vocabularyId ? repairedItem : entry,
              ),
            },
            options.storage,
          )

          return {
            item: cloneVocabularyItem(repairedItem),
            reviewLogEntry: structuredClone(existingByOp),
            elapsedDays: existingByOp.elapsedDays,
          }
        }

        const reviewOutcome = reviewCard(
          {
            operationId: options.operationId,
            vocabularyId: options.vocabularyId,
            direction,
            rating: options.rating,
            now: options.now,
            previousKnowledgeState: reconciled.knowledgeState ?? null,
            cardId: options.cardId,
            confirmedOwner: options.confirmedOwner,
          },
          options.config,
        )

        // 1. WAL write FIRST: persist operation log entry to ReviewLog
        const [persistedLog] = reviewLogOps.appendUnlocked(
          lockToken,
          [reviewOutcome.reviewLogEntry],
          options.storage,
        )

        // 2. Projection write SECOND: update materialized Vocabulary item
        const updatedItem = buildUpdatedItemWithKnowledge(
          item,
          direction,
          reviewOutcome.nextKnowledgeState,
        )

        writeVocabularyStorageUnlocked(
          lockToken,
          {
            version: CURRENT_VOCABULARY_STORAGE_VERSION,
            items: currentStorage.items.map((entry) =>
              entry.id === options.vocabularyId ? updatedItem : entry,
            ),
          },
          options.storage,
        )

        return {
          item: cloneVocabularyItem(updatedItem),
          reviewLogEntry: persistedLog,
          elapsedDays: reviewOutcome.elapsedDays,
        }
      } catch (error) {
        wrapRepositoryError(error, 'Unable to record vocabulary review.')
      }
    },
    { lockManager: options.lockManager },
  )
}

function normalizeUndoTimestamp(input: Date | string): string {
  let iso: string
  if (input instanceof Date) {
    const ms = input.getTime()
    if (!Number.isFinite(ms)) {
      throw new VocabularyRepositoryError(
        'Invalid undo timestamp: expected a valid Date.',
      )
    }
    iso = input.toISOString()
  } else if (typeof input === 'string') {
    iso = input
  } else {
    throw new VocabularyRepositoryError(
      'Invalid undo timestamp: expected a Date or canonical UTC ISO-8601 string.',
    )
  }

  if (!isCanonicalUtcTimestamp(iso) || Date.parse(iso) === 0) {
    throw new VocabularyRepositoryError(
      'Invalid undo timestamp: expected a non-epoch-zero canonical UTC ISO-8601 timestamp.',
    )
  }

  return iso
}

/**
 * Idempotent, crash-recoverable Undo under the single exclusive Web Lock:
 * 1. Searches the global ReviewLog journal for an existing `undoOperationId` first;
 * 2. Resolves duplicate / stale / crash-recovered operations without creating extra WAL events;
 * 3. For a new Undo, validates exact `targetReviewLogId`, persists WAL (`undoneAt`, `undoneSequence`,
 *    `undoOperationId`) FIRST, then updates materialized `Vocabulary` projection SECOND.
 */
export async function undoVocabularyKnowledgeState(
  id: string,
  direction: KnowledgeDimension,
  options: UndoVocabularyKnowledgeOptions,
): Promise<UndoVocabularyKnowledgeResult> {
  if (
    !isTrimmedId(id) ||
    !isKnowledgeDimension(direction) ||
    !options ||
    typeof options !== 'object' ||
    !isTrimmedId(options.targetReviewLogId) ||
    !isTrimmedId(options.operationId)
  ) {
    throw new VocabularyRepositoryError('Invalid undo parameters.')
  }

  const undoneAtIso = normalizeUndoTimestamp(options.now)
  const expectedOwner = buildExpectedOwner(
    id,
    direction,
    options.confirmedLegacyCardId,
  )

  return withStorageLock(
    (lockToken) => {
      try {
        const snapshotStorage = readStorageSnapshot(options.storage)
        const reviewLogOps =
          getInternalLockedCapability<ReviewLogLockedCapability>(
            lockToken,
            appendReviewLogs,
          )

        let allLogs: ReviewLogEntry[]
        try {
          allLogs = reviewLogOps.readAllUnlocked(lockToken, options.storage)
        } catch (error) {
          if (
            error instanceof ReviewLogRepositoryError &&
            error.cause instanceof ReviewChainConflictError
          ) {
            throw new VocabularyUndoError(error.message, 'chain-conflict', {
              cause: error,
            })
          }
          throw error
        }

        // 1. Global operation lookup across ALL cards and directions takes precedence
        const existingByOp = allLogs.find(
          (entry) => entry.undoOperationId === options.operationId,
        )
        if (existingByOp !== undefined) {
          if (
            existingByOp.vocabularyId !== id ||
            existingByOp.direction !== direction ||
            existingByOp.id !== options.targetReviewLogId
          ) {
            throw new VocabularyUndoError(
              `Undo operationId "${options.operationId}" is already bound to review "${existingByOp.id}" on "${existingByOp.vocabularyId}" (${existingByOp.direction}).`,
              'duplicate-operation-id',
            )
          }

          const item = snapshotStorage.items.find((entry) => entry.id === id)
          if (!item) {
            throw new VocabularyRepositoryError(
              'The vocabulary entry was not found.',
            )
          }

          const cardLogs = allLogs.filter(
            (entry) =>
              entry.vocabularyId === id && entry.direction === direction,
          )

          let activeOrdered: ReviewLogEntry[]
          let reconciled: ReturnType<typeof reconcileKnowledgeState>
          try {
            activeOrdered = validateCardReviewLogGroup(cardLogs).activeOrdered
            reconciled = reconcileKnowledgeState(
              item.knowledge[direction],
              cardLogs,
              expectedOwner,
            )
          } catch (error) {
            if (error instanceof ReviewChainConflictError) {
              throw new VocabularyUndoError(error.message, 'chain-conflict', {
                cause: error,
              })
            }
            throw error
          }

          const activeTail =
            activeOrdered.length > 0
              ? activeOrdered[activeOrdered.length - 1]
              : null
          const maxCardSequence = getMaxCardEventSequence(cardLogs)

          const isLatestCardEvent =
            existingByOp.undoneSequence !== undefined &&
            existingByOp.undoneSequence === maxCardSequence &&
            (activeTail ? activeTail.id : null) ===
              existingByOp.previousReviewLogId

          if (!isLatestCardEvent) {
            throw new VocabularyUndoError(
              `Undo operation "${options.operationId}" for review "${options.targetReviewLogId}" is stale because newer card events exist.`,
              'stale-undo-operation',
            )
          }

          if (
            !areKnowledgeStatesEqual(
              reconciled.knowledgeState ?? null,
              existingByOp.previousKnowledgeState,
            )
          ) {
            throw new VocabularyUndoError(
              `Undo operation "${options.operationId}" cannot be reused: card state no longer matches the restored snapshot of "${options.targetReviewLogId}".`,
              'stale-undo-operation',
            )
          }

          const restoredState = existingByOp.previousKnowledgeState
            ? structuredClone(existingByOp.previousKnowledgeState)
            : null

          if (reconciled.status === 'up-to-date') {
            return {
              status: 'duplicate-operation',
              operationId: options.operationId,
              targetReviewLogId: options.targetReviewLogId,
              item: cloneVocabularyItem(item),
              undoneLogEntry: structuredClone(existingByOp),
              restoredKnowledgeState: restoredState,
            }
          }

          // Projection lagged behind committed Undo WAL -> repair Vocabulary ONLY (zero ReviewLog writes)
          const writableStorage = loadAndMigrateStorageUnlocked(
            lockToken,
            options.storage,
          )
          const writableItem =
            writableStorage.items.find((entry) => entry.id === id) ?? item
          const repairedItem = buildUpdatedItemWithKnowledge(
            writableItem,
            direction,
            restoredState,
          )

          writeVocabularyStorageUnlocked(
            lockToken,
            {
              version: CURRENT_VOCABULARY_STORAGE_VERSION,
              items: writableStorage.items.map((entry) =>
                entry.id === id ? repairedItem : entry,
              ),
            },
            options.storage,
          )

          return {
            status: 'recovered',
            operationId: options.operationId,
            targetReviewLogId: options.targetReviewLogId,
            item: cloneVocabularyItem(repairedItem),
            undoneLogEntry: structuredClone(existingByOp),
            restoredKnowledgeState: restoredState,
          }
        }

        // 2. New Undo request path
        const item = snapshotStorage.items.find((entry) => entry.id === id)
        if (!item) {
          throw new VocabularyRepositoryError(
            'The vocabulary entry was not found.',
          )
        }

        const cardLogs = allLogs.filter(
          (entry) =>
            entry.vocabularyId === id && entry.direction === direction,
        )

        let reconciled: ReturnType<typeof reconcileKnowledgeState>
        try {
          reconciled = reconcileKnowledgeState(
            item.knowledge[direction],
            cardLogs,
            expectedOwner,
          )
        } catch (error) {
          if (error instanceof ReviewChainConflictError) {
            throw new VocabularyUndoError(error.message, 'chain-conflict', {
              cause: error,
            })
          }
          throw error
        }

        const undoPlan = resolveUndoKnowledgeState(
          reconciled.knowledgeState,
          cardLogs,
          options.targetReviewLogId,
          expectedOwner,
        )

        if (undoPlan.status === 'nothing-to-undo') {
          throw new VocabularyUndoError(
            `Cannot undo review "${options.targetReviewLogId}": no active review operation exists for "${id}" (${direction}).`,
            'nothing-to-undo',
          )
        }

        if (undoPlan.status === 'undo-target-conflict') {
          throw new VocabularyUndoError(
            `Cannot undo review "${undoPlan.targetReviewLogId}": active review tail is "${undoPlan.activeTailLogId ?? 'none'}".`,
            'undo-target-conflict',
          )
        }

        if (undoPlan.status === 'chain-conflict') {
          throw new VocabularyUndoError(undoPlan.message, 'chain-conflict', {
            cause: new ReviewChainConflictError(
              undoPlan.message,
              undoPlan.reason,
            ),
          })
        }

        // 3. WAL write FIRST: persist undoneAt, undoneSequence, and undoOperationId atomically
        const { undoneEntry } = reviewLogOps.markTailUndoneUnlocked(
          lockToken,
          {
            vocabularyId: id,
            direction,
            targetReviewLogId: options.targetReviewLogId,
            undoOperationId: options.operationId,
            undoneAt: undoneAtIso,
          },
          options.storage,
        )

        if (undoneEntry.id !== undoPlan.undoneLogId) {
          throw new VocabularyRepositoryError(
            `Undo WAL target mismatch: expected "${undoPlan.undoneLogId}", marked "${undoneEntry.id}".`,
          )
        }

        // 4. Projection write SECOND: restore previous KnowledgeState on Vocabulary
        const writableStorage = loadAndMigrateStorageUnlocked(
          lockToken,
          options.storage,
        )
        const writableItem =
          writableStorage.items.find((entry) => entry.id === id) ?? item
        const updatedItem = buildUpdatedItemWithKnowledge(
          writableItem,
          direction,
          undoPlan.restoredKnowledgeState,
        )

        writeVocabularyStorageUnlocked(
          lockToken,
          {
            version: CURRENT_VOCABULARY_STORAGE_VERSION,
            items: writableStorage.items.map((entry) =>
              entry.id === id ? updatedItem : entry,
            ),
          },
          options.storage,
        )

        return {
          status: 'completed',
          operationId: options.operationId,
          targetReviewLogId: options.targetReviewLogId,
          item: cloneVocabularyItem(updatedItem),
          undoneLogEntry: undoneEntry,
          restoredKnowledgeState: undoPlan.restoredKnowledgeState,
        }
      } catch (error) {
        wrapRepositoryError(error, 'Unable to undo vocabulary review.')
      }
    },
    { lockManager: options.lockManager },
  )
}

/**
 * Heals a card's `Vocabulary` projection against committed `ReviewLog` WAL entries
 * (recovering from crashes after either a Review WAL write or an Undo WAL write).
 */
export async function reconcileVocabularyKnowledgeState(
  id: string,
  direction: KnowledgeDimension,
  options?: ReconcileVocabularyKnowledgeOptions,
): Promise<ReconcileVocabularyKnowledgeResult> {
  if (!isTrimmedId(id) || !isKnowledgeDimension(direction)) {
    throw new VocabularyRepositoryError('Invalid reconciliation parameters.')
  }

  return withStorageLock(
    (lockToken) => {
      try {
        const currentStorage = loadAndMigrateStorageUnlocked(
          lockToken,
          options?.storage,
        )
        const item = currentStorage.items.find((entry) => entry.id === id)
        if (!item) {
          throw new VocabularyRepositoryError(
            'The vocabulary entry was not found.',
          )
        }

        const reviewLogOps =
          getInternalLockedCapability<ReviewLogLockedCapability>(
            lockToken,
            appendReviewLogs,
          )
        const allLogs = reviewLogOps.readAllUnlocked(
          lockToken,
          options?.storage,
        )
        const cardLogs = allLogs.filter(
          (entry) =>
            entry.vocabularyId === id && entry.direction === direction,
        )

        const expectedOwner = buildExpectedOwner(
          id,
          direction,
          options?.confirmedLegacyCardId,
        )
        const reconciled = reconcileKnowledgeState(
          item.knowledge[direction],
          cardLogs,
          expectedOwner,
        )

        if (reconciled.status === 'up-to-date') {
          return {
            status: 'up-to-date',
            item: cloneVocabularyItem(item),
            appliedLogIds: [],
          }
        }

        const updatedItem = buildUpdatedItemWithKnowledge(
          item,
          direction,
          reconciled.knowledgeState ?? null,
        )

        writeVocabularyStorageUnlocked(
          lockToken,
          {
            version: CURRENT_VOCABULARY_STORAGE_VERSION,
            items: currentStorage.items.map((entry) =>
              entry.id === id ? updatedItem : entry,
            ),
          },
          options?.storage,
        )

        return {
          status: 'reconciled',
          item: cloneVocabularyItem(updatedItem),
          appliedLogIds: reconciled.appliedLogIds,
        }
      } catch (error) {
        wrapRepositoryError(error, 'Unable to reconcile vocabulary state.')
      }
    },
    { lockManager: options?.lockManager },
  )
}
