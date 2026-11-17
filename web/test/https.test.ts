import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TLSSocket } from 'node:tls';
import { fakeApiHandler, startWeb, type Seen } from './helpers/app.js';

// A throwaway certificate for "localhost", made with openssl. Without openssl the test is skipped.
function certificate(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'waypoint-web-test-'));
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const pair = certificate();

test('an HTTPS API is called by its own host name, in the TLS handshake and in the Host header', { skip: pair ? false : 'openssl is not installed' }, async () => {
  assert.ok(pair);
  const seen: Seen[] = [];
  const names: (string | false | null)[] = [];
  const handler = fakeApiHandler(seen);
  const api = createServer({ key: pair.key, cert: pair.cert }, (req, res) => {
    names.push((req.socket as TLSSocket).servername);
    handler?.(req, res);
  });
  // Listening on 127.0.0.1 and calling "localhost" works wherever localhost has an IPv4 address.
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const { port } = api.address() as AddressInfo;
  // The certificate is checked against the name, with this one certificate as the only trusted authority.
  const web = await startWeb(`https://localhost:${port}`, { ca: pair.cert });
  try {
    const response = await fetch(`${web.url}/api/departures?terminal=LOS-JIB`);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as unknown[]).length, 1);
    assert.deepEqual(names, ['localhost']);
    assert.equal(seen[0]?.headers.host, `localhost:${port}`);
  } finally {
    await web.close();
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
  }
});

test('an HTTPS API with a certificate we do not trust is a 502, not a silent success', { skip: pair ? false : 'openssl is not installed' }, async () => {
  assert.ok(pair);
  const api = createServer({ key: pair.key, cert: pair.cert }, fakeApiHandler([]));
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const { port } = api.address() as AddressInfo;
  const web = await startWeb(`https://localhost:${port}`);
  try {
    const response = await fetch(`${web.url}/api/departures?terminal=LOS-JIB`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'api_unreachable' });
  } finally {
    await web.close();
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
  }
});
