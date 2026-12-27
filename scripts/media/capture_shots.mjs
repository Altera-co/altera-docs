#!/usr/bin/env node
/**
 * Capture Light-Mode WebP screenshots of Altera PROD demo with optional SVG annotations.
 * Usage:
 *   NODE_PATH="$(npm root -g)" node scripts/media/capture_shots.mjs \
 *     --url http://127.0.0.1:PORT --spec shots.json --out images/v3
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  createAlteraSession,
  findSemantics,
  navigateRoute,
  park,
  parseArgs,
  settle,
} from './lib/flutter_driver.mjs';

const args = parseArgs();
if (!args.url || !args.spec || !args.out) {
  console.error('Usage: capture_shots.mjs --url <http://127.0.0.1:PORT> --spec <shots.json> --out <dir>');
  process.exit(2);
}

const spec = JSON.parse(fs.readFileSync(args.spec, 'utf8'));
const persona = spec.persona || 'owner';
const theme = spec.theme || (persona === 'accountant' ? 'office' : 'company');
const accent = theme === 'office' ? '#6C5CE0' : '#0D9373';
const halo = theme === 'office' ? 'rgba(108, 92, 224, 0.16)' : 'rgba(13, 147, 115, 0.16)';

async function injectAnnotations(page, boxes, dimOutside) {
  await page.evaluate(
    ({ boxes, dimOutside, accent, halo }) => {
      document.getElementById('altera-doc-annot')?.remove();
      if (!boxes.length) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('id', 'altera-doc-annot');
      svg.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
      svg.style.cssText =
        'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;';

      if (dimOutside) {
        let d = `M0,0 H${vw} V${vh} H0 Z`;
        for (const b of boxes) {
          const r = 10;
          d += ` M${b.x + r},${b.y} H${b.x + b.w - r} A${r},${r} 0 0 1 ${b.x + b.w},${b.y + r}`;
          d += ` V${b.y + b.h - r} A${r},${r} 0 0 1 ${b.x + b.w - r},${b.y + b.h}`;
          d += ` H${b.x + r} A${r},${r} 0 0 1 ${b.x},${b.y + b.h - r}`;
          d += ` V${b.y + r} A${r},${r} 0 0 1 ${b.x + r},${b.y} Z`;
        }
        const mask = document.createElementNS(ns, 'path');
        mask.setAttribute('d', d);
        mask.setAttribute('fill', 'rgba(15, 23, 42, 0.14)');
        mask.setAttribute('fill-rule', 'evenodd');
        svg.appendChild(mask);
      }

      for (const b of boxes) {
        const outer = document.createElementNS(ns, 'rect');
        outer.setAttribute('x', String(b.x - 3));
        outer.setAttribute('y', String(b.y - 3));
        outer.setAttribute('width', String(b.w + 6));
        outer.setAttribute('height', String(b.h + 6));
        outer.setAttribute('rx', '12');
        outer.setAttribute('fill', 'none');
        outer.setAttribute('stroke', halo);
        outer.setAttribute('stroke-width', '7');
        svg.appendChild(outer);

        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('x', String(b.x));
        rect.setAttribute('y', String(b.y));
        rect.setAttribute('width', String(b.w));
        rect.setAttribute('height', String(b.h));
        rect.setAttribute('rx', '10');
        rect.setAttribute('fill', 'none');
        rect.setAttribute('stroke', accent);
        rect.setAttribute('stroke-width', '2.5');
        svg.appendChild(rect);

        if (b.badge != null) {
          const cx = Math.max(16, Math.min(vw - 16, b.x - 2));
          const cy = Math.max(16, Math.min(vh - 16, b.y - 2));
          const circle = document.createElementNS(ns, 'circle');
          circle.setAttribute('cx', String(cx));
          circle.setAttribute('cy', String(cy));
          circle.setAttribute('r', '13');
          circle.setAttribute('fill', accent);
          circle.setAttribute('stroke', '#FFFFFF');
          circle.setAttribute('stroke-width', '2.5');
          svg.appendChild(circle);

          const txt = document.createElementNS(ns, 'text');
          txt.setAttribute('x', String(cx));
          txt.setAttribute('y', String(cy + 4.5));
          txt.setAttribute('text-anchor', 'middle');
          txt.setAttribute('fill', '#FFFFFF');
          txt.setAttribute('font-size', '13');
          txt.setAttribute('font-weight', '700');
          txt.setAttribute('font-family', 'Arial, Helvetica, sans-serif');
          txt.textContent = String(b.badge);
          svg.appendChild(txt);
        }
      }

      document.body.appendChild(svg);
    },
    { boxes, dimOutside, accent, halo },
  );
}

async function clearAnnotations(page) {
  await page.evaluate(() => document.getElementById('altera-doc-annot')?.remove());
}

async function encodeWebp(pngPath, webpPath, targetWidth, quality = 88) {
  fs.mkdirSync(path.dirname(webpPath), { recursive: true });
  try {
    await execFileAsync(
      'cwebp',
      ['-quiet', '-q', String(quality), '-m', '4', '-resize', String(targetWidth), '0', pngPath, '-o', webpPath],
    );
    if (fs.statSync(webpPath).size > 250 * 1024) {
      await execFileAsync(
        'cwebp',
        ['-quiet', '-q', String(quality), '-m', '6', '-resize', String(targetWidth), '0', pngPath, '-o', webpPath],
      );
    }
  } catch {
    await execFileAsync(
      'python3',
      [
        '-c',
        `from PIL import Image; im=Image.open(${JSON.stringify(pngPath)}).convert('RGB'); ` +
          `w=${targetWidth}; h=round(im.height*w/im.width); ` +
          `im.resize((w,h), Image.Resampling.LANCZOS).save(${JSON.stringify(webpPath)}, 'WEBP', quality=${quality}, method=6)`,
      ],
    );
  }
}

async function runAction(page, step) {
  if (step.action === 'click-text') {
    const hit = await findSemantics(page, step.target, { exact: step.exact, nth: step.nth || 0 });
    if (!hit) throw new Error(`click-text target not found: ${step.target}`);
    await page.mouse.click(hit.rect[0] + hit.rect[2] / 2, hit.rect[1] + hit.rect[3] / 2);
    await settle(page, step.waitMs || 900, 15000);
  } else if (step.action === 'wait') {
    await page.waitForTimeout(step.ms || 600);
  } else if (step.action === 'key') {
    await page.keyboard.press(step.key);
    await page.waitForTimeout(step.waitMs || 500);
  } else if (step.action === 'scroll') {
    await page.mouse.move(step.x ?? 720, step.y ?? 540);
    await page.mouse.wheel(step.dx ?? 0, step.dy ?? 400);
    await page.waitForTimeout(step.waitMs || 700);
  } else {
    throw new Error(`Unknown pre-shot action: ${step.action}`);
  }
}

const outRoot = path.resolve(args.out);
const tmpDir = fs.mkdtempSync('/tmp/altera-doc-shots-');
// Group desktop shots before mobile shots to minimize Flutter Web viewport resizes.
const orderedShots = [
  ...spec.shots.filter((s) => s.viewport !== 'mobile'),
  ...spec.shots.filter((s) => s.viewport === 'mobile'),
];
const firstVp = orderedShots[0]?.viewport === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 };
let currentVpKey = `${firstVp.width}x${firstVp.height}`;

const { browser, page, metrics } = await createAlteraSession({
  url: args.url,
  persona,
  width: firstVp.width,
  height: firstVp.height,
  deviceScaleFactor: 2,
  extraPrefs: spec.prefs || {},
});

const report = [];
const failures = [];
const pendingEncodes = [];
const continueOnError = Boolean(args['continue-on-error']);
const saveUnannotatedOnMiss = Boolean(args['save-unannotated-on-miss']);
let prevNeedsReload = false;
try {
  for (const shot of orderedShots) {
    console.log(`-> ${shot.id} (${shot.viewport || 'desktop'}) ${shot.route}`);
    const hasSteps = (shot.steps?.length ?? 0) > 0;
    try {
      const isMobile = shot.viewport === 'mobile';
      const vp = isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
      const vpKey = `${vp.width}x${vp.height}`;
      if (vpKey !== currentVpKey) {
        await page.setViewportSize(vp);
        currentVpKey = vpKey;
        await page.waitForTimeout(800);
      }
      const forceReload = Boolean(shot.reload) || prevNeedsReload;
      await navigateRoute(page, shot.route, shot.waitMs ?? 1000, { reload: forceReload, settleQuietMs: 400 });
      for (const step of shot.steps || []) {
        await runAction(page, step);
      }
      await park(page);
      if (hasSteps) {
        await settle(page, 600, 10000);
      }

      const annotDefs = shot.annotations || [];
      if (annotDefs.length > 3) {
        throw new Error(`Shot ${shot.id} has ${annotDefs.length} annotations (max 3 allowed).`);
      }
      const boxes = [];
      const missed = [];
      for (const a of annotDefs) {
        const hit = await findSemantics(page, a.find, { exact: a.exact, nth: a.nth || 0 });
        if (!hit) {
          missed.push(a.find);
          continue;
        }
        const pad = a.pad ?? 6;
        boxes.push({
          x: Math.max(2, hit.rect[0] - pad),
          y: Math.max(2, hit.rect[1] - pad),
          w: Math.min(vp.width - 4, hit.rect[2] + pad * 2),
          h: Math.min(vp.height - 4, hit.rect[3] + pad * 2),
          badge: a.badge ?? null,
        });
      }
      if (missed.length && !saveUnannotatedOnMiss) {
        throw new Error(`Annotation target(s) not found for shot ${shot.id}: ${missed.join(', ')}`);
      }

      await injectAnnotations(page, boxes, Boolean(shot.dimOutside) && boxes.length > 0);
      await page.waitForTimeout(120);
      const pngPath = path.join(tmpDir, `${shot.id.replaceAll('/', '_')}.png`);
      const webpPath = path.join(outRoot, `${shot.id}.webp`);
      await page.screenshot({ path: pngPath, fullPage: false, timeout: 20000 });
      await clearAnnotations(page);

      const targetWidth = shot.outputWidth || (isMobile ? 520 : 1440);
      const quality = shot.quality || 88;
      pendingEncodes.push(
        encodeWebp(pngPath, webpPath, targetWidth, quality).then(
          () => {
            const sizeKb = fs.statSync(webpPath).size / 1024;
            if (sizeKb > 250) {
              return {
                ok: false,
                shot,
                error: new Error(`Shot ${shot.id}.webp is ${sizeKb.toFixed(1)} KB (exceeds 250 KB hard cap).`),
              };
            }
            report.push({
              id: shot.id,
              file: webpPath,
              viewport: vp,
              sizeKb: Number(sizeKb.toFixed(1)),
              annotations: boxes.length,
              ...(missed.length ? { missed } : {}),
            });
            console.log(`captured ${shot.id}.webp (${sizeKb.toFixed(1)} KB, ${boxes.length} annotation(s)${missed.length ? `, missed: ${missed.join(', ')}` : ''})`);
            return { ok: true, shot };
          },
          (error) => ({ ok: false, shot, error }),
        ),
      );
      prevNeedsReload = hasSteps;
    } catch (err) {
      prevNeedsReload = true;
      await clearAnnotations(page).catch(() => {});
      if (!continueOnError) throw err;
      failures.push({ id: shot.id, route: shot.route, error: err.message });
      console.error(`FAILED ${shot.id}: ${err.message}`);
    }
  }
  const encodeResults = await Promise.all(pendingEncodes);
  pendingEncodes.length = 0;
  for (const res of encodeResults) {
    if (!res.ok) {
      const msg = res.error?.message ?? String(res.error);
      if (!continueOnError) throw res.error;
      failures.push({ id: res.shot.id, route: res.shot.route, error: msg });
      console.error(`FAILED ${res.shot.id}: ${msg}`);
    }
  }
} finally {
  if (pendingEncodes.length > 0) {
    await Promise.all(pendingEncodes);
  }
  await browser.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const summary = {
  ok: failures.length === 0 && metrics.severe_count === 0 && metrics.page_error_count === 0 && metrics.missing_mock_count === 0,
  metrics,
  captured: report.length,
  failed: failures.length,
  failures,
  report,
};
console.log(JSON.stringify(summary, null, 2));
if (!summary.ok) process.exit(1);
