// A live JavaScript context is not proof React still paints the workbench.
// The crash panel counts as painted: the window is not blank, it is telling the
// user what broke and offering the way back, so rebuilding it would only throw
// that report away.
const HEALTH_PROBE = `(() => {
  const root = document.getElementById('root');
  const app = document.querySelector('#root .desktop-app');
  const crash = document.querySelector('#root .workbench-crash');
  const painted = el => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' &&
      style.visibility !== 'hidden' && Number(style.opacity) !== 0;
  };
  const chat = document.querySelector('#root .chat-shell');
  if (chat && chat.querySelector('.composer textarea')) return painted(chat);
  if (app && app.querySelector('.desktop-status')) return painted(app);
  if (crash) return painted(crash);
  return false;
})()`;

// Evaluated only after the workbench went blank, so desktop.log names the
// exception instead of reporting that some DOM is missing.
const HEALTH_DIAGNOSTIC = `(() => {
  try {
    const errors = Array.isArray(window.__lubanRendererErrors) ? window.__lubanRendererErrors : [];
    const root = document.getElementById('root');
    const last = errors[0];
    return JSON.stringify({
      rootChildren: root ? root.children.length : -1,
      bodyChars: document.body ? document.body.textContent.length : -1,
      last: last ? { at: last.at, text: String(last.text).slice(0, 400), stack: String(last.stack ?? '').slice(0, 800) } : null,
      note: last ? undefined : (root && root.children.length === 0 ? '页面为空，没有捕获到异常' : '工作台存在但没有尺寸'),
    });
  } catch (cause) {
    return JSON.stringify({ rootChildren: -1, note: String(cause && cause.message ? cause.message : cause).slice(0, 200) });
  }
})()`;

function createRendererWatch({ probe, recover, now = Date.now, timeoutMs = 15000 }) {
  let pending;
  let failures = 0;
  let stopped = false;
  function fail(detail) {
    // Allow one transient render failure, not a permanently empty workbench.
    if (++failures < 2) return;
    stopped = true;
    recover(detail);
  }
  return {
    tick() {
      if (stopped) return;
      if (pending) {
        if (now() - pending.at >= timeoutMs) {
          stopped = true;
          recover('renderer health probe timed out');
        }
        return;
      }
      const request = { at: now() };
      pending = request;
      Promise.resolve().then(probe).then(healthy => {
        if (stopped || pending !== request) return;
        pending = undefined;
        if (healthy === true) failures = 0;
        else fail('workbench DOM is missing or invisible');
      }, () => {
        if (stopped || pending !== request) return;
        pending = undefined;
        fail('renderer health probe rejected');
      });
    },
    stop() { stopped = true; },
  };
}
module.exports = { HEALTH_PROBE, HEALTH_DIAGNOSTIC, createRendererWatch };
