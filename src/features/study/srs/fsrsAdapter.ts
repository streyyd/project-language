import {
  DEFAULT_MAXIMUM_INTERVAL,
  Rating,
  State,
  dateChrono,
  defaultGraduatingInterval,
  defaultLearningSteps,
  defaultRelearningSteps,
  defineScheduler,
  type DefaultSchedulerCard,
  type Grade,
  type StepUnit,
} from 'ts-fsrs'
import {
  schedulerDesiredRetentionMiddleware,
  schedulerFuzzingMiddleware,
  schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware,
  schedulerMonotonicIntervalMiddleware,
  schedulerScheduledDaysMiddleware,
  schedulerStatsMiddleware,
} from 'ts-fsrs/middlewares'
import {
  FSRS7Model,
  checkFSRS7Parameters,
  migrateFSRS7Parameters,
} from 'ts-fsrs/models/fsrs-7'
import {
  SRS_RATINGS,
  isCanonicalUtcTimestamp,
  isFsrsPersistedState,
  isKnowledgeDimension,
  isKnowledgeState,
  isReviewLogEntry,
  isSrsRating,
  isTrimmedId,
  type FsrsPersistedState,
  type KnowledgeDimension,
  type KnowledgeState,
  type ReviewLogEntry,
  type SrsCardState,
  type SrsRating,
} from '../../../domain/srs'

export type FsrsSchedulerCard = DefaultSchedulerCard<'FSRS-7'>

export type FsrsAdapterErrorReason =
  | 'invalid-timestamp'
  | 'invalid-card-id'
  | 'invalid-rating'
  | 'invalid-direction'
  | 'invalid-config'
  | 'invalid-persisted-state'
  | 'invalid-scheduler-card'
  | 'invalid-knowledge-state'
  | 'invalid-operation-input'
  | 'card-id-mismatch'
  | 'review-time-before-last-review'
  | 'output-validation-failed'
  | 'scheduler-execution-failed'

export class FsrsAdapterError extends Error {
  readonly reason: FsrsAdapterErrorReason

  constructor(
    message: string,
    reason: FsrsAdapterErrorReason,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'FsrsAdapterError'
    this.reason = reason
  }
}

export interface FsrsAdapterConfig {
  readonly weights?: readonly number[]
  readonly desiredRetention?: number
  readonly maximumInterval?: number
  readonly enableShortTerm?: boolean
  readonly learningSteps?: readonly StepUnit[]
  readonly relearningSteps?: readonly StepUnit[]
  readonly graduatingInterval?: number
  readonly allowModelOverride?: boolean
  readonly enableFuzz?: boolean
  readonly clearStatsOnForget?: boolean
}

export interface FsrsRatingPreview {
  readonly rating: SrsRating
  readonly dueAt: string
  readonly scheduledDays: number
  readonly intervalMs: number
  readonly nextState: SrsCardState
  readonly nextFsrsState: FsrsPersistedState
}

export type FsrsPreviewMap = Readonly<Record<SrsRating, FsrsRatingPreview>>

export interface CreateInitialCardOptions {
  readonly now: Date | string
  readonly cardId?: string
  readonly vocabularyId?: string
  readonly direction?: KnowledgeDimension
}

export interface PreviewCardOptions {
  readonly now: Date | string
  readonly previousKnowledgeState?: KnowledgeState | null
  readonly vocabularyId?: string
  readonly direction?: KnowledgeDimension
  readonly cardId?: string
}

export interface ReviewCardOptions {
  readonly operationId: string
  readonly vocabularyId: string
  readonly direction?: KnowledgeDimension
  readonly rating: SrsRating
  readonly now: Date | string
  readonly previousKnowledgeState?: KnowledgeState | null
  readonly cardId?: string
}

export interface ReviewCardResult {
  readonly nextKnowledgeState: KnowledgeState
  readonly reviewLogEntry: ReviewLogEntry
  readonly elapsedDays: number
}

const MS_PER_DAY = 86_400_000
const DEFAULT_DIRECTION: KnowledgeDimension = 'recall'
const DEFAULT_DESIRED_RETENTION = 0.9

const CARD_STATE_TO_TS_FSRS: Readonly<Record<SrsCardState, State>> = {
  new: State.New,
  learning: State.Learning,
  review: State.Review,
  relearning: State.Relearning,
}

const TS_FSRS_TO_CARD_STATE: Readonly<Record<State, SrsCardState>> = {
  [State.New]: 'new',
  [State.Learning]: 'learning',
  [State.Review]: 'review',
  [State.Relearning]: 'relearning',
}

