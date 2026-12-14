"use strict";
const fs = require('node:fs/promises'), path = require('node:path'), crypto = require('node:crypto');
const { TrendsError } = require('./trends-mcp');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function createClientProjectStore() {
  const queues = new Map();
  async function location(projectFile, create) {
    if (typeof projectFile !== 'string' || !path.isAbsolute(projectFile) || !/\.aepx?$/i.test(projectFile))
      throw new TrendsError('CLIENT_PROJECT_REQUIRED', 'Сначала сохраните проект After Effects.');
    const project = await fs.lstat(projectFile);
    if (!project.isFile() || project.isSymbolicLink()) throw new TrendsError('CLIENT_PROJECT_REQUIRED', 'Файл проекта недоступен.');
    let root = await fs.realpath(path.dirname(projectFile));
    for (const name of ['B-roll', '.assistant']) {
      root = path.join(root, name);
      if (create) await fs.mkdir(root, { recursive: true });
      const stat = await fs.lstat(root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TrendsError('CLIENT_SETTINGS_PATH', 'Папка настроек проекта должна быть обычной папкой.');
    }
    return path.join(root, 'client-' + crypto.createHash('sha256').update(path.basename(projectFile).toLowerCase()).digest('hex').slice(0, 20) + '.json');
  }
  async function load(projectFile) {
    try {
      const file = await location(projectFile, false), stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new TrendsError('CLIENT_SETTINGS_INVALID', 'Настройки клиента повреждены.');
      const value = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!UUID.test(value.clientId || '') || typeof value.name !== 'string' || !UUID.test(value.revision || '')) throw Error('invalid');
      return { clientId: value.clientId, name: value.name.slice(0, 200), revision: value.revision };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof TrendsError) throw error;
      throw new TrendsError('CLIENT_SETTINGS_INVALID', 'Не удалось прочитать выбор клиента этого проекта.');
    }
  }
  async function save(projectFile, client) {
    if (!UUID.test(client?.clientId || '') || typeof client.name !== 'string') throw new TrendsError('CLIENT_INVALID', 'Выберите доступного клиента Trends.');
    const key = path.resolve(projectFile).toLowerCase(), previous = queues.get(key) || Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      const file = await location(projectFile, true), temp = file + '.' + crypto.randomUUID() + '.tmp';
      const value = { clientId: client.clientId, name: client.name.slice(0, 200), revision: crypto.randomUUID() };
      try { await fs.writeFile(temp, JSON.stringify(value), { flag: 'wx' }); await fs.rename(temp, file); }
      finally { await fs.rm(temp, { force: true }).catch(() => {}); }
      return value;
    });
    queues.set(key, work);
    try { return await work; } finally { if (queues.get(key) === work) queues.delete(key); }
  }
  return { load, save };
}
module.exports = { createClientProjectStore };
