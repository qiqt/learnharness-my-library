'use strict';
// Manages local Kokoro and Silero voices.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const MODEL_FILES = [
  {
    name: 'kokoro-v1.0.int8.onnx',
    label: 'Kokoro model (92 MB)',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx',
    minBytes: 40 * 1024 * 1024,
  },
  {
    name: 'voices-v1.0.bin',
    label: 'Kokoro voice pack (28 MB)',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin',
    minBytes: 10 * 1024 * 1024,
  },
  {
    name: 'v4_ru.pt',
    label: 'Silero v4 Russian model (40 MB)',
    url: 'https://models.silero.ai/models/tts/ru/v4_ru.pt',
    minBytes: 20 * 1024 * 1024,
  },
];

const PACKS = {
  en: { name: 'Kokoro', module: 'kokoro_onnx', models: MODEL_FILES.slice(0, 2) },
  ru: { name: 'Silero', module: 'torch', models: MODEL_FILES.slice(2) },
};

const VOICE_LANGUAGES = {
  en: { name: 'English', locale: 'en-US', pack: 'en', voices: [
    ['af_heart', 'Heart (US)'], ['af_bella', 'Bella (US)'], ['af_nicole', 'Nicole (US)'],
    ['af_sky', 'Sky (US)'], ['am_michael', 'Michael (US)'], ['am_adam', 'Adam (US)'],
    ['bf_emma', 'Emma (UK)'], ['bm_george', 'George (UK)'],
  ] },
  es: { name: 'Spanish', locale: 'es', pack: 'en', voices: [
    ['ef_dora', 'Dora'], ['em_alex', 'Alex'], ['em_santa', 'Santa'],
  ] },
  fr: { name: 'French', locale: 'fr-FR', pack: 'en', voices: [['ff_siwis', 'Siwis']] },
  it: { name: 'Italian', locale: 'it-IT', pack: 'en', voices: [['if_sara', 'Sara'], ['im_nicola', 'Nicola']] },
  pt: { name: 'Brazilian Portuguese', locale: 'pt-BR', pack: 'en', voices: [
    ['pf_dora', 'Dora'], ['pm_alex', 'Alex'], ['pm_santa', 'Santa'],
  ] },
  ru: { name: 'Russian', locale: 'ru-RU', pack: 'ru', voices: [
    ['xenia', 'Xenia'], ['baya', 'Baya'], ['kseniya', 'Kseniya'], ['aidar', 'Aidar'], ['eugene', 'Eugene'],
  ] },
};

function localLanguage(value) {
  if (typeof value !== 'string') return '';
  const primary = value.trim().toLowerCase().split(/[-_]/, 1)[0];
  const aliases = { eng: 'en', spa: 'es', fra: 'fr', fre: 'fr', ita: 'it', por: 'pt', rus: 'ru' };
  const language = Object.hasOwn(aliases, primary) ? aliases[primary] : primary;
  return Object.hasOwn(VOICE_LANGUAGES, language) ? language : '';
}

const GPU_MODEL_FILE = {
  name: 'kokoro-v1.0.fp16-gpu.onnx',
  label: 'Kokoro FP16 GPU model (177 MB)',
  url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.fp16-gpu.onnx',
  minBytes: 120 * 1024 * 1024,
};

const IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function detectNvidiaGpu() {
  try {
    const res = spawnSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
      encoding: 'utf8', timeout: 3000, windowsHide: true,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) return res.stdout.trim().split(/\r?\n/)[0].trim();
  } catch { /* no NVIDIA GPU */ }
  return null;
}

function findSystemPython() {
  const candidates = process.platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, prefix] of candidates) {
    try {
      const res = spawnSync(cmd, [...prefix, '-c', 'import sys; print(sys.version_info.major, sys.version_info.minor, sys.executable)'], {
        encoding: 'utf8', timeout: 4000, windowsHide: true,
      });
      if (res.status === 0 && res.stdout) {
        const parts = res.stdout.trim().split(/\s+/);
        const maj = Number(parts[0]), min = Number(parts[1]);
        if (maj === 3 && min >= 10) return { cmd, prefix, version: `${maj}.${min}` };
      }
    } catch { /* try next */ }
  }
  return null;
}

function runCommand(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let stderr = '';
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-1200); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(cmd)} failed (${code}): ${stderr.trim() || 'unknown error'}`));
    });
  });
}

async function downloadFile(url, dest, onProgress, signal) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const response = await fetch(url, { headers: { 'User-Agent': 'learnharness-library' }, signal, redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${path.basename(dest)}`);
  const total = Number(response.headers.get('content-length') || 0);
  let loaded = 0;
  const temp = `${dest}.${process.pid}.part`;
  const writer = fs.createWriteStream(temp);
  const nodeStream = Readable.fromWeb(response.body);
  nodeStream.on('data', chunk => {
    loaded += chunk.length;
    if (onProgress && total > 0) onProgress(Math.min(100, Math.round((loaded / total) * 100)));
  });
  try {
    await pipeline(nodeStream, writer);
    fs.renameSync(temp, dest);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    throw err;
  }
}

