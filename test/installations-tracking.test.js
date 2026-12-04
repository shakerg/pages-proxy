const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const sqlite3 = require('../utils/sqlite');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef';
process.env.DB_PATH = path.join(os.tmpdir(), `pages-proxy-installations-${process.pid}-${Date.now()}.db`);
process.env.TRUSTED_PROXIES = '192.0.2.10/32,198.51.100.20/32';
process.env.GITHUB_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.ADMIN_API_KEY = 'test-admin-api-key';

const legacyDb = new sqlite3.Database(process.env.DB_PATH);
legacyDb.exec(`
  CREATE TABLE installations (
    installation_id INTEGER PRIMARY KEY,
    cloudflare_zone_id TEXT,
    cloudflare_api_token TEXT,
    cloudflare_email TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE tokens (token TEXT);
  INSERT INTO tokens VALUES ('legacy-token-to-remove');
`);
legacyDb.run('INSERT INTO installations (installation_id, cloudflare_zone_id, cloudflare_api_token) VALUES (?, ?, ?)', [
  499999,
  '4c18a91971a6076b06ffdd7f469d829c',
  require('../utils/encryption').encrypt('legacy-cloudflare-token')
]);
legacyDb.close();

const database = require('../database');
const request = require('supertest');
const { app } = require('../index');

test('trusts forwarded client addresses only from configured proxy networks', () => {
  const trustProxy = app.get('trust proxy fn');

  assert.equal(trustProxy('192.0.2.10'), true);
  assert.equal(trustProxy('198.51.100.20'), true);
  assert.equal(trustProxy('192.0.2.11'), false);
  assert.equal(trustProxy('127.0.0.1'), false);
  assert.equal(trustProxy('10.0.0.1'), false);
});

test('redirects GitHub installation callbacks to the setup page', async () => {
  const response = await request(app)
    .get('/install')
    .query({
      installation_id: '500000',
      setup_action: 'install'
    });

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.location,
    '/setup?installation_id=500000&setup_action=install'
  );
});

test('supports root callback URLs from existing GitHub App configuration', async () => {
  const response = await request(app)
    .get('/')
    .query({ installation_id: '500000' });

  assert.equal(response.status, 302);
  assert.equal(response.headers.location, '/setup?installation_id=500000');
});

test('requires admin access to update CNAME records', async () => {
  const response = await request(app)
    .post('/update-cname')
    .send({
      installation_id: '599999',
      domain: 'example.com',
      target: 'attacker.example'
    });

  assert.equal(response.status, 401);
  assert.equal(response.text, 'Unauthorized');
});

test('allows authenticated admin requests to reach CNAME update handling', async () => {
  const response = await request(app)
    .post('/update-cname')
    .set('x-admin-api-key', process.env.ADMIN_API_KEY)
    .send({
      installation_id: '599999',
      domain: 'example.com',
      target: 'pages.example'
    });

  assert.equal(response.status, 404);
  assert.match(response.text, /No configuration found for installation 599999/);
});

test('rejects unauthenticated setup without creating an installation record', async () => {
  const response = await request(app)
    .get('/setup')
    .query({
      installation_id: '500000',
      setup_action: 'install'
    });

  assert.equal(response.status, 403);
  assert.equal(await database.getInstallationRecord(500000), null);
});

async function issueSetupLink(installationId) {
  await database.upsertInstallationRecord({ installation_id: installationId });
  const response = await request(app)
    .post('/admin/setup-links')
    .set('x-admin-api-key', process.env.ADMIN_API_KEY)
    .send({ installation_id: installationId });
  assert.equal(response.status, 201);
  return new URL(response.body.setup_url, 'https://pages.example');
}

test('renders setup only with an operator-issued, installation-bound link', async () => {
  const url = await issueSetupLink(500010);
  const response = await request(app).get(url.pathname + url.search);
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(response.text, /name="installation_id" value="500010"/);
  assert.ok(response.text.includes(`name="setup_token" value="${url.searchParams.get('setup_token')}"`));
  assert.equal((await database.getInstallationRecord(500010)).config_status, 'setup_viewed');
});

