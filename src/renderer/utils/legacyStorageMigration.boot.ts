// Imported first by main.tsx so the key move finishes before any other module
// evaluates and reads a preference.
import { migrateLegacyStorageKeys } from './legacyStorageMigration';

migrateLegacyStorageKeys();
