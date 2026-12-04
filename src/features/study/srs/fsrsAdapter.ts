import {
  ConvertStepUnitToMinutes,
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
  isNewReviewLogEntry,
  isSafeNonNegativeInteger,
  isSrsRating,
  isSrsScheduleStatus,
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
  | 'card-vocabulary-mismatch'
  | 'card-direction-mismatch'
  | 'unverified-card-ownership'
  | 'timestamp-mismatch'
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

/**
 * Atomic ownership metadata binding an FSRS card to a vocabulary item and learning direction.
 */
export interface FsrsCardOwnership {
  readonly vocabularyId: string
  readonly direction: KnowledgeDimension
}

/**
 * Explicit caller attestation required when previewing or reviewing a legacy/unbound
 * FSRS card (`vocabularyId === undefined` and `direction === undefined`).
 */
export interface ConfirmedLegacyCardOwner {
  readonly vocabularyId: string
  readonly direction: KnowledgeDimension
  readonly cardId: string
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
  readonly confirmedOwner?: ConfirmedLegacyCardOwner
}

export interface ReviewCardOptions {
  readonly operationId: string
  readonly vocabularyId: string
  readonly direction?: KnowledgeDimension
  readonly rating: SrsRating
  readonly now: Date | string
  readonly previousKnowledgeState?: KnowledgeState | null
  readonly cardId?: string
  readonly confirmedOwner?: ConfirmedLegacyCardOwner
}

export interface ReviewCardResult {
  readonly nextKnowledgeState: KnowledgeState
  readonly reviewLogEntry: ReviewLogEntry
  readonly elapsedDays: number
}

const MS_PER_DAY = 86_400_000
const MINUTES_PER_DAY = 1_440
const FSRS7_WEIGHT_COUNT = 34
const DEFAULT_DIRECTION: KnowledgeDimension = 'recall'
const DEFAULT_DESIRED_RETENTION = 0.9
const CANONICAL_STEP_UNIT_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)[mhd]$/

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validateDenseArray(value: unknown, fieldName: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new FsrsAdapterError(
      `Invalid FSRS-7 config "${fieldName}": expected an array.`,
      'invalid-config',
    )
  }

  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      throw new FsrsAdapterError(
        `Invalid FSRS-7 config "${fieldName}": sparse arrays are not allowed.`,
        'invalid-config',
      )
    }
  }

  return value
}

function validateStepList(value: unknown, fieldName: string): StepUnit[] {
  const rawSteps = validateDenseArray(value, fieldName)
  const validated: StepUnit[] = []

  for (let index = 0; index < rawSteps.length; index += 1) {
    const step = rawSteps[index]
    if (typeof step !== 'string' || !CANONICAL_STEP_UNIT_PATTERN.test(step)) {
      throw new FsrsAdapterError(
        `Invalid FSRS-7 config "${fieldName}[${index}]": expected a positive step string ending with "m", "h", or "d".`,
        'invalid-config',
      )
    }

    let minutes: number
    try {
      minutes = ConvertStepUnitToMinutes(step as StepUnit)
    } catch (error) {
      throw new FsrsAdapterError(
        `Invalid FSRS-7 config "${fieldName}[${index}]": invalid step duration "${step}".`,
        'invalid-config',
        { cause: error },
      )
    }

    if (
      !Number.isFinite(minutes) ||
      minutes <= 0 ||
      !Number.isFinite(minutes * 90_000) ||
      minutes / MINUTES_PER_DAY > DEFAULT_MAXIMUM_INTERVAL
    ) {
      throw new FsrsAdapterError(
        `Invalid FSRS-7 config "${fieldName}[${index}]": step duration "${step}" must be positive and within scheduler bounds.`,
        'invalid-config',
      )
    }

    validated.push(step as StepUnit)
  }

  return validated
}

