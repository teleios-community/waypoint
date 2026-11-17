import pg from 'pg';
import { loadConfig, type DbSettings } from '../../src/config.js';
import { poolConfig } from '../../src/db.js';

// The database tests need a real PostgreSQL, named by DATABASE_URL (or the PG variables).
// Without one they are skipped, and say so.
export const databaseSettings: DbSettings | null = loadConfig({ ...process.env, DEMO_MODE: undefined }).db;

export const SKIP_REASON = 'DATABASE_URL is not set: database tests skipped';

export interface Scratch {
  settings: DbSettings;
  pool: pg.Pool;
  drop(): Promise<void>;
}

// Each test file works in a schema of its own, so the tests never touch the tables a developer
// is running the API against, and files can run side by side.
export async function scratchSchema(label: string): Promise<Scratch> {
  if (!databaseSettings) throw new Error(SKIP_REASON);
  const schema = `waypoint_test_${label}_${process.pid}_${Date.now().toString(36)}`;
  const admin = new pg.Pool({ ...poolConfig(databaseSettings), max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const settings: DbSettings = { ...databaseSettings, options: `-c search_path=${schema}` };
  const pool = new pg.Pool({ ...poolConfig(settings), max: 4 });
  return {
    settings,
    pool,
    drop: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