const RATING_TO_TS_FSRS: Readonly<Record<SrsRating, Grade>> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
}

const TS_FSRS_TO_RATING: Readonly<Record<Grade, SrsRating>> = {
  [Rating.Again]: 'again',
  [Rating.Hard]: 'hard',
  [Rating.Good]: 'good',
  [Rating.Easy]: 'easy',
}

/**
 * Exact middleware pipeline order matching `DefaultScheduler({ version: 'FSRS-7' })`
 * in `ts-fsrs@6.0.1` using only public package exports.
 */
const fsrs7SchedulerDefinition = defineScheduler({
  model: FSRS7Model,
  chrono: dateChrono,
}).use(
  schedulerDesiredRetentionMiddleware,
  schedulerFuzzingMiddleware,
  schedulerStatsMiddleware,
  schedulerScheduledDaysMiddleware,
  schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware,
  schedulerMonotonicIntervalMiddleware,
)

type Fsrs7SchedulerInstance = ReturnType<typeof fsrs7SchedulerDefinition.create>

let defaultSchedulerInstance: Fsrs7SchedulerInstance | null = null

function createSchedulerInstance(
  config?: FsrsAdapterConfig,
): Fsrs7SchedulerInstance {
  try {
    const enableShortTerm = config?.enableShortTerm ?? true
    const learningSteps = config?.learningSteps
      ? Array.from(config.learningSteps)
      : Array.from(defaultLearningSteps)
    const relearningSteps = config?.relearningSteps
      ? Array.from(config.relearningSteps)
      : Array.from(defaultRelearningSteps)
    const weights = checkFSRS7Parameters(
      migrateFSRS7Parameters(
        config?.weights ? Array.from(config.weights) : undefined,
      ),
    )

    return fsrs7SchedulerDefinition.create({
      config: {
        fractionalDays: true,
        weights,
        enableShortTerm,
        desiredRetention:
          config?.desiredRetention ?? DEFAULT_DESIRED_RETENTION,
        learningSteps,
        relearningSteps,
        graduatingInterval:
          config?.graduatingInterval ?? defaultGraduatingInterval,
        allowModelOverride: config?.allowModelOverride ?? true,
        enableFuzz: config?.enableFuzz ?? false,
        maximumInterval: config?.maximumInterval ?? DEFAULT_MAXIMUM_INTERVAL,
        clearStatsOnForget: config?.clearStatsOnForget,
      },
    })
  } catch (error) {
    throw new FsrsAdapterError(
      'Invalid FSRS-7 scheduler configuration.',
      'invalid-config',
      { cause: error },
    )
  }
}