interface NormalizedSchedulerConfig {
  readonly weights: number[]
  readonly desiredRetention: number
  readonly maximumInterval: number
  readonly enableShortTerm: boolean
  readonly learningSteps: StepUnit[]
  readonly relearningSteps: StepUnit[]
  readonly graduatingInterval: number
  readonly allowModelOverride: boolean
  readonly enableFuzz: boolean
  readonly clearStatsOnForget: boolean | undefined
}

const ALLOWED_CONFIG_KEYS = new Set<string>([
  'weights',
  'desiredRetention',
  'maximumInterval',
  'enableShortTerm',
  'learningSteps',
  'relearningSteps',
  'graduatingInterval',
  'allowModelOverride',
  'enableFuzz',
  'clearStatsOnForget',
])

function validateAndNormalizeConfig(
  config?: FsrsAdapterConfig,
): NormalizedSchedulerConfig {
  if (config !== undefined) {
    if (!isPlainObject(config)) {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 scheduler configuration: expected a plain object.',
        'invalid-config',
      )
    }

    if (Object.getOwnPropertySymbols(config).length > 0) {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 scheduler configuration: symbol properties are not allowed.',
        'invalid-config',
      )
    }

    for (const key of Object.keys(config)) {
      if (!ALLOWED_CONFIG_KEYS.has(key)) {
        throw new FsrsAdapterError(
          `Invalid FSRS-7 scheduler configuration: unknown option "${key}".`,
          'invalid-config',
        )
      }
    }
  }

  let weights: number[]
  if (config?.weights !== undefined) {
    const rawWeights = validateDenseArray(config.weights, 'weights')
    if (rawWeights.length !== FSRS7_WEIGHT_COUNT) {
      throw new FsrsAdapterError(
        `Invalid FSRS-7 config "weights": expected exactly ${FSRS7_WEIGHT_COUNT} finite numbers, received ${rawWeights.length}.`,
        'invalid-config',
      )
    }

    const copiedWeights: number[] = []
    for (let index = 0; index < rawWeights.length; index += 1) {
      const weight = rawWeights[index]
      if (typeof weight !== 'number' || !Number.isFinite(weight)) {
        throw new FsrsAdapterError(
          `Invalid FSRS-7 config "weights[${index}]": expected a finite number.`,
          'invalid-config',
        )
      }
      copiedWeights.push(weight)
    }

    try {
      weights = Array.from(checkFSRS7Parameters(copiedWeights))
    } catch (error) {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "weights": values are outside FSRS-7 model bounds.',
        'invalid-config',
        { cause: error },
      )
    }
  } else {
    weights = Array.from(checkFSRS7Parameters(migrateFSRS7Parameters(undefined)))
  }

  let desiredRetention = DEFAULT_DESIRED_RETENTION
  if (config?.desiredRetention !== undefined) {
    if (
      typeof config.desiredRetention !== 'number' ||
      !Number.isFinite(config.desiredRetention) ||
      config.desiredRetention <= 0 ||
      config.desiredRetention >= 1
    ) {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "desiredRetention": expected a finite number strictly between 0 and 1.',
        'invalid-config',
      )
    }
    desiredRetention = config.desiredRetention
  }

  let maximumInterval = DEFAULT_MAXIMUM_INTERVAL
  if (config?.maximumInterval !== undefined) {
    if (
      typeof config.maximumInterval !== 'number' ||
      !Number.isSafeInteger(config.maximumInterval) ||
      config.maximumInterval <= 0
    ) {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "maximumInterval": expected a positive safe integer.',
        'invalid-config',
      )
    }
    maximumInterval = config.maximumInterval
  }

  let enableShortTerm = true
  if (config?.enableShortTerm !== undefined) {
    if (typeof config.enableShortTerm !== 'boolean') {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "enableShortTerm": expected a boolean.',
        'invalid-config',
      )
    }
    enableShortTerm = config.enableShortTerm
  }

  const learningSteps =
    config?.learningSteps !== undefined
      ? validateStepList(config.learningSteps, 'learningSteps')
      : Array.from(defaultLearningSteps)

  const relearningSteps =
    config?.relearningSteps !== undefined
      ? validateStepList(config.relearningSteps, 'relearningSteps')
      : Array.from(defaultRelearningSteps)

  let graduatingInterval = defaultGraduatingInterval
  if (config?.graduatingInterval !== undefined) {
    if (
      typeof config.graduatingInterval !== 'number' ||
      !Number.isFinite(config.graduatingInterval) ||
      config.graduatingInterval <= 0 ||
      config.graduatingInterval > DEFAULT_MAXIMUM_INTERVAL
    ) {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "graduatingInterval": expected a positive finite number within maximum bounds.',
        'invalid-config',
      )
    }
    graduatingInterval = config.graduatingInterval
  }

  if (graduatingInterval > maximumInterval) {
    throw new FsrsAdapterError(
      `Invalid FSRS-7 config "graduatingInterval": (${graduatingInterval}) cannot exceed "maximumInterval" (${maximumInterval}).`,
      'invalid-config',
    )
  }

  let allowModelOverride = true
  if (config?.allowModelOverride !== undefined) {
    if (typeof config.allowModelOverride !== 'boolean') {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "allowModelOverride": expected a boolean.',
        'invalid-config',
      )
    }
    allowModelOverride = config.allowModelOverride
  }

  let enableFuzz = false
  if (config?.enableFuzz !== undefined) {
    if (typeof config.enableFuzz !== 'boolean') {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "enableFuzz": expected a boolean.',
        'invalid-config',
      )
    }
    enableFuzz = config.enableFuzz
  }

  let clearStatsOnForget: boolean | undefined
  if (config?.clearStatsOnForget !== undefined) {
    if (typeof config.clearStatsOnForget !== 'boolean') {
      throw new FsrsAdapterError(
        'Invalid FSRS-7 config "clearStatsOnForget": expected a boolean.',
        'invalid-config',
      )
    }
    clearStatsOnForget = config.clearStatsOnForget
  }

  return {
    weights,
    desiredRetention,
    maximumInterval,
    enableShortTerm,
    learningSteps,
    relearningSteps,
    graduatingInterval,
    allowModelOverride,
    enableFuzz,
    clearStatsOnForget,
  }
}

