import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function loadPlaywright() {
  try {
    return require('playwright');
  } catch (err) {
    throw new Error(
      'playwright is not resolvable. Run with: NODE_PATH="$(npm root -g)" node ...',
      { cause: err },
    );
  }
}

export function resolveChromiumLaunchTarget(chromiumType) {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit && fs.existsSync(explicit)) {
    return { executablePath: explicit };
  }
  const bundled = chromiumType.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return { channel: 'chromium' };
  }

  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/opt/pw-browsers',
  ].filter(Boolean);

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const revDirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^chromium-\d+$/.test(d.name))
      .sort((a, b) => Number(b.name.split('-')[1]) - Number(a.name.split('-')[1]));

    for (const dir of revDirs) {
      const candidates = [
        path.join(root, dir.name, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(root, dir.name, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(root, dir.name, 'chrome-linux64', 'chrome'),
        path.join(root, dir.name, 'chrome-linux', 'chrome'),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return { executablePath: candidate };
        }
      }
    }
  }

  for (const systemChrome of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
    if (fs.existsSync(systemChrome)) {
      return { executablePath: systemChrome };
    }
  }

  return { channel: 'chromium' };
}

export async function createAlteraSession(options) {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    ...resolveChromiumLaunchTarget(chromium),
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--enable-unsafe-swiftshader',
    ],
  });

  try {
    return await initializeSession(browser, options);
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

async function initializeSession(browser, {
  url,
  persona = 'owner',
  width = 1440,
  height = 900,
  deviceScaleFactor = 2,
  extraPrefs = {},
  recordVideoDir = null,
  recordVideoSize = null,
}) {
  const contextOptions = {
    viewport: { width, height },
    deviceScaleFactor,
    locale: 'pl-PL',
    timezoneId: 'Europe/Warsaw',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    ...(recordVideoDir
      ? {
          recordVideo: {
            dir: recordVideoDir,
            size: recordVideoSize || { width, height },
          },
        }
      : {}),
  };

  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  const videoCreatedAtMs = Date.now();

  const metrics = {
    missing_mock_count: 0,
    severe_count: 0,
    page_error_count: 0,
    console_errors: [],
  };

  page.on('console', (msg) => {
    const text = msg.text();
    if (text.includes('Failed performing mock request')) {
      metrics.missing_mock_count += 1;
      metrics.console_errors.push(`[mock] ${text.slice(0, 300)}`);
    }
    if (text.includes('SEVERE:')) {
      metrics.severe_count += 1;
      metrics.console_errors.push(`[SEVERE] ${text.slice(0, 300)}`);
    }
  });
  page.on('pageerror', (err) => {
    metrics.page_error_count += 1;
    metrics.console_errors.push(`[pageerror] ${err.message.slice(0, 300)}`);
  });

  const prefs = {
    locale: 'pl',
    demo_account: persona,
    theme_auto: false,
    theme_selected: 'light',
    theme_light: 'light',
    ...extraPrefs,
  };

  await page.addInitScript((prefsJson) => {
    try {
      localStorage.setItem('altera_canvaskit_base_url', '/canvaskit/');
      localStorage.setItem('flutter.print_logs_to_console', 'true');
      localStorage.setItem('flutter.is_demo_mode', 'true');
      localStorage.setItem('agent_preferences', prefsJson);
    } catch (_) {}
  }, JSON.stringify(prefs));

  const response = await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  if (!response || response.status() >= 400 || page.url().startsWith('chrome-error://')) {
    throw new Error(`Failed loading ${url}: status=${response?.status() ?? 'unknown'} url=${page.url()}`);
  }

  await page.waitForSelector('flutter-view, flt-glass-pane', { timeout: 180000 });
  await enableSemantics(page);
  // Wait for router to leave splash and resolve active company slug for owner
  const startWait = Date.now();
  while (Date.now() - startWait < 20000) {
    const pathname = new URL(page.url()).pathname;
    if (pathname && pathname !== '/' && pathname !== '/splash') break;
    await page.waitForTimeout(150);
  }
  await enableSemantics(page);
  await settle(page, 500, 15000);

  return { browser, context, page, metrics, videoCreatedAtMs };
}

export async function enableSemantics(page) {
  return page.evaluate(() => {
    const roots = [document];
    document.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    });
    for (const root of roots) {
      const placeholder = root.querySelector('flt-semantics-placeholder');
      if (placeholder) {
        placeholder.click();
        return true;
      }
    }
    return false;
  });
}

