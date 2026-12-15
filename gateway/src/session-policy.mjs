const DEFAULTS = Object.freeze({ idleTtlSeconds: 1800, absoluteTtlSeconds: 28800, maxActiveSessionsPerUser: 5, cleanupIntervalSeconds: 30 });
function positiveIntegerSetting(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
export function readSessionPolicy(env = process.env) {
  const policy = {
    idleTtlSeconds: positiveIntegerSetting(env, "LIXH_BROWSER_SESSION_IDLE_TTL_SECONDS", DEFAULTS.idleTtlSeconds),
    absoluteTtlSeconds: positiveIntegerSetting(env, "LIXH_BROWSER_SESSION_ABSOLUTE_TTL_SECONDS", DEFAULTS.absoluteTtlSeconds),
    maxActiveSessionsPerUser: positiveIntegerSetting(env, "LIXH_BROWSER_MAX_ACTIVE_SESSIONS_PER_USER", DEFAULTS.maxActiveSessionsPerUser),
    cleanupIntervalSeconds: positiveIntegerSetting(env, "LIXH_BROWSER_SESSION_CLEANUP_INTERVAL_SECONDS", DEFAULTS.cleanupIntervalSeconds)
  };
  if (policy.idleTtlSeconds > policy.absoluteTtlSeconds) throw new Error("idle session TTL cannot exceed absolute session TTL");
  return Object.freeze(policy);
}
export function sessionExpiryCutoffs(now, policy) {
  const instant = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(instant)) throw new Error("invalid session lifecycle clock");
  return { idleCutoff: new Date(instant - policy.idleTtlSeconds * 1000), absoluteCutoff: new Date(instant - policy.absoluteTtlSeconds * 1000) };
}
export function isSessionExpired(session, policy, now) {
  const cutoffs = sessionExpiryCutoffs(now, policy);
  return new Date(session.lastActivityAt) <= cutoffs.idleCutoff || new Date(session.createdAt) <= cutoffs.absoluteCutoff;
}
