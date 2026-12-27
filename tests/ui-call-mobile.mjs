// Two real Chromium WebRTC peers with mocked Tauri transport. This exercises
// the complete call path: invite -> accept -> screen share -> expanded viewer
// -> remote-control consent -> ordered mouse input -> stop -> hangup.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const BASE_URL = process.env.OPENCORD_URL || 'http://127.0.0.1:1421/';
const PAGE_URL = BASE_URL + '?platform=android';
const DESKTOP_URL = BASE_URL + '?platform=desktop';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function mockTauri({ self, peer }) {
  const callbacks = new Map();
  const events = new Map();
  let nextId = 1;
  window.__mockCalls = [];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, eventId) {
      const listeners = events.get(event);
      if (!listeners) return;
      const remaining = listeners.filter((listener) => listener.id !== eventId);
      if (remaining.length) events.set(event, remaining);
      else events.delete(event);
    },
  };
  window.__emit = (event, payload) => {
    const delivered = [];
    for (const listener of events.get(event) || []) {
      const callback = callbacks.get(listener.callbackId);
      if (!callback) continue;
      callback({ event, id: listener.id, payload });
      delivered.push(listener.id);
    }
    return delivered;
  };
  window.__eventNames = () => Array.from(events.keys());
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(callback) { const id = nextId++; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc(path) { return path; },
    invoke: async (cmd, args = {}) => {
      window.__mockCalls.push({ cmd, args });
      switch (cmd) {
        case 'auth_restore': return self;
        case 'messages_direct': return { conversationId: 'c-call', peer, messages: [] };
        case 'messages_history': return [];
        case 'conversations_list': return [{ conversationId: 'c-call', peer, lastMessage: null, updatedAt: new Date().toISOString() }];
        case 'friends_overview': return { friends: [peer], incoming: [], outgoing: [], blocked: [] };
        case 'presence_list': return [{ userId: peer.id, status: 'online' }];
        case 'local_outbox_load': return [];
        case 'local_history_load': return null;
        case 'check_updates': return { available: false, currentVersion: '0.0.0-test' };
        case 'call_ice_config': return { iceServers: [] };
        case 'remote_sign_signal': return 'test-signature';
        case 'remote_verify_peer_signal': return true;
        case 'remote_input_execute': return true;
        case 'call_signal':
          await window.__sendCallSignal({ callId: args.callId, conversationId: args.conversationId, targetUserId: args.targetUserId, fromUserId: self.id, signalType: args.signalType, payload: args.payload });
          return null;
        case 'plugin:event|listen': {
          const eventId = args.handler;
          const listeners = events.get(args.event) || [];
          listeners.push({ id: eventId, callbackId: args.handler });
          events.set(args.event, listeners);
          return eventId;
        }
        case 'plugin:event|unlisten': {
          const listeners = (events.get(args.event) || []).filter((listener) => listener.id !== args.eventId);
          if (listeners.length) events.set(args.event, listeners);
          else events.delete(args.event);
          return null;
        }
        default: return null;
      }
    },
  };
}

function stubDisplayMedia() {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const context = canvas.getContext('2d');
    let tick = 0;
    setInterval(() => {
      tick += 1;
      context.fillStyle = '#152238'; context.fillRect(0, 0, 640, 360);
      context.fillStyle = '#38bdf8'; context.fillRect((tick * 13) % 590, 110, 50, 50);
      context.fillStyle = '#f5f7fa'; context.font = '24px sans-serif'; context.fillText('OpenCord screen ' + tick, 24, 40);
    }, 50);
    return canvas.captureStream(20);
  };
}

const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
let passed = 0;
const check = (name, condition, detail = '') => { assert.ok(condition, name + ' ' + detail); passed += 1; console.log('PASS ' + name); };

