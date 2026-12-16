import { isAbsolute } from 'node:path';

// A scheduled turn can cross async queue boundaries. Key by the exact fresh
// Session and never persist this temporary directory in Session metadata.
const directories = new Map<string, string>();

export function bindTaskExecutionDirectory(sessionId: string, cwd: string, fresh: boolean): () => void {
  if (!fresh || !sessionId || typeof cwd !== 'string' || !isAbsolute(cwd) || directories.has(sessionId)) {
    throw new Error('Invalid isolated Task execution directory or Session binding');
  }
  directories.set(sessionId, cwd);
  return () => { directories.delete(sessionId); };
}

export function taskExecutionDirectory(sessionId?: string): string | undefined {
  return sessionId ? directories.get(sessionId) : undefined;
}
