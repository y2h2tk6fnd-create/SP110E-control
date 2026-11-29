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
  // How long a compiled engine is reused before lists are re-downloaded.
  maxAgeMs: 12 * 60 * 60 * 1000,
};
