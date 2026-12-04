import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasPendingVocabularyMigration } from '../../data/vocabularyMigrations'
import {
  createVocabularyItem,
  createVocabularyItems,
  deleteVocabularyItem,
  getVocabularyItems,
  migrateVocabularyStorage,
  updateVocabularyItem,
} from '../../data/vocabularyRepository'
import type {
  CreateVocabularyItemInput,
  UpdateVocabularyItemInput,
  VocabularyItem,
} from '../../domain/vocabulary'
import { filterVocabularyItems } from './vocabularyUtils'

export function useVocabularyLibrary(searchQuery: string) {
  const isMountedRef = useRef(true)
  const [libraryState, setLibraryState] = useState(() => {
    try {
      return {
        items: getVocabularyItems(),
        error: null as string | null,
      }
    } catch (loadError) {
      return {
        items: [] as VocabularyItem[],
        error:
          loadError instanceof Error
            ? loadError.message
            : 'Unable to load your vocabulary.',
      }
    }
  })
  const [isLoading, setIsLoading] = useState(false)
  const [pendingMutations, setPendingMutations] = useState(0)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const hasWebLocks =
      typeof globalThis !== 'undefined' &&
      'navigator' in globalThis &&
      typeof globalThis.navigator?.locks?.request === 'function'

    if (!hasWebLocks) {
      return
    }

    let shouldMigrate: boolean
    try {
      shouldMigrate = hasPendingVocabularyMigration()
    } catch {
      return
    }

    if (!shouldMigrate) {
      return
    }

    void migrateVocabularyStorage()
      .then(() => {
        if (isMountedRef.current) {
          setLibraryState({
            items: getVocabularyItems(),
            error: null,
          })
        }
      })
      .catch((migrationError) => {
        if (isMountedRef.current) {
          setLibraryState((currentState) => ({
            items: currentState.items,
            error:
              migrationError instanceof Error
                ? migrationError.message
                : 'Unable to migrate your vocabulary.',
          }))
        }
      })
  }, [])

  const loadItems = useCallback(() => {
    setIsLoading(true)

    try {
      setLibraryState({ items: getVocabularyItems(), error: null })
    } catch (loadError) {
      setLibraryState({
        items: [],
        error:
          loadError instanceof Error
            ? loadError.message
            : 'Unable to load your vocabulary.',
      })
    } finally {
      setIsLoading(false)
    }
  }, [])

  const runMutation = useCallback(
    async <T>(operation: () => Promise<T>): Promise<T> => {
      if (isMountedRef.current) {
        setPendingMutations((count) => count + 1)
      }

      try {
        const result = await operation()
        const freshItems = getVocabularyItems()
        if (isMountedRef.current) {
          setLibraryState({
            items: freshItems,
            error: null,
          })
        }
        return result
      } finally {
        if (isMountedRef.current) {
          setPendingMutations((count) => Math.max(0, count - 1))
        }
      }
    },
    [],
  )

  const addItem = useCallback(
    (input: CreateVocabularyItemInput): Promise<VocabularyItem> =>
      runMutation(() => createVocabularyItem(input)),
    [runMutation],
  )

  const addItems = useCallback(
    (inputs: CreateVocabularyItemInput[]): Promise<VocabularyItem[]> =>
      runMutation(() => createVocabularyItems(inputs)),
    [runMutation],
  )

  const updateItem = useCallback(
    (id: string, input: UpdateVocabularyItemInput): Promise<VocabularyItem> =>
      runMutation(() => updateVocabularyItem(id, input)),
    [runMutation],
  )

  const removeItem = useCallback(
    (id: string): Promise<void> => runMutation(() => deleteVocabularyItem(id)),
    [runMutation],
  )

  const filteredItems = useMemo(
    () => filterVocabularyItems(libraryState.items, searchQuery),
    [libraryState.items, searchQuery],
  )

  return {
    items: libraryState.items,
    filteredItems,
    isLoading,
    isMutating: pendingMutations > 0,
    error: libraryState.error,
    addItem,
    addItems,
    updateItem,
    removeItem,
    reload: loadItems,
  }
}
