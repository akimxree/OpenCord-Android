// Android community layout regression: a tall room must scroll internally while
// the header remains pinned, and the page must not overflow horizontally.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const PAGE_URL = (process.env.OPENCORD_URL || 'http://127.0.0.1:1420/') + '?platform=android';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function mockTauri() {
  localStorage.setItem('opencord.locale','ru');
  window.__OPEN_CORD_TEST_P2P__=true;
  const callbacks = new Map();
  let nextId = 1;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(cb) { const id = nextId++; callbacks.set(id, cb); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc(path) { return path; },
    invoke: async (cmd) => {
      switch (cmd) {
        case 'auth_restore': return { id: '11111111-1111-1111-1111-111111111111', username: 'anya', displayName: 'Аня', status: 'online' };
        case 'friends_overview': return { friends: [], incoming: [], outgoing: [], blocked: [] };
        case 'presence_list': return [];
        case 'local_history_load': return null;
        case 'local_outbox_load': return [];
        case 'messages_direct': throw new Error('Сервер отклонил запрос');
        case 'check_updates': return { available: false, currentVersion: '0.0.0-test' };
        case 'plugin:event|listen': return 0;
        default: return null;
      }
    },
  };
}

const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(mockTauri);
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('.android-appbar-button').first().waitFor({ timeout: 20000 });
  await page.locator('.android-appbar-button').first().tap();
  await page.getByRole('button', { name: 'Сообщества' }).tap();
  await page.getByTestId('p2p-overlay').waitFor({ timeout: 10000 });

  const headerDiagnostics = await page.locator('.p2p-header').evaluate((node) => {
    const ancestors = [];
    for (let element = node.parentElement; element; element = element.parentElement) {
      const rect = element.getBoundingClientRect();
      ancestors.push({
        className: typeof element.className === 'string' ? element.className : '',
        scrollTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        rectTop: rect.top,
        overflowY: getComputedStyle(element).overflowY,
      });
    }
    return { top: node.getBoundingClientRect().top, scrollY: window.scrollY, ancestors };
  });
  const homeHeaderTop = headerDiagnostics.top;
  assert.ok(homeHeaderTop >= 0 && homeHeaderTop < 130, `community header stays inside the Android safe area: ${JSON.stringify(headerDiagnostics)}`);

  await page.locator('.p2p-home input').first().fill('Мобильное сообщество');
  await page.getByTestId('p2p-create').tap();
  await page.getByTestId('p2p-tab-members').waitFor({ timeout: 10000 });
  // The default room can fit a short viewport. Add a tall child so the test
  // deterministically exercises the scroll container used by busy rooms.
  await page.locator('.p2p-room').evaluate((node) => {
    const spacer = document.createElement('div');
    spacer.dataset.testScrollSpacer = '';
    spacer.style.gridColumn = '1 / -1';
    spacer.style.height = '1200px';
    node.append(spacer);
  });

  const layout = await page.evaluate(() => {
    const panel = document.querySelector('.p2p-panel');
    const header = document.querySelector('.p2p-header');
    const room = document.querySelector('.p2p-room');
    const chat = document.querySelector('.p2p-chat');
    if (!panel || !header || !room || !chat) return null;
    const panelRect = panel.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const roomRect = room.getBoundingClientRect();
    const chatRect = chat.getBoundingClientRect();
    return {
      panel: { left: panelRect.left, right: panelRect.right, top: panelRect.top, bottom: panelRect.bottom, scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth, scrollHeight: panel.scrollHeight, clientHeight: panel.clientHeight },
      header: { top: headerRect.top, bottom: headerRect.bottom },
      room: { top: roomRect.top, bottom: roomRect.bottom, overflowY: getComputedStyle(room).overflowY, scrollHeight: room.scrollHeight, clientHeight: room.clientHeight },
      chatHeight: chatRect.height,
      viewportHeight: innerHeight,
    };
  });
  assert.ok(layout, 'community layout nodes exist');
  assert.ok(layout.header.top >= 0 && layout.header.bottom <= layout.viewportHeight, 'header remains visible after opening a room');
  assert.ok(layout.room.top >= layout.header.bottom && layout.room.bottom <= layout.viewportHeight + 1, 'room occupies the scrollable area below the header');
  assert.equal(layout.room.overflowY, 'auto', 'room owns vertical scrolling');
  assert.ok(layout.panel.scrollWidth <= layout.panel.clientWidth + 1, 'community panel has no horizontal page overflow');
  assert.ok(layout.chatHeight <= layout.viewportHeight * 0.5 + 2, 'chat is bounded to half the Android viewport');
  assert.ok(layout.room.scrollHeight > layout.room.clientHeight, 'tall room content is reachable through internal scrolling');

  const before = layout.header.top;
  await page.locator('.p2p-room').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await page.waitForTimeout(100);
  const after = await page.locator('.p2p-header').evaluate((node) => node.getBoundingClientRect().top);
  assert.ok(Math.abs(after - before) < 1, 'header stays pinned while the room scrolls');
  assert.equal(errors.length, 0, 'no page errors: ' + errors.join('; '));
  console.log('PASS Android community header stays pinned and room scrolls internally');
} finally {
  await browser.close();
}
