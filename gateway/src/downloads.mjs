import {createHash, randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir, open, readFile, writeFile, readdir, realpath, rename, rm} from 'node:fs/promises';
import {basename, resolve, sep} from 'node:path';
import {pipeline} from 'node:stream/promises';

const digest = value => createHash('sha256').update(value).digest('hex');
const MAX_FILE_BYTES = 128 * 1024 * 1024;
export const DOWNLOAD_DESCRIPTION = '下载邮件附件，返回可直接通过 HTTPS 获取的 download_url、文件名、大小和 expires_at（最长 1 小时）。请把下载链接交给用户，或用客户端的下载工具保存到本机；saved_to 是服务器路径，不是用户电脑路径。链接过期后重新调用本工具。';

export function describeDownloads(tools) {
  for (const tool of tools) if (tool.name === 'mail_download_attachment') {
    tool.description = DOWNLOAD_DESCRIPTION;
    if (tool.inputSchema?.properties?.dest_dir) tool.inputSchema.properties.dest_dir.description = '远程服务会忽略此参数，使用连接专用目录；下载到本机请使用返回的 download_url。';
  }
  return tools;
}

// Capability URLs expose one immutable snapshot, never a user-selected path.
// The only on-disk lookup key is a hash of a random 256-bit token.
export class AttachmentDownloads {
  constructor({directory, ttlMs = 3600000, clock = Date.now, validateScope = async () => true}) {
    this.directory = resolve(directory);
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.validateScope = validateScope;
    this.queue = Promise.resolve();
    this.ready = mkdir(this.directory, {recursive: true, mode: 0o700}).then(() => this.prune());
    this.timer = setInterval(() => { this.queue = this.queue.catch(() => {}).then(() => this.ready).then(() => this.prune()).catch(() => {}); }, 60000);
    this.timer.unref();
  }
  close() { clearInterval(this.timer); }
  async prune() {
    let count = 0, bytes = 0;
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9]{64}\.(json|bin|part)$/.test(name)) continue;
      const id = name.split('.')[0];
      let record;
      try { record = JSON.parse(await readFile(resolve(this.directory, id + '.json'), 'utf8')); } catch {}
      if (!record || record.expires <= this.clock()) {
        await Promise.all(['json', 'bin', 'part'].map(ext => rm(resolve(this.directory, id + '.' + ext), {force: true})));
      } else if (name.endsWith('.json')) { count++; bytes += record.bytes; }
    }
    return {count, bytes};
  }
  publish(result, options) {
    // Serialize publication and pruning so an unfinished snapshot is never removed.
    const operation = this.queue.catch(() => {}).then(() => this.publishFile(result, options));
    this.queue = operation;
    return operation;
  }
  async publishFile(result, {root, urlPrefix, scope, expiresAt = Infinity}) {
    if (result.isError) return result;
    const value = result.structuredContent || JSON.parse(result.content.find(item => item.type === 'text').text);
    if (value.error || !value.saved_to) throw new Error('Attachment download did not return a file');
    await this.ready;
    const allowed = await realpath(root), path = resolve(value.saved_to);
    if (!path.startsWith(allowed + sep) || await realpath(path) !== path) throw new Error('Attachment outside download directory');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const token = randomBytes(32).toString('base64url'), id = digest(token);
    const binary = resolve(this.directory, id + '.bin'), temporary = resolve(this.directory, id + '.part');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('Attachment exceeds download limit');
      const usage = await this.prune();
      if (usage.count >= 256 || usage.bytes + stat.size > 1024 * 1024 * 1024) throw new Error('Attachment download cache is full; retry after older links expire');
      const header = Buffer.alloc(5); await file.read(header, 0, 5, 0);
      const filename = basename(String(value.filename || path).replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 240) || 'attachment';
      const mime = header.toString() === '%PDF-' ? 'application/pdf' : /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value.content_type || '') ? value.content_type : 'application/octet-stream';
      const expires = Math.min(this.clock() + this.ttlMs, expiresAt);
      if (expires <= this.clock() || !await this.validateScope(scope)) throw new Error('Attachment authorization expired');
      const output = await open(temporary, 'wx', 0o600);
      try { await pipeline(file.createReadStream({start: 0, autoClose: false}), output.createWriteStream({autoClose: true})); }
      finally { await output.close(); }
      await rename(temporary, binary);
      const record = {filename, mime, bytes: stat.size, expires, scope};
      await writeFile(resolve(this.directory, id + '.json'), JSON.stringify(record), {mode: 0o600, flag: 'wx'});
      const download_url = urlPrefix.replace(/\/$/, '') + '/' + token;
      const data = {...value, bytes: stat.size, content_type: mime, download_url, expires_at: new Date(expires).toISOString(), download_note: '用 download_url 下载到客户端。saved_to 仅为服务器路径；链接过期后重新调用 mail_download_attachment。'};
      return {...result, content: [{type: 'text', text: JSON.stringify(data)}, {type: 'resource_link', uri: download_url, name: filename, mimeType: mime, size: stat.size}], structuredContent: data};
    } catch (error) {
      await Promise.all(['json', 'bin', 'part'].map(ext => rm(resolve(this.directory, id + '.' + ext), {force: true})));
      throw error;
    } finally { await file.close(); }
  }
  async serve(req, res, namespace) {
    res.set({'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Robots-Tag': 'noindex, nofollow, noarchive'});
    const missing = () => res.status(404).json({error: '下载链接无效或已过期，请重新下载附件'});
    const token = req.params.token;
    if (!/^[A-Za-z0-9_-]{43}$/.test(token || '')) return missing();
    await this.ready;
    const id = digest(token); let record;
    try { record = JSON.parse(await readFile(resolve(this.directory, id + '.json'), 'utf8')); } catch { return missing(); }
    if (record.expires <= this.clock() || record.scope.namespace !== namespace || !await this.validateScope(record.scope)) return missing();
    res.download(resolve(this.directory, id + '.bin'), record.filename, {headers: {'Content-Type': record.mime}, cacheControl: false, lastModified: false}, error => {
      if (error && !res.headersSent) missing();
      else if (error) res.destroy();
    });
  }
}
