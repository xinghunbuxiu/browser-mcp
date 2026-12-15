export const oauthScope = Object.freeze({
  offlineAccess: "offline_access",
  sessionsRead: "browser.sessions.read",
  sessionsCreate: "browser.sessions.create",
  sessionsControl: "browser.sessions.control",
  sessionsClose: "browser.sessions.close"
});

export const oauthScopes = Object.freeze(Object.values(oauthScope));

export function isSupportedOAuthScope(value) {
  return oauthScopes.includes(value);
}
