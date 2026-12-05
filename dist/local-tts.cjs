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
    label: 'Kokoro English model (92 MB)',
    url: 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx',
    minBytes: 40 * 1024 * 1024,
  },
  {
    name: 'voices-v1.0.bin',
    label: 'Kokoro English voices (28 MB)',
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
    if (opts.signal) {
      const onAbort = () => { try { child.kill(); } catch { /* ignore */ } reject(new Error('Cancelled')); };
      if (opts.signal.aborted) { onAbort(); return; }
      opts.signal.addEventListener('abort', onAbort, { once: true });
      child.on('exit', () => opts.signal.removeEventListener('abort', onAbort));
    }
    child.on('error', reject);
    child.on('exit', code => {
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

  const hasAllModels = () => MODEL_FILES.every(m => {
    const f = path.join(modelsDir, m.name);
    try { return fs.statSync(f).size >= m.minBytes; } catch { return false; }
  });

  const isInstalled = () => fs.existsSync(venvPython) && fs.existsSync(readyMarker) && hasAllModels();
  const isGpuEnabled = () => {
    const m = readMarker();
    return Boolean(isInstalled() && m && m.cuda);
  };

  const getStatus = () => ({
    installed: isInstalled(),
    installing,
    stage,
    progress,
    error: lastError,
    gpuName: getGpuName(),
    gpuEnabled: isGpuEnabled(),
  });

  const killWorker = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (worker) {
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
    if (!isInstalled()) throw new Error('Local Kokoro + Silero voices are not installed yet.');
    if (worker && workerReady) {
      await workerReady;
      bumpIdle();
      return worker;
    }
    killWorker();
    const proc = spawn(venvPython, ['-u', workerScript, modelsDir, isGpuEnabled() ? 'cuda' : 'cpu'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
    });
    worker = proc;
    let buf = '';
    let stderrTail = '';
    let resolveReady, rejectReady;
    workerReady = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });

    proc.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk.toString()).slice(-1000); });
    proc.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.ready) { resolveReady(); continue; }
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
        worker = null;
        workerReady = null;
        for (const { reject } of pending.values()) reject(err);
        pending.clear();
      }
    });

    await workerReady;
    bumpIdle();
    return proc;
  };

  const speak = async ({ text, enVoice, ruVoice, speed }) => {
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
        proc.stdin.write(`${JSON.stringify({ id, text, enVoice, ruVoice, speed })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  };

  const install = (onProgressUpdate) => {
    if (installing && installPromise) return installPromise;
    installing = true;
    lastError = null;
    const setStage = (label, pct) => {
      stage = label;
      progress = pct;
      if (onProgressUpdate) onProgressUpdate(getStatus());
    };

    installPromise = (async () => {
      try {
        setStage('Checking Python 3.10+…', 2);
        const py = findSystemPython();
        if (!py) throw new Error('Python 3.10 or newer is required. Install Python from python.org, then click Install again.');

        fs.mkdirSync(modelsDir, { recursive: true });
        if (!fs.existsSync(venvPython)) {
          setStage(`Creating isolated Python ${py.version} environment…`, 8);
          await runCommand(py.cmd, [...py.prefix, '-m', 'venv', venvDir], { signal });
        }

        setStage('Installing Kokoro ONNX engine…', 20);
        await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--no-input', 'kokoro-onnx'], { signal });

        setStage('Installing PyTorch CPU for Silero Russian…', 42);
        await runCommand(venvPython, ['-m', 'pip', 'install', '--no-input', 'torch', '--index-url', 'https://download.pytorch.org/whl/cpu'], { signal });

        const basePcts = [62, 78, 86];
        const spanPcts = [16, 8, 10];
        for (let i = 0; i < MODEL_FILES.length; i += 1) {
          const m = MODEL_FILES[i];
          const dest = path.join(modelsDir, m.name);
          let ok = false;
          try { ok = fs.statSync(dest).size >= m.minBytes; } catch { ok = false; }
          if (!ok) {
            setStage(`Downloading ${m.label}…`, basePcts[i]);
            await downloadFile(m.url, dest, p => {
              setStage(`Downloading ${m.label} (${p}%)…`, basePcts[i] + Math.round((p / 100) * spanPcts[i]));
            }, signal);
          }
        }

        setStage('Verifying Kokoro & Silero…', 97);
        await runCommand(venvPython, ['-c', 'import kokoro_onnx, torch; print("OK")'], { signal });
        fs.writeFileSync(readyMarker, JSON.stringify({ version: 1, installedAt: new Date().toISOString() }), 'utf8');
        setStage('Ready (Kokoro EN + Silero RU)', 100);
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
        stage = '';
        throw err;
      } finally {
        installing = false;
        if (onProgressUpdate) onProgressUpdate(getStatus());
      }
    })();

    return installPromise;
  };

  const installGpu = (onProgressUpdate) => {
    if (installing && installPromise) return installPromise;
    installing = true;
    lastError = null;
    const setStage = (label, pct) => {
      stage = label;
      progress = pct;
      if (onProgressUpdate) onProgressUpdate(getStatus());
    };

    installPromise = (async () => {
      try {
        if (!getGpuName()) throw new Error('No NVIDIA CUDA GPU was detected.');
        if (!isInstalled()) throw new Error('Install local voices first before enabling GPU acceleration.');
        killWorker();

        setStage('Installing CUDA PyTorch for Silero GPU…', 15);
        await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--force-reinstall', '--no-input', 'torch', '--index-url', 'https://download.pytorch.org/whl/cu124'], { signal });

        setStage('Installing ONNX Runtime GPU (CUDA 12) for Kokoro…', 52);
        await runCommand(venvPython, ['-m', 'pip', 'uninstall', '-y', 'onnxruntime'], { signal }).catch(() => {});
        await runCommand(venvPython, ['-m', 'pip', 'install', '--upgrade', '--no-input', 'onnxruntime-gpu==1.23.2'], { signal });

        const gpuModelDest = path.join(modelsDir, GPU_MODEL_FILE.name);
        let hasGpuModel = false;
        try { hasGpuModel = fs.statSync(gpuModelDest).size >= GPU_MODEL_FILE.minBytes; } catch { hasGpuModel = false; }
        if (!hasGpuModel) {
          setStage(`Downloading ${GPU_MODEL_FILE.label}…`, 70);
          await downloadFile(GPU_MODEL_FILE.url, gpuModelDest, p => {
            setStage(`Downloading ${GPU_MODEL_FILE.label} (${p}%)…`, 70 + Math.round((p / 100) * 24));
          }, signal);
        }

        setStage('Verifying CUDA acceleration…', 96);
        await runCommand(venvPython, ['-c', 'import torch, onnxruntime as ort; assert torch.cuda.is_available(), "CUDA not available"; assert "CUDAExecutionProvider" in ort.get_available_providers(), "ORT CUDA missing"; print("CUDA OK:", torch.cuda.get_device_name(0))'], { signal });

        const marker = readMarker() || { version: 1, installedAt: new Date().toISOString() };
        marker.cuda = true;
        marker.gpuName = getGpuName();
        marker.cudaInstalledAt = new Date().toISOString();
        fs.writeFileSync(readyMarker, JSON.stringify(marker), 'utf8');
        setStage('GPU acceleration ready (CUDA)', 100);
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
        stage = '';
        throw err;
      } finally {
        installing = false;
        if (onProgressUpdate) onProgressUpdate(getStatus());
      }
    })();

    return installPromise;
  };

  if (signal) signal.addEventListener('abort', () => killWorker(), { once: true });

  return { getStatus, isInstalled, isGpuEnabled, install, installGpu, speak, dispose: killWorker };
}

module.exports = { createLocalTtsManager, MODEL_FILES };
