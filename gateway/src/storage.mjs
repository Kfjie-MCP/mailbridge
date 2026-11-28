import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function dataPaths(env = process.env) {
  const state = env.MAILBRIDGE_STATE_DIRECTORY || '/var/lib/mailbridge';
  const accountsHome = env.MAILBRIDGE_HOME || join(state, '.mailbridge');
  const database = env.OAUTH_DATABASE || join(state, 'oauth.sqlite');
  return {
    state, database,
    accounts: env.MAILBRIDGE_CONFIG || join(accountsHome, 'accounts.json'),
    graphTokens: join(accountsHome, 'tokens'),
    password: env.OAUTH_PASSWORD_FILE || join(state, 'oauth-approval-password'),
    bearer: env.UPSTREAM_TOKEN_FILE || join(state, 'mcp-bearer-token'),
    attachmentFiles: join(dirname(database), 'Downloads/mailbridge'),
    attachmentLinks: join(dirname(database), 'attachment-links'),
    mailIndex: join(accountsHome, 'date-index.sqlite3'),
  };
}

export function readSecret(path, label) {
  const value = readFileSync(path, 'utf8').trim();
  if (value.length < 24) throw new Error(label + ' is missing or too short');
  return value;
}

export function openOAuthStore(database) {
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database);
  chmodSync(database, 0o600);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS oauth (kind TEXT, key TEXT, value TEXT, expires INTEGER, PRIMARY KEY(kind,key))');
  return db;
}
