"use strict";

// Existing installations, signed native hosts and the pairing API share a
// permanent reverse-DNS identifier. Changing the display name must not change
// which service starts, which executable is trusted, or where credentials go.
const LABEL = "inc.shapes.bridge";
const DOMAIN = LABEL.split(".").slice(0, 2).reverse().join(".");
const APP_NAME = `${DOMAIN} Bridge`;
const DISPLAY_NAME = "shapesSI Bridge";
const MAC_ARCHIVE = `${DOMAIN}-Bridge-macos.zip`;
const JOB_HOST = `${APP_NAME} Job.exe`;
const COMPUTER_HOST = `${APP_NAME} Computer`;
const AUTOFILL_KEY = `${DOMAIN}/autofill`;
const DEFAULT_API = `https://api.${DOMAIN}`;

module.exports = {
  LABEL, DOMAIN, APP_NAME, DISPLAY_NAME, MAC_ARCHIVE, JOB_HOST, COMPUTER_HOST, AUTOFILL_KEY, DEFAULT_API,
};
