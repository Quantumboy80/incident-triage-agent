import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

const connectionString = process.env['DATABASE_URL'];

export const pool = new Pool(
  connectionString
    ? { connectionString, max: Number(process.env['DB_POOL_MAX'] ?? 10) }
    : { max: 5 },
);

export const db = drizzle(pool, { schema });
export const isDatabaseConfigured = Boolean(connectionString);
