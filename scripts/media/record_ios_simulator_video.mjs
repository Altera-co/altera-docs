#!/usr/bin/env node
/**
 * Record an Altera PROD demo scenario directly from a booted iOS Simulator
 * using `xcrun simctl io <UDID> recordVideo` and drive instant SPA navigation
 * through `altera-app`'s in-app `agent_control.dart` HTTP server.
 *
 * Usage:
 *   node scripts/media/record_ios_simulator_video.mjs \
 *     --udid <UDID> --port <PORT> --spec scenario.json --out /tmp/vid-run
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

function parseArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs();
if (!args.udid || !args.port || !args.spec || !args.out) {
  console.error('Usage: record_ios_simulator_video.mjs --udid <UDID> --port <PORT> --spec <scenario.json> --out <dir> [--app-log <path>]');
  process.exit(2);
}

const udid = args.udid;
const baseUrl = `http://127.0.0.1:${args.port}`;
const ffprobeBin = args.ffprobe || 'ffprobe';
const spec = JSON.parse(fs.readFileSync(args.spec, 'utf8'));
const outDir = path.resolve(args.out);
const OWNED_FILES = ['raw.mp4', 'raw-cfr.mp4', 'driver-meta.json', 'timeline.json'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ctl(method, endpoint, body = undefined, timeoutMs = 20000) {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`agent_control ${method} ${endpoint} failed (${res.status}): ${text}`);
  }
  return text;
}

async function waitHealth(maxWaitMs = 30000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const text = (await ctl('GET', '/health', undefined, 3000)).trim();
      if (text === 'ok') return;
    } catch (_) {}
    await sleep(400);
  }
  throw new Error(`agent_control server at ${baseUrl} did not become ready within ${maxWaitMs}ms`);
}

function resolveCompanyRoute(route, currentLocation) {
  if (!route.includes(':companyUsername')) return route;
  const parts = String(currentLocation || '').split('?')[0].split('/');
  const company = parts[1] === 'c' && parts[2] ? parts[2] : 'manufaktura-lipowa-sp-z-oo-11';
  return route.replaceAll(':companyUsername', company);
}

function normalizeNode(raw) {
  const label = String(raw.label || raw.value || raw.hint || raw.tooltip || '')
    .replace(/\s+/g, ' ')
    .trim();
  const rect = raw.rect
    ? Array.isArray(raw.rect)
      ? raw.rect.map(Number)
      : [Number(raw.rect.left ?? raw.rect.x ?? 0), Number(raw.rect.top ?? raw.rect.y ?? 0), Number(raw.rect.width ?? 0), Number(raw.rect.height ?? 0)]
    : [Number(raw.left ?? raw.x ?? 0), Number(raw.top ?? raw.y ?? 0), Number(raw.width ?? 0), Number(raw.height ?? 0)];
  return { label, rect };
}

function flattenSemantics(payload) {
  const out = [];
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (item && typeof item === 'object') {
        const node = normalizeNode(item);
        if (node.label && node.rect[2] > 0 && node.rect[3] > 0) out.push(node);
        if (Array.isArray(item.children)) out.push(...flattenSemantics(item.children));
      }
    }
  } else if (payload && typeof payload === 'object') {
    if (payload.root) return flattenSemantics(payload.root);
    if (Array.isArray(payload.nodes)) return flattenSemantics(payload.nodes);
    const node = normalizeNode(payload);
    if (node.label && node.rect[2] > 0 && node.rect[3] > 0) out.push(node);
    if (Array.isArray(payload.children)) out.push(...flattenSemantics(payload.children));
  }
  return out;
}

function isVisible(rect, vw, vh) {
  const [l, t, w, h] = rect;
  if (w <= 0 || h <= 0) return false;
  const cx = l + w / 2;
  const cy = t + h / 2;
  return cx >= 0 && cx <= vw && cy >= 0 && cy <= vh;
}

async function getSemanticsSnapshot() {
  const raw = await ctl('GET', '/semantics', undefined, 15000);
  return JSON.parse(raw);
}

async function findTarget(needle, { exact = false, nth = 0, viewW, viewH }) {
  const snap = await getSemanticsSnapshot();
  const nodes = flattenSemantics(snap);
  const low = needle.toLowerCase();
  const hits = nodes.filter((n) => {
    const lbl = n.label.toLowerCase();
    return exact ? lbl === low : lbl.includes(low);
  });
  hits.sort((a, b) => {
    const vis = Number(isVisible(b.rect, viewW, viewH)) - Number(isVisible(a.rect, viewW, viewH));
    return vis || a.rect[2] * a.rect[3] - b.rect[2] * b.rect[3];
  });
  const visibleHits = hits.filter((h) => isVisible(h.rect, viewW, viewH));
  return visibleHits[nth] ?? null;
}

function probeVideo(filePath) {
  const out = execFileSync(
    ffprobeBin,
    [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  const info = JSON.parse(out);
  const stream = info.streams[0];
  return {
    width: Number(stream.width),
    height: Number(stream.height),
    duration: Number(info.format?.duration ?? 0),
  };
}

function startRecording(outputFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'xcrun',
      ['simctl', 'io', udid, 'recordVideo', '--codec=h264', '--mask=ignored', '--force', outputFile],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let started = false;
    let stopRequested = false;
    let unexpectedExit = null;
    let stderrBuf = '';

    const completion = new Promise((resolveExit) => {
      child.once('exit', (code, signal) => {
        if (started && !stopRequested) {
          unexpectedExit = { code, signal, stderr: stderrBuf.slice(-500) };
        }
        resolveExit({ code, signal });
      });
    });

    const timer = setTimeout(() => {
      if (!started) {
        stopRequested = true;
        child.kill('SIGINT');
        reject(new Error(`simctl recordVideo did not report "Recording started" within 15s. stderr=${stderrBuf}`));
      }
    }, 15000);

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrBuf += text;
      if (!started && text.includes('Recording started')) {
        started = true;
        clearTimeout(timer);
        resolve({
          child,
          recordStartMs: Date.now(),
          completion,
          markStopping: () => {
            stopRequested = true;
          },
          getUnexpectedExit: () => unexpectedExit,
        });
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!started) reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (!started) {
        reject(new Error(`simctl recordVideo exited early code=${code} signal=${signal} stderr=${stderrBuf}`));
      }
    });
  });
}

async function stopRecording(rec) {
  rec.markStopping();
  if (rec.child.exitCode !== null || rec.child.signalCode !== null) {
    await rec.completion;
    return;
  }
  const timer = setTimeout(() => {
    rec.child.kill('SIGTERM');
  }, 10000);
  try {
    rec.child.kill('SIGINT');
    await rec.completion;
  } finally {
    clearTimeout(timer);
  }
}

// --- Main execution ---
await waitHealth(30000);

fs.mkdirSync(outDir, { recursive: true });
for (const owned of OWNED_FILES) {
  fs.rmSync(path.join(outDir, owned), { force: true });
}

const initialLoc = (await ctl('GET', '/location')).trim();
const initialRoute = resolveCompanyRoute(spec.route, initialLoc);
console.log(`Initial location=${initialLoc} -> navigating to ${initialRoute}`);
await ctl('POST', '/route', initialRoute);
await ctl('GET', '/settle?quiet=600&timeout=12000');
await sleep(spec.startWaitMs || 800);

// Derive pixel coordinate space from /semantics (falls back to 1320x2868 for iPhone 17 Pro Max)
let viewW = Number(args.width || 1320);
let viewH = Number(args.height || 2868);
try {
  const snap = await getSemanticsSnapshot();
  if (snap && !Array.isArray(snap)) {
    if (Array.isArray(snap.physicalSize) && snap.physicalSize.length === 2) {
      const w = Number(snap.physicalSize[0]);
      const h = Number(snap.physicalSize[1]);
      if (w > 0 && h > 0) {
        viewW = w;
        viewH = h;
      }
    } else {
      const w = Number(snap.width || snap.viewport?.width || 0);
      const h = Number(snap.height || snap.viewport?.height || 0);
      if (w > 0 && h > 0) {
        viewW = w;
        viewH = h;
      }
    }
  }
  const all = flattenSemantics(snap);
  let maxX = 0;
  let maxY = 0;
  for (const n of all) {
    maxX = Math.max(maxX, n.rect[0] + n.rect[2]);
    maxY = Math.max(maxY, n.rect[1] + n.rect[3]);
  }
  if (maxX > 0 && maxY > 0 && !args.width) {
    console.log(`Semantics extent: ${Math.round(maxX)}x${Math.round(maxY)} (using view=${viewW}x${viewH})`);
  }
} catch (_) {}

const rawMp4Path = path.join(outDir, 'raw.mp4');
const recorder = await startRecording(rawMp4Path);
const { recordStartMs } = recorder;
console.log(`Recording started at ${recordStartMs} -> ${rawMp4Path}`);

const timelineBeats = [];
try {
  // Small lead-in so first beat captures settled frame cleanly
  await sleep(180);

  for (let i = 0; i < spec.beats.length; i += 1) {
    const beat = spec.beats[i];
    const beatStartWall = Date.now();
    const startMs = beatStartWall - recordStartMs;
    const holdMs = beat.holdMs || 2400;
    let targetRect = null;

    console.log(`Beat ${i + 1}/${spec.beats.length}: ${beat.action} — ${beat.title}`);

    if (beat.action === 'hold') {
      await ctl('GET', '/settle?quiet=400&timeout=4000').catch(() => {});
      const elapsed = Date.now() - beatStartWall;
      if (holdMs > elapsed) await sleep(holdMs - elapsed);
    } else if (beat.action === 'scroll' || beat.action === 'drag') {
      const cx = Math.round(viewW * 0.5);
      const isUp = beat.direction === 'up';
      const y1 = Math.round(viewH * (isUp ? 0.32 : 0.72));
      const y2 = Math.round(viewH * (isUp ? 0.72 : 0.28));
      await ctl('POST', '/pointer', `drag ${cx} ${y1} ${cx} ${y2}`);
      await ctl('GET', '/settle?quiet=450&timeout=4000').catch(() => {});
      const elapsed = Date.now() - beatStartWall;
      if (holdMs > elapsed) await sleep(holdMs - elapsed);
    } else if (beat.action === 'route') {
      const curLoc = (await ctl('GET', '/location')).trim();
      const target = resolveCompanyRoute(beat.route, curLoc);
      await ctl('POST', '/route', target);
      await ctl('GET', '/settle?quiet=500&timeout=4000').catch(() => {});
      const elapsed = Date.now() - beatStartWall;
      if (holdMs > elapsed) await sleep(holdMs - elapsed);
    } else if (beat.action === 'click-text') {
      const hit = await findTarget(beat.target, { exact: Boolean(beat.exact), nth: beat.nth || 0, viewW, viewH });
      if (!hit) {
        throw new Error(`Beat ${i + 1} target not found on screen: "${beat.target}"`);
      }
      targetRect = hit.rect;
      const cx = Math.round(hit.rect[0] + hit.rect[2] / 2);
      const cy = Math.round(hit.rect[1] + hit.rect[3] / 2);
      console.log(`  tapping "${hit.label}" at (${cx}, ${cy})`);
      await ctl('POST', '/pointer', `tap ${cx} ${cy}`);
      await ctl('GET', '/settle?quiet=500&timeout=4000').catch(() => {});
      const elapsed = Date.now() - beatStartWall;
      if (holdMs > elapsed) await sleep(holdMs - elapsed);
    } else {
      throw new Error(`Unknown beat action: ${beat.action}`);
    }

    const endMs = Date.now() - recordStartMs;
    timelineBeats.push({
      beatIndex: i,
      title: beat.title,
      kind: beat.kind || 'action',
      speed: beat.speed ?? 1.0,
      zoom: 1.0,
      targetRect,
      startMs,
      endMs,
    });
  }

  await sleep(200);
} finally {
  await stopRecording(recorder);
}

const unexpectedExit = recorder.getUnexpectedExit();
if (unexpectedExit) {
  throw new Error(
    `simctl recordVideo terminated unexpectedly during capture (code=${unexpectedExit.code}, signal=${unexpectedExit.signal}): ${unexpectedExit.stderr}`,
  );
}

const probedRaw = probeVideo(rawMp4Path);
console.log(`Finalized VFR raw.mp4: ${probedRaw.width}x${probedRaw.height}, duration=${probedRaw.duration.toFixed(2)}s`);

// simctl io recordVideo writes VFR H.264 that skips frames while idle; convert to 30fps CFR
// so segment seeks in render_doc_video.py land on exact beat timestamps (including static beat 1).
const cfrMp4Path = path.join(outDir, 'raw-cfr.mp4');
execFileSync(
  args.ffmpeg || 'ffmpeg',
  [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', rawMp4Path,
    '-vf', 'fps=30',
    '-fps_mode', 'cfr',
    '-r', '30',
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '14',
    '-pix_fmt', 'yuv420p',
    cfrMp4Path,
  ],
  { stdio: 'inherit' },
);
const probed = probeVideo(cfrMp4Path);
console.log(`Converted CFR raw-cfr.mp4: ${probed.width}x${probed.height}, duration=${probed.duration.toFixed(2)}s`);

let logMetricsCollected = false;
let missingMockCount = null;
let severeCount = null;
let pageErrorCount = null;
let consoleErrors = [];
let runOk = false;

if (args['app-log'] && typeof args['app-log'] === 'string' && fs.existsSync(args['app-log'])) {
  const logLines = fs.readFileSync(args['app-log'], 'utf8').split(/\r?\n/);
  const mockLines = [];
  const severeLines = [];
  for (const line of logLines) {
    if (line.includes('Failed performing mock request')) mockLines.push(`[mock] ${line.slice(0, 300)}`);
    if (line.includes('SEVERE:')) severeLines.push(`[SEVERE] ${line.slice(0, 300)}`);
  }
  logMetricsCollected = true;
  missingMockCount = mockLines.length;
  severeCount = severeLines.length;
  pageErrorCount = 0;
  consoleErrors = [...mockLines, ...severeLines].slice(0, 20);
  runOk = missingMockCount === 0 && severeCount === 0;
}

const driverMeta = {
  ok: runOk,
  recorder: 'ios-simulator',
  udid,
  log_metrics_collected: logMetricsCollected,
  missing_mock_count: missingMockCount,
  severe_count: severeCount,
  page_error_count: pageErrorCount,
  console_errors: consoleErrors,
  raw_duration_sec: Number(probed.duration.toFixed(2)),
};
fs.writeFileSync(path.join(outDir, 'driver-meta.json'), JSON.stringify(driverMeta, null, 2) + '\n');

const timeline = {
  id: spec.id,
  version: spec.version || 'v2',
  title: spec.title || spec.id,
  layout: 'mobile',
  theme: spec.theme || 'company',
  recorder: 'ios-simulator',
  viewport: { width: probed.width, height: probed.height },
  rawVideo: 'raw-cfr.mp4',
  trimStartMs: 0,
  beats: timelineBeats,
};
fs.writeFileSync(path.join(outDir, 'timeline.json'), JSON.stringify(timeline, null, 2) + '\n');
console.log(`Wrote ${path.join(outDir, 'timeline.json')}`);
