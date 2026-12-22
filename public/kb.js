// Keeps the message box on the keyboard. Runs only on the phone; the server does nothing for it.
// app.js sizes the page from what the browser reports about the keyboard. Those numbers can be stale, for example after the
// photo picker takes the app out of full screen and back. This script measures where the keyboard's top and the page's bottom
// really are, and closes any gap with --kbfix (added to the page height in app.css).
(() => {
  const vv = window.visualViewport, vk = navigator.virtualKeyboard, root = document.documentElement
  if (!vv || !matchMedia('(pointer:coarse)').matches) return
  let fix = 0, until = 0, timer = 0
  const typing = () => /^(TEXTAREA|INPUT)$/.test(document.activeElement?.tagName)
  // The keyboard's top in page coordinates, or null when it is closed.
  const kbTop = () => {
    const r = vk?.overlaysContent ? vk.boundingRect : null
    if (r?.height > 0) return r.top
    return vv.offsetTop + vv.height   // the browser shrank the visible area for the keyboard
  }
  const set = v => { v = Math.round(v); if (v !== fix) { fix = v; root.style.setProperty('--kbfix', v + 'px') } }
  function check() {
    const main = document.querySelector('main'), top = kbTop()
    if (!main || !root.classList.contains('kb') || !typing()) return set(0)
    const gap = top - main.getBoundingClientRect().bottom   // > 0: space under the box; < 0: the box is under the keyboard
    if (Math.abs(gap) > 1 && Math.abs(fix + gap) < 400) set(fix + gap)
  }
  // Check every 120 ms for a short time after anything that can move the keyboard, then stop (no cost while nothing changes).
  const watch = (ms = 1500) => { until = Math.max(until, Date.now() + ms); if (timer) return; const tick = () => { check(); timer = Date.now() < until ? setTimeout(tick, 120) : 0 }; tick() }
  vv.addEventListener('resize', () => watch()); addEventListener('resize', () => watch())
  vk?.addEventListener('geometrychange', () => watch())
  for (const e of ['focusin', 'focusout', 'fullscreenchange', 'visibilitychange']) document.addEventListener(e, () => watch(2500))
  document.addEventListener('close', () => watch(2500), true)   // a sheet (photo view) closed
  new MutationObserver(() => watch()).observe(root, { attributes: true, attributeFilter: ['class'] })   // app.js marked the keyboard open or shut
  addEventListener('load', () => { const f = document.querySelector('footer'); if (f) new ResizeObserver(() => watch()).observe(f) })   // a photo added to the box
})()