test('rejects anonymous, mismatched, expired and forged setup submissions without writes', async () => {
  const url = await issueSetupLink(500011);
  const validToken = url.searchParams.get('setup_token');
  const expiredToken = 'a'.repeat(64);
  await database.createSetupLink(
    crypto.createHash('sha256').update(expiredToken).digest('hex'),
    500011,
    Date.now() - 1000
  );
  const inputs = [
    { installation_id: '500011' },
    { installation_id: '500012', setup_token: validToken },
    { installation_id: '500011', setup_token: expiredToken },
    { installation_id: '500011', setup_token: 'b'.repeat(64) }
  ];
  for (const input of inputs) {
    for (const endpoint of ['/setup/complete', '/setup/test']) {
      const response = await request(app).post(endpoint).send({
        ...input, zone_id: '4c18a91971a6076b06ffdd7f469d829c', api_token: 't'.repeat(40)
      });
      assert.equal(response.status, 403);
    }
  }
  assert.equal(await database.getInstallationConfig(500011), null);
  assert.equal(await database.getInstallationRecord(500012), null);
});

test('validates credentials on save, consumes setup links once and preserves encrypted storage', async (t) => {
  const url = await issueSetupLink(500013);
  assert.equal((await request(app).get(url.pathname + url.search)).status, 200);
  const input = {
    installation_id: '500013',
    setup_token: url.searchParams.get('setup_token'),
    zone_id: '4c18a91971a6076b06ffdd7f469d829c',
    api_token: 's'.repeat(40)
  };
  let credentialsAccepted = false;
  const fetchMock = t.mock.method(global, 'fetch', async (url) => ({
    ok: credentialsAccepted,
    json: async () => ({
      success: credentialsAccepted,
      result: url.endsWith('/verify') ? { status: 'active' } : { name: 'example.com' }
    })
  }));
  const invalid = await request(app).post('/setup/test').send({ ...input, zone_id: '../not-a-zone' });
  assert.equal(invalid.status, 400);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(await database.getInstallationConfig(500013), null);

  const rejected = await request(app).post('/setup/complete').send(input);
  assert.equal(rejected.status, 400);
  assert.equal(await database.getInstallationConfig(500013), null);
  credentialsAccepted = true;
  // Both requests can pass initial authorization, but only one may consume it.
  const responses = await Promise.all([
    request(app).post('/setup/complete').send(input),
    request(app).post('/setup/complete').send(input)
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 403]);
  assert.ok(fetchMock.mock.callCount() >= 3);
  const requests = fetchMock.mock.calls.map(({ arguments: args }) => args);
  assert.deepEqual(new Set(requests.map(([url]) => url)), new Set([
    'https://api.cloudflare.com/client/v4/user/tokens/verify',
    `https://api.cloudflare.com/client/v4/zones/${input.zone_id}`,
    `https://api.cloudflare.com/client/v4/zones/${input.zone_id}/dns_records?per_page=1`
  ]));
  assert.ok(requests.every(([, options]) => options.redirect === 'error'));
  const replay = await request(app).post('/setup/complete').send(input);
  assert.equal(replay.status, 403);
  const config = await database.getInstallationConfig(500013);
  assert.equal(config.cloudflare_api_token, input.api_token);
  const diskDb = new sqlite3.Database(process.env.DB_PATH, sqlite3.OPEN_READONLY);
  await new Promise((resolve, reject) => {
    diskDb.get('SELECT cloudflare_api_token FROM installations WHERE installation_id = 500013', (error, row) => {
      diskDb.close();
      if (error) return reject(error);
      assert.notEqual(row.cloudflare_api_token, input.api_token);
      resolve();
    });
  });
});

test('does not follow redirects when checking Cloudflare credentials', async (t) => {
  const url = await issueSetupLink(500015);
  let redirectedRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/destination' }).end();
    } else {
      redirectedRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, result: { status: 'active', name: 'example.com' } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const realFetch = global.fetch;
  t.mock.method(global, 'fetch', (_url, options) =>
    realFetch(`http://127.0.0.1:${server.address().port}/redirect`, options)
  );
  const response = await request(app).post('/setup/test').send({
    installation_id: '500015',
    setup_token: url.searchParams.get('setup_token'),
    zone_id: '4c18a91971a6076b06ffdd7f469d829c',
    api_token: 't'.repeat(40)
  });

  assert.equal(response.status, 500);
  assert.equal(redirectedRequests, 0);
});

