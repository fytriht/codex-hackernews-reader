// Focus and visibility events can both describe the same trip away from Reader.
export function onReaderReturn(doc, win, sync) {
  let opened = false;
  let awaySince = null;
  function leave() {
    awaySince ??= Date.now();
  }
  function enter() {
    if (doc.hidden) return;
    const shouldSync = !opened || (awaySince !== null && Date.now() - awaySince >= 5 * 60_000);
    opened = true;
    awaySince = null;
    if (shouldSync) sync();
  }
  win.addEventListener('blur', leave);
  win.addEventListener('focus', enter);
  doc.addEventListener('visibilitychange', () => doc.hidden ? leave() : enter());
  enter();
  if (!doc.hasFocus()) leave();
}
