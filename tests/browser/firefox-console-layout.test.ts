import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserFixture, type BrowserFixture } from './firefox-harness.js';

const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const shadowKey = 'shadow-6066-11e4-a52e-4f735466cecf';

async function setViewport(h: BrowserFixture, width: number, height: number) {
  // Firefox's desktop window has a 500px minimum. Size the browser element
  // itself for the narrow case, leaving the packaged document and CSS intact.
  await h.setContext('chrome');
  try {
    await h.marionette('WebDriver:ExecuteScript', {
      script: `const viewport = gBrowser.selectedBrowser.style;
        for (const [axis, size] of [['width', arguments[0]], ['height', arguments[1]]]) {
          for (const property of [axis, 'min-' + axis, 'max-' + axis]) {
            if (arguments[2]) viewport.setProperty(property, size + 'px', 'important');
            else viewport.removeProperty(property);
          }
        }`,
      args: [width, height, width < 500],
    });
  } finally {
    await h.setContext('content');
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await h.evalPage<{innerWidth: number; innerHeight: number; outerWidth: number; outerHeight: number}>(
      'return {innerWidth, innerHeight, outerWidth, outerHeight};',
    );
    if (current.innerWidth === width && current.innerHeight === height) return;
    if (width < 500) {
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    await h.marionette('WebDriver:SetWindowRect', {
      width: width + current.outerWidth - current.innerWidth,
      height: height + current.outerHeight - current.innerHeight,
    });
  }
  assert.deepEqual(await h.evalPage('return [innerWidth, innerHeight];'), [width, height]);
}

interface Layout {
  width: number;
  height: number;
  open: boolean;
  selected: string;
  rows: number;
  maxRowHeight: number;
  visibleRows: number;
  dialogWidth: number;
  dialogScrollWidth: number;
  dialogHeight: number;
  dialogScrollHeight: number;
  contentWidth: number;
  contentScrollWidth: number;
  contentHeight: number;
  contentScrollHeight: number;
  rowTextPx: number;
  text: string;
}

function verifyLayout(layout: Layout, expected: {width: number; height: number; rows: number; visible: number}) {
  assert.deepEqual([layout.width, layout.height], [expected.width, expected.height]);
  assert.equal(layout.open, true);
  assert.equal(layout.selected, 'Workspaces');
  assert.equal(layout.rows, expected.rows);
  assert.ok(layout.dialogScrollWidth <= layout.dialogWidth + 1, 'Dialog overflows horizontally.');
  assert.ok(layout.contentScrollWidth <= layout.contentWidth + 1, 'Console content overflows horizontally.');
  assert.ok(layout.dialogScrollHeight <= layout.dialogHeight + 1, 'Dialog adds a second vertical scroll container.');
  assert.ok(layout.contentScrollHeight > layout.contentHeight, 'The Workspace rows must use the content scroll container.');
  assert.ok(layout.visibleRows >= expected.visible, JSON.stringify(layout));
  assert.ok(layout.maxRowHeight <= 64, JSON.stringify(layout));
  assert.ok(layout.rowTextPx >= 12 && layout.rowTextPx <= 14, JSON.stringify(layout));
  assert.doesNotMatch(layout.text, /\bResource Library\b|\bManage Resources\b/i);
}

test('UI-004/STORE-004 packaged in-editor console fits 30 and 50 real Workspaces at three viewport sizes',
  { timeout: 150_000 }, async () => {
    const h = await createBrowserFixture({ packagedWorker: true });
    try {
      await h.activateInManager();
      await h.openEditor();
      await h.clickLauncherAndPair();
      await h.approvePairingInManager();
      for (const [first, count] of [[0, 30], [30, 50]] as const) {
        for (let i = first; i < count; i++) {
          await h.adminRequest('POST', '/api/v1/admin/workspaces', {
            contractVersion: 2, label: `Layout Workspace ${String(i + 1).padStart(2, '0')}`,
          });
        }
        await h.openEditor();
        assert.equal(await h.evalPage(`return document.querySelector('[data-perch-mcp-operator]').shadowRoot;`), null);
        const host = (await h.marionette('WebDriver:FindElement', {
          using: 'css selector', value: '[data-perch-mcp-operator]',
        })).value as Record<string, string>;
        const shadowResult = await h.marionette('WebDriver:GetShadowRoot', { id: host[elementKey] });
        const shadow = (shadowResult.value ?? shadowResult) as Record<string, string>;
        assert.ok(shadow[shadowKey]);
        const find = async (value: string) => (await h.marionette('WebDriver:FindElementFromShadowRoot', {
          shadowRoot: shadow[shadowKey], using: 'css selector', value,
        })).value as Record<string, string>;
        const click = async (selector: string) => {
          const element = await find(selector);
          await h.marionette('WebDriver:ElementClick', { id: element[elementKey] });
        };
        const run = async <T>(script: string, args: unknown[] = []) => (await h.marionette('WebDriver:ExecuteScript', {
          script, args: [shadow, ...args],
        })).value as T;
        await click('.launcher');
        const ready = Date.now() + 10_000;
        let label = '';
        do {
          label = await run<string>('return arguments[0].querySelector(".notice").textContent;');
          if (label === 'Up to date.') break;
          await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < ready);
        assert.equal(label, 'Up to date.');

        const section = async (name: string) => await run<number>(
          'return Array.from(arguments[0].querySelectorAll("[role=tab]")).findIndex(tab => tab.textContent === arguments[1]) + 1;', [name],
        );
        const select = async (name: string) => {
          const index = await section(name);
          assert.ok(index > 0);
          await click(`[role=tab]:nth-child(${index})`);
        };
        await select('Workspaces');
        const measure = () => run<Layout>(`
          const root = arguments[0], dialog = root.querySelector('dialog'), content = root.querySelector('main');
          const bounds = content.getBoundingClientRect();
          const rows = [...root.querySelectorAll('table[aria-label="Workspaces"] tbody tr:not(.compact-expanded)')];
          const rects = rows.map(row => row.getBoundingClientRect());
          return {width: innerWidth, height: innerHeight, open: dialog.open,
            selected: root.querySelector('[role=tab][aria-selected=true]').textContent,
            rows: rows.length, maxRowHeight: Math.max(0, ...rects.map(rect => rect.height)),
            visibleRows: rects.filter(rect => rect.top >= bounds.top && rect.bottom <= bounds.bottom).length,
            dialogWidth: dialog.clientWidth, dialogScrollWidth: dialog.scrollWidth,
            dialogHeight: dialog.clientHeight, dialogScrollHeight: dialog.scrollHeight,
            contentWidth: content.clientWidth, contentScrollWidth: content.scrollWidth,
            contentHeight: content.clientHeight, contentScrollHeight: content.scrollHeight,
            rowTextPx: parseFloat(getComputedStyle(rows[0].cells[0].querySelector('strong')).fontSize),
            text: Array.from(dialog.querySelectorAll('h2,h3,[role=tab]')).map(element => element.textContent).join(' ')};
        `);
        for (const [width, height, visible] of [[1440, 900, 8], [1024, 768, 6], [390, 844, 1]] as const) {
          await setViewport(h, width, height);
          const expected = { width, height, visible, rows: count };
          verifyLayout(await measure(), expected);
          if (width === 390 && count === 50) {
            await run(`const injected = document.createElement('div'); injected.id = 'overflow-witness';
              injected.style.width = '2000px'; arguments[0].querySelector('main').append(injected);`);
            const overflow = await measure();
            assert.throws(() => verifyLayout(overflow, expected), /overflows horizontally/);
            await run(`arguments[0].querySelector('#overflow-witness').remove();`);
            verifyLayout(await measure(), expected);
          }
        }
        const activeTab = await find('[role=tab][aria-selected=true]');
        await h.marionette('WebDriver:ElementSendKeys', { id: activeTab[elementKey], text: '\uE011' });
        assert.equal(await run('return arguments[0].activeElement.textContent;'), 'Home');
        await h.marionette('WebDriver:PerformActions', { actions: [{ type: 'key', id: 'layout', actions: [
          { type: 'keyDown', value: '\uE00C' }, { type: 'keyUp', value: '\uE00C' },
        ] }] });
        assert.equal(await run('return arguments[0].querySelector("dialog").open;'), false);
        assert.equal(await run('return arguments[0].activeElement.className;'), 'launcher');
      }
    } finally {
      await h.close();
    }
  });
