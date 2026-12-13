import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { dataPaths, readSecret } from '../src/storage.mjs';

const schema = 'mailbridge.instance/v1';
const repository = fileURLToPath(new URL('../..', import.meta.url));
const units = ['mailbridge-mcp.service', 'mailbridge-oauth.service'];
const persistentKinds = ['access', 'client', 'refresh'];
const accountsName = 'state/.mailbridge/accounts.json';
const databaseName = 'state/oauth.sqlite';
const stamp = path => {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile()) throw new Error('Expected a regular file: ' + path);
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
};
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Cannot read valid JSON: ' + path);
  }
}
const regularRecord = path => {
  stamp(path);
  const contents = readFileSync(path);
  return { bytes: contents.length, sha256: createHash('sha256').update(contents).digest('hex') };
};

function optionalFiles(dir, extension) {
  if (!existsSync(dir)) return [];
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected a directory: ' + dir);
  return readdirSync(dir).filter(name => name.endsWith(extension)).sort();
}

export function recoveryInputs(paths, envFile, systemdRoot) {
  const files = new Map([
    [accountsName, paths.accounts],
    ['state/oauth-approval-password', paths.password],
    ['state/mcp-bearer-token', paths.bearer],
    ['config/runtime.env', envFile],
  ]);
  for (const name of optionalFiles(paths.graphTokens, '.json')) {
    files.set('state/.mailbridge/tokens/' + name, join(paths.graphTokens, name));
  }
  for (const unit of units) {
    files.set('deploy/' + unit, join(systemdRoot, unit));
    for (const name of optionalFiles(join(systemdRoot, unit + '.d'), '.conf')) {
      files.set('deploy/' + unit + '.d/' + name, join(systemdRoot, unit + '.d', name));
    }
  }
  return files;
}

function oauthSummary(database, complete = false) {
  stamp(database);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    if (complete && db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('OAuth database integrity check failed');
    const kinds = db.prepare('SELECT kind, count(*) AS records FROM oauth GROUP BY kind ORDER BY kind').all();
    if (complete && kinds.some(row => !persistentKinds.includes(row.kind))) throw new Error('Unexpected OAuth records in recovery package');
    return Object.fromEntries(kinds.filter(row => persistentKinds.includes(row.kind)).map(row => [row.kind, row.records]));
  } finally {
    db.close();
  }
}

function accountsCount(path) {
  const { accounts } = readJson(path);
  if (!Array.isArray(accounts) || accounts.some(account => !account || typeof account.name !== 'string')) {
    throw new Error('Invalid MailBridge account store');
  }
  return accounts.length;
}

function secretChecks(password, bearer) {
  readSecret(password, 'OAuth approval password');
  readSecret(bearer, 'Upstream bearer token');
}

function recordInputs(files) {
  return Object.fromEntries([...files].map(([name, path]) => [name, stamp(path)]));
}

function flushOAuth(destination) {
  const db = new DatabaseSync(destination);
  try {
    // Waiting approval requests and single-use codes expire under their existing protocol.
    db.prepare("DELETE FROM oauth WHERE kind IN ('request','code') OR (expires > 0 AND expires <= ?)").run(Math.floor(Date.now() / 1000));
    db.exec('PRAGMA journal_mode=DELETE; VACUUM');
  } finally {
    db.close();
  }
}

function listFiles(root, subdirectory = '') {
  const directory = join(root, subdirectory);
  if (!lstatSync(directory).isDirectory()) throw new Error('Expected a recovery directory');
  return readdirSync(directory).sort().flatMap(name => {
    const entry = subdirectory ? subdirectory + '/' + name : name;
    const info = lstatSync(join(root, entry));
    if (info.isDirectory()) return listFiles(root, entry);
    if (!info.isFile()) throw new Error('Unexpected recovery file type: ' + entry);
    return [entry];
  });
}

export function verify(root) {
  const actual = listFiles(root).filter(name => name !== 'manifest.json');
  stamp(join(root, 'manifest.json'));
  const manifest = readJson(join(root, 'manifest.json'));
  const required = [accountsName, databaseName, 'state/oauth-approval-password', 'state/mcp-bearer-token', 'config/runtime.env',
    ...units.map(unit => 'deploy/' + unit)];
  const optional = /^(state\/\.mailbridge\/tokens\/[^/]+\.json|deploy\/mailbridge-(mcp|oauth)\.service\.d\/[^/]+\.conf)$/;
  if (manifest.schema !== schema || actual.length !== Object.keys(manifest.files).length ||
      required.some(name => !actual.includes(name)) || actual.some(name => !required.includes(name) && !optional.test(name))) {
    throw new Error('Recovery contents differ from the MailBridge layout');
  }
  for (const name of actual) {
    const record = regularRecord(join(root, name));
    const expected = manifest.files[name];
    if (!expected || record.bytes !== expected.bytes || record.sha256 !== expected.sha256) {
      throw new Error('Recovery member differs: ' + name);
    }
    if (name.startsWith('state/.mailbridge/tokens/')) readJson(join(root, name));
  }
  secretChecks(join(root, 'state/oauth-approval-password'), join(root, 'state/mcp-bearer-token'));
  return {
    schema, verified: true, files: actual.length, bytes: actual.reduce((total, name) => total + manifest.files[name].bytes, 0),
    accounts: accountsCount(join(root, accountsName)), oauth: oauthSummary(join(root, databaseName), true),
  };
}

