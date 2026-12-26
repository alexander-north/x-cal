#!/usr/bin/env node
// Local-only integration validation. Every outbound Worker request is intercepted;
// credentials and calendars are synthetic. No repo environment files are loaded.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes, createCipheriv } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';
import { CalendarServer, json } from '../test/helpers/calendar-server.mjs';
import { createAccessFixture } from '../test/helpers/access-fixture.mjs';

const ACCOUNT_IDS = ['a', 'b', 'c', 'd', 'e', 'f'];
const TARGET_IDS = ACCOUNT_IDS.slice(1);
const SOURCE_EVENTS = 39;
const root = fileURLToPath(new URL('../', import.meta.url));
const encryptionKey = randomBytes(32);
const access = await createAccessFixture();
let keyRequests = 0;
function encrypt(text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  return Buffer.concat([
    iv,
    cipher.update(text),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64');
}
const server = new CalendarServer();
const compiled = await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  target: 'es2022',
});
const config = await readFile(
  new URL('../wrangler.example.toml', import.meta.url),
  'utf8'
);
const options = {
  modules: true,
  script: compiled.outputFiles[0].text,
  compatibilityDate: /compatibility_date\s*=\s*"([^"]+)"/.exec(config)[1],
  d1Databases: { DB: 'isolated-runtime-validation' },
  bindings: {
    ...access.env,
    ENCRYPTION_KEY: encryptionKey.toString('hex'),
    GOOGLE_CLIENT_ID: 'synthetic',
    GOOGLE_CLIENT_SECRET: 'synthetic',
  },
  outboundService: async (request) => {
    if (request.url === access.certsUrl) {
      keyRequests++;
      return json(access.jwks);
    }
    return server.fetch(request);
  },
  log: new Log(LogLevel.ERROR),
  cf: false,
};
const mf = new Miniflare(convertV4MiniflareOptions(options));
const results = [];
function passed(name) {
  results.push(name);
  console.log(`PASS ${name}`);
}
try {
  for (const [method, path] of [
    ['GET', '/admin'],
    ['GET', '/admin/status'],
    ['GET', '/notifications/google'],
    ['GET', '/auth/start'],
    ['GET', '/auth/callback?code=test&state=test'],
    ['POST', '/sync/trigger'],
    ['GET', '/admin/rules'],
    ['POST', '/admin/rules/preview'],
    ['POST', '/admin/rules/apply'],
    ['POST', '/admin/verify'],
    ['POST', '/admin/repair'],
    ...['sync', 'full-reset', 'purge', 'delete'].map((action) => [
      'POST',
      `/accounts/a/${action}`,
    ]),
  ]) {
    const response = await mf.dispatchFetch(
      `https://validation.invalid${path}`,
      {
        method,
        headers: { Origin: 'https://validation.invalid' },
        redirect: 'manual',
      }
    );
    assert.equal(
      response.status,
      401,
      `${method} ${path} must be denied even before D1 is initialized`
    );
  }
  const forgedIssuer = await createAccessFixture();
  for (const token of [
    await forgedIssuer.sign({ iss: access.issuer, aud: access.audience }),
    await access.sign({ aud: ['b'.repeat(64)] }),
    await access.sign({ exp: 1 }),
  ]) {
    const response = await mf.dispatchFetch(
      'https://validation.invalid/accounts/a/delete',
      {
        method: 'POST',
        headers: {
          Origin: 'https://validation.invalid',
          'Cf-Access-Jwt-Assertion': token,
        },
      }
    );
    assert.equal(response.status, 401);
  }
  const crossSite = await mf.dispatchFetch(
    'https://validation.invalid/accounts/a/purge',
    {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.invalid',
        Cookie: `CF_Authorization=${access.token}`,
      },
    }
  );
  assert.equal(crossSite.status, 403);
  assert.equal(
    server.requests,
    0,
    'Unauthorized requests must never reach Google'
  );
  for (const path of ['/', '/privacy', '/terms']) {
    const response = await mf.dispatchFetch(
      `https://validation.invalid${path}`
    );
    assert.equal(response.status, 200);
  }
  passed(
    'real Worker rejects missing, forged, expired, wrong-audience and cross-site credentials before calendar or D1 work'
  );
  const db = await mf.getD1Database('DB');
  const migration = async (name) => {
    const sql = await readFile(
      new URL(`../migrations/${name}`, import.meta.url),
      'utf8'
    );
    // Keep trigger bodies intact; these checked-in migrations use CREATE/ALTER/UPDATE.
    const statements = sql
      .replace(/--[^\n]*/g, '')
      .trim()
      .split(/;\s*(?=CREATE |ALTER |UPDATE |INSERT |$)/)
      .map((s) => s.trim())
      .filter(Boolean);
    await db.batch(statements.map((sql) => db.prepare(sql)));
  };
  await migration('0001_initial.sql');
  for (const [index, id] of ACCOUNT_IDS.entries())
    await db
      .prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?,?,?)')
      .bind(
        id,
        `${id}@example.invalid`,
        encrypt(`expired-${id}`),
        encrypt(`refresh-${id}`),
        0,
        id,
        'legacy-token',
        index
      )
      .run();
  const start = new Date(Date.now() + 86400000).toISOString(),
    end = new Date(Date.now() + 90000000).toISOString();
  const meeting = {
    id: 'source0',
    summary: 'Synthetic meeting',
    status: 'confirmed',
    start: { dateTime: start },
    end: { dateTime: end },
  };
  for (let i = 0; i < SOURCE_EVENTS; i++)
    server.put('a', { ...meeting, id: `source${i}` });
  server.put('b', {
    ...meeting,
    id: 'legacycopy',
    summary: 'X-Cal: Synthetic meeting',
    extendedProperties: {
      private: {
        xcal_managed: 'true',
        xcal_source_account: 'a',
        xcal_source_event: 'source0',
      },
    },
  });
  await db
    .prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .bind(
      'legacy-event',
      'a',
      'source0',
      'Synthetic meeting',
      start,
      end,
      0,
      'confirmed',
      null,
      new Date().toISOString(),
      'legacy-hash'
    )
    .run();
  await db
    .prepare('INSERT INTO copies VALUES(?,?,?,?,?)')
    .bind(
      'legacy-copy',
      'legacy-event',
      'b',
      'legacycopy',
      new Date().toISOString()
    )
    .run();
  await db
    .prepare('INSERT INTO sync_repairs VALUES(?,?,?,?,?,?,?,?)')
    .bind(
      'legacy-repair',
      'a',
      'legacy-event',
      'b',
      'delete',
      'old failure',
      new Date().toISOString(),
      new Date().toISOString()
    )
    .run();
  await migration('0001_initial.sql');
  await migration('0002_reliable_sync.sql');
  await migration('0003_scheduled_sync.sql');
  await migration('0004_efficiency.sql');
  await migration('0005_account_privacy.sql');
  await migration('0006_incoming_privacy.sql');
  await migration('0007_login_identities.sql');
  await migration('0008_reliability.sql');
  await migration('0009_sync_rules.sql');
  await migration('0010_private_events.sql');
  await migration('0011_blocking_events_index.sql');
  assert.equal(
    await db
      .prepare('SELECT COUNT(*) AS n FROM accounts WHERE sync_token IS NULL')
      .first('n'),
    ACCOUNT_IDS.length
  );
  assert.equal(
    await db
      .prepare('SELECT google_event_id FROM copies')
      .first('google_event_id'),
    'legacycopy'
  );
  assert.equal(
    await db.prepare('SELECT COUNT(*) AS n FROM sync_repairs').first('n'),
    1
  );
  passed(
    'legacy upgrade preserves credentials, mappings, and outstanding work'
  );
  const admin = await mf.dispatchFetch('https://validation.invalid/admin', {
    headers: { 'Cf-Access-Jwt-Assertion': access.token },
  });
  assert.equal(admin.status, 200);
  const sessionCookie = admin.headers.get('Set-Cookie');
  assert.match(
    sessionCookie,
    /__Host-xcal_access=.*; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=/
  );
  passed(
    'real Access signature verification opens the dashboard and issues a session for sibling routes'
  );
  async function post(path) {
    const response = await mf.dispatchFetch(
      `https://validation.invalid${path}`,
      {
        method: 'POST',
        headers: {
          'X-Requested-With': 'fetch',
          Origin: 'https://validation.invalid',
          Cookie: sessionCookie.split(';', 1)[0],
        },
        redirect: 'manual',
      }
    );
    const body = response.headers.get('Content-Type')?.includes('json')
      ? await response.json()
      : await response.text();
    return { status: response.status, body };
  }
  const accessHtml = await admin.text();
  assert.match(accessHtml, /operator@example\.invalid/);
  assert.match(accessHtml, /Cloudflare Access/);
  assert.match(accessHtml, /action="\/accounts\/a\/privacy\/on"/);
  for (const state of ['on', 'off']) {
    assert.equal((await post('/accounts/a/privacy/' + state)).status, 303);
    assert.equal(await db.prepare("SELECT privacy_mode FROM accounts WHERE id='a'").first('privacy_mode'), Number(state === 'on'));
  }
  async function sync(id = 'a') {
    return post(`/accounts/${id}/sync`);
  }
  async function drain(turns = 100) {
    for (let i = 0; i < turns; i++) {
      await db.prepare("UPDATE sync_repairs SET next_attempt='' ").run();
      await db.prepare('UPDATE accounts SET target_retry=0').run();
      const response = await sync();
      assert.ok(
        response.status === 200 || response.status === 500,
        JSON.stringify(response)
      );
    }
  }
  assert.equal(
    await db.prepare('SELECT mode FROM sync_control').first('mode'),
    'paused'
  );
  const beforeActivation = server.requests;
  assert.equal((await sync()).status, 500);
  assert.equal(
    server.requests,
    beforeActivation,
    'Migration must not activate calendar work'
  );
  await db.prepare("UPDATE sync_control SET mode='active'").run();
  await drain();
  for (const id of TARGET_IDS)
    assert.equal(server.blocks(id).length, SOURCE_EVENTS, `${id} coverage`);
  assert.ok(
    server.blocks('b').some((e) => e.id === 'legacycopy'),
    'Must adopt the legacy ID'
  );
  assert.equal(server.refreshes, ACCOUNT_IDS.length);
  for (const id of TARGET_IDS)
    for (let turn = 0; turn < 10; turn++) await sync(id);
  const publicHealth = await mf.dispatchFetch('https://validation.invalid/status');
  assert.equal(publicHealth.status, 200);
  assert.deepEqual(Object.keys(await publicHealth.json()).sort(), ['checkedAt', 'ok', 'state']);
  let health = await mf.dispatchFetch('https://validation.invalid/admin/status', { headers: { 'Cf-Access-Jwt-Assertion': access.token } });
  assert.equal(health.status, 200, await health.text());
  passed(
    'real Worker, D1 batches, JSON SQL, OAuth refresh/encryption, pagination, and healthy six-account convergence with 195 target blocks'
  );
  server.loseNextCreate = true;
  server.put('a', { ...meeting, id: 'uncertain' });
  await drain(10);
  for (const id of TARGET_IDS)
    assert.equal(
      server
        .blocks(id)
        .filter(
          (e) => e.extendedProperties.private.xcal_source_event === 'uncertain'
        ).length,
      1
    );
  passed(
    'remote success followed by an error recovers without duplicate blocks'
  );
  server.rejectUpdates = true;
  server.put('a', { ...meeting, summary: 'Updated meeting' });
  await sync();
  health = await mf.dispatchFetch('https://validation.invalid/admin/status', { headers: { 'Cf-Access-Jwt-Assertion': access.token } });
  assert.equal(health.status, 503);
  server.rejectUpdates = false;
  await drain(10);
  for (const id of TARGET_IDS)
    assert.equal(
      server
        .blocks(id)
        .find(
          (e) => e.extendedProperties.private.xcal_source_event === 'source0'
        ).summary,
      'X-Cal: Updated meeting'
    );
  passed('failed updates remain queued and health recovers after retry');
  server.cancel('a', 'source0');
  await drain(10);
  for (const id of TARGET_IDS)
    assert.equal(
      server
        .blocks(id)
        .filter(
          (e) => e.extendedProperties.private.xcal_source_event === 'source0'
        ).length,
      0
    );
  server.put('a', meeting);
  await drain(10);
  passed('cancellation and restoration converge under the actual D1 binding');
  const missing = server
    .blocks('b')
    .find(
      (e) => e.extendedProperties.private.xcal_source_event === 'source0'
    ).id;
  server.cancel('b', missing);
  await sync('b');
  await drain(5);
  assert.notEqual(
    server
      .blocks('b')
      .find((e) => e.extendedProperties.private.xcal_source_event === 'source0')
      .id,
    missing
  );
  passed('target deletion is repaired on polling with a fresh remote identity');
  let raced = false;
  server.afterCreate = async () => {
    raced = true;
    await db
      .prepare(
        "UPDATE sync_lock SET owner='successor',locked_until=? WHERE name='global'"
      )
      .bind(Math.floor(Date.now() / 1000) + 120)
      .run();
  };
  server.put('a', { ...meeting, id: 'fenced' });
  await sync();
  assert.ok(raced);
  assert.equal(
    await db
      .prepare("SELECT owner FROM sync_lock WHERE name='global'")
      .first('owner'),
    'successor'
  );
  assert.equal(
    await db
      .prepare(
        "SELECT COUNT(*) AS n FROM copies c JOIN events e ON e.id=c.event_id WHERE e.google_event_id='fenced' AND c.remote_state='present'"
      )
      .first('n'),
    0
  );
  await db
    .prepare(
      "UPDATE sync_lock SET owner=NULL,locked_until=0 WHERE name='global'"
    )
    .run();
  await drain(10);
  for (const id of TARGET_IDS)
    assert.equal(
      server
        .blocks(id)
        .filter(
          (e) => e.extendedProperties.private.xcal_source_event === 'fenced'
        ).length,
      1
    );
  passed(
    'real D1 fencing rejects stale ownership and leaves an ambiguous create recoverable'
  );
  const purge = await post('/accounts/b/purge');
  assert.equal(purge.status, 200);
  assert.equal(
    await db.prepare("SELECT mode FROM accounts WHERE id='b'").first('mode'),
    'purging'
  );
  for (let i = 0; i < 100; i++) await post('/sync/trigger');
  assert.equal(
    await db.prepare("SELECT mode FROM accounts WHERE id='b'").first('mode'),
    'active'
  );
  assert.equal(server.blocks('b').length, SOURCE_EVENTS + 2);
  assert.deepEqual(
    (await db.prepare('PRAGMA foreign_key_check').all()).results,
    []
  );
  health = await mf.dispatchFetch('https://validation.invalid/admin/status', { headers: { 'Cf-Access-Jwt-Assertion': access.token } });
  assert.equal(health.status, 200, await health.text());
  passed('resumable purge rebuilds coverage and retains foreign-key integrity');

  const previousPageSize = server.pageSize;
  server.pageSize = 100;
  assert.equal((await post('/admin/verify')).status, 303);
  for (let i = 0; i < 20; i++) {
    assert.equal((await post('/sync/trigger')).status, 302);
    if (!(await db.prepare('SELECT verify_pending FROM sync_control WHERE id=1').first('verify_pending'))) break;
  }
  server.pageSize = previousPageSize;
  const verified = await db.prepare('SELECT * FROM verification WHERE id=1').first();
  assert.equal(verified.error, null);
  assert.ok(verified.completed_at);
  assert.equal(verified.state, null);
  const report = JSON.parse(verified.report);
  assert.ok(report.expected > 0);
  assert.equal(report.correct, report.expected, JSON.stringify(report));
  assert.equal(report.unexpected + report.duplicates, 0, JSON.stringify(report));
  assert.equal((await post('/admin/repair')).status, 409);
  passed('independent verification matches all six calendars and rejects unnecessary repairs');

  // Exercise the shipped owner forms and actual D1 migration, including
  // independently re-verifying the expected matrix against fake Google.
  const ruleHeaders = {Cookie:sessionCookie.split(';')[0],Origin:'https://validation.invalid'};
  const matrix = await mf.dispatchFetch(ruleHeaders.Origin+'/admin/rules', {headers:ruleHeaders});
  assert.equal(matrix.status,200);
  const matrixText = await matrix.text();
  const fields = new URLSearchParams({stamp:matrixText.match(/name="stamp" value="([^"]+)"/)[1]});
  for (const [,name,value] of matrixText.matchAll(/name="(pair\.\d+\.\d+)"[^>]*?data-current="(\w+)"/g))
    fields.set(name,value);
  assert.equal(fields.size,31);
  fields.set('pair.0.1','off');
  fields.set('pair.0.2','busy');
  const submitRules = (step,form) => mf.dispatchFetch(ruleHeaders.Origin+'/admin/rules/'+step,
    {method:'POST',headers:ruleHeaders,body:form,redirect:'manual'});
  const review = await submitRules('preview',fields);
  assert.equal(review.status,200,await review.clone().text());
  const reviewText=await review.text();
  assert.match(reviewText,new RegExp('Remove '+(SOURCE_EVENTS+2)+' current or upcoming blocks'));
  const confirmation=new URLSearchParams({plan:reviewText.match(/name="plan" value="([^"]+)"/)[1]});
  assert.equal(await db.prepare('SELECT COUNT(*) n FROM sync_rules').first('n'),0);
  const applied=await submitRules('apply',confirmation);
  assert.equal(applied.status,303,await applied.clone().text());
  assert.equal((await submitRules('apply',confirmation)).status,409);
  assert.equal((await post('/accounts/b/privacy/on')).status,409);
  server.pageSize=100;
  for(let i=0;i<75;i++){
    await post('/sync/trigger');
    if(!await db.prepare('SELECT COUNT(*) n FROM accounts WHERE privacy_cursor IS NOT NULL').first('n'))break;
  }
  assert.equal(server.blocks('b').length,0);
  assert.equal(server.blocks('c').length,SOURCE_EVENTS+2);
  assert.ok(server.blocks('c').every(e=>e.summary==='Busy' && !e.description));
  assert.ok(server.blocks('d').every(e=>e.summary.startsWith('X-Cal: ')));
  assert.equal((await post('/admin/verify')).status,303);
  for(let i=0;i<12;i++)await post('/sync/trigger');
  const checked=JSON.parse(await db.prepare('SELECT report FROM verification').first('report'));
  assert.equal(checked.expected,(SOURCE_EVENTS+2)*4);
  assert.equal(checked.correct,checked.expected);
  assert.equal(checked.unexpected,0);
  server.pageSize=previousPageSize;
  passed('directional rules preview, replay protection, cleanup, redaction and fresh six-calendar verification');

  // Swap the local Worker to x-auth on the same synthetic D1. All issuer
  // requests terminate here, including discovery and signing-key retrieval.
  const origin = 'https://pilot.invalid';
  const issuer = 'https://auth.example.test/api/auth';
  const clientId = 'private-pilot';
  const signer = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(signer.publicKey), kid: 'test', alg: 'EdDSA', use: 'sig' };
  let nonce, loginSubject;
  await mf.setOptions(convertV4MiniflareOptions({
    ...options,
    bindings: {
      ...options.bindings,
      X_AUTH_ISSUER: issuer,
      X_AUTH_ENABLED: 'true',
      X_AUTH_ORIGIN: origin,
      X_AUTH_CLIENT_ID: clientId,
      X_AUTH_CLIENT_SECRET: 'synthetic',
      X_AUTH_SESSION_SECRET: randomBytes(32).toString('base64url'),
    },
    outboundService: async request => {
      if (request.url === issuer + '/.well-known/openid-configuration') {
        return json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/keys',
          id_token_signing_alg_values_supported: ['EdDSA'],
        });
      }
      if (request.url === issuer + '/keys') return json({ keys: [jwk] });
      if (!request.url.startsWith(issuer + '/')) return server.fetch(request);
      assert.equal(request.url, issuer + '/token');
      return json({
        access_token: 'synthetic',
        token_type: 'Bearer',
        id_token: await new SignJWT({ nonce, email: 'signed-in@example.invalid', email_verified: true }).setIssuer(issuer).setAudience(clientId)
          .setSubject(loginSubject).setProtectedHeader({ alg: 'EdDSA', kid: 'test' })
          .setIssuedAt().setExpirationTime('5m').sign(signer.privateKey),
      });
    },
  }));
  const pilotDb = await mf.getD1Database('DB');
  await pilotDb.prepare(
    "INSERT INTO login_identities VALUES (?, 'pilot', 'primary', 'restricted', 'a', 0)"
  ).bind(issuer).run();
  const visit = (path, cookie = '') => mf.dispatchFetch(origin + path, {
    headers: { Cookie: cookie }, redirect: 'manual',
  });
  async function signIn(sub) {
    loginSubject = sub;
    const login = await visit('/api/xauth/login?returnTo=/admin');
    assert.equal(login.status, 303);
    const params = new URL(login.headers.get('Location')).searchParams;
    nonce = params.get('nonce');
    const callback = await visit('/api/xauth/callback?code=test&state=' + params.get('state'),
      login.headers.get('Set-Cookie').split(';')[0]);
    assert.equal(callback.status, 303, await callback.text());
    const cookies = callback.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    return cookies.find(c => c.startsWith('__Host-x-auth-session=')).split(';')[0];
  }
  const session = await signIn('pilot');
  const restricted = await visit('/admin', session);
  assert.equal(restricted.status, 200);
  const body = await restricted.text();
  assert.match(body, /signed-in@example\.invalid/);
  assert.match(body, /XAuth · Primary x-cal user · Restricted/);
  assert.match(body, /a@example\.invalid/);
  assert.doesNotMatch(body, /b@example\.invalid/);
  assert.equal((await visit('/admin/status', session)).status, 403);
  assert.equal((await visit('/admin/rules', session)).status, 403);
  const switched = await mf.dispatchFetch(origin + '/api/xauth/logout?switch=1', {
    method: 'POST', headers: { Origin: origin, Cookie: session }, redirect: 'manual',
  });
  assert.equal(switched.status, 303);
  assert.equal(switched.headers.getSetCookie().length, 2);
  assert.equal(switched.headers.get('Location'), origin + '/api/xauth/login?prompt=login&returnTo=/admin');
  const chooser = await visit('/api/xauth/login?prompt=login&returnTo=/admin');
  assert.equal(new URL(chooser.headers.get('Location')).searchParams.get('prompt'), 'login');
  await pilotDb.prepare("DELETE FROM login_identities WHERE subject='pilot'").run();
  assert.equal((await visit('/admin', session)).status, 403);
  passed('x-auth private login, separate cookies, scoped dashboard and immediate local revocation');
  await pilotDb.prepare(
    "INSERT INTO login_identities VALUES (?, 'owner-test', 'primary', 'owner', NULL, 0)"
  ).bind(issuer).run();
  const owner = await signIn('owner-test');
  const ownerPage = await visit('/admin', owner);
  assert.equal(ownerPage.status, 200);
  const ownerHtml = await ownerPage.text();
  assert.ok(ownerHtml.includes('href="/admin/rules"'));
  assert.equal((await visit('/admin/rules', owner)).status, 200);
  assert.match(ownerHtml, /XAuth · Primary x-cal user · Owner/);
  assert.match(ownerHtml, /signed-in@example\.invalid/);
  assert.match(ownerHtml, /action="\/accounts\/a\/privacy\/on"/);
  assert.equal((await visit('/admin/status', owner)).status, 200);
  assert.equal((await visit('/admin/status', sessionCookie.split(';')[0])).status, 401);
  const ownerPost = path => mf.dispatchFetch(origin + path, {
    method: 'POST', headers: { Origin: origin, Cookie: owner, 'X-Requested-With': 'fetch' },
    redirect: 'manual',
  });
  for (const action of ['sync', 'full-reset']) {
    const result = await ownerPost('/accounts/a/' + action);
    assert.equal(result.status, 200, await result.text());
  }
  for (const state of ['on', 'off']) {
    assert.equal((await ownerPost('/accounts/a/privacy/' + state)).status, 303);
    assert.equal(await pilotDb.prepare("SELECT privacy_mode FROM accounts WHERE id='a'").first('privacy_mode'), Number(state === 'on'));
  }
  assert.equal((await ownerPost('/sync/trigger')).status, 302);
  assert.equal((await ownerPost('/accounts/b/purge')).status, 200);
  assert.equal((await ownerPost('/accounts/c/delete')).status, 200);
  assert.deepEqual((await pilotDb.prepare('PRAGMA foreign_key_check').all()).results, []);
  passed('x-auth owner identity, Access isolation, sync, full reset, privacy, purge and removal on synthetic calendars');
  console.log(
    JSON.stringify({
      passed: results.length,
      outboundRequests: server.requests,
      signingKeyRequests: keyRequests,
      productionRequests: 0,
    })
  );
} finally {
  await mf.dispose();
}
