import { loadConfig } from '@kg/shared';
import { Database, migrate } from './db.ts';
const db = new Database(loadConfig().DATABASE_URL);
const done = await migrate(db);
console.log(done.length ? `Applied: ${done.join(', ')}` : 'Database is up to date');
await db.close();