export function importInstance(root, destination) {
  const report = verify(root);
  const target = resolve(destination);
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new Error('Configure an empty target state directory before importing');
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const name of listFiles(root).filter(entry => entry !== 'manifest.json')) {
    let rel;
    if (name.startsWith('state/')) rel = name.slice('state/'.length);
    else if (name === 'config/runtime.env') rel = 'runtime.env';
    else if (name.startsWith('deploy/')) rel = name;
    else throw new Error('Unexpected recovery member: ' + name);
    const out = join(target, rel);
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    copyFileSync(join(root, name), out, constants.COPYFILE_EXCL);
    chmodSync(out, 0o600);
  }
  return { ...report, imported: true, destination: target };
}

export async function exportInstance(profile, requested) {
  const paths = profile.paths;
  const target = join(realpathSync(dirname(requested)), basename(requested));
  for (const source of [paths.state, profile.source, dirname(paths.database), dirname(paths.accounts)]) {
    const offset = relative(realpathSync(source), target);
    if (!offset || (offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset))) {
      throw new Error('Use a new recovery directory outside MailBridge source and live data');
    }
  }
  const inputs = () => recoveryInputs(paths, profile.envFile, profile.systemdRoot);
  const files = inputs();
  const before = recordInputs(files);
  mkdirSync(target, { mode: 0o700 });
  try {
    const output = join(target, databaseName);
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    stamp(paths.database);
    const db = new DatabaseSync(paths.database, { readOnly: true });
    try {
      await backup(db, output);
    } finally {
      db.close();
    }
    flushOAuth(output);
    chmodSync(output, 0o600);
    for (const [name, path] of files) {
      const destination = join(target, name);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      copyFileSync(path, destination, constants.COPYFILE_EXCL);
      chmodSync(destination, 0o600);
    }
    if (JSON.stringify(before) !== JSON.stringify(recordInputs(inputs()))) {
      throw new Error('Configuration changed during capture. Retry after edits finish.');
    }
    const records = Object.fromEntries([...files.keys(), databaseName].sort().map(name => [name, regularRecord(join(target, name))]));
    writeFileSync(join(target, 'manifest.json'), JSON.stringify({ schema, revision: profile.revision, files: records }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' });
    return verify(target);
  } catch (error) {
    rmSync(target, { force: true, recursive: true });
    throw error;
  }
}

function productionProfile() {
  const canonicalEnv = '/var/lib/mailbridge/runtime.env';
  const envFile = existsSync(canonicalEnv) ? canonicalEnv : realpathSync(join(repository, '.env'));
  const env = parseEnv(readFileSync(envFile, 'utf8'));
  const paths = dataPaths({ ...process.env, ...env });
  const revision = execFileSync('git', ['-c', 'safe.directory=' + resolve(repository), '-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { paths, envFile, source: repository, systemdRoot: '/etc/systemd/system', revision };
}

async function cli([command, destination, targetDir, ...extra]) {
  const isImport = command === 'import' || command === 'restore';
  if (extra.length || (isImport && (!destination || !targetDir)) || (!isImport && (Boolean(targetDir) || ((command === 'export' || command === 'verify') !== Boolean(destination))))) {
    throw new Error('Usage: data:recovery -- describe | check | export DIRECTORY | verify DIRECTORY | import DIRECTORY TARGET_STATE_DIR');
  }
  if (command === 'verify') return verify(resolve(destination));
  if (isImport) return importInstance(resolve(destination), resolve(targetDir));
  const profile = productionProfile();
  const { paths } = profile;
  const files = recoveryInputs(paths, profile.envFile, profile.systemdRoot);
  if (command === 'describe') {
    return {
      schema, revision: profile.revision, database: paths.database, paths: Object.fromEntries(files),
      generated: [paths.attachmentFiles, paths.attachmentLinks, paths.mailIndex],
    };
  }
  if (command === 'check') {
    const signatures = recordInputs(files);
    secretChecks(paths.password, paths.bearer);
    return { schema, checked: true, files: Object.keys(signatures).length + 1, accounts: accountsCount(paths.accounts), oauth: oauthSummary(paths.database) };
  }
  if (command === 'export') return exportInstance(profile, resolve(destination));
  throw new Error('Usage: data:recovery -- describe | check | export DIRECTORY | verify DIRECTORY | import DIRECTORY TARGET_STATE_DIR');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.umask(0o077);
  try {
    console.log(JSON.stringify(await cli(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