export async function semanticsNodes(page) {
  return page.evaluate(() => {
    const out = [];
    const roots = [document];
    document.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    });
    for (const root of roots) {
      root.querySelectorAll('flt-semantics').forEach((el) => {
        const raw =
          el.getAttribute('aria-label') ||
          el.getAttribute('aria-valuetext') ||
          el.getAttribute('title') ||
          (el.children.length === 0 ? el.textContent : '') ||
          '';
        const label = raw.replace(/\s+/g, ' ').trim().slice(0, 200);
        const rect = el.getBoundingClientRect();
        if (!label || rect.width <= 0 || rect.height <= 0) return;
        out.push({ label, rect: [rect.left, rect.top, rect.width, rect.height] });
      });
    }
    return out;
  });
}

export function isVisible(page, [left, top, w, h]) {
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  if (w <= 0 || h <= 0) return false;
  const cx = left + w / 2;
  const cy = top + h / 2;
  return cx >= 0 && cx <= width && cy >= 0 && cy <= height;
}

export async function findSemantics(page, needle, { exact = false, nth = 0, visibleOnly = true } = {}) {
  const nodes = await semanticsNodes(page);
  const low = needle.toLowerCase();
  const hits = nodes.filter((n) => {
    const lbl = n.label.toLowerCase();
    return exact ? lbl === low : lbl.includes(low);
  });
  hits.sort((a, b) => {
    const vis = Number(isVisible(page, b.rect)) - Number(isVisible(page, a.rect));
    return vis || a.rect[2] * a.rect[3] - b.rect[2] * b.rect[3];
  });
  const visibleHits = hits.filter((h) => isVisible(page, h.rect));
  if (visibleOnly) {
    return visibleHits[nth] ?? null;
  }
  return visibleHits[nth] ?? hits[nth] ?? null;
}

export async function settle(page, quietMs = 800, timeoutMs = 15000) {
  await page.waitForLoadState('networkidle', { timeout: timeoutMs }).catch(() => {});
  await page.waitForTimeout(quietMs);
}

export async function park(page) {
  const vp = page.viewportSize();
  if (vp) {
    await page.mouse.move(vp.width - 1, vp.height - 1);
  }
}

export function resolveCompanyRoute(page, route) {
  if (!route.includes(':companyUsername')) return route;
  const parts = new URL(page.url()).pathname.split('/');
  const company = parts[1] === 'c' && parts[2] ? parts[2] : 'manufaktura-lipowa-sp-z-oo-11';
  return route.replaceAll(':companyUsername', company);
}

export async function navigateRoute(page, route, waitMs = 600, { reload = false, settleQuietMs = 400, settleTimeoutMs = 15000 } = {}) {
  const prevUrl = page.url();
  const prevHasModal =
    prevUrl.includes('edit-invoice') ||
    prevUrl.includes('previewInvoice=') ||
    prevUrl.includes('selectedInvoice=') ||
    prevUrl.includes('/sales/invoice/') ||
    prevUrl.includes('/expenses/expense/') ||
    prevUrl.includes('switch-company');
  const resolved = resolveCompanyRoute(page, route);
  if (reload || prevHasModal) {
    // Full reload guarantees stacked Flutter modal/drawer routes do not leak across shots.
    const nextUrl = new URL(resolved, prevUrl).toString();
    await page.goto(nextUrl, { waitUntil: 'load', timeout: 60000 });
    await page.waitForSelector('flutter-view, flt-glass-pane', { timeout: 60000 });
    await page.waitForTimeout(waitMs);
  } else {
    const targetPathname = new URL(resolved, prevUrl).pathname;
    const prevPathname = new URL(prevUrl).pathname;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(80);
    await page.evaluate((targetPath) => {
      window.history.pushState({}, '', targetPath);
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    }, resolved);
    if (targetPathname !== prevPathname) {
      await page.waitForFunction(
        (expected) => window.location.pathname === expected,
        targetPathname,
        { timeout: Math.max(waitMs, 3000) },
      ).catch(() => {});
    }
    if (waitMs > 0) {
      await page.waitForTimeout(waitMs);
    }
  }
  await enableSemantics(page);
  await settle(page, settleQuietMs, settleTimeoutMs);
}

export function parseArgs(argv = process.argv.slice(2)) {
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
