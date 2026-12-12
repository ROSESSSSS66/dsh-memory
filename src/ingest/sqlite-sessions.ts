import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { isWorkspaceExcluded } from '../core/privacy.js';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

interface SessionRow {
  session_id: string;
  cwd: string;
  inherited_count: number;
  event_count: number;
  last_event_time: number | null;
}

interface SessionEvent {
  seq: number;
  type: string;
  time: number;
  data: unknown;
}

export interface SessionSource {
  file: string;
  key: string;
  checkpoint: { size: number; mtimeMs: number };
  read: () => {
    header: { cwd: string; id?: string; sessionId?: string };
    rawLines: (string | SessionEvent)[];
  } | null;
}

// DSH's session_events view resolves fork segments. Only the suffix belongs to this workspace.
export function* sqliteSessions(
  root: string,
  excluded: string[],
  maxBytes: number
): Generator<SessionSource> {
  const dir = path.join(root, '.segments');
  const file = path.join(dir, 'sessions.sqlite');
  if (!fs.existsSync(file)) return;
  let source: InstanceType<typeof DatabaseSync> | undefined;
  try {
    if (
      !fs.lstatSync(root).isDirectory() ||
      !fs.lstatSync(dir).isDirectory() ||
      !fs.lstatSync(file).isFile()
    )
      return;
    source = new DatabaseSync(file, { readOnly: true });
    source.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
    const summaries = source.prepare(`
      SELECT session_id, cwd, inherited_count, event_count, last_event_time FROM session_summary
    `);
    const events = source.prepare(`
      SELECT seq, type, time, codec, CASE WHEN length(CAST(data AS BLOB)) <= ? THEN data END AS data
      FROM session_events WHERE session_id = ? AND seq >= ? AND seq < ?
        AND (type IN ('user/message','assistant/message','tool/call','tool/result')
          OR type GLOB 'compaction*') ORDER BY seq
    `);
    for (const entry of summaries.iterate()) {
      const row = entry as unknown as SessionRow;
      const { session_id: id, cwd, inherited_count: start, event_count: count } = row;
      if (
        typeof id !== 'string' ||
        !id.trim() ||
        typeof cwd !== 'string' ||
        !cwd.trim() ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !Number.isSafeInteger(count) ||
        count <= start ||
        isWorkspaceExcluded(cwd, excluded)
      )
        continue;
      yield {
        file,
        key: JSON.stringify([path.resolve(file), id, cwd, start]),
        // WAL writes need not change the database file's mtime. Events are append-only.
        checkpoint: { size: count, mtimeMs: row.last_event_time ?? 0 },
        read() {
          const rawLines: SessionEvent[] = [];
          let remaining = maxBytes;
          for (const { seq, type, time, codec, data } of events.iterate(
            maxBytes,
            id,
            start,
            count
          )) {
            if (
              remaining <= 0 ||
              typeof seq !== 'number' ||
              typeof time !== 'number' ||
              typeof type !== 'string'
            )
              return null;
            let json: string;
            if (codec === 0 && typeof data === 'string') {
              json = data;
            } else if (codec === 1 && data instanceof Uint8Array) {
              json = zstdDecompressSync(data, { maxOutputLength: remaining }).toString('utf8');
            } else {
              // Archived (254) and unreadable rows must not advance the checkpoint.
              return null;
            }
            remaining -= Buffer.byteLength(json) + 64;
            if (remaining < 0) return null;
            rawLines.push({ seq, type, time, data: JSON.parse(json) });
          }
          return { header: { id, cwd }, rawLines };
        },
      };
    }
  } catch {
    console.warn(
      '[dsh-memory] Could not read DSH SQLite session views; continuing with file logs.'
    );
  } finally {
    source?.close();
  }
}