function createSchedulerInstance(
  config?: FsrsAdapterConfig,
): Fsrs7SchedulerInstance {
  const normalized = validateAndNormalizeConfig(config)

  try {
    return fsrs7SchedulerDefinition.create({
      config: {
        fractionalDays: true,
        weights: normalized.weights,
        enableShortTerm: normalized.enableShortTerm,
        desiredRetention: normalized.desiredRetention,
        learningSteps: normalized.learningSteps,
        relearningSteps: normalized.relearningSteps,
        graduatingInterval: normalized.graduatingInterval,
        allowModelOverride: normalized.allowModelOverride,
        enableFuzz: normalized.enableFuzz,
        maximumInterval: normalized.maximumInterval,
        clearStatsOnForget: normalized.clearStatsOnForget,
      },
    })
  } catch (error) {
    if (error instanceof FsrsAdapterError) {
      throw error
    }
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

function extractValidDateMs(input: Date, fieldLabel: string): number {
  let ms: number
  let iso: string

  try {
    const nativeMs = Date.prototype.getTime.call(input)
    const instanceMs = input.getTime()
    if (
      typeof nativeMs !== 'number' ||
      typeof instanceMs !== 'number' ||
      !Number.isFinite(nativeMs) ||
      !Number.isFinite(instanceMs) ||
      nativeMs !== instanceMs
    ) {
      throw new FsrsAdapterError(
        `Invalid ${fieldLabel}: Date value is NaN or tampered.`,
        'invalid-timestamp',
      )
    }

    const nativeIso = Date.prototype.toISOString.call(input)
    const instanceIso = input.toISOString()
    if (typeof instanceIso !== 'string' || instanceIso !== nativeIso) {
      throw new FsrsAdapterError(
        `Invalid ${fieldLabel}: Date serialization is inconsistent.`,
        'invalid-timestamp',
      )
    }

    ms = nativeMs
    iso = nativeIso
  } catch (error) {
    if (error instanceof FsrsAdapterError) {
      throw error
    }
    throw new FsrsAdapterError(
      `Invalid ${fieldLabel}: failed to read or serialize Date instance.`,
      'invalid-timestamp',
      { cause: error },
    )
  }

  if (!isCanonicalUtcTimestamp(iso)) {
    throw new FsrsAdapterError(
      `Invalid ${fieldLabel}: Date "${iso}" is outside canonical 4-digit UTC range.`,
      'invalid-timestamp',
    )
  }

  return ms
}

function parseAdapterTimestamp(
  input: Date | string,
  fieldLabel = 'timestamp',
): Date {
  let ms: number

  if (input instanceof Date) {
    ms = extractValidDateMs(input, fieldLabel)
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

function parseSchedulerCardDate(input: unknown, fieldLabel: string): Date {
  if (!(input instanceof Date)) {
    throw new FsrsAdapterError(
      `Invalid scheduler ${fieldLabel}: expected a Date instance.`,
      'invalid-scheduler-card',
    )
  }

  try {
    return parseAdapterTimestamp(input, fieldLabel)
  } catch (error) {
    throw new FsrsAdapterError(
      `Invalid scheduler ${fieldLabel}: Date failed validation.`,
      'invalid-scheduler-card',
      { cause: error },
    )
  }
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

function validateCardOwnership(
  ownership: FsrsCardOwnership,
  label = 'ownership',
): FsrsCardOwnership {
  if (
    !isRecord(ownership) ||
    !isTrimmedId(ownership.vocabularyId) ||
    !isKnowledgeDimension(ownership.direction)
  ) {
    throw new FsrsAdapterError(
      `Invalid ${label}: expected { vocabularyId, direction } with a trimmed vocabularyId and valid KnowledgeDimension.`,
      'invalid-operation-input',
    )
  }

  return {
    vocabularyId: ownership.vocabularyId,
    direction: ownership.direction,
  }
}

function validateConfirmedOwner(
  confirmedOwner: ConfirmedLegacyCardOwner,
): ConfirmedLegacyCardOwner {
  if (
    !isRecord(confirmedOwner) ||
    !isTrimmedId(confirmedOwner.vocabularyId) ||
    !isKnowledgeDimension(confirmedOwner.direction) ||
    !isTrimmedId(confirmedOwner.cardId)
  ) {
    throw new FsrsAdapterError(
      'Invalid confirmedOwner: expected { vocabularyId, direction, cardId } with valid trimmed identifiers and direction.',
      'invalid-operation-input',
    )
  }

  return {
    vocabularyId: confirmedOwner.vocabularyId,
    direction: confirmedOwner.direction,
    cardId: confirmedOwner.cardId,
  }
}

/**
 * Extracts validated `(vocabularyId, direction)` ownership metadata from a persisted
 * FSRS card, or `undefined` if the card is an unbound legacy/standalone card.
 */
export function extractCardOwnership(
  persisted: FsrsPersistedState,
): FsrsCardOwnership | undefined {
  if (!isFsrsPersistedState(persisted)) {
    throw new FsrsAdapterError(
      'Invalid persisted FSRS-7 card state.',
      'invalid-persisted-state',
    )
  }

  if (
    persisted.vocabularyId !== undefined &&
    persisted.direction !== undefined
  ) {
    return {
      vocabularyId: persisted.vocabularyId,
      direction: persisted.direction,
    }
  }

  return undefined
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

function validateKnowledgeStateInput(state: unknown): KnowledgeState {
  if (!isRecord(state)) {
    throw new FsrsAdapterError(
      'Invalid vocabulary KnowledgeState.',
      'invalid-knowledge-state',
    )
  }

  if (state.fsrs !== undefined) {
    if (!isFsrsPersistedState(state.fsrs)) {
      throw new FsrsAdapterError(
        'Invalid persisted FSRS-7 card state.',
        'invalid-persisted-state',
      )
    }

    const outerLastReviewedAt = state.lastReviewedAt
    const innerLastReviewedAt = state.fsrs.lastReviewedAt

    if (outerLastReviewedAt !== undefined && innerLastReviewedAt !== null) {
      if (
        typeof outerLastReviewedAt !== 'string' ||
        !isCanonicalUtcTimestamp(outerLastReviewedAt) ||
        outerLastReviewedAt !== innerLastReviewedAt
      ) {
        throw new FsrsAdapterError(
          'KnowledgeState.lastReviewedAt does not match FsrsPersistedState.lastReviewedAt.',
          'timestamp-mismatch',
        )
      }
    } else if (
      outerLastReviewedAt !== undefined &&
      innerLastReviewedAt === null
    ) {
      throw new FsrsAdapterError(
        'KnowledgeState.lastReviewedAt cannot be present when FsrsPersistedState.lastReviewedAt is null.',
        'timestamp-mismatch',
      )
    } else if (
      outerLastReviewedAt === undefined &&
      innerLastReviewedAt !== null
    ) {
      throw new FsrsAdapterError(
        'KnowledgeState.lastReviewedAt is missing while FsrsPersistedState.lastReviewedAt is present.',
        'timestamp-mismatch',
      )
    }
  }

  if (!isKnowledgeState(state)) {
    throw new FsrsAdapterError(
      'Invalid vocabulary KnowledgeState.',
      'invalid-knowledge-state',
    )
  }

  return state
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

  const validatedKnowledge = validateKnowledgeStateInput(state)
  return validatedKnowledge.fsrs ?? null
}

/**
 * Converts a Project Language `FsrsPersistedState` into a `ts-fsrs@6.0.1`
 * `DefaultSchedulerCard<'FSRS-7'>` without mutating the input, separating
 * Project Language domain/ownership fields from native scheduler fields.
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
 * Project Language `FsrsPersistedState` without mutating the input, restoring
 * atomic `(vocabularyId, direction)` ownership metadata when provided.
 */
export function fromSchedulerCard(
  card: FsrsSchedulerCard,
  ownership?: FsrsCardOwnership,
): FsrsPersistedState {
  if (!isRecord(card)) {
    throw new FsrsAdapterError(
      'Invalid scheduler card: expected an object.',
      'invalid-scheduler-card',
    )
  }

  const validatedOwnership =
    ownership !== undefined
      ? validateCardOwnership(ownership, 'ownership')
      : undefined

  if (
    typeof card.state !== 'number' ||
    !Object.hasOwn(TS_FSRS_TO_CARD_STATE, card.state)
  ) {
    throw new FsrsAdapterError(
      `Invalid scheduler card state "${String(card.state)}".`,
      'invalid-scheduler-card',
    )
  }
  const mappedState = TS_FSRS_TO_CARD_STATE[card.state]

  if (!isSrsScheduleStatus(card.scheduleStatus)) {
    throw new FsrsAdapterError(
      `Invalid scheduler card scheduleStatus "${String(card.scheduleStatus)}".`,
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

  const dueDate = parseSchedulerCardDate(card.dueAt, 'card.dueAt')

  if (card.lastReviewAt === undefined) {
    throw new FsrsAdapterError(
      'Invalid scheduler card lastReviewAt: undefined is not allowed; expected Date or null.',
      'invalid-scheduler-card',
    )
  }

  let lastReviewedIso: string | null = null
  if (card.lastReviewAt !== null) {
    lastReviewedIso = parseSchedulerCardDate(
      card.lastReviewAt,
      'card.lastReviewAt',
    ).toISOString()
  }

  if (
    !isNonNegativeFiniteNumber(card.stability) ||
    !isNonNegativeFiniteNumber(card.stabilityFast) ||
    !isNonNegativeFiniteNumber(card.difficulty) ||
    !isNonNegativeFiniteNumber(card.scheduledDays) ||
    !isSafeNonNegativeInteger(card.learningStep) ||
    !isSafeNonNegativeInteger(card.reps) ||
    !isSafeNonNegativeInteger(card.lapses)
  ) {
    throw new FsrsAdapterError(
      'Invalid scheduler card numeric metrics.',
      'invalid-scheduler-card',
    )
  }

  const persisted: FsrsPersistedState = {
    algorithm: 'fsrs-7',
    cardId: normalizedCardId,
    ...(validatedOwnership !== undefined
      ? {
          vocabularyId: validatedOwnership.vocabularyId,
          direction: validatedOwnership.direction,
        }
      : {}),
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
 * When `vocabularyId` is supplied, both `vocabularyId` and `direction` are bound
 * atomically on creation.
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

  if (options.vocabularyId === undefined && options.direction !== undefined) {
    throw new FsrsAdapterError(
      'Cannot bind direction without vocabularyId when creating an FSRS card.',
      'invalid-operation-input',
    )
  }

  let ownership: FsrsCardOwnership | undefined
  if (options.vocabularyId !== undefined) {
    if (!isTrimmedId(options.vocabularyId)) {
      throw new FsrsAdapterError(
        'Invalid vocabularyId: expected a non-empty trimmed string.',
        'invalid-operation-input',
      )
    }
    const direction = resolveDirection(options.direction)
    ownership = {
      vocabularyId: options.vocabularyId,
      direction,
    }
  }

  let resolvedCardId: string | undefined
  if (options.cardId !== undefined) {
    if (!isTrimmedId(options.cardId)) {
      throw new FsrsAdapterError(
        'Invalid cardId: expected a non-empty trimmed string.',
        'invalid-card-id',
      )
    }
    resolvedCardId = options.cardId
  } else if (ownership !== undefined) {
    resolvedCardId = buildDefaultCardId(
      ownership.vocabularyId,
      ownership.direction,
    )
  }

  const scheduler = getScheduler(config)

  try {
    const rawCard = scheduler.newCard({
      now: parsedNow,
      ...(resolvedCardId !== undefined ? { cardId: resolvedCardId } : {}),
    })
    return fromSchedulerCard(rawCard, ownership)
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
  explicitDirection?: KnowledgeDimension
  confirmedOwner?: ConfirmedLegacyCardOwner
  requireVocabularyBinding: boolean
}): {
  schedulerCard: FsrsSchedulerCard
  elapsedDays: number
  ownership: FsrsCardOwnership | undefined
  direction: KnowledgeDimension
} {
  const {
    scheduler,
    previousKnowledgeState,
    parsedNow,
    explicitCardId,
    vocabularyId,
    explicitDirection,
    confirmedOwner,
    requireVocabularyBinding,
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

  if (explicitDirection !== undefined && !isKnowledgeDimension(explicitDirection)) {
    throw new FsrsAdapterError(
      `Invalid learning direction "${String(explicitDirection)}".`,
      'invalid-direction',
    )
  }

  const validatedConfirmedOwner =
    confirmedOwner !== undefined
      ? validateConfirmedOwner(confirmedOwner)
      : undefined

  const validatedPrevious =
    previousKnowledgeState !== null && previousKnowledgeState !== undefined
      ? validateKnowledgeStateInput(previousKnowledgeState)
      : null

  const existingFsrs = validatedPrevious?.fsrs
  if (existingFsrs !== undefined) {
    if (explicitCardId !== undefined && explicitCardId !== existingFsrs.cardId) {
      throw new FsrsAdapterError(
        `Explicit cardId "${explicitCardId}" does not match existing cardId "${existingFsrs.cardId}".`,
        'card-id-mismatch',
      )
    }

    let resolvedOwnership: FsrsCardOwnership
    if (
      existingFsrs.vocabularyId !== undefined &&
      existingFsrs.direction !== undefined
    ) {
      if (
        vocabularyId !== undefined &&
        existingFsrs.vocabularyId !== vocabularyId
      ) {
        throw new FsrsAdapterError(
          `Existing FSRS card belongs to vocabularyId "${existingFsrs.vocabularyId}", cannot use with "${vocabularyId}".`,
          'card-vocabulary-mismatch',
        )
      }

      const expectedDirection =
        explicitDirection ??
        (requireVocabularyBinding || vocabularyId !== undefined
          ? DEFAULT_DIRECTION
          : existingFsrs.direction)

      if (existingFsrs.direction !== expectedDirection) {
        throw new FsrsAdapterError(
          `Existing FSRS card belongs to direction "${existingFsrs.direction}", cannot use with "${expectedDirection}".`,
          'card-direction-mismatch',
        )
      }

      if (validatedConfirmedOwner !== undefined) {
        if (validatedConfirmedOwner.cardId !== existingFsrs.cardId) {
          throw new FsrsAdapterError(
            `confirmedOwner.cardId "${validatedConfirmedOwner.cardId}" does not match existing cardId "${existingFsrs.cardId}".`,
            'card-id-mismatch',
          )
        }
        if (validatedConfirmedOwner.vocabularyId !== existingFsrs.vocabularyId) {
          throw new FsrsAdapterError(
            `confirmedOwner.vocabularyId "${validatedConfirmedOwner.vocabularyId}" does not match existing card owner "${existingFsrs.vocabularyId}".`,
            'card-vocabulary-mismatch',
          )
        }
        if (validatedConfirmedOwner.direction !== existingFsrs.direction) {
          throw new FsrsAdapterError(
            `confirmedOwner.direction "${validatedConfirmedOwner.direction}" does not match existing card direction "${existingFsrs.direction}".`,
            'card-direction-mismatch',
          )
        }
      }

      resolvedOwnership = {
        vocabularyId: existingFsrs.vocabularyId,
        direction: existingFsrs.direction,
      }
    } else {
      // Legacy unbound card: never guess ownership from `cardId`; require explicit `confirmedOwner`
      if (validatedConfirmedOwner === undefined) {
        throw new FsrsAdapterError(
          'Legacy unbound FSRS card requires explicit confirmedOwner ({ vocabularyId, direction, cardId }).',
          'unverified-card-ownership',
        )
      }

      if (validatedConfirmedOwner.cardId !== existingFsrs.cardId) {
        throw new FsrsAdapterError(
          `confirmedOwner.cardId "${validatedConfirmedOwner.cardId}" does not match existing cardId "${existingFsrs.cardId}".`,
          'card-id-mismatch',
        )
      }

      if (
        vocabularyId !== undefined &&
        validatedConfirmedOwner.vocabularyId !== vocabularyId
      ) {
        throw new FsrsAdapterError(
          `confirmedOwner.vocabularyId "${validatedConfirmedOwner.vocabularyId}" does not match target vocabularyId "${vocabularyId}".`,
          'card-vocabulary-mismatch',
        )
      }

      const expectedDirection =
        explicitDirection ??
        (requireVocabularyBinding || vocabularyId !== undefined
          ? DEFAULT_DIRECTION
          : validatedConfirmedOwner.direction)

      if (validatedConfirmedOwner.direction !== expectedDirection) {
        throw new FsrsAdapterError(
          `confirmedOwner.direction "${validatedConfirmedOwner.direction}" does not match target direction "${expectedDirection}".`,
          'card-direction-mismatch',
        )
      }

      resolvedOwnership = {
        vocabularyId: validatedConfirmedOwner.vocabularyId,
        direction: validatedConfirmedOwner.direction,
      }
    }

    const elapsedDays = calculateElapsedDays(existingFsrs, parsedNow)
    const schedulerCard = toSchedulerCard(existingFsrs)

    return {
      schedulerCard,
      elapsedDays,
      ownership: resolvedOwnership,
      direction: resolvedOwnership.direction,
    }
  }

  if (
    vocabularyId === undefined &&
    validatedConfirmedOwner === undefined &&
    explicitDirection !== undefined
  ) {
    throw new FsrsAdapterError(
      'Cannot specify direction without vocabularyId when initializing a card.',
      'invalid-operation-input',
    )
  }

  const direction = explicitDirection ?? DEFAULT_DIRECTION

  if (validatedConfirmedOwner !== undefined) {
    if (
      vocabularyId !== undefined &&
      validatedConfirmedOwner.vocabularyId !== vocabularyId
    ) {
      throw new FsrsAdapterError(
        `confirmedOwner.vocabularyId "${validatedConfirmedOwner.vocabularyId}" does not match target vocabularyId "${vocabularyId}".`,
        'card-vocabulary-mismatch',
      )
    }
    if (validatedConfirmedOwner.direction !== direction) {
      throw new FsrsAdapterError(
        `confirmedOwner.direction "${validatedConfirmedOwner.direction}" does not match target direction "${direction}".`,
        'card-direction-mismatch',
      )
    }
    if (
      explicitCardId !== undefined &&
      validatedConfirmedOwner.cardId !== explicitCardId
    ) {
      throw new FsrsAdapterError(
        `confirmedOwner.cardId "${validatedConfirmedOwner.cardId}" does not match explicit cardId "${explicitCardId}".`,
        'card-id-mismatch',
      )
    }
  }

  const effectiveVocabularyId =
    vocabularyId ?? validatedConfirmedOwner?.vocabularyId
  const ownership =
    effectiveVocabularyId !== undefined
      ? { vocabularyId: effectiveVocabularyId, direction }
      : undefined

  const initialCardId =
    explicitCardId ??
    validatedConfirmedOwner?.cardId ??
    (effectiveVocabularyId !== undefined
      ? buildDefaultCardId(effectiveVocabularyId, direction)
      : undefined)

  const schedulerCard = scheduler.newCard({
    now: parsedNow,
    ...(initialCardId !== undefined ? { cardId: initialCardId } : {}),
  })

  return {
    schedulerCard,
    elapsedDays: 0,
    ownership,
    direction,
  }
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
  const scheduler = getScheduler(config)

  const { schedulerCard, ownership } = resolveInputSchedulerCard({
    scheduler,
    previousKnowledgeState: options.previousKnowledgeState,
    parsedNow,
    explicitCardId: options.cardId,
    vocabularyId: options.vocabularyId,
    explicitDirection: options.direction,
    confirmedOwner: options.confirmedOwner,
    requireVocabularyBinding: false,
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

      const nextFsrsState = fromSchedulerCard(item.card, ownership)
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
  const scheduler = getScheduler(config)

  const { schedulerCard, elapsedDays, ownership, direction } =
    resolveInputSchedulerCard({
      scheduler,
      previousKnowledgeState: options.previousKnowledgeState,
      parsedNow,
      explicitCardId: options.cardId,
      vocabularyId: options.vocabularyId,
      explicitDirection: options.direction,
      confirmedOwner: options.confirmedOwner,
      requireVocabularyBinding: true,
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

  const nextFsrsState = fromSchedulerCard(
    reviewedCard,
    ownership ?? { vocabularyId: options.vocabularyId, direction },
  )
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

  if (!isNewReviewLogEntry(reviewLogEntry)) {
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
