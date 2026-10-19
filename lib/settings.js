// Effective plugin settings.
//
// The Loader validates the profile's config against `Config` (index.js) before `apply`
// runs. These helpers fill in the defaults the plugin relies on, so a missing field
// behaves like the default, and read the live `enabled` field on every use.

function definedOnly(object) {
  return Object.fromEntries(Object.entries(object ?? {}).filter(([, value]) => value !== undefined && value !== null))
}

/** Current value of a live (volatile) field: the Loader passes a reference read with .get(). */
export function liveValue(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/** Effective settings: everything automatic unless turned off. */
export function withDefaults(raw = {}) {
  const r = raw ?? {}
  const { enabled: _consolidationEnabled, ...consolidation } = definedOnly(r.consolidation)
  return {
    // Live settings are read on every use, so a change from Settings or /memory on|off
    // applies at once.
    get enabled() {
      return liveValue(r.enabled) ?? true
    },
    memoryDirectory: r.memoryDirectory,
    promptStyle: r.promptStyle ?? 'classic',
    mode: r.mode ?? 'index',
    recall: { maxMemories: 5, timeoutMs: 15000, sessionBudgetChars: 61440, ...definedOnly(r.recall) },
    extraction: { enabled: true, everyNTurns: 1, maxTurns: 5, ...definedOnly(r.extraction) },
    consolidation: {
      minHours: 24,
      minSessions: 5,
      maxTurns: 50,
      ...consolidation,
      get enabled() {
        return liveValue(r.consolidation?.enabled) ?? true
      },
    },
  }
}
