import { LoaderBase, type LoaderConfig, type LoaderIntercept } from './base.ts'

/** Re-export entry node APIs. */
export * from './config/entry.ts'
/** Re-export nested entry group APIs. */
export * from './config/group.ts'
/** Re-export service isolation helpers. */
export * from './config/isolate.ts'
/** Re-export entry tree persistence APIs. */
export * from './config/tree.ts'
/** Re-export loader config expression helpers. */
export * from './config/utils.ts'
/** Re-export Node internal module loader types (erased at runtime). */
export type * from './internal.ts'

/** Loader config and dependency intercept namespace. */
export namespace Loader {
  /** Root loader configuration. */
  export type Config = LoaderConfig
  /** Intercept config used when other plugins depend on `loader`. */
  export type Intercept = LoaderIntercept
}

/**
 * Browser-safe Loader service with no Node built-in or `process` dependencies.
 * Browser clients supply module resolution via `loader.internal`.
 */
export class Loader extends LoaderBase {}

export default Loader