try {
  const anna = { id: 'u-anna', username: 'anna', displayName: 'Anna', status: 'online' };
  const boris = { id: 'u-boris', username: 'boris', displayName: 'Boris', status: 'online' };
  const contextA = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ['microphone', 'camera'] });
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['microphone', 'camera'] });
  const a = await contextA.newPage();
  const b = await contextB.newPage();
  const errors = [];
  const relayed = [];
  for (const page of [a, b]) {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  }
  await a.exposeFunction('__sendCallSignal', async (message) => {
    relayed.push(message);
    if (message.targetUserId === boris.id) await b.evaluate((payload) => window.__emit('call-event', { event: 'call.signal', ...payload }), message);
  });
  await b.exposeFunction('__sendCallSignal', async (message) => {
    relayed.push(message);
    if (message.targetUserId === anna.id) await a.evaluate((payload) => window.__emit('call-event', { event: 'call.signal', ...payload }), message);
  });
  for (const [page, self, peer] of [[a, anna, boris], [b, boris, anna]]) {
    await page.addInitScript(() => { try { localStorage.setItem('opencord.locale', 'ru'); localStorage.setItem('opencord.notifyPromptDismissed', '1'); } catch { /* ignore */ } });
    await page.addInitScript(mockTauri, { self, peer });
    await page.addInitScript(stubDisplayMedia);
    await page.goto(page === b ? DESKTOP_URL : PAGE_URL, { waitUntil: 'domcontentloaded' });
    await page.locator('.conversation-card').first().waitFor({ timeout: 20000 }).catch(async (error) => {
      console.error('startup diagnostics', JSON.stringify(errors), (await page.locator('body').innerText()).slice(0, 1200));
      throw error;
    });
  }
  await a.waitForTimeout(400);

  await a.locator('.conversation-card').first().tap();
  await b.locator('.conversation-card').first().click();
  await a.locator('.stage-actions').waitFor({ timeout: 10000 });
  await a.locator('.stage-actions button').first().click();
  await b.locator('.call-control--incoming-accept').waitFor({ timeout: 15000 }).catch(async (error) => {
    console.error('call diagnostics', JSON.stringify({ relayed, aCalls: await a.evaluate(() => window.__mockCalls.filter((call) => call.cmd.includes('call'))), bCalls: await b.evaluate(() => window.__mockCalls.filter((call) => call.cmd.includes('call'))), bEvents: await b.evaluate(() => window.__eventNames()), errors, bText: (await b.locator('body').innerText()).slice(0, 800) }));
    throw error;
  });
  check('incoming call reaches the peer', true);
  await b.locator('.call-control--incoming-accept').click();
  await a.locator('.video-call-panel--connected').waitFor({ timeout: 25000 });
  await b.locator('.video-call-panel--connected').waitFor({ timeout: 25000 });
  check('WebRTC call connects on both peers', true);
  const mobileLayout = await a.evaluate(() => {
    const panel = document.querySelector('.video-call-panel');
    const dock = document.querySelector('.video-call-dock');
    const strip = document.querySelector('.call-remote-strip');
    if (!panel || !dock || !strip) return null;
    const p = panel.getBoundingClientRect(); const d = dock.getBoundingClientRect(); const s = strip.getBoundingClientRect();
    return { panel: [p.left, p.top, p.right, p.bottom], dock: [d.left, d.top, d.right, d.bottom], strip: [s.left, s.top, s.right, s.bottom], scrollWidth: document.documentElement.scrollWidth, innerWidth, innerHeight };
  });
  check('Android call fits the viewport without horizontal overflow', mobileLayout && mobileLayout.scrollWidth <= mobileLayout.innerWidth + 1 && mobileLayout.panel[0] >= -1 && mobileLayout.panel[2] <= mobileLayout.innerWidth + 1, JSON.stringify(mobileLayout));
  check('Android call dock and remote-assist controls stay reachable', mobileLayout && mobileLayout.dock[1] >= 0 && mobileLayout.dock[3] <= mobileLayout.innerHeight + 1 && mobileLayout.strip[0] >= mobileLayout.panel[0] && mobileLayout.strip[2] <= mobileLayout.panel[2], JSON.stringify(mobileLayout));

  await a.locator('.call-control[title="Демонстрация экрана"]').tap();
  await b.locator('.video-call-expand').waitFor({ timeout: 25000 });
  await b.waitForFunction(() => {
    const video = document.querySelector('.video-call-remote-video');
    return video && video.srcObject && video.srcObject.getVideoTracks().some((track) => track.readyState === 'live') && video.readyState >= 2 && video.videoWidth > 0;
  }, null, { timeout: 25000 });
  check('remote sees decoded screen-share frames', true);

  await b.locator('.video-call-expand').click();
  await b.locator('body.oc-call-expanded').waitFor({ timeout: 5000 });
  const expanded = await b.evaluate(() => {
    const panel = document.querySelector('.video-call-panel--expanded');
    const stage = document.querySelector('.call-stage');
    const video = document.querySelector('.video-call-remote-video');
    const dock = document.querySelector('.video-call-dock');
    if (!panel || !stage || !video || !dock) return null;
    const p = panel.getBoundingClientRect(); const s = stage.getBoundingClientRect(); const d = dock.getBoundingClientRect();
    return { width: p.width, height: p.height, stage: [s.x, s.y, s.width, s.height], dockVisible: d.width > 0 && d.bottom <= innerHeight && d.top >= 0, videoWidth: video.videoWidth, viewport: [innerWidth, innerHeight] };
  });
  check('expanded share fills the viewport', expanded && Math.abs(expanded.width - expanded.viewport[0]) < 2 && Math.abs(expanded.height - expanded.viewport[1]) < 2, JSON.stringify(expanded));
  check('expanded share keeps the call dock reachable', expanded?.dockVisible && expanded.videoWidth > 0, JSON.stringify(expanded));
  await b.locator('.video-call-expand').click();
  await b.waitForFunction(() => !document.body.classList.contains('oc-call-expanded'));
  check('expanded share restores the normal call layout', (await b.locator('.video-call-panel--expanded').count()) === 0);

  await a.locator('.call-control[title="Остановить демонстрацию"]').tap();
  await b.locator('.video-call-expand').waitFor({ state: 'detached', timeout: 15000 });

  await a.locator('.remote-control-btn').filter({ hasText: 'Запросить удалённое управление' }).tap();
  await b.locator('.remote-consent').waitFor({ timeout: 15000 });
  const checked = await b.locator('.remote-consent input[type=checkbox]').evaluateAll((nodes) => nodes.map((node) => node.checked));
  const allowDisabled = await b.locator('.remote-consent .remote-control-btn').filter({ hasText: 'Разрешить выбранное' }).isDisabled();
  check('consent opens with all requested permissions selected', checked.length === 4 && checked.every(Boolean), JSON.stringify(checked));
  check('Allow is enabled immediately', allowDisabled === false);
  await b.locator('.remote-consent .remote-control-btn').filter({ hasText: 'Разрешить выбранное' }).click();
  await a.locator('.remote-input-surface').waitFor({ timeout: 15000 });
  check('controller enters the remote-input surface after consent', true);

  const surface = a.locator('.remote-input-surface');
  const box = await surface.boundingBox();
  assert.ok(box && box.width > 100 && box.height > 100, JSON.stringify({
    box,
    count: await surface.count(),
    panelClass: await a.locator('.video-call-panel').getAttribute('class').catch(() => null),
    text: (await a.locator('body').innerText()).slice(-500),
    remoteCalls: await a.evaluate(() => window.__mockCalls.filter((call) => call.cmd.includes('remote'))),
  }));
  await a.touchscreen.tap(box.x + box.width * 0.65, box.y + box.height * 0.55);
  await b.waitForFunction(() => {
    const inputs = window.__mockCalls.filter((call) => call.cmd === 'remote_input_execute');
    return inputs.length >= 2 && inputs.some((call) => call.args.action.kind === 'mouseButton');
  }, null, { timeout: 15000 });
  const inputs = await b.evaluate(() => window.__mockCalls.filter((call) => call.cmd === 'remote_input_execute').map((call) => ({ seq: call.args.seq, kind: call.args.action.kind })));
  const seqs = inputs.map((item) => item.seq);
  check('remote input reaches the owner in strict sequence', seqs.every((value, index) => index === 0 || value === seqs[index - 1] + 1), JSON.stringify(inputs));
  check('touch press and release are delivered as pointer input', inputs.filter((item) => item.kind === 'mouseButton').length >= 2, JSON.stringify(inputs));

  await a.locator('.remote-control-btn').filter({ hasText: 'Остановить' }).tap();
  await b.waitForFunction(() => !document.querySelector('.remote-consent'));
  await a.locator('.call-control--hangup').tap();
  await b.locator('.video-call-panel').waitFor({ state: 'detached', timeout: 15000 });
  check('remote control and call can be stopped cleanly', true);
  check('no browser errors during the call flow', errors.length === 0, JSON.stringify(errors));
  console.log('Call/share checks passed: ' + passed);
} finally {
  await browser.close();
}