test('requires header-only administrator access for diagnostic writes and issuing setup links', async () => {
  for (const endpoint of ['/test-store', '/test-remove', '/admin/setup-links', '/update-cname']) {
    for (const key of [undefined, 'wrong-key']) {
      let req = request(app).post(endpoint).send({ installation_id: 500014, repoName: 'security/untouched' });
      if (key) req = req.set('x-admin-api-key', key);
      assert.equal((await req).status, 401);
    }
    const queryAuth = await request(app).post(endpoint)
      .query({ key: process.env.ADMIN_API_KEY }).send({});
    assert.equal(queryAuth.status, 401);
  }
  assert.equal(await database.getInstallationRecord(500014), null);
  const key = process.env.ADMIN_API_KEY;
  delete process.env.ADMIN_API_KEY;
  try {
    assert.equal((await request(app).post('/test-store').set('x-admin-api-key', key).send({})).status, 404);
  } finally {
    process.env.ADMIN_API_KEY = key;
  }
});

test('preserves authenticated repository diagnostic writes and reads across database connections', async () => {
  const repoName = 'security/sqlite-migration';
  const store = await request(app).post('/test-store')
    .set('x-admin-api-key', process.env.ADMIN_API_KEY)
    .send({ repoName, pagesUrl: 'https://security.github.io/sqlite-migration', customDomain: 'example.com' });
  assert.equal(store.status, 200);
  const diskDb = new sqlite3.Database(process.env.DB_PATH, sqlite3.OPEN_READONLY);
  await new Promise((resolve, reject) => {
    diskDb.get('SELECT * FROM pages_urls WHERE repo_name = ?', [repoName], (error, row) => {
      diskDb.close();
      if (error) return reject(error);
      assert.equal(row.custom_domain, 'example.com');
      resolve();
    });
  });
  const remove = await request(app).post('/test-remove')
    .set('x-admin-api-key', process.env.ADMIN_API_KEY).send({ repoName });
  assert.equal(remove.status, 200);
});

test('preserves SQLite rollback, callback errors and change counts', async () => {
  const db = new sqlite3.Database(':memory:');
  db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT); BEGIN;');
  db.run('INSERT INTO records VALUES (?, ?)', [1, 'rolled back']);
  db.exec('ROLLBACK');
  const row = await new Promise((resolve, reject) => {
    db.get('SELECT * FROM records WHERE id = ?', [1], (error, result) => error ? reject(error) : resolve(result));
  });
  assert.equal(row, undefined);
  await new Promise((resolve, reject) => {
    db.run('INSERT INTO records VALUES (?, ?)', [2, 'retained'], function(error) {
      if (error) return reject(error);
      assert.equal(this.changes, 1);
      assert.equal(this.lastID, 2);
      resolve();
    });
  });
  await assert.rejects(new Promise((resolve, reject) => {
    db.run('INSERT INTO records VALUES (?, ?)', [2, 'duplicate'], (error) => error ? reject(error) : resolve());
  }), /UNIQUE constraint/);
  db.close();
});

test('preserves encrypted credentials when opening a legacy SQLite database', async () => {
  const config = await database.getInstallationConfig(499999);
  assert.equal(config.cloudflare_zone_id, '4c18a91971a6076b06ffdd7f469d829c');
  assert.equal(config.cloudflare_api_token, 'legacy-cloudflare-token');
});

test('tracks installation lifecycle before configuration is saved', async () => {
  const record = await database.upsertInstallationRecord({
    installation_id: 500001,
    account_login: 'example-org',
    account_type: 'Organization',
    target_type: 'Organization',
    repository_selection: 'all',
    last_webhook_at: new Date().toISOString()
  });

  assert.equal(record.installation_id, 500001);
  assert.equal(record.config_status, 'pending');
  assert.equal(record.lifecycle_status, 'active');

  const config = await database.getInstallationConfig(500001);
  assert.equal(config, null);
});

