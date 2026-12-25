/**
 * Floating-layer ladder — the single source of truth for overlay z-order.
 *
 * The renderer shell (`#root` in index.css) is its own stacking context
 * (`position: relative; z-index: 1`). An overlay rendered inline inside #root
 * can therefore never paint above anything portaled to <body>, no matter how
 * high its z-index is — it only competes with siblings inside #root.
 *
 * Consequence: when one overlay can open another (plugin detail drawer →
 * secondary configuration dialog), the child must be portaled to <body>
 * (`portal` on OverlayBackdrop) and must sit on a higher rung than its parent.
 * Passing a high z-index alone is not enough.
 *
 * Ladder (low → high):
 *   plugin drawer          40   PluginDetailDrawer          (body portal)
 *   settings dialog        50   vision / MCP / builtin-tool config dialogs
 *   settings delete conf   60   provider delete confirmation
 *   popover / dropdown    260   Popover.tsx                 (body portal)
 *   confirm dialog        300   ConfirmDialog.tsx           (body portal)
 *   toast                9999   Toast.tsx                   (body portal)
 */
export const Z_LAYER = {
  /** Plugin detail drawer; below every dialog it can open. */
  pluginDrawer: 40,
  /** Secondary configuration dialogs opened from a drawer or Settings. */
  settingsDialog: 50,
  /** Settings provider delete confirmation. */
  settingsDeleteConfirm: 60,
  /** First-run theme onboarding floating card. */
  themeOnboarding: 210,
  /** Popover / dropdown menus rendered at the app root. */
  popover: 260,
  /** Destructive / blocking confirmation dialogs. */
  confirmDialog: 300,
  /** Toasts always float above every other layer. */
  toast: 9999,
} as const;

/**
 * The same rungs as Tailwind utility classes.
 *
 * Tailwind's compiler only sees literal class strings, so keep this table
 * literal — never build these at runtime from `Z_LAYER` — and use it at the
 * JSX call sites instead of re-typing raw z-index utilities.
 */
export const Z_CLASS = {
  pluginDrawer: 'z-40',
  settingsDialog: 'z-50',
  settingsDeleteConfirm: 'z-[60]',
  themeOnboarding: 'z-[210]',
  confirmDialog: 'z-[300]',
} as const;
