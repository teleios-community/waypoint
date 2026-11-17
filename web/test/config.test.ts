import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';

test('defaults: port 3000, info logs, and the API at the name it has in Compose and Kubernetes', () => {
  const config = loadConfig({});
  assert.equal(config.port, 3000);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.apiBaseUrl.href, 'http://api:8080/');
});

test('API_BASE_URL can be http or https', () => {
  assert.equal(loadConfig({ API_BASE_URL: 'http://localhost:8080' }).apiBaseUrl.origin, 'http://localhost:8080');
  const internal = loadConfig({ API_BASE_URL: 'https://waypoint-api.internal.example.azurecontainerapps.io' }).apiBaseUrl;
  assert.equal(internal.protocol, 'https:');
  assert.equal(internal.hostname, 'waypoint-api.internal.example.azurecontainerapps.io');
});

test('an API_BASE_URL that is not a URL stops the server from starting', () => {
  assert.throws(() => loadConfig({ API_BASE_URL: 'api:8080' }), /API_BASE_URL/);
  assert.throws(() => loadConfig({ API_BASE_URL: 'not a url' }), /API_BASE_URL/);
});

test('PORT must be a port number', () => {
  assert.equal(loadConfig({ PORT: '8088' }).port, 8088);
  assert.throws(() => loadConfig({ PORT: 'three thousand' }), /PORT/);
});

test('LOG_LEVEL falls back to info', () => {
  assert.equal(loadConfig({ LOG_LEVEL: 'debug' }).logLevel, 'debug');
  const odd = loadConfig({ LOG_LEVEL: 'loud' });
  assert.equal(odd.logLevel, 'info');
  assert.equal(odd.warnings.length, 1);
});