test('marks setup page visits without treating the installation as configured', async () => {
  await database.upsertInstallationRecord({
    installation_id: 500002,
    last_setup_viewed_at: new Date().toISOString()
  });

  const record = await database.getInstallationRecord(500002);
  assert.equal(record.config_status, 'setup_viewed');
  assert.equal(record.lifecycle_status, 'active');
  assert.equal(record.cloudflare_api_token, undefined);
});

test('removes local installation data when GitHub sends an uninstall webhook', async () => {
  const installationId = 500004;
  const setupLink = await issueSetupLink(installationId);
  await database.storeInstallationConfig(
    installationId,
    '4c18a91971a6076b06ffdd7f469d829c',
    'test-token-value-1234567890abcdefghijkl',
    'privacy@example.com'
  );

  const payload = JSON.stringify({
    action: 'deleted',
    installation: {
      id: installationId,
      account: { login: 'privacy-test', type: 'User' }
    }
  });
  const signature = 'sha256=' + crypto
    .createHmac('sha256', process.env.GITHUB_WEBHOOK_SECRET)
    .update(payload)
    .digest('hex');

  const response = await request(app)
    .post('/webhook')
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', 'installation')
    .set('X-Hub-Signature-256', signature)
    .send(payload);

  assert.equal(response.status, 200);
  assert.equal(await database.getInstallationRecord(installationId), null);
  assert.equal(await database.getInstallationConfig(installationId), null);
  assert.equal(await database.getSetupLink(
    crypto.createHash('sha256').update(setupLink.searchParams.get('setup_token')).digest('hex'),
    installationId
  ), null);
});

test('removes the legacy plaintext GitHub token table', async () => {
  await database.getInstallationRecord(500000);
  const tokenTable = await new Promise((resolve, reject) => {
    const verificationDb = new sqlite3.Database(process.env.DB_PATH, sqlite3.OPEN_READONLY);
    verificationDb.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tokens'",
      (error, row) => {
        verificationDb.close();
        if (error) return reject(error);
        resolve(row || null);
      }
    );
  });

  assert.equal(tokenTable, null);
});

test('stores encrypted credentials and exposes them only through getInstallationConfig', async () => {
  await database.storeInstallationConfig(
    500003,
    '4c18a91971a6076b06ffdd7f469d829c',
    'test-token-value-1234567890abcdefghijkl',
    'ops@example.com'
  );

  const record = await database.getInstallationRecord(500003);
  assert.equal(record.config_status, 'configured');
  assert.equal(record.lifecycle_status, 'active');
  assert.equal(record.cloudflare_api_token, undefined);

  const config = await database.getInstallationConfig(500003);
  assert.equal(config.cloudflare_zone_id, '4c18a91971a6076b06ffdd7f469d829c');
  assert.equal(config.cloudflare_api_token, 'test-token-value-1234567890abcdefghijkl');
  assert.equal(config.cloudflare_email, 'ops@example.com');
  assert.ok(config.setup_completed_at);
});

test('dashboard renders truthful local status without exposing stored credentials or unrestricted setup links', async () => {
  await database.upsertInstallationRecord({
    installation_id: 500031,
    account_login: '<script>alert(1)</script>',
    account_type: 'Organization',
    repository_selection: 'selected',
    last_webhook_at: new Date().toISOString()
  });
  const response = await request(app).get('/admin/dashboard').set('x-admin-api-key', process.env.ADMIN_API_KEY);
  assert.equal(response.status, 200);
  assert.match(response.text, /Installation overview/);
  assert.match(response.text, /Recent webhooks/);
  assert.match(response.text, /Pages URLs/);
  assert.match(response.text, /Custom domains/);
  assert.match(response.text, /Not probed/);
  assert.match(response.text, /Database query succeeded/);
  assert.match(response.text, /&lt;script&gt;alert\(1\)&lt;&#x2F;script&gt;/);
  assert.doesNotMatch(response.text, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(response.text, /test-token-value-1234567890abcdefghijkl|ops@example.com|setup\?installation_id=/);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(response.headers['content-security-policy'], /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.ok(!response.text.includes('{{'));
  assert.equal((await request(app).get('/admin/dashboard')).status, 401);
});

test.after(() => {
  try {
    fs.rmSync(process.env.DB_PATH, { force: true });
  } catch (error) {
    // Ignore temp file cleanup failures.
  }
});