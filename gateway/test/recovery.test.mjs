import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dataPaths, openOAuthStore } from '../src/storage.mjs';
import { exportInstance, verify } from '../scripts/data-recovery.mjs';

process.env.AUTH_UI_RENDERER = fileURLToPath(new URL('./renderer-fixture.mjs', import.meta.url));
const { OwnerOAuthProvider } = await import('../src/provider.mjs');
test('restores WAL grants and linked mail configuration in a clean directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mailbridge-data-'));
  const put = (path, value) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  };
  const source = join(root, 'app');
  const paths = dataPaths({ MAILBRIDGE_STATE_DIRECTORY: join(root, 'live') });
  const config = {
    paths, source, envFile: join(source, '.env'), systemdRoot: join(root, 'units'), revision: 'fixture',
  };
  const password = 'fixture-approval-secret-0001', bearer = 'fixture-upstream-bearer-0001';
  const resource = 'https://mail.example.test/mailbridge/mcp';
  const client = 'retained-local-client';
  const providerConfig = { password, directToken: bearer, resource, issuer: 'https://mail.example.test/mailbridge' };
  let live;
  let restored;
  try {
    put(paths.accounts, JSON.stringify({ accounts: [{ name: 'fixture', kind: 'imap' }] }));
    put(join(paths.graphTokens, 'fixture.json'), '{"refresh_token":"fixture-graph-token"}');
    put(paths.password, password);
    put(paths.bearer, bearer);
    put(paths.mailIndex, 'cache');
    put(join(paths.attachmentLinks, 'expired.json'), '{}');
    put(join(paths.attachmentFiles, 'original.jpg'), 'downloaded external mail attachment');
    put(config.envFile, 'PUBLIC_URL=https://mail.example.test\n');
    put(join(config.systemdRoot, 'mailbridge-mcp.service'), 'unit-1');
    put(join(config.systemdRoot, 'mailbridge-oauth.service'), 'unit-2');
    put(join(config.systemdRoot, 'mailbridge-oauth.service.d/public.conf'), 'override');
    live = new OwnerOAuthProvider({ database: paths.database, ...providerConfig });
    live.put('client', client, { client_id: client });
    live.put('request', 'pending', { clientId: client }, 4e9);
    live.put('code', 'challenge', { clientId: client }, 4e9);
    live.put('refresh', 'already-expired', { clientId: client }, 1);
    const tokens = live.issueTokens({ clientId: client, scopes: ['mail:full'] });
    assert.ok(existsSync(paths.database + '-wal'));
    await assert.rejects(exportInstance(config, join(paths.state, 'inside')), /outside/);
    const destination = join(root, 'destination');
    const result = await exportInstance(config, destination);
    assert.deepEqual(result.oauth, { access: 1, client: 1, refresh: 1 });
    assert.equal(result.accounts, 1);
    assert.deepEqual(verify(destination), result);
    assert.equal(readFileSync(join(destination, 'state/.mailbridge/tokens/fixture.json'), 'utf8'), '{"refresh_token":"fixture-graph-token"}');
    assert.ok(!existsSync(join(destination, 'state/.mailbridge/date-index.sqlite3')));
    assert.ok(!existsSync(join(destination, 'state/attachment-links')));
    assert.ok(!existsSync(join(destination, 'state/Downloads')));
    assert.ok(live.get('request', 'pending'));
    const database = join(root, 'restore/oauth.sqlite');
    put(database, readFileSync(join(destination, 'state/oauth.sqlite')));
    restored = new OwnerOAuthProvider({ database, ...providerConfig });
    assert.equal((await restored.verifyAccessToken(tokens.access_token)).clientId, client);
    assert.ok((await restored.exchangeRefreshToken({client_id: client}, tokens.refresh_token)).access_token);
    put(join(destination, 'state/mcp-bearer-token'), 'modified-secret-fixture-0001');
    assert.throws(() => verify(destination), /Recovery member differs/);
    const opened = openOAuthStore(database);
    opened.close();
  } finally {
    restored?.close();
    live?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
