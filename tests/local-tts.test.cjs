const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('install voice languages independently and recognize older installs', async t => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'library-voices-'));
  t.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));
  const tts = path.join(dataDirectory, 'tts');
  const modelsDir = path.join(tts, 'models');
  const python = path.join(tts, 'venv', ...(
    process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']
  ));
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, '');

  const spawned = [];
  t.mock.method(childProcess, 'spawn', (file, args) => {
    assert.equal(file, python);
    spawned.push(args);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'Test NVIDIA GPU' }));

  const { createLocalTtsManager, MODEL_FILES } = require('../dist/local-tts.cjs');
  const sizes = new Map(MODEL_FILES.map(model => [model.name, model.minBytes]));
  sizes.set('kokoro-v1.0.fp16-gpu.onnx', 120 * 1024 * 1024);
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    const stat = statSync(file, ...args);
    if (path.dirname(file) === modelsDir && sizes.has(path.basename(file))) {
      stat.size = sizes.get(path.basename(file));
    }
    return stat;
  });

  const fetched = [];
  let failRussian = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const name = path.posix.basename(new URL(url).pathname);
    fetched.push(name);
    if (name === 'v4_ru.pt' && failRussian) return new Response(null, { status: 503 });
    return new Response('test model');
  });

  const manager = createLocalTtsManager({ dataDirectory });
  assert.equal(manager.getStatus().installed, false);
  await manager.install('en');
  assert.deepEqual(fetched, ['kokoro-v1.0.int8.onnx', 'voices-v1.0.bin']);
  assert(spawned.some(args => args.includes('kokoro-onnx')));
  assert(!spawned.some(args => args.includes('torch')));
  assert(manager.getStatus().languages.en.installed);
  assert(!manager.getStatus().languages.ru.installed);

  await manager.installGpu();
  assert.equal(fetched.at(-1), 'kokoro-v1.0.fp16-gpu.onnx');
  assert(!spawned.some(args => args.includes('torch')));
  assert(manager.getStatus().languages.en.gpuEnabled);

  await assert.rejects(manager.install('ru'), /503/);
  assert(manager.getStatus().languages.en.installed);
  assert(!manager.getStatus().languages.ru.installed);
  failRussian = false;
  await manager.install('ru');
  assert.deepEqual(fetched.slice(-2), ['v4_ru.pt', 'v4_ru.pt']);
  assert(spawned.some(args => args.includes('torch')));
  assert(manager.getStatus().languages.en.gpuEnabled);
  assert(manager.getStatus().languages.ru.installed);
  assert(!manager.getStatus().languages.ru.gpuEnabled);

  fs.writeFileSync(path.join(tts, 'ready.json'), JSON.stringify({ version: 1, cuda: true }));
  const upgraded = createLocalTtsManager({ dataDirectory });
  assert.deepEqual(upgraded.getStatus().languages, {
    en: { installed: true, gpuEnabled: true },
    ru: { installed: true, gpuEnabled: true },
  });
});