function getScheduler(config?: FsrsAdapterConfig): Fsrs7SchedulerInstance {
  if (config !== undefined) {
    return createSchedulerInstance(config)
  }

  if (defaultSchedulerInstance === null) {
    defaultSchedulerInstance = createSchedulerInstance()
  }

  return defaultSchedulerInstance
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseAdapterTimestamp(
  input: Date | string,
  fieldLabel = 'timestamp',
): Date {
  let ms: number

  if (input instanceof Date) {
    ms = input.getTime()
    if (!Number.isFinite(ms)) {
      throw new FsrsAdapterError(
        `Invalid ${fieldLabel}: Date value is NaN.`,
        'invalid-timestamp',
      )
    }

    const iso = input.toISOString()
    if (!isCanonicalUtcTimestamp(iso)) {
      throw new FsrsAdapterError(
        `Invalid ${fieldLabel}: Date "${iso}" is outside canonical 4-digit UTC range.`,
        'invalid-timestamp',
      )
    }
  } else if (typeof input === 'string') {
    if (!isCanonicalUtcTimestamp(input)) {
      throw new FsrsAdapterError(
        `Invalid ${fieldLabel}: expected canonical UTC ISO-8601 format (YYYY-MM-DDTHH:mm:ss.sssZ).`,
        'invalid-timestamp',
      )
    }
    ms = Date.parse(input)
  } else {
    throw new FsrsAdapterError(
      `Invalid ${fieldLabel}: expected a Date or canonical UTC ISO-8601 string.`,
      'invalid-timestamp',
    )
  }

  if (ms === 0) {
    throw new FsrsAdapterError(
      `Invalid ${fieldLabel}: epoch-zero timestamp (1970-01-01T00:00:00.000Z) is not supported by FSRS.`,
      'invalid-timestamp',
    )
  }

  return new Date(ms)
}

function resolveDirection(
  direction: KnowledgeDimension | undefined,
): KnowledgeDimension {
  const resolved = direction ?? DEFAULT_DIRECTION
  if (!isKnowledgeDimension(resolved)) {
    throw new FsrsAdapterError(
      `Invalid learning direction "${String(direction)}".`,
      'invalid-direction',
    )
  }
  return resolved
}

export function buildDefaultCardId(
  vocabularyId: string,
  direction: KnowledgeDimension = DEFAULT_DIRECTION,
): string {
  if (!isTrimmedId(vocabularyId)) {
    throw new FsrsAdapterError(
      'Invalid vocabularyId: expected a non-empty trimmed string.',
      'invalid-operation-input',
    )
  }
  const resolvedDirection = resolveDirection(direction)
  return `${vocabularyId}:${resolvedDirection}`
}

function extractValidatedFsrsState(
  state: KnowledgeState | FsrsPersistedState | null | undefined,
): FsrsPersistedState | null {
  if (state === null || state === undefined) {
    return null
  }

  if (!isRecord(state)) {
    throw new FsrsAdapterError(
      'Invalid state: expected a KnowledgeState or FsrsPersistedState object.',
      'invalid-knowledge-state',
    )
  }

  if ('algorithm' in state || 'cardId' in state) {
    if (!isFsrsPersistedState(state)) {
      throw new FsrsAdapterError(
        'Invalid persisted FSRS-7 card state.',
        'invalid-persisted-state',
      )
    }
    return state
  }

  if (!isKnowledgeState(state)) {
    throw new FsrsAdapterError(
      'Invalid vocabulary KnowledgeState.',
      'invalid-knowledge-state',
    )
  }

  return state.fsrs ?? null
}

/**
 * Converts a Project Language `FsrsPersistedState` into a `ts-fsrs@6.0.1`
 * `DefaultSchedulerCard<'FSRS-7'>` without mutating the input.
 */
export function toSchedulerCard(
  persisted: FsrsPersistedState,
): FsrsSchedulerCard {
  if (!isFsrsPersistedState(persisted)) {
    throw new FsrsAdapterError(
      'Invalid persisted FSRS-7 card state.',
      'invalid-persisted-state',
    )
  }

  const dueDate = parseAdapterTimestamp(persisted.dueAt, 'dueAt')
  const lastReviewDate =
    persisted.lastReviewedAt !== null
      ? parseAdapterTimestamp(persisted.lastReviewedAt, 'lastReviewedAt')
      : null

  return {
    cardId: persisted.cardId,
    state: CARD_STATE_TO_TS_FSRS[persisted.state],
    scheduleStatus: persisted.scheduleStatus,
    dueAt: dueDate,
    lastReviewAt: lastReviewDate,
    stability: persisted.stability,
    stabilityFast: persisted.stabilityFast,
    difficulty: persisted.difficulty,
    scheduledDays: persisted.scheduledDays,
    learningStep: persisted.learningStep,
    reps: persisted.reps,
    lapses: persisted.lapses,
  }
}

/**
 * Converts a `ts-fsrs@6.0.1` `DefaultSchedulerCard<'FSRS-7'>` into a validated
 * Project Language `FsrsPersistedState` without mutating the input.
 */
export function fromSchedulerCard(
  card: FsrsSchedulerCard,
): FsrsPersistedState {
  if (!isRecord(card)) {
    throw new FsrsAdapterError(
      'Invalid scheduler card: expected an object.',
      'invalid-scheduler-card',
    )
  }

  const mappedState = TS_FSRS_TO_CARD_STATE[card.state]
  if (mappedState === undefined) {
    throw new FsrsAdapterError(
      `Invalid scheduler card state "${String(card.state)}".`,
      'invalid-scheduler-card',
    )
  }

  const normalizedCardId =
    typeof card.cardId === 'number' && Number.isFinite(card.cardId)
      ? String(card.cardId)
      : card.cardId

  if (!isTrimmedId(normalizedCardId)) {
    throw new FsrsAdapterError(
      'Invalid scheduler cardId: expected a non-empty trimmed identifier.',
      'invalid-scheduler-card',
    )
  }

  if (!(card.dueAt instanceof Date)) {
    throw new FsrsAdapterError(
      'Invalid scheduler card dueAt: expected a Date instance.',
      'invalid-scheduler-card',
    )
  }
  const dueDate = parseAdapterTimestamp(card.dueAt, 'card.dueAt')

  let lastReviewedIso: string | null = null
  if (card.lastReviewAt !== null && card.lastReviewAt !== undefined) {
    if (!(card.lastReviewAt instanceof Date)) {
      throw new FsrsAdapterError(
        'Invalid scheduler card lastReviewAt: expected Date or null.',
        'invalid-scheduler-card',
      )
    }
    lastReviewedIso = parseAdapterTimestamp(
      card.lastReviewAt,
      'card.lastReviewAt',
    ).toISOString()
  }

  const persisted: FsrsPersistedState = {
    algorithm: 'fsrs-7',
    cardId: normalizedCardId,
    state: mappedState,
    scheduleStatus: card.scheduleStatus,
    dueAt: dueDate.toISOString(),
    lastReviewedAt: lastReviewedIso,
    stability: card.stability,
    stabilityFast: card.stabilityFast,
    difficulty: card.difficulty,
    scheduledDays: card.scheduledDays,
    learningStep: card.learningStep,
    reps: card.reps,
    lapses: card.lapses,
  }

  if (!isFsrsPersistedState(persisted)) {
    throw new FsrsAdapterError(
      'Converted scheduler card failed FsrsPersistedState validation.',
      'invalid-scheduler-card',
    )
  }

  return persisted
}

/**
 * Creates a brand-new FSRS-7 card exclusively via `scheduler.newCard()`.
 */
export function createInitialFsrsCard(
  options: CreateInitialCardOptions,
  config?: FsrsAdapterConfig,
): FsrsPersistedState {
  if (!isRecord(options)) {
    throw new FsrsAdapterError(
      'Invalid createInitialFsrsCard options.',
      'invalid-operation-input',
    )
  }

  const parsedNow = parseAdapterTimestamp(options.now, 'now')
  const direction = resolveDirection(options.direction)

  let resolvedCardId: string | undefined
  if (options.cardId !== undefined) {
    if (!isTrimmedId(options.cardId)) {
      throw new FsrsAdapterError(
        'Invalid cardId: expected a non-empty trimmed string.',
        'invalid-card-id',
      )
    }
    resolvedCardId = options.cardId
  } else if (options.vocabularyId !== undefined) {
    resolvedCardId = buildDefaultCardId(options.vocabularyId, direction)
  }

  const scheduler = getScheduler(config)

  try {
    const rawCard = scheduler.newCard({
      now: parsedNow,
      ...(resolvedCardId !== undefined ? { cardId: resolvedCardId } : {}),
    })
    return fromSchedulerCard(rawCard)
  } catch (error) {
    if (error instanceof FsrsAdapterError) {
      throw error
    }
    throw new FsrsAdapterError(
      'Failed to initialize new FSRS-7 card.',
      'scheduler-execution-failed',
      { cause: error },
    )
  }
}

/**
 * Calculates elapsed fractional UTC days since the card's last FSRS review.
 * Returns `0` for unreviewed or `'new'` cards; throws `review-time-before-last-review`
 * if `now` is earlier than `lastReviewedAt`.
 */
export function calculateElapsedDays(
  previousState: KnowledgeState | FsrsPersistedState | null | undefined,
  now: Date | string,
): number {
  const parsedNow = parseAdapterTimestamp(now, 'now')
  const fsrs = extractValidatedFsrsState(previousState)

  if (fsrs === null || fsrs.state === 'new' || fsrs.lastReviewedAt === null) {
    return 0
  }

  const lastReviewedDate = parseAdapterTimestamp(
    fsrs.lastReviewedAt,
    'lastReviewedAt',
  )
  const deltaMs = parsedNow.getTime() - lastReviewedDate.getTime()

  if (deltaMs < 0) {
    throw new FsrsAdapterError(
      `Review timestamp (${parsedNow.toISOString()}) cannot be earlier than lastReviewedAt (${lastReviewedDate.toISOString()}).`,
      'review-time-before-last-review',
    )
  }

  return deltaMs / MS_PER_DAY
}

/**
 * Clamps a live system clock timestamp so negative clock drift (e.g. NTP adjustment)
 * never produces a timestamp earlier than the card's `lastReviewedAt`.
 */
export function clampReviewTimestampToLastReview(
  previousState: KnowledgeState | FsrsPersistedState | null | undefined,
  now: Date | string,
): Date {
  const parsedNow = parseAdapterTimestamp(now, 'now')
  const fsrs = extractValidatedFsrsState(previousState)

  if (fsrs === null || fsrs.state === 'new' || fsrs.lastReviewedAt === null) {
    return parsedNow
  }

  const lastReviewedDate = parseAdapterTimestamp(
    fsrs.lastReviewedAt,
    'lastReviewedAt',
  )

  return new Date(Math.max(parsedNow.getTime(), lastReviewedDate.getTime()))
}

function resolveInputSchedulerCard(params: {
  scheduler: Fsrs7SchedulerInstance
  previousKnowledgeState: KnowledgeState | null | undefined
  parsedNow: Date
  explicitCardId?: string
  vocabularyId?: string
  direction: KnowledgeDimension
}): {
  schedulerCard: FsrsSchedulerCard
  elapsedDays: number
} {
  const {
    scheduler,
    previousKnowledgeState,
    parsedNow,
    explicitCardId,
    vocabularyId,
    direction,
  } = params

  if (explicitCardId !== undefined && !isTrimmedId(explicitCardId)) {
    throw new FsrsAdapterError(
      'Invalid cardId: expected a non-empty trimmed string.',
      'invalid-card-id',
    )
  }

  if (vocabularyId !== undefined && !isTrimmedId(vocabularyId)) {
    throw new FsrsAdapterError(
      'Invalid vocabularyId: expected a non-empty trimmed string.',
      'invalid-operation-input',
    )
  }

  if (
    previousKnowledgeState !== null &&
    previousKnowledgeState !== undefined &&
    !isKnowledgeState(previousKnowledgeState)
  ) {
    throw new FsrsAdapterError(
      'Invalid previousKnowledgeState.',
      'invalid-knowledge-state',
    )
  }

  const existingFsrs = previousKnowledgeState?.fsrs
  if (existingFsrs !== undefined) {
    if (explicitCardId !== undefined && explicitCardId !== existingFsrs.cardId) {
      throw new FsrsAdapterError(
        `Explicit cardId "${explicitCardId}" does not match existing cardId "${existingFsrs.cardId}".`,
        'card-id-mismatch',
      )
    }

    const elapsedDays = calculateElapsedDays(existingFsrs, parsedNow)
    const schedulerCard = toSchedulerCard(existingFsrs)
    return { schedulerCard, elapsedDays }
  }

  const initialCardId =
    explicitCardId ??
    (vocabularyId !== undefined
      ? buildDefaultCardId(vocabularyId, direction)
      : undefined)

  const schedulerCard = scheduler.newCard({
    now: parsedNow,
    ...(initialCardId !== undefined ? { cardId: initialCardId } : {}),
  })

  return { schedulerCard, elapsedDays: 0 }
}

/**
 * Computes FSRS-7 scheduling previews for all four ratings (`again`, `hard`, `good`, `easy`)
 * without mutating any input object.
 */
export function previewCardRatings(
  options: PreviewCardOptions,
  config?: FsrsAdapterConfig,
): FsrsPreviewMap {
  if (!isRecord(options)) {
    throw new FsrsAdapterError(
      'Invalid previewCardRatings options.',
      'invalid-operation-input',
    )
  }

  const parsedNow = parseAdapterTimestamp(options.now, 'now')
  const direction = resolveDirection(options.direction)
  const scheduler = getScheduler(config)

  const { schedulerCard } = resolveInputSchedulerCard({
    scheduler,
    previousKnowledgeState: options.previousKnowledgeState,
    parsedNow,
    explicitCardId: options.cardId,
    vocabularyId: options.vocabularyId,
    direction,
  })

  const previews: Partial<Record<SrsRating, FsrsRatingPreview>> = {}

  try {
    for (const item of scheduler.preview({
      card: schedulerCard,
      now: parsedNow,
    })) {
      const rating = TS_FSRS_TO_RATING[item.grade]
      if (rating === undefined) {
        throw new FsrsAdapterError(
          `Unexpected preview grade "${String(item.grade)}".`,
          'output-validation-failed',
        )
      }

      const nextFsrsState = fromSchedulerCard(item.card)
      const intervalMs = Math.max(
        0,
        item.card.dueAt.getTime() - parsedNow.getTime(),
      )

      previews[rating] = {
        rating,
        dueAt: nextFsrsState.dueAt,
        scheduledDays: nextFsrsState.scheduledDays,
        intervalMs,
        nextState: nextFsrsState.state,
        nextFsrsState,
      }
    }
  } catch (error) {
    if (error instanceof FsrsAdapterError) {
      throw error
    }
    throw new FsrsAdapterError(
      'Failed to compute FSRS-7 rating previews.',
      'scheduler-execution-failed',
      { cause: error },
    )
  }

  for (const rating of SRS_RATINGS) {
    if (previews[rating] === undefined) {
      throw new FsrsAdapterError(
        `Missing preview outcome for rating "${rating}".`,
        'output-validation-failed',
      )
    }
  }

  return previews as FsrsPreviewMap
}

/**
 * Executes an FSRS-7 review for the selected rating and returns validated,
 * immutable `nextKnowledgeState` and self-contained `reviewLogEntry` objects.
 */
export function reviewCard(
  options: ReviewCardOptions,
  config?: FsrsAdapterConfig,
): ReviewCardResult {
  if (!isRecord(options)) {
    throw new FsrsAdapterError(
      'Invalid reviewCard options.',
      'invalid-operation-input',
    )
  }

  if (!isTrimmedId(options.operationId)) {
    throw new FsrsAdapterError(
      'Invalid operationId: expected a non-empty trimmed string.',
      'invalid-operation-input',
    )
  }

  if (!isTrimmedId(options.vocabularyId)) {
    throw new FsrsAdapterError(
      'Invalid vocabularyId: expected a non-empty trimmed string.',
      'invalid-operation-input',
    )
  }

  if (!isSrsRating(options.rating)) {
    throw new FsrsAdapterError(
      `Invalid SRS rating "${String(options.rating)}".`,
      'invalid-rating',
    )
  }

  const parsedNow = parseAdapterTimestamp(options.now, 'now')
  const direction = resolveDirection(options.direction)
  const scheduler = getScheduler(config)

  const { schedulerCard, elapsedDays } = resolveInputSchedulerCard({
    scheduler,
    previousKnowledgeState: options.previousKnowledgeState,
    parsedNow,
    explicitCardId: options.cardId,
    vocabularyId: options.vocabularyId,
    direction,
  })

  const previousSnapshot: KnowledgeState | null =
    options.previousKnowledgeState !== null &&
    options.previousKnowledgeState !== undefined
      ? structuredClone(options.previousKnowledgeState)
      : null

  if (
    previousSnapshot?.lastReviewLogId !== undefined &&
    previousSnapshot.lastReviewLogId === options.operationId
  ) {
    throw new FsrsAdapterError(
      `Operation id "${options.operationId}" matches previousKnowledgeState.lastReviewLogId.`,
      'invalid-operation-input',
    )
  }

  let reviewedCard: FsrsSchedulerCard
  try {
    const outcome = scheduler.review({
      card: schedulerCard,
      grade: RATING_TO_TS_FSRS[options.rating],
      now: parsedNow,
    })
    reviewedCard = outcome.card
  } catch (error) {
    if (error instanceof FsrsAdapterError) {
      throw error
    }
    throw new FsrsAdapterError(
      'Failed to execute FSRS-7 card review.',
      'scheduler-execution-failed',
      { cause: error },
    )
  }

  const nextFsrsState = fromSchedulerCard(reviewedCard)
  const reviewedAtIso = parsedNow.toISOString()
  const isAgain = options.rating === 'again'

  const nextKnowledgeState: KnowledgeState = {
    correctCount: (previousSnapshot?.correctCount ?? 0) + (isAgain ? 0 : 1),
    incorrectCount: (previousSnapshot?.incorrectCount ?? 0) + (isAgain ? 1 : 0),
    lastReviewedAt: reviewedAtIso,
    lastReviewLogId: options.operationId,
    fsrs: nextFsrsState,
  }

  if (!isKnowledgeState(nextKnowledgeState)) {
    throw new FsrsAdapterError(
      'Generated nextKnowledgeState failed domain validation.',
      'output-validation-failed',
    )
  }

  const reviewLogEntry: ReviewLogEntry = {
    id: options.operationId,
    vocabularyId: options.vocabularyId,
    direction,
    previousReviewLogId: previousSnapshot?.lastReviewLogId ?? null,
    rating: options.rating,
    reviewedAt: reviewedAtIso,
    elapsedDays,
    previousKnowledgeState: previousSnapshot,
    nextKnowledgeState: structuredClone(nextKnowledgeState),
  }

  if (!isReviewLogEntry(reviewLogEntry)) {
    throw new FsrsAdapterError(
      'Generated reviewLogEntry failed domain validation.',
      'output-validation-failed',
    )
  }

  return {
    nextKnowledgeState,
    reviewLogEntry,
    elapsedDays,
  }
}
