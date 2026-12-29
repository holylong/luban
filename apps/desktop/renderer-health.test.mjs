import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { HEALTH_PROBE, HEALTH_DIAGNOSTIC, createRendererWatch } from './renderer-health.cjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
test('a painted chat composer counts as a healthy desktop without the editor status bar', () => {
  const run = ready => vm.runInNewContext(HEALTH_PROBE, {
    document: {
      getElementById: () => ({}),
      querySelector: selector => selector === '#root .chat-shell' ? {
        querySelector: child => ready && child === '.composer textarea' ? {} : null,
        getBoundingClientRect: () => ({ width: 1180, height: 860 }),
      } : null,
    },
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1' }),
  });
  assert.equal(run(true), true);
  assert.equal(run(false), false);
});
test('probe rejects empty, partial and invisible workbenches', () => {
  const run = (app, style = {}) => vm.runInNewContext(HEALTH_PROBE, {
    document: {
      getElementById: () => ({}),
      querySelector: selector => (selector.includes('workbench-crash') ? null : app),
    },
    getComputedStyle: () => ({ display: 'grid', visibility: 'visible', opacity: '1', ...style }),
  });
  assert.equal(run(null), false);
  assert.equal(run({ querySelector: () => null }), false);
  const app = { querySelector: () => ({}), getBoundingClientRect: () => ({ width: 1500, height: 950 }) };
  assert.equal(run(app), true);
  for (const style of [{ display: 'none' }, { visibility: 'hidden' }, { opacity: '0' }]) assert.equal(run(app, style), false);
});
test('two blank responses recover exactly once', async () => {
  const reasons = [];
  const watch = createRendererWatch({ probe: () => false, recover: reason => reasons.push(reason) });
  watch.tick(); await flush(); assert.equal(reasons.length, 0);
  watch.tick(); await flush(); watch.tick(); await flush();
  assert.deepEqual(reasons, ['workbench DOM is missing or invisible']);
});
test('healthy answers reset transient failures and rejected probes count as failures', async () => {
  let healthy = false;
  let recovered = 0;
  const watch = createRendererWatch({ probe: () => {
    if (healthy === null) throw Error('context gone');
    return healthy;
  }, recover: () => recovered++ });
  watch.tick(); await flush();
  healthy = true; watch.tick(); await flush();
  healthy = null; watch.tick(); await flush(); assert.equal(recovered, 0);
  watch.tick(); await flush(); assert.equal(recovered, 1);
});
test('unanswered probes time out even when the clock starts at zero', async () => {
  let time = 0;
  let recovered = 0;
  const watch = createRendererWatch({ probe: () => new Promise(() => {}), now: () => time, recover: () => recovered++ });
  watch.tick(); await flush(); time = 14999; watch.tick(); assert.equal(recovered, 0);
  time = 15000; watch.tick(); watch.tick(); assert.equal(recovered, 1);
});
test('stopped watches ignore late answers from destroyed windows', async () => {
  let answer;
  const watch = createRendererWatch({ probe: () => new Promise(resolve => { answer = resolve; }), recover: () => assert.fail('stale recovery') });
  watch.tick(); await flush(); watch.stop(); answer(false); await flush(); watch.tick();
});

test('the crash panel counts as a painted window', () => {
  // Rebuilding would discard the only account of what threw, so a visible
  // crash panel has to satisfy the probe.
  const crash = { querySelector: () => null, getBoundingClientRect: () => ({ width: 1200, height: 800 }) };
  const run = (style = {}) => vm.runInNewContext(HEALTH_PROBE, {
    document: {
      getElementById: () => ({ children: { length: 1 } }),
      querySelector: selector => (selector.includes('workbench-crash') ? crash : null),
    },
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1', ...style }),
  });
  assert.equal(run(), true);
  assert.equal(run({ display: 'none' }), false);
});

test('the diagnostic names the exception that removed the workbench', () => {
  const last = { at: 1, text: 'TypeError: Cannot read properties of undefined', stack: 'at ToolCard\n  at Transcript' };
  const raw = vm.runInNewContext(HEALTH_DIAGNOSTIC, {
    window: { __lubanRendererErrors: [last] },
    document: { getElementById: () => ({ children: { length: 0 } }), body: { textContent: '' } },
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.last.text, last.text);
  assert.equal(parsed.rootChildren, 0);
  const empty = JSON.parse(vm.runInNewContext(HEALTH_DIAGNOSTIC, {
    window: {}, document: { getElementById: () => ({ children: { length: 0 } }), body: { textContent: '' } },
  }));
  assert.equal(empty.last, null);
  assert.match(empty.note, /没有捕获到异常/u);
});
