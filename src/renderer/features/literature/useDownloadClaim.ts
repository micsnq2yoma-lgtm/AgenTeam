import { useEffect, useState } from 'react';

// The native monitor is process-wide. Hold a same-origin lock until cleanup
// finishes, even if the card disappears during an IPC call.
export function useDownloadClaim(
  workspace: string,
  active: boolean,
  fail: (failed: boolean) => void,
) {
  const [watch, setWatch] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [generation, reset] = useState(0);
  useEffect(() => {
    if (!watch) return;
    if (!active) {
      setWatch(false);
      reset((n) => n + 1);
      return;
    }
    let stopped = false;
    let wake: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function collect() {
      const { invoke } = await import('@tauri-apps/api/core');
      await navigator.locks.request(
        'literature-download-claim',
        { ifAvailable: true },
        async (lock) => {
          if (!lock) throw Error();
          if (stopped) return;
          try {
            await invoke('cmd_literature_claim_set_consent', {
              consented: true,
            });
            if (stopped) return;
            await invoke('cmd_literature_claim_start_wait', {
              targetDir: workspace.replaceAll('\\', '/').replace(/\/+$/, '') + '/papers',
            });
            while (!stopped) {
              await new Promise<void>((resolve) => {
                wake = resolve;
                timer = setTimeout(resolve, 1500);
              });
              if (stopped) break;
              const added = await invoke<{ fileName: string }[]>('cmd_literature_claim_poll_once');
              if (!stopped && added.length)
                setFiles((prev) => [...prev, ...added.map((file) => file.fileName)]);
            }
          } finally {
            try {
              await invoke('cmd_literature_claim_stop_wait');
            } finally {
              await invoke('cmd_literature_claim_set_consent', {
                consented: false,
              });
            }
          }
        },
      );
    }
    void collect().catch(() => {
      if (!stopped) {
        setWatch(false);
        reset((n) => n + 1);
        fail(true);
      }
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      wake?.();
    };
  }, [watch, workspace, active, fail]);
  return {
    generation,
    claimedCount: files.length,
    lastClaimedFileName: files.at(-1),
    onConfirmDownloadsClaim(allow: boolean) {
      setFiles([]);
      setWatch(allow);
    },
    onStopClaim: () => setWatch(false),
  };
}
