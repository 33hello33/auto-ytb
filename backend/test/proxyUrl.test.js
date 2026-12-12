import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProxyUrl, normalizeProxyType, safeProxyRecord } from '../src/proxyUrl.js';

test('defaults to an http proxy URL', () => {
  const result = buildProxyUrl({ host: 'proxy.example.com', port: 8080 });
  assert.equal(result.type, 'http');
  assert.equal(result.url, 'http://proxy.example.com:8080/');
});

test('encodes proxy credentials into the URL', () => {
  const result = buildProxyUrl({
    proxyType: 'HTTPS',
    host: 'proxy.example.com',
    port: '8443',
    username: 'user@name',
    password: 'p@ss:word'
  });
  assert.equal(result.type, 'https');
  assert.equal(result.port, 8443);
  const url = new URL(result.url);
  assert.equal(url.username, 'user%40name');
  assert.equal(url.password, 'p%40ss%3Aword');
  assert.equal(url.hostname, 'proxy.example.com');
  assert.equal(url.port, '8443');
});

test('supports SOCKS5 proxy URLs', () => {
  const result = buildProxyUrl({
    proxyType: 'socks5',
    host: 'proxy.example.com',
    port: 1080,
    username: 'user',
    password: 'pass'
  });
  assert.equal(result.type, 'socks5');
  assert.equal(result.url, 'socks5://user:pass@proxy.example.com:1080');
});

test('rejects unsupported proxy types', () => {
  assert.throws(() => normalizeProxyType('socks4'), /Only HTTP, HTTPS, and SOCKS5/);
  assert.throws(() => buildProxyUrl({ proxyType: 'ftp', host: 'h', port: 21 }), /Only HTTP, HTTPS, and SOCKS5/);
});

test('rejects invalid ports and hosts', () => {
  assert.throws(() => buildProxyUrl({ host: 'h', port: 0 }), /Invalid proxy port/);
  assert.throws(() => buildProxyUrl({ host: 'h', port: 70000 }), /Invalid proxy port/);
  assert.throws(() => buildProxyUrl({ host: 'h', port: 'abc' }), /Invalid proxy port/);
  assert.throws(() => buildProxyUrl({ host: '  ', port: 8080 }), /Proxy host is required/);
});

test('requires username and password together', () => {
  assert.throws(() => buildProxyUrl({ host: 'h', port: 8080, username: 'u' }), /both be provided/);
  assert.throws(() => buildProxyUrl({ host: 'h', port: 8080, password: 'p' }), /both be provided/);
});

test('safeProxyRecord strips encrypted credentials', () => {
  const safe = safeProxyRecord({
    id: 'p1',
    name: 'proxy',
    host: 'example.com',
    port: 8080,
    username_encrypted: 'cipher-user',
    password_encrypted: 'cipher-pass'
  });
  assert.deepEqual(safe, { id: 'p1', name: 'proxy', host: 'example.com', port: 8080 });
  assert.equal('username_encrypted' in safe, false);
  assert.equal('password_encrypted' in safe, false);
});
