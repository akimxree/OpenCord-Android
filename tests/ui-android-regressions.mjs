// Android user-path regressions: fresh sign-in, first chat layout, push token
// registration/token refresh/re-login and logout cleanup.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const PAGE_URL = (process.env.OPENCORD_URL || 'http://127.0.0.1:1420/') + '?platform=android';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

function mockTauri() {
  const now = new Date().toISOString();
  const self = { id: 'u-self', username: 'alex', displayName: 'Alex', status: 'online' };
  const peer = { id: 'u-sam', username: 'sam', displayName: 'Sam', status: 'online' };
  let signedIn = false;
  const callbacks = new Map();
  const events = new Map();
  let nextId = 1;
  window.__mockCalls = [];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(callback) { const id = nextId++; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc(path) { return path; },
    invoke: async (cmd, args = {}) => {
      window.__mockCalls.push({ cmd, args });
      switch (cmd) {
        case 'auth_restore': return signedIn ? self : null;
        case 'auth_login': signedIn = true; return self;
        case 'auth_logout': signedIn = false; return null;
        case 'conversations_list': return [{ conversationId: 'c-sam', peer, lastMessage: null, updatedAt: now }];
        case 'messages_direct': return { conversationId: 'c-sam', peer, messages: [] };
        case 'messages_history': return [];
        case 'presence_list': return [{ userId: peer.id, status: 'online' }];
        case 'friends_overview': return { friends: [peer], incoming: [], outgoing: [], blocked: [] };
        case 'local_outbox_load': return [];
        case 'local_history_load': return null;
        case 'profile_avatar_get': case 'profile_banner_get': return null;
        case 'check_updates': return { available: false, currentVersion: '0.0.0-test' };
        case 'plugin:event|listen': {
          const id = args.handler;
          const listeners = events.get(args.event) || [];
          listeners.push({ id, callbackId: args.handler });
          events.set(args.event, listeners);
          return id;
        }
        default: return null;
      }
    },
  };
}

const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
let passed = 0;
const check = (name, condition, detail = '') => { assert.ok(condition, `${name} ${detail}`); passed += 1; console.log(`PASS ${name}`); };
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    userAgent: ANDROID_UA,
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(() => {
    localStorage.setItem('opencord.locale', 'ru');
    localStorage.setItem('opencord.notifyPromptDismissed', '1');
    window.__bridgeToken = 'a'.repeat(150);
    window.__permissionRequests = 0;
    window.__scrollResetCalls = 0;
    window.OpenCordPush = {
      getToken: () => window.__bridgeToken,
      requestNotificationPermission: () => { window.__permissionRequests += 1; },
      getDeviceLabel: () => 'Pixel 8 Pro',
      clearConversationNotifications: () => {},
      getPendingConversationId: () => '',
      clearPendingConversationId: () => {},
    };
    const nativeScrollTo = window.scrollTo.bind(window);
    window.scrollTo = (...args) => { window.__scrollResetCalls += 1; return nativeScrollTo(...args); };
  });
  await page.addInitScript(mockTauri);
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('.auth-card').waitFor({ timeout: 20000 });

  const signIn = async () => {
    const inputs = page.locator('.auth-field input');
    await inputs.nth(0).fill('alex');
    await inputs.nth(1).fill('correct horse battery staple');
    await page.waitForFunction(() => !document.querySelector('.auth-submit')?.disabled, null, { timeout: 5000 });
    await inputs.nth(1).press('Enter');
    await page.locator('.conversation-card').waitFor({ timeout: 15000 }).catch(async (error) => {
      console.error('sign-in diagnostics', JSON.stringify({ errors, text: (await page.locator('body').innerText()).slice(0, 1200), calls: await page.evaluate(() => window.__mockCalls.map((call) => call.cmd)) }));
      throw error;
    });
  };
  await signIn();
  check('fresh Android sign-in reaches the chat list', await page.locator('.android-appbar').isVisible());

  await page.waitForFunction(() => window.__mockCalls.filter((call) => call.cmd === 'push_register_current_device').length >= 1, null, { timeout: 10000 });
  const firstPush = await page.evaluate(() => ({
    registrations: window.__mockCalls.filter((call) => call.cmd === 'push_register_current_device'),
    permissionRequests: window.__permissionRequests,
  }));
  check('Android requests notification permission and registers its FCM token after sign-in',
    firstPush.permissionRequests >= 1 && firstPush.registrations.length === 1
    && firstPush.registrations[0].args.fcmToken === 'a'.repeat(150)
    && firstPush.registrations[0].args.notifyMessages === true,
    JSON.stringify({ permissionRequests: firstPush.permissionRequests, registrations: firstPush.registrations.length }));

  const resetBeforeChat = await page.evaluate(() => window.__scrollResetCalls);
  await page.locator('.conversation-card').first().tap();
  await page.locator('.stage-header').waitFor({ timeout: 10000 });
  await page.waitForTimeout(350);
  const firstChat = await page.evaluate(() => {
    const header = document.querySelector('.stage-header').getBoundingClientRect();
    return { top: header.top, bottom: header.bottom, scrollTop: document.documentElement.scrollTop, viewport: innerHeight };
  });
  check('first Android chat after sign-in keeps the header at the top edge',
    Math.abs(firstChat.top) < 0.75 && firstChat.bottom > 55 && firstChat.scrollTop === 0
    && await page.evaluate(() => window.__scrollResetCalls) > resetBeforeChat,
    JSON.stringify(firstChat));

  await page.evaluate(() => {
    window.__bridgeToken = 'b'.repeat(150);
    window.dispatchEvent(new Event('opencord-push-token'));
  });
  await page.waitForFunction(() => window.__mockCalls.filter((call) => call.cmd === 'push_register_current_device' && call.args.fcmToken === 'b'.repeat(150)).length === 1, null, { timeout: 10000 });
  check('a rotated FCM token is registered without restarting the app', true);

  await page.locator('.android-back').tap();
  await page.locator('.android-appbar-button').first().tap();
  await page.waitForTimeout(250);
  await page.locator('#oc-primary-rail .rail-profile').tap();
  await page.locator('.account-signout').tap();
  await page.locator('.auth-card').waitFor({ timeout: 15000 });
  check('sign-out unregisters the current Android push token',
    (await page.evaluate(() => window.__mockCalls.filter((call) => call.cmd === 'push_unregister_current_device').length)) === 1);

  await signIn();
  await page.waitForFunction(() => window.__mockCalls.filter((call) => call.cmd === 'push_register_current_device' && call.args.fcmToken === 'b'.repeat(150)).length === 2, null, { timeout: 10000 });
  check('signing in again with the same token restores push registration', true);
  check('no browser errors in the Android sign-in and push path', errors.length === 0, JSON.stringify(errors));
  console.log('Android regression checks passed: ' + passed);
  await context.close();
} finally {
  await browser.close();
}
