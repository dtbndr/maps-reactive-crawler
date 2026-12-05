import { DatabaseSync } from 'node:sqlite';

// Test-only: simulates a concurrent checkpoint change in the window between the read-only resume preview and the guarded open.
// The credential is read after the preview and before the guarded open, so the first read mutates the checkpoint.
const env = process.env;
process.env = new Proxy(env, {
  get(target, key) {
    if (key === 'BRIGHT_DATA_API_KEY' && target.SYNTHETIC_STALE_CHECKPOINT) {
      const db = new DatabaseSync(target.SYNTHETIC_STALE_CHECKPOINT);
      try { db.exec("UPDATE checkpoint SET payload = payload || ' '"); } finally { db.close(); }
    }
    return Reflect.get(target, key);
  },
});
