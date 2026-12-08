import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'vite';
import puppeteer from 'puppeteer-core';

const output = process.env.AKSIS_PARENT_EVIDENCE || '/tmp/aksis-parent-onboarding-browser';
await fs.mkdir(output, { recursive: true });
const server = await createServer({ configFile: 'apps/parent-pwa/vite.config.ts', server: { port: 4184, host: '127.0.0.1' } });
await server.listen();
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });

let logged = false, fail = false, serverFailure = false;
let activeServerVault = null;
const VAULT_FIXTURE = 'sealed_aes256gcm_opaque_vault_token_fixture_6_months_185_days';
const payloads = [], resumeCalls = [], logoutPayloads = [], errors = [];

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844 });
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);

  page.on('request', async req => {
    const path = new URL(req.url()).pathname;
    if (!path.startsWith('/api/v1/')) return req.continue();

    if (serverFailure) {
      return req.respond({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: { code: 'SERVER_UNAVAILABLE', message: 'Maintenance sementara' } })
      });
    }

    let status = 200, data, emitVault = false;
    if (path.endsWith('/session/csrf')) {
      status = logged ? 200 : 401;
      data = { csrf: 'fixture-csrf' };
    } else if (path.endsWith('/session/context')) {
      status = logged ? 200 : 401;
      data = { id: 'guardian-a', user_id: 'guardian-a', role_code: 'PARENT', school_id: '', school_name: 'Sekolah anak terhubung', metadata: {} };
    } else if (path.endsWith('/session/enroll')) {
      payloads.push(JSON.parse(req.postData()));
      status = fail ? 422 : 201;
      logged = !fail;
      if (logged) { activeServerVault = VAULT_FIXTURE; emitVault = true; }
      data = { csrf: 'fixture-csrf' };
    } else if (path.endsWith('/session/refresh')) {
      status = logged ? 200 : 401;
      if (logged) { activeServerVault = VAULT_FIXTURE; emitVault = true; }
      data = { csrf: 'fixture-csrf' };
    } else if (path.endsWith('/session/resume')) {
      const body = JSON.parse(req.postData() || '{}');
      const headerOk = req.headers()['x-parent-vault-resume'] === '1';
      resumeCalls.push({ vault: body.vault, headerOk });
      if (headerOk && activeServerVault && body.vault === activeServerVault) {
        logged = true;
        emitVault = true;
        data = { csrf: 'resumed-csrf' };
      } else {
        status = 401;
      }
    } else if (path.endsWith('/session/recover-qr')) {
      payloads.push(JSON.parse(req.postData()));
      logged = true;
      activeServerVault = VAULT_FIXTURE + '_recovered';
      emitVault = true;
      data = { csrf: 'fixture-csrf' };
    } else if (path.endsWith('/session/logout')) {
      logoutPayloads.push(JSON.parse(req.postData() || '{}'));
      logged = false;
      activeServerVault = null;
      return req.respond({ status: 204 });
    } else if (path.endsWith('/parent/profile')) {
      data = { full_name: 'Nur Aisyah' };
    } else if (path.endsWith('/parent/children')) {
      data = [{ student_id: 'child-a', full_name: 'Siswa Contoh', student_number: '0012345678', school_name: 'Sekolah Contoh', class_name: 'X A', relationship: 'GUARDIAN' }];
    } else if (path.endsWith('/today')) {
      data = {
        student_id: 'child-a',
        timezone: 'Asia/Makassar',
        profile: { full_name: 'Siswa Contoh', first_name: 'Siswa', school_name: 'Sekolah Contoh', class_name: 'X A', photo_url: null },
        attendance: { status: 'BELUM_HADIR', check_in: '—', check_out: '—' },
        waste: { today_kg: 0, today_points: 0, total_points: 0 },
        library: { today_visits: 0, month_visits: 0 },
        extracurricular: { name: 'Tidak ada kegiatan hari ini', status: 'TIDAK_ADA', time_attended: '—' },
        events: []
      };
    } else {
      errors.push(`Unexpected API ${path}`);
      status = 404;
    }

    const headers = emitVault && activeServerVault
      ? { 'x-parent-vault': activeServerVault, 'access-control-expose-headers': 'x-parent-vault' }
      : {};

    await req.respond({
      status,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({
        success: status < 400,
        data,
        error: { code: status === 401 ? 'AUTH_REQUIRED' : 'PARENT_LINK_INVALID', message: 'QR atau data anak tidak sesuai.' }
      })
    });
  });

  const base = 'http://127.0.0.1:4184/';
  await page.goto(base);
  await page.waitForFunction(() => document.body.textContent.includes('Pindai QR Portal'));
  assert.equal(await page.$('input[type=email]'), null);
  assert.equal(await page.$('input[type=password]'), null);

  await page.goto(base + '#token=' + 'a'.repeat(64));
  await page.reload();
  await page.waitForSelector('#parent-login');
  assert.equal(await page.$('dialog[open]'), null, 'install modal must not block #parent-login');
  assert.equal(new URL(page.url()).hash, '');

  for (const width of [320, 390, 768]) {
    await page.setViewport({ width, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow ${width}`);
    await page.screenshot({ path: `${output}/enrollment-${width}.png`, fullPage: true });
  }

  // Client pre-validation must show visible #auth-error-box near submit button without network call
  await page.type('[name=nisn]', '0012345678');
  await page.$eval('[name=date_of_birth]', e => (e.value = '2010-01-02'));
  await page.type('[name=full_name]', 'Nur Aisyah');
  await page.type('[name=phone]', '123');
  await page.$eval('#parent-login', e => e.requestSubmit());
  await page.waitForFunction(() => {
    const box = document.getElementById('auth-error-box');
    return box && !box.hidden && box.textContent.includes('WhatsApp Indonesia');
  });
  assert.equal(payloads.length, 0, 'invalid phone blocked on client before network');

  await page.$eval('[name=phone]', e => (e.value = ''));
  await page.type('[name=phone]', '081234567890');

  fail = true;
  await page.$eval('#parent-login', e => e.requestSubmit());
  await page.waitForFunction(() => {
    const status = document.getElementById('auth-message');
    const box = document.getElementById('auth-error-box');
    return status?.textContent === 'QR atau data anak tidak sesuai.' && box && !box.hidden && box.textContent.includes('QR atau data anak tidak sesuai.');
  });
  assert.equal(await page.$eval('#parent-login button', e => e.disabled), false);

  fail = false;
  await page.$eval('#parent-login', e => e.requestSubmit());
  await page.waitForSelector('.parent-grid');
  assert.equal(payloads[1].token, 'a'.repeat(64));
  assert.equal(payloads[1].nisn, '0012345678');
  assert.equal(payloads[1].full_name, 'Nur Aisyah');
  assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('a'.repeat(64)))), false);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('aksis.parent.enroll_token')), null);

  await page.screenshot({ path: `${output}/dashboard.png`, fullPage: true });

  // CASE A: Simulate browser cookie evicted/expired after months of inactivity (logged = false, localStorage vault cleared to prove IndexedDB vault backup!)
  logged = false;
  await page.evaluate(() => localStorage.removeItem('aksis.parent.vault.v1'));
  await page.reload();
  await page.waitForSelector('.parent-grid');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('Siswa Contoh')), true, 'child dashboard restored automatically without QR');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('Pindai QR Portal')), false, 'never shows QR screen when 6-month device vault is valid');
  assert.equal(resumeCalls.length, 1, 'called /session/resume once');
  assert.equal(resumeCalls[0].headerOk, true, 'sent anti-CSRF preflight header');
  assert.equal(resumeCalls[0].vault, VAULT_FIXTURE);

  // CASE B: Simulate transient 503 / offline server failure — must preserve child list and NEVER kick parent to QR screen!
  serverFailure = true;
  await page.reload();
  await page.waitForSelector('.parent-grid');
  await page.waitForSelector('#offline-badge-bar');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('Siswa Contoh')), true, 'child list preserved during server outage');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('Pindai QR Portal')), false, 'outage never triggers QR prompt');
  serverFailure = false;

  await page.reload();
  await page.waitForSelector('.parent-grid');

  // CASE C: Explicit Logout must revoke cookie + device vault + child snapshot
  await page.evaluate(() => document.querySelector('dialog[open]')?.close());
  await page.click('#nav-profile');
  await page.waitForSelector('.profile-card');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('6 bulan')), true, 'shows 6-month active sync notice');
  await page.evaluate(() => [...document.querySelectorAll('button')].find(e => e.textContent === 'Keluar').click());
  await page.waitForFunction(() => document.body.textContent.includes('Pindai QR Portal'));
  assert.equal(logoutPayloads.at(-1)?.vault, VAULT_FIXTURE, 'logout sends vault for server revocation');

  // Reloading after explicit logout must NOT auto-resume
  await page.reload();
  await page.waitForFunction(() => document.body.textContent.includes('Pindai QR Portal'));

  // CASE D: Personal recovery QR after logout restores 6-month access
  await page.goto(base + '#parent_recovery=' + 'b'.repeat(64));
  await page.reload();
  await page.waitForSelector('.parent-grid');
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(payloads.at(-1).token, 'b'.repeat(64));
  assert.equal(await page.evaluate(() => localStorage.getItem('aksis.parent.locked')), null);
  assert.deepEqual(errors, []);

  await fs.writeFile(
    `${output}/results.json`,
    JSON.stringify(
      {
        passed: true,
        viewports: [320, 390, 768],
        cases: [
          'QR school form',
          'no email or password',
          'input retains NISN zeros',
          'failed enrollment retry',
          'successful enrollment',
          'cookie eviction auto-resume from IndexedDB 6-month vault without QR prompt',
          'transient 503/offline outage preserves child list',
          'explicit logout revokes vault and prevents auto-resume',
          'personal recovery after logout',
          'URL secret removal',
          'no QR in localStorage'
        ]
      },
      null,
      2
    )
  );
  console.log('PASS: school QR enrollment, 6-month IndexedDB/vault auto-resume after cookie eviction, offline child retention, logout revocation, recovery, and 3 responsive viewports');
} finally {
  await browser.close();
  await server.close();
}
