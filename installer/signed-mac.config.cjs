// The Mac app, signed with the organisation's Developer ID and notarized by Apple, so it opens without the
// "Open Anyway" step. npm run dist:mac stays ad-hoc signed, for quick builds on the owner's Mac.
// The certificate and the notary key come from the environment (CSC_LINK, CSC_KEY_PASSWORD, APPLE_API_KEY,
// APPLE_API_KEY_ID, APPLE_API_ISSUER), which .github/workflows/mac-app.yml fills from the organisation's secrets.
const { build } = require('../package.json');
const { identity, ...mac } = build.mac; // "-" means ad-hoc: without it the builder uses the certificate it is given

module.exports = {
  ...build,
  mac: {
    ...mac,
    hardenedRuntime: true, // Apple notarizes nothing without it
    gatekeeperAssess: false,
    entitlements: 'installer/mac.entitlements.plist',
    entitlementsInherit: 'installer/mac.entitlements.plist', // the same for Python, Node and ffmpeg inside the app
    notarize: true,
  },
};
