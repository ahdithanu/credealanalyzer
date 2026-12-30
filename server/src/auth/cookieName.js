'use strict';

/**
 * The session cookie's name, and nothing else.
 *
 * It lives in a leaf module of its own so a caller that needs only the NAME
 * does not have to load the whole server configuration to learn it. That is
 * not a tidiness point: config.js validates signing secrets and the SSO
 * provider's settings at require time and THROWS when they are missing in
 * production, so `require('../config')` from the standalone load client meant
 * that pointing it at a staging URL demanded this process hold the server's
 * own secrets first. A load generator is a client; it needs a cookie name, not
 * a key ring.
 *
 * Not configurable, deliberately. Both halves of a deployment must agree on
 * it, and an environment variable is a way for them to disagree.
 */
module.exports = { SESSION_COOKIE_NAME: 'cre_session' };
