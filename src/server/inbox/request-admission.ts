import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveAgenteamDataDir } from '../utils/data-root';
import type { InboxAdmissionResult } from '../session-engine/types';
import type { PendingInboxMessage } from './types';

const retentionMs = 7 * 24 * 60 * 60 * 1000;
const capacity = 50_000;

function transaction<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
    const result = run(db);
    db.exec('COMMIT');
    return result;
  } finally {
    // Closing also rolls back any incomplete transaction.
    db.close();
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Only request turns have this identity. Passive events, queue recovery and
// reply settlement have separate lifecycles. Never hold a DB lock over inject.
export async function admitRequest(
  msg: PendingInboxMessage,
  inject: () => Promise<InboxAdmissionResult>,
): Promise<InboxAdmissionResult> {
  if (process.env.VITEST && !process.env.AGENTEAM_DATA_DIR?.trim()) return inject();
  if (!msg.messageId?.trim()) throw new Error('Missing request messageId');
  const root = resolveAgenteamDataDir();
  mkdirSync(root, { recursive: true });
  const file = join(root, 'inbox-admission.sqlite');
  const key = digest(msg.messageId.trim());
  const event = msg.sessionEvent;
  const fingerprint = digest(JSON.stringify([
    msg.fromSessionId, msg.sourceKind, msg.toSessionId, msg.replyBack, msg.text,
    event && { ...event, createdAt: undefined }, msg.networkReturn, msg.attachments,
  ]));
  const prior = transaction(file, db => {
    db.exec(`CREATE TABLE IF NOT EXISTS requests(
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS requests_created ON requests(created)`);
    const now = Date.now();
    db.prepare('DELETE FROM requests WHERE created < ?').run(now - retentionMs);
    const row = db.prepare('SELECT fingerprint, state FROM requests WHERE id = ?').get(key);
    if (row) {
      if (row.fingerprint !== fingerprint) throw new Error('MESSAGE_ID_CONFLICT');
      return row.state;
    }
    // Never evict live evidence to make room for another request.
    if (Number(db.prepare('SELECT count(*) AS n FROM requests').get()?.n) >= capacity) {
      throw new Error('Inbox admission ledger full');
    }
    db.prepare("INSERT INTO requests VALUES (?, ?, 'pending', ?)").run(key, fingerprint, now);
    return undefined;
  });
  if (prior === 'accepted') return { queued: false };
  if (prior === 'failed') return { queued: false, error: 'delivery_failed' };
  if (prior !== undefined) return { queued: false, error: 'admission_unconfirmed' };

  // On a crash or throw leave pending intact. It cannot prove non-delivery.
  const result = await inject();
  if (!result.terminationUnconfirmed) {
    transaction(file, db => {
      db.prepare('UPDATE requests SET state = ? WHERE id = ? AND fingerprint = ?')
        .run(result.error ? 'failed' : 'accepted', key, fingerprint);
    });
  }
  return result;
}
