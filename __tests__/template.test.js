// Contract tests for the adapter, driven through the real shell over real HTTP
// (booting main.js) against the fake analyzer. Read them as the executable half
// of docs/adapter-reference.md. Sweep behaviour is covered in adapter.test.js.
//
// Nothing here hardcodes the plugin's id: everything that could change when you
// run `npm run rename` is read from soundbase-plugin.json, so renaming your
// plugin never breaks the suite.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HANDSHAKE_PREFIX } from '@soundbase/plugin-contract';
import { PRODUCT } from '../adapter.js';
import { startFakeSsa } from '../driver/fake-ssa.js';

const manifest = JSON.parse(
  readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8')
);

const fake = await startFakeSsa();
const ADDRESS = `127.0.0.1:${fake.port}`;
const DEVICE_ID = `net:${ADDRESS}`;
const DEVICE_PATH = `/devices/${encodeURIComponent(DEVICE_ID)}`;

// boots under the real shell, exactly as the host spawns it
const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

await request('PUT', '/config', { values: { addresses: ADDRESS } });

test.after(async () => {
  // release the device before its analyzer goes away, or the shell reports a
  // fatal transport error at teardown
  await request('DELETE', DEVICE_PATH);
  await handle.close();
  await fake.close();
});

test('the manifest is valid and the handshake reports a real port', () => {
  assert.equal(handle.manifest.id, manifest.id);
  assert.ok(handle.port > 0);
  assert.equal(HANDSHAKE_PREFIX, 'SB_PLUGIN_READY ');
});

// The rename trap: an adapter that announces a product the manifest does not
// declare produces a device the host silently ignores, and the only clue is one
// warning line in the plugin log. Catch it here instead.
test('every product the adapter announces is declared in the manifest', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId);
  assert.ok(
    declared.includes(PRODUCT),
    `adapter.js announces ${PRODUCT}, but soundbase-plugin.json declares only ` +
      `${declared.join(', ')}. Run \`npm run rename <id>\` to change both at once.`
  );
  assert.ok(
    PRODUCT.startsWith(`plugin:${manifest.id}/`),
    `a deviceTypeId is namespaced by the plugin id: expected ` +
      `plugin:${manifest.id}/… but adapter.js announces ${PRODUCT}`
  );
});

test('the analyzer is discovered, not host-added', async () => {
  const { status, body } = await request('GET', '/devices');
  assert.equal(status, 200);
  const device = body.devices.find((d) => d.id === DEVICE_ID);
  assert.ok(device, JSON.stringify(body.devices));
  assert.equal(device.product, PRODUCT);
  assert.equal(device.discovered, true);
});

// A *discovered* device is not opened until something asks it to do work — an
// idle plugin must not hold a serial port open. So `capabilities` is null in
// the first /devices listing and appears after the first operation on it.
test('open() reports capabilities the host can constrain its UI to', async () => {
  // the first operation on a device opens it (applyConfig itself comes later)
  await request('POST', `${DEVICE_PATH}/configuration`, {});

  const { body } = await request('GET', '/devices');
  const caps = body.devices.find((d) => d.id === DEVICE_ID).capabilities;
  assert.ok(caps, 'capabilities appear once the device has been opened');
  assert.ok(caps.maxFrequencyHz > caps.minFrequencyHz);
  assert.ok(Array.isArray(caps.rbwHz) && caps.rbwHz.length > 0);
  // the shell accumulates all four trace modes in software, so every device
  // advertises them whether or not the hardware has the feature
  assert.deepEqual([...caps.traceModes].sort(), [
    'average',
    'clear-write',
    'max-hold',
    'min-hold',
  ]);
});
