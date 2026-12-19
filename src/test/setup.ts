// Provides a fresh in-memory IndexedDB for Dexie in jsdom tests.
import 'fake-indexeddb/auto'
import { configure } from '@testing-library/react'

// How long `waitFor` / `findBy` may take before they give up (default: 1 s, too short on a busy machine).
configure({ asyncUtilTimeout: 10_000 })
