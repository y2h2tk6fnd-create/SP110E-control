// Filter lists used by the built-in blocker.
// These are the same lists uBlock Origin enables by default, pulled straight
// from the uBlock Origin project (uBlockOrigin/uAssets), plus EasyList/EasyPrivacy.
const UBO = 'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters';
const GHOSTERY = 'https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets';

module.exports = {
  lists: [
    `${UBO}/filters.txt`,        // uBlock filters
    `${UBO}/badware.txt`,        // uBlock filters – Badware risks
    `${UBO}/privacy.txt`,        // uBlock filters – Privacy
    `${UBO}/quick-fixes.txt`,    // uBlock filters – Quick fixes (YouTube fixes land here first)
    `${UBO}/unbreak.txt`,        // uBlock filters – Unbreak
    `${UBO}/resource-abuse.txt`, // uBlock filters – Resource abuse
    `${GHOSTERY}/easylist/easylist.txt`,
    `${GHOSTERY}/easylist/easyprivacy.txt`,
    `${GHOSTERY}/peter-lowe/serverlist.txt`,
  ],
  // Exceptions applied on top of the lists. EasyPrivacy blocks YouTube's own
  // reports about the video being watched. In a YouTube-only app that hides
  // nothing (YouTube serves the video, so it knows), and YouTube can refuse
  // further video data, e.g. after seeking, when those reports go missing.
  // Ad reporting (/api/stats/ads, /pagead/, ad-type ptracking) stays blocked.
  exceptions: [
    '@@||youtube.com/api/stats/qoe?$xhr,1p',
    '@@||youtube.com/api/stats/watchtime?$xhr,1p',
    '@@||youtube.com/api/stats/playback?$xhr,1p',
    '@@||youtube.com/api/stats/delayplay?$xhr,1p',
    '@@||youtube.com/api/stats/atr?$xhr,1p',
    '@@||youtube.com/ptracking?*&pltype=content$xhr,1p',
  ],
  // How long a compiled engine is reused before lists are re-downloaded.
  maxAgeMs: 12 * 60 * 60 * 1000,
};
