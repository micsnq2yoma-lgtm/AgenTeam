// Runtime owners publish a change without depending on the engine or
// transport. The one process-local reporter re-reads all live facts.
let observer: (() => void) | undefined;

export function observeRuntimeActivity(onChange: () => void): void {
  observer = onChange;
}

export function runtimeActivityChanged(): void {
  observer?.();
}
