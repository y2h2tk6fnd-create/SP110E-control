// Safety net that runs alongside the filter engine. YouTube changes its ad
// delivery often; if an ad ever slips past the filters, this skips it.
const { ipcRenderer } = require('electron');

let enabled = true;
ipcRenderer.on('ad-skipper', (_e, on) => { enabled = on; });

function tick() {
  if (!enabled) return;
  const player = document.querySelector('#movie_player');
  if (!player) return;
  const adShowing = player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  if (adShowing) {
    const video = player.querySelector('video');
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      video.muted = true;
      video.currentTime = video.duration;
    }
  }
  document.querySelectorAll(
    '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-overlay-close-button'
  ).forEach((b) => b.click());
}

window.addEventListener('DOMContentLoaded', () => {
  new MutationObserver(tick).observe(document.documentElement, {
    subtree: true, attributes: true, attributeFilter: ['class'],
  });
  setInterval(tick, 500);
});
