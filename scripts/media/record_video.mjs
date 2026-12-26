#!/usr/bin/env node
/**
 * Record an Altera PROD demo scenario using CDP Page.startScreencast (lossless PNG
 * frames, zero dependency on Playwright's bundled ffmpeg revision), with smooth
 * synthetic cursor, click ripple, shortcut key HUD, and synchronized timeline.json.
 * Usage:
 *   NODE_PATH="$(npm root -g)" node scripts/media/record_video.mjs \
 *     --url http://127.0.0.1:PORT --spec scenario.json --out /tmp/vid-run
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createAlteraSession,
  findSemantics,
  navigateRoute,
  parseArgs,
  settle,
} from './lib/flutter_driver.mjs';

const args = parseArgs();
if (!args.url || !args.spec || !args.out) {
  console.error('Usage: record_video.mjs --url <http://127.0.0.1:PORT> --spec <scenario.json> --out <dir>');
  process.exit(2);
}

const ffmpegBin = args.ffmpeg || 'ffmpeg';
const spec = JSON.parse(fs.readFileSync(args.spec, 'utf8'));
const outDir = path.resolve(args.out);
const framesDir = path.join(outDir, 'raw-frames');
fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });

const layout = spec.layout === 'mobile' ? 'mobile' : 'desktop';
const viewport = layout === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 };

async function injectOverlay(page) {
  await page.evaluate(() => {
    if (document.getElementById('altera-vid-overlay')) return;
    const style = document.createElement('style');
    style.textContent = `
      #altera-vid-overlay { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; overflow: hidden; }
      #altera-vid-cursor {
        position: fixed; left: 0; top: 0; width: 26px; height: 26px;
        transform: translate(720px, 450px);
        transition: transform 420ms cubic-bezier(0.4, 0, 0.2, 1);
        filter: drop-shadow(0 2px 4px rgba(0,0,0,0.28));
      }
      .altera-vid-ripple {
        position: fixed; width: 20px; height: 20px; margin-left: -10px; margin-top: -10px;
        border-radius: 999px; border: 3px solid #4CAF40; background: rgba(76,175,64,0.18);
        animation: alteraRipple 380ms cubic-bezier(0.4, 0, 0.2, 1) forwards;
      }
      @keyframes alteraRipple {
        from { transform: scale(0.5); opacity: 0.9; }
        to { transform: scale(2.8); opacity: 0; }
      }
      #altera-vid-hud {
        position: fixed; right: 24px; bottom: 24px; padding: 8px 14px;
        border-radius: 10px; background: rgba(18, 36, 29, 0.9); color: #FFFFFF;
        font: 600 16px/1.2 Arial, Helvetica, sans-serif; letter-spacing: 0.02em;
        opacity: 0; transition: opacity 150ms ease;
      }
    `;
    document.head.appendChild(style);
    const root = document.createElement('div');
    root.id = 'altera-vid-overlay';
    root.innerHTML = `
      <svg id="altera-vid-cursor" viewBox="0 0 24 24" fill="none">
        <path d="M4 3L19 11L12.5 13L10 20L4 3Z" fill="#FFFFFF" stroke="#12241D" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
      <div id="altera-vid-hud"></div>
    `;
    document.body.appendChild(root);
  });
}

async function moveCursor(page, x, y, durationMs = 420) {
  await page.evaluate(
    ([cx, cy, dur]) => {
      const el = document.getElementById('altera-vid-cursor');
      if (el) {
        el.style.transitionDuration = `${dur}ms`;
        el.style.transform = `translate(${Math.round(cx)}px, ${Math.round(cy)}px)`;
      }
    },
    [x, y, durationMs],
  );
  await page.mouse.move(x, y);
  await page.waitForTimeout(durationMs + 40);
}

async function clickWithRipple(page, x, y, resolveTarget = null) {
  await moveCursor(page, x, y, 420);
  let clickX = x;
  let clickY = y;
  if (resolveTarget) {
    const fresh = await resolveTarget();
    if (fresh) {
      clickX = fresh.rect[0] + fresh.rect[2] / 2;
      clickY = fresh.rect[1] + fresh.rect[3] / 2;
      if (Math.hypot(clickX - x, clickY - y) > 4) {
        await moveCursor(page, clickX, clickY, 120);
      }
    }
  }
  await page.evaluate(
    ([cx, cy]) => {
      const root = document.getElementById('altera-vid-overlay');
      if (!root) return;
      const r = document.createElement('div');
      r.className = 'altera-vid-ripple';
      r.style.left = `${Math.round(cx)}px`;
      r.style.top = `${Math.round(cy)}px`;
      root.appendChild(r);
      setTimeout(() => r.remove(), 420);
    },
    [clickX, clickY],
  );
  await page.mouse.click(clickX, clickY);
}

async function showKeyHud(page, label, ms = 900) {
  await page.evaluate((text) => {
    const hud = document.getElementById('altera-vid-hud');
    if (hud) {
      hud.textContent = text;
      hud.style.opacity = '1';
    }
  }, label);
  await page.waitForTimeout(ms);
  await page.evaluate(() => {
    const hud = document.getElementById('altera-vid-hud');
    if (hud) hud.style.opacity = '0';
  });
}

const persona = spec.persona || 'owner';
const { browser, context, page, metrics } = await createAlteraSession({
  url: args.url,
  persona,
  width: viewport.width,
  height: viewport.height,
  deviceScaleFactor: 1,
  extraPrefs: spec.prefs || {},
});

const cdp = await context.newCDPSession(page);
const capturedFrames = [];
let captureStartMs = 0;

cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
  const nowMs = Date.now();
  const idx = capturedFrames.length;
  const filename = `frame-${String(idx).padStart(5, '0')}.png`;
  fs.writeFileSync(path.join(framesDir, filename), Buffer.from(data, 'base64'));
  capturedFrames.push({ file: filename, tMs: nowMs - captureStartMs, cdpTs: metadata.timestamp });
  await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
});

const timelineBeats = [];
let recordingEndedMs = 0;

try {
  await navigateRoute(page, spec.route, spec.startWaitMs || 1800);
  await injectOverlay(page);
  await page.waitForTimeout(250);

  captureStartMs = Date.now();
  await cdp.send('Page.startScreencast', {
    format: 'png',
    maxWidth: viewport.width,
    maxHeight: viewport.height,
    everyNthFrame: 1,
  });
  await page.waitForTimeout(150);

  for (let i = 0; i < spec.beats.length; i += 1) {
    const beat = spec.beats[i];
    const startMs = Date.now() - captureStartMs;
    let targetRect = null;

    if (beat.action === 'hold') {
      if (beat.target) {
        const hit = await findSemantics(page, beat.target, { exact: beat.exact, nth: beat.nth || 0 });
        if (hit) targetRect = hit.rect;
      }
      await page.waitForTimeout(beat.holdMs || 1800);
    } else if (beat.action === 'click-text') {
      const lookup = () => findSemantics(page, beat.target, { exact: beat.exact, nth: beat.nth || 0 });
      const hit = await lookup();
      if (!hit) throw new Error(`Beat ${i + 1} target not found: ${beat.target}`);
      targetRect = hit.rect;
      await clickWithRipple(page, hit.rect[0] + hit.rect[2] / 2, hit.rect[1] + hit.rect[3] / 2, lookup);
      await settle(page, beat.holdMs || 1400, 2000);
    } else if (beat.action === 'type') {
      await page.keyboard.type(beat.text || '', { delay: beat.delayMs || 35 });
      await page.waitForTimeout(beat.holdMs || 900);
    } else if (beat.action === 'key') {
      await showKeyHud(page, beat.hud || beat.key, 350);
      await page.keyboard.press(beat.key);
      await page.waitForTimeout(beat.holdMs || 1100);
    } else if (beat.action === 'scroll') {
      const dy = (beat.direction === 'up' ? -1 : 1) * (beat.amount || 360);
      await page.mouse.wheel(0, dy);
      await page.waitForTimeout(beat.holdMs || 1200);
    } else if (beat.action === 'route') {
      await navigateRoute(page, beat.route, beat.holdMs || 1600, { settleQuietMs: 400, settleTimeoutMs: 1500 });
      await injectOverlay(page);
    } else {
      throw new Error(`Unknown video beat action: ${beat.action}`);
    }

    const endMs = Date.now() - captureStartMs;
    timelineBeats.push({
      beatIndex: i,
      title: beat.title,
      kind: beat.kind || 'action',
      speed: beat.speed,
      zoom: beat.zoom || 1.0,
      targetRect,
      startMs,
      endMs,
    });
  }

  recordingEndedMs = Date.now() - captureStartMs;
  await cdp.send('Page.stopScreencast').catch(() => {});
} finally {
  await context.close();
  await browser.close();
}

const driverMeta = {
  ok: metrics.severe_count === 0 && metrics.page_error_count === 0 && metrics.missing_mock_count === 0,
  ...metrics,
  captured_frames: capturedFrames.length,
};
fs.writeFileSync(path.join(outDir, 'driver-meta.json'), JSON.stringify(driverMeta, null, 2) + '\n');

if (!capturedFrames.length) {
  throw new Error('No screencast frames were captured.');
}

// Assemble CFR 30fps raw.mp4 preserving real frame durations (let ffmpeg resample to 30fps)
const concatLines = ['ffconcat version 1.0'];
const totalMs = Math.max(recordingEndedMs, capturedFrames[capturedFrames.length - 1].tMs + 34);
for (let i = 0; i < capturedFrames.length; i += 1) {
  const cur = capturedFrames[i];
  const nextT = i + 1 < capturedFrames.length ? capturedFrames[i + 1].tMs : totalMs;
  const deltaMs = nextT - cur.tMs;
  if (deltaMs <= 0 && i + 1 < capturedFrames.length) continue;
  const durSec = Math.max(0.001, deltaMs / 1000);
  concatLines.push(`file '${path.join(framesDir, cur.file)}'`);
  concatLines.push(`duration ${durSec.toFixed(4)}`);
}
// Repeat last file as required by ffmpeg concat demuxer
concatLines.push(`file '${path.join(framesDir, capturedFrames[capturedFrames.length - 1].file)}'`);
const concatPath = path.join(outDir, 'frames.ffconcat');
fs.writeFileSync(concatPath, concatLines.join('\n') + '\n');

const rawMp4Path = path.join(outDir, 'raw.mp4');
execFileSync(
  ffmpegBin,
  [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatPath,
    '-vf',
    `fps=30,scale=${viewport.width}:${viewport.height}`,
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '14',
    '-pix_fmt',
    'yuv420p',
    rawMp4Path,
  ],
  { stdio: 'inherit' },
);
fs.rmSync(framesDir, { recursive: true, force: true });

const timeline = {
  id: spec.id,
  version: spec.version || 'v1',
  title: spec.title || spec.id,
  layout,
  theme: spec.theme || (persona === 'accountant' ? 'office' : 'company'),
  viewport,
  rawVideo: 'raw.mp4',
  trimStartMs: 0,
  beats: timelineBeats,
};
fs.writeFileSync(path.join(outDir, 'timeline.json'), JSON.stringify(timeline, null, 2) + '\n');
console.log(JSON.stringify({ ok: driverMeta.ok, rawVideo: rawMp4Path, frames: capturedFrames.length, beats: timelineBeats.length }));
if (!driverMeta.ok) process.exit(1);
