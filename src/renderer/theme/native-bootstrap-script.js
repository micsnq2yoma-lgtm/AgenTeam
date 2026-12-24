(() => {
  const windowLabel = __AGENTEAM_WINDOW_LABEL__;
  const describeError = (value) => {
    try {
      if (value && typeof value === 'object') {
        const name = typeof value.name === 'string' ? value.name : 'Error';
        const message = typeof value.message === 'string' ? value.message : String(value);
        const stack = typeof value.stack === 'string' ? `\n${value.stack}` : '';
        return `${name}: ${message}${stack}`.slice(0, 2000);
      }
      return String(value).slice(0, 2000);
    } catch {
      return 'unprintable error';
    }
  };
  const report = (stage, detail) => {
    try {
      const internals = globalThis.__TAURI_INTERNALS__;
      if (!internals || typeof internals.invoke !== 'function') return;
      void internals.invoke('cmd_record_renderer_boot_event', {
        stage,
        windowLabel,
        detail,
      }).catch(() => {});
    } catch {
      // Diagnostics must never become a startup dependency.
    }
  };

  if (!globalThis.__AGENTEAM_BOOT_OBSERVABILITY_INSTALLED__ && typeof globalThis.addEventListener === 'function') {
    globalThis.__AGENTEAM_BOOT_OBSERVABILITY_INSTALLED__ = true;
    globalThis.addEventListener('error', (event) => {
      const source = event.filename ? ` source=${event.filename}:${event.lineno}:${event.colno}` : '';
      report('renderer-uncaught-error', `${source} error=${describeError(event.error ?? event.message)}`);
    });
    globalThis.addEventListener('unhandledrejection', (event) => {
      report('renderer-unhandled-rejection', `error=${describeError(event.reason)}`);
    });
  }
  report('native-init-script');

  try {
    const key = 'agenteam:theme-bootstrap';
    const runKey = 'agenteam:theme-native-bootstrap-run';
    const runId = __AGENTEAM_BOOTSTRAP_RUN_ID__;
    if (localStorage.getItem(runKey) === runId) {
      report('theme-native-bootstrap-skipped');
      return;
    }

    let themeId = 'agenteam-warm';
    // Legacy and retired Theme IDs (LEGACY_THEME_IDS in src/shared/theme.ts).
    const originalIds = { classic: 'myagents-default', light: 'myagents-light' };
    const legacyThemeIds = {
      'agenteam-default': 'agenteam-warm', default: 'agenteam-warm',
      'default-black': 'agenteam-warm', sage: 'agenteam-warm',
      [originalIds.classic]: 'agenteam-warm', [originalIds.light]: 'agenteam-light',
      absolutely: 'agenteam-warm',
      linear: 'agenteam-warm',
      proof: 'agenteam-warm',
      codex: 'agenteam-warm',
      raycast: 'agenteam-warm',
    };
    let themeSelectionExplicit = false;
    // Runs before the renderer moves pre-rename keys (legacyStorageMigration).
    const raw = localStorage.getItem(key) || localStorage.getItem('myagents:theme-bootstrap');

    if (raw) {
      try {
        const snapshot = JSON.parse(raw);
        if (
          snapshot
          && (snapshot.version === 1 || snapshot.version === 2)
        ) {
          const rawThemeId = typeof snapshot.themeId === 'string'
            ? snapshot.themeId.trim()
            : '';
          const storedThemeId = Object.prototype.hasOwnProperty.call(legacyThemeIds, rawThemeId)
            ? legacyThemeIds[rawThemeId]
            : rawThemeId;
          themeSelectionExplicit = snapshot.version === 2
            ? snapshot.themeSelectionExplicit === true && storedThemeId !== ''
            : storedThemeId !== '' && rawThemeId !== 'agenteam-default' && rawThemeId !== originalIds.classic;
          if (themeSelectionExplicit) themeId = storedThemeId;
        }
      } catch {
        // A damaged snapshot must not prevent durable appearance alignment.
      }
    }

    localStorage.setItem(key, JSON.stringify({
      version: 2,
      themeId,
      appearanceMode: __AGENTEAM_APPEARANCE_MODE__,
      themeSelectionExplicit,
    }));
    // initialization_script runs again on reload. Mark this native process
    // only after the snapshot write succeeds, so a reload cannot overwrite a
    // newer appearance already published by ThemeRuntime.
    localStorage.setItem(runKey, runId);
    localStorage.removeItem('theme');
    report('theme-native-bootstrap-complete');
  } catch (error) {
    report('theme-native-bootstrap-failed', `error=${describeError(error)}`);
    // Private-mode or disabled storage must never block native startup.
  }
})();
