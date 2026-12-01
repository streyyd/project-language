export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export class StorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'StorageError'
  }
}

function resolveStorage(storage?: KeyValueStorage): KeyValueStorage {
  if (storage) {
    return storage
  }

  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage
  }

  if (
    typeof globalThis !== 'undefined' &&
    'localStorage' in globalThis &&
    globalThis.localStorage &&
    typeof globalThis.localStorage.getItem === 'function' &&
    typeof globalThis.localStorage.setItem === 'function'
  ) {
    return globalThis.localStorage
  }

  throw new StorageError('Local storage is not available.')
}

export function readRawStorage(
  key: string,
  storage?: KeyValueStorage,
): string | null {
  try {
    return resolveStorage(storage).getItem(key)
  } catch (error) {
    if (error instanceof StorageError) {
      throw error
    }

    throw new StorageError('Unable to read saved data.', { cause: error })
  }
}

export function writeRawStorage(
  key: string,
  rawValue: string,
  storage?: KeyValueStorage,
): void {
  try {
    resolveStorage(storage).setItem(key, rawValue)
  } catch (error) {
    if (error instanceof StorageError) {
      throw error
    }

    throw new StorageError('Unable to save data.', { cause: error })
  }
}

export function readStorageValue<T>(
  key: string,
  parse: (value: unknown) => T,
  storage?: KeyValueStorage,
): T | null {
  const rawValue = readRawStorage(key, storage)

  if (rawValue === null) {
    return null
  }

  try {
    return parse(JSON.parse(rawValue))
  } catch (error) {
    if (error instanceof StorageError) {
      throw error
    }

    throw new StorageError('Unable to read saved data.', { cause: error })
  }
}

export function writeStorageValue<T>(
  key: string,
  value: T,
  storage?: KeyValueStorage,
): void {
  let serialized: string

  try {
    serialized = JSON.stringify(value)
  } catch (error) {
    throw new StorageError('Unable to serialize data.', { cause: error })
  }

  writeRawStorage(key, serialized, storage)
}
