import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
process.env.AUTH_UI_RENDERER = fileURLToPath(new URL('./renderer-fixture.mjs', import.meta.url));
const {createGateway} = await import('../src/app.mjs');

test('legacy gateway returns a usable attachment URL for Bearer and OAuth callers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gateway-download-')), source = join(root, 'Downloads/mailbridge');
  await mkdir(source, {recursive: true}); const file = join(source, 'paper.pdf'); await writeFile(file, '%PDF-test');
  const backend = express(); backend.use(express.json()); backend.post('/mcp', (req, res) => res.json({jsonrpc: '2.0', id: req.body.id, result: req.body.method === 'tools/list' ? {tools: [{name: 'mail_download_attachment', inputSchema: {type: 'object'}}]} : {content: [{type: 'text', text: JSON.stringify({saved_to: file, filename: 'paper.pdf', bytes: 9})}]}}));
  const upstream = backend.listen(0, '127.0.0.1'); await new Promise(r => upstream.once('listening', r));
  const token = 'example-bearer-for-test-only-123456789';
  // PUBLIC_URL is independent of the listening address, like a reverse proxy.
  const {app, provider, downloads} = createGateway({publicUrl: 'https://mcp.example.com', upstreamUrl: `http://127.0.0.1:${upstream.address().port}`, database: join(root, 'oauth.sqlite'), password: 'example-approval-password-123456', upstreamToken: token});
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (bearer, method = 'tools/call') => { const response = await fetch(origin + '/mailbridge/mcp', {method: 'POST', headers: {Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params: {name: 'mail_download_attachment', arguments: {message_id: 'INBOX|1', attachment: '0'}}})}); return {status: response.status, body: await response.json()}; };
  const download = url => fetch(origin + new URL(url).pathname);
  try {
    assert.equal((await call('invalid')).status, 401);
    const list = await call(token, 'tools/list'); assert.match(list.body.result.tools[0].description, /download_url/);
    const direct = await call(token); assert.equal(direct.body.result.isError, undefined);
    assert.equal(await (await download(direct.body.result.structuredContent.download_url)).text(), '%PDF-test');
    const oauth = provider.issueTokens({clientId: 'test-client', scopes: ['mail:full']});
    const result = await call(oauth.access_token); assert.equal(result.body.result.content[1].type, 'resource_link');
    const url = result.body.result.structuredContent.download_url;
    assert.equal((await download(url)).status, 200);
    await provider.revokeToken({client_id: 'test-client'}, {token: oauth.access_token});
    assert.equal((await download(url)).status, 404);
  } finally { downloads.close(); provider.close(); await new Promise(r => server.close(r)); await new Promise(r => upstream.close(r)); await rm(root, {recursive: true, force: true}); }
});
