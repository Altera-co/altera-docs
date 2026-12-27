#!/usr/bin/env node
/**
 * Capture crisp mobile Light-Mode WebP screenshots directly from a booted iOS Simulator
 * via `xcrun simctl io <UDID> screenshot` and Altera's in-app `agent_control` HTTP channel.
 *
 * Usage:
 *   node scripts/media/capture_ios_simulator_shots.mjs \
 *     --udid <UDID> --port <PORT> --spec shots.json --out images/v3 [--only id1,id2]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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
  console.error('Usage: capture_ios_simulator_shots.mjs --udid <UDID> --port <PORT> --spec <shots.json> --out <dir> [--only id1,id2]');
  process.exit(2);
}

const udid = args.udid;
const baseUrl = `http://127.0.0.1:${args.port}`;
const pythonBin = args.python || '/usr/bin/python3';
const annotateScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'annotate_shot.py');
const spec = JSON.parse(fs.readFileSync(args.spec, 'utf8'));
const persona = spec.persona || 'owner';
const theme = spec.theme || (persona === 'accountant' ? 'office' : 'company');
const accent = theme === 'office' ? '#6C5CE0' : '#0D9373';
const haloRgba = theme === 'office' ? '108,92,224,41' : '13,147,115,41';
const outRoot = path.resolve(args.out);
const onlySet = args.only ? new Set(String(args.only).split(',').map((s) => s.trim()).filter(Boolean)) : null;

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
      : [
          Number(raw.rect.left ?? raw.rect.x ?? 0),
          Number(raw.rect.top ?? raw.rect.y ?? 0),
          Number(raw.rect.width ?? 0),
          Number(raw.rect.height ?? 0),
        ]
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

function isVisible(rect, viewW, viewH) {
  const [l, t, w, h] = rect;
  if (w <= 0 || h <= 0) return false;
  if (l + w <= 0 || l >= viewW || t + h <= 0 || t >= viewH) return false;
  const cx = l + w / 2;
  const cy = t + h / 2;
  return cx >= 0 && cx <= viewW && cy >= 0 && cy <= viewH;
}

function readPngSize(pngPath) {
  const raw = execFileSync(
    pythonBin,
    ['-c', `from PIL import Image; im=Image.open(${JSON.stringify(pngPath)}); print(f"{im.width}x{im.height}")`],
    { encoding: 'utf8' },
  ).trim();
  const [w, h] = raw.split('x').map(Number);
  return { width: w, height: h };
}

function findSemanticsHit(nodes, def, { viewW, viewH, dpr }) {
  const needle = String(def.find || '').toLowerCase();
  const exact = Boolean(def.exact);
  const nth = def.nth || 0;
  const minY = def.minY != null ? def.minY * dpr : null;
  const maxY = def.maxY != null ? def.maxY * dpr : null;

  const hits = nodes.filter((n) => {
    if (!isVisible(n.rect, viewW, viewH)) return false;
    const cy = n.rect[1] + n.rect[3] / 2;
    if (minY != null && cy < minY) return false;
    if (maxY != null && cy > maxY) return false;
    const lbl = n.label.toLowerCase();
    return exact ? lbl === needle : lbl.includes(needle);
  });

  hits.sort((a, b) => a.rect[2] * a.rect[3] - b.rect[2] * b.rect[3]);
  return hits[nth] ?? null;
}

async function runStep(step, viewW, viewH, dpr) {
  if (step.action === 'click-text') {
    const snap = JSON.parse(await ctl('GET', '/semantics', undefined, 15000));
    const nodes = flattenSemantics(snap);
    const hit = findSemanticsHit(
      nodes,
      { find: step.target, exact: step.exact, nth: step.nth, minY: step.minY, maxY: step.maxY },
      { viewW, viewH, dpr },
    );
    if (!hit) throw new Error(`click-text target not found: ${step.target}`);
    const cx = Math.round(hit.rect[0] + hit.rect[2] / 2);
    const cy = Math.round(hit.rect[1] + hit.rect[3] / 2);
    await ctl('POST', '/pointer', `tap ${cx} ${cy}`);
    await ctl('GET', '/settle?quiet=600&timeout=12000').catch(() => {});
    if (step.waitMs) await sleep(step.waitMs);
  } else if (step.action === 'wait') {
    await sleep(step.ms || 600);
  } else if (step.action === 'drag' || step.action === 'scroll') {
    const cx = Math.round(viewW * 0.5);
    const isUp = step.direction === 'up' || (step.dy != null && step.dy < 0);
    const y1 = Math.round(viewH * (isUp ? 0.32 : 0.72));
    const y2 = Math.round(viewH * (isUp ? 0.72 : 0.28));
    await ctl('POST', '/pointer', `drag ${cx} ${y1} ${cx} ${y2}`);
    await ctl('GET', '/settle?quiet=500&timeout=10000').catch(() => {});
    if (step.waitMs) await sleep(step.waitMs);
  } else {
    throw new Error(`Unknown pre-shot action: ${step.action}`);
  }
}

await waitHealth(30000);

const mobileShots = spec.shots.filter((s) => s.viewport === 'mobile' && (!onlySet || onlySet.has(s.id)));
if (!mobileShots.length) {
  console.error('No matching mobile shots found.');
  process.exit(2);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'altera-ios-shots-'));
const report = [];
const failures = [];

try {
  for (const shot of mobileShots) {
    console.log(`-> ${shot.id} ${shot.route}`);
    try {
      const curLoc = (await ctl('GET', '/location')).trim();
      const target = resolveCompanyRoute(shot.route, curLoc);
      await ctl('POST', '/route', target);
      await ctl('GET', '/settle?quiet=600&timeout=12000').catch(() => {});
      await sleep(shot.waitMs || 1200);

      let snap = JSON.parse(await ctl('GET', '/semantics', undefined, 15000));
      let dpr = Number(snap.devicePixelRatio || 3);
      let viewW = Array.isArray(snap.physicalSize) ? Number(snap.physicalSize[0]) : 1320;
      let viewH = Array.isArray(snap.physicalSize) ? Number(snap.physicalSize[1]) : 2868;

      for (const step of shot.steps || []) {
        await runStep(step, viewW, viewH, dpr);
      }

      if (shot.steps?.length) {
        await ctl('GET', '/settle?quiet=500&timeout=10000').catch(() => {});
        await sleep(300);
        snap = JSON.parse(await ctl('GET', '/semantics', undefined, 15000));
        dpr = Number(snap.devicePixelRatio || dpr);
        if (Array.isArray(snap.physicalSize)) {
          viewW = Number(snap.physicalSize[0]);
          viewH = Number(snap.physicalSize[1]);
        }
      }

      const pngPath = path.join(tmpDir, `${shot.id.replaceAll('/', '_')}.png`);
      execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=png', pngPath], { stdio: 'inherit' });
      const pngSize = readPngSize(pngPath);
      const scaleX = pngSize.width / viewW;
      const scaleY = pngSize.height / viewH;

      const nodes = flattenSemantics(snap);
      const annotDefs = shot.iosAnnotations !== undefined ? shot.iosAnnotations : shot.annotations || [];
      if (annotDefs.length > 3) {
        throw new Error(`Shot ${shot.id} has ${annotDefs.length} annotations (max 3 allowed).`);
      }

      const boxes = [];
      const missed = [];
      for (const a of annotDefs) {
        const hit = findSemanticsHit(nodes, a, { viewW, viewH, dpr });
        if (!hit) {
          if (a.optional) continue;
          missed.push(a.find);
          continue;
        }
        const padPx = (a.pad ?? 4) * dpr;
        boxes.push({
          x: (hit.rect[0] - padPx) * scaleX,
          y: (hit.rect[1] - padPx) * scaleY,
          w: (hit.rect[2] + padPx * 2) * scaleX,
          h: (hit.rect[3] + padPx * 2) * scaleY,
          badge: a.badge ?? null,
        });
      }
      if (missed.length) {
        throw new Error(`Annotation target(s) not found for ${shot.id}: ${missed.join(', ')}`);
      }

      const webpPath = path.join(outRoot, `${shot.id}.webp`);
      const pyArgs = [
        annotateScript,
        '--input', pngPath,
        '--output', webpPath,
        '--boxes', JSON.stringify(boxes),
        '--accent', accent,
        '--halo-rgba', haloRgba,
        '--width', String(shot.outputWidth || 520),
        '--quality', String(shot.quality || 88),
      ];
      if (shot.dimOutside && boxes.length > 0) pyArgs.push('--dim-outside');
      execFileSync(pythonBin, pyArgs, { stdio: 'inherit' });

      const sizeKb = fs.statSync(webpPath).size / 1024;
      report.push({
        id: shot.id,
        file: webpPath,
        sizeKb: Number(sizeKb.toFixed(1)),
        annotations: boxes.length,
      });
    } catch (err) {
      failures.push({ id: shot.id, route: shot.route, error: err.message });
      console.error(`FAILED ${shot.id}: ${err.message}`);
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(JSON.stringify({ ok: failures.length === 0, captured: report.length, failed: failures.length, failures, report }, null, 2));
if (failures.length) process.exit(1);
