/**
 * Checks the settings production needs, once, at start-up.
 *
 * These are set one time on the host and do not change from release to release.
 * There is deliberately nothing here that depends on the code's contents: an
 * earlier version required a variable holding a fingerprint of the exact files,
 * so every update stopped the app until someone edited that variable.
 */
export function checkProductionSettings(env) {
  if (env.NODE_ENV === 'development') return false;
  let secure = false;
  try { secure = new URL(env.APP_ORIGIN).protocol === 'https:'; } catch { /* reported below */ }
  const problems = [
    env.NODE_ENV !== 'production' && 'NODE_ENV must be production',
    (env.AUTH_MODE ?? 'session') !== 'session' && 'AUTH_MODE must be session (or left out)',
    !secure && 'APP_ORIGIN must be the https:// address people open',
    !env.RUNTIME_DATABASE_URL && 'RUNTIME_DATABASE_URL (the restricted database login) is missing',
    env.MIGRATION_DATABASE_URL && 'MIGRATION_DATABASE_URL must not be given to the running app',
  ].filter(Boolean);
  if (problems.length) throw new Error('Refusing to start: ' + problems.join('; ') + '.');
  return true;
}