function createLocalTtsManager({ dataDirectory, workerScript, signal }) {
  const ttsDir = path.join(dataDirectory, 'tts');
  const venvDir = path.join(ttsDir, 'venv');
  const modelsDir = path.join(ttsDir, 'models');
  const readyMarker = path.join(ttsDir, 'ready.json');
  const venvPython = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');

  let installing = false;
  let stage = '';
  let progress = 0;
  let lastError = null;
  let installPromise = null;
  let gpuName = undefined;

  let worker = null;
  let workerReady = null;
  let rejectWorkerReady = null;
  let nextReqId = 1;
  const pending = new Map();
  let idleTimer = null;

  const getGpuName = () => {
    if (gpuName === undefined) gpuName = detectNvidiaGpu();
    return gpuName;
  };

  const readMarker = () => {
    try { return JSON.parse(fs.readFileSync(readyMarker, 'utf8')); } catch { return null; }
  };

  const hasModel = model => {
    try { return fs.statSync(path.join(modelsDir, model.name)).size >= model.minBytes; }
    catch { return false; }
  };

  const installedEntries = () => {
    const marker = readMarker();
    if (marker?.version === 2) return marker.languages || {};
    if (marker?.version !== 1) return {};
    return Object.fromEntries(Object.keys(PACKS).map(language => [
      language, { cuda: Boolean(marker.cuda), installedAt: marker.installedAt },
    ]));
  };

  const packStatus = () => {
    const entries = installedEntries();
    const hasPython = fs.existsSync(venvPython);
    return Object.fromEntries(Object.entries(PACKS).map(([language, spec]) => {
      const entry = entries[language];
      const installed = Boolean(hasPython && entry && spec.models.every(hasModel));
      const gpuEnabled = installed && Boolean(entry.cuda) && (language !== 'en' || hasModel(GPU_MODEL_FILE));
      return [language, { installed, gpuEnabled }];
    }));
  };

  const writeLanguage = (language, entry) => {
    const marker = { version: 2, languages: { ...installedEntries(), [language]: entry } };
    const temp = `${readyMarker}.${process.pid}.part`;
    fs.writeFileSync(temp, JSON.stringify(marker, null, 2), 'utf8');
    fs.renameSync(temp, readyMarker);
  };

  const isInstalled = () => Object.values(packStatus()).some(entry => entry.installed);

  const getStatus = () => {
    const packs = packStatus();
    const languages = Object.fromEntries(Object.entries(VOICE_LANGUAGES).map(([language, spec]) => [
      language, { ...spec, ...packs[spec.pack] },
    ]));
    const installed = Object.values(packs).filter(entry => entry.installed);
    return {
      languages,
      installed: installed.length > 0,
      installing,
      stage,
      progress,
      error: lastError,
      gpuName: getGpuName(),
      gpuEnabled: installed.some(entry => entry.gpuEnabled),
      canEnableGpu: installed.some(entry => !entry.gpuEnabled),
    };
  };

  const killWorker = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (worker) {
      rejectWorkerReady?.(new Error('Local speech stopped.'));
      rejectWorkerReady = null;
      try { worker.kill(); } catch { /* ignore */ }
      worker = null;
      workerReady = null;
    }
    for (const { reject } of pending.values()) reject(new Error('Local TTS worker stopped'));
    pending.clear();
  };

  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => killWorker(), IDLE_TIMEOUT_MS);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  const ensureWorker = async () => {
    const packs = packStatus();
    if (!Object.values(packs).some(entry => entry.installed)) {
      throw new Error('Install a local voice first.');
    }
    if (worker && workerReady) {
      const current = worker;
      await workerReady;
      if (worker !== current) throw new Error('Local speech stopped.');
      bumpIdle();
      return current;
    }
    killWorker();
    const devices = [packs.en, packs.ru].map(entry => {
      if (!entry.installed) return 'off';
      return entry.gpuEnabled ? 'cuda' : 'cpu';
    });
    const proc = spawn(venvPython, ['-u', workerScript, modelsDir, ...devices], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
    });
    worker = proc;
    let buf = '';
    let stderrTail = '';
    let resolveReady, rejectReady;
    workerReady = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    rejectWorkerReady = rejectReady;

    proc.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk.toString()).slice(-1000); });
    proc.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.ready) {
          if (worker === proc) rejectWorkerReady = null;
          resolveReady();
          continue;
        }
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(new Error(msg.error || 'Local TTS failed'));
        }
      }
    });
    proc.on('error', err => {
      if (worker === proc) { rejectReady(err); killWorker(); }
    });
    proc.on('exit', code => {
      if (worker === proc) {
        const err = new Error(`Local TTS worker exited (${code})${stderrTail ? `: ${stderrTail.trim()}` : ''}`);
        rejectReady(err);
        rejectWorkerReady = null;
        worker = null;
        workerReady = null;
        for (const { reject } of pending.values()) reject(err);
        pending.clear();
      }
    });

    await workerReady;
    if (worker !== proc) throw new Error('Local speech stopped.');
    bumpIdle();
    return proc;
  };

  const speak = async ({ text, language, voice, enVoice, ruVoice, speed }) => {
    const proc = await ensureWorker();
    const id = nextReqId++;
    bumpIdle();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Local TTS timed out'));
        }
      }, 60000);
      pending.set(id, {
        resolve: res => { clearTimeout(timer); bumpIdle(); resolve(res); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      try {
        proc.stdin.write(`${JSON.stringify({ id, text, language, voice, enVoice, ruVoice, speed })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  };

  const runInstall = (task, onUpdate) => {
    if (installing) return installPromise;
    installing = true;
    stage = '';
    progress = 0;
    lastError = null;
    const setStage = (label, pct) => {
      stage = label;
      progress = pct;
      onUpdate?.(getStatus());
    };

    installPromise = Promise.resolve().then(() => task(setStage)).catch(error => {
      lastError = error.message || String(error);
      stage = '';
      throw error;
    }).finally(() => {
      installing = false;
      onUpdate?.(getStatus());
    });
    return installPromise;
  };

  const fetchModel = async (model, setStage, start, span) => {
    if (hasModel(model)) return;
    setStage(`Downloading ${model.label}…`, start);
    await downloadFile(model.url, path.join(modelsDir, model.name), pct => {
      setStage(`Downloading ${model.label} (${pct}%)…`, start + Math.round((pct / 100) * span));
    }, signal);
    if (!hasModel(model)) throw new Error(`The download for ${model.name} is incomplete. Try again.`);
  };

  const install = (language, onUpdate) => {
    const pack = VOICE_LANGUAGES[localLanguage(language)]?.pack;
    if (!pack) throw new Error('Choose a supported language.');
    return runInstall(async setStage => {
      if (packStatus()[pack].installed) return;
      const spec = PACKS[pack];
      fs.mkdirSync(modelsDir, { recursive: true });
      if (!fs.existsSync(venvPython)) {
        setStage('Checking Python 3.10+…', 2);
        const py = findSystemPython();
        if (!py) throw new Error('Python 3.10 or newer is required. Install Python from python.org, then click Install again.');
        setStage(`Creating a Python ${py.version} environment…`, 8);
        await runCommand(py.cmd, [...py.prefix, '-m', 'venv', venvDir], { signal });
      }

      setStage(pack === 'en' ? 'Installing Kokoro…' : 'Installing Silero for Russian…', 25);
      const packages = pack === 'en'
        ? ['kokoro-onnx']
        : ['torch', 'numpy', '--index-url', 'https://download.pytorch.org/whl/cpu'];
      await runCommand(venvPython, ['-m', 'pip', 'install', '--no-input', ...packages], { signal });
      for (const [index, model] of spec.models.entries()) {
        await fetchModel(model, setStage, 55 + index * 20, 20);
      }
      setStage(`Checking ${spec.name} voices…`, 97);
      await runCommand(venvPython, ['-c', `import ${spec.module}, numpy`], { signal });
      writeLanguage(pack, { cuda: false, installedAt: new Date().toISOString() });
      killWorker();
      setStage(`${spec.name} voices are ready`, 100);
    }, onUpdate);
  };

  const installGpu = onUpdate => runInstall(async setStage => {
    if (!getGpuName()) throw new Error('No NVIDIA CUDA GPU was detected.');
    const installed = packStatus();
    if (!Object.values(installed).some(entry => entry.installed)) {
      throw new Error('Install a local voice before enabling GPU acceleration.');
    }

    killWorker();
    if (installed.ru.installed && !installed.ru.gpuEnabled) {
      setStage('Installing CUDA PyTorch for Russian voices…', 15);
      await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--force-reinstall', '--no-input', 'torch', '--index-url', 'https://download.pytorch.org/whl/cu124'], { signal });
      await runCommand(venvPython, ['-c', 'import torch; assert torch.cuda.is_available(), "CUDA not available"'], { signal });
      writeLanguage('ru', { ...installedEntries().ru, cuda: true });
    }

    if (installed.en.installed && !installed.en.gpuEnabled) {
      setStage('Installing ONNX Runtime GPU for English voices…', 52);
      await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--force-reinstall', '--no-input', 'onnxruntime-gpu[cuda,cudnn]==1.23.2'], { signal });
      await fetchModel(GPU_MODEL_FILE, setStage, 70, 24);
      await runCommand(venvPython, ['-c', 'import onnxruntime as ort; ort.preload_dlls(); assert "CUDAExecutionProvider" in ort.get_available_providers(), "ORT CUDA missing"'], { signal });
      writeLanguage('en', { ...installedEntries().en, cuda: true });
    }
    killWorker();
    setStage('GPU acceleration is ready', 100);
  }, onUpdate);

  if (signal) signal.addEventListener('abort', () => killWorker(), { once: true });

  return { getStatus, isInstalled, install, installGpu, speak, dispose: killWorker };
}

module.exports = { createLocalTtsManager, localLanguage, VOICE_LANGUAGES, MODEL_FILES };
