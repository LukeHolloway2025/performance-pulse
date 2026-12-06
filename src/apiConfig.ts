// The app is served from the WordPress host itself (currently under
// /performancePulse/ on www.rohrmanacademy.com), so every API call goes to a
// relative path and therefore to whatever origin is serving the page.
//
// This matters: the WordPress REST API answers a CORS preflight with a 500 and
// no Access-Control-Allow-Origin header, so any cross-origin call fails. Even
// the www/non-www difference is enough to trigger that — the login was calling
// https://rohrmanacademy.com from a page served at https://www.rohrmanacademy.com
// and got blocked. Same-origin requests skip preflight entirely.
//
// In dev, Vite proxies /wp-json to the live site (see vite.config.js), so the
// same relative paths work from localhost.
export const API_ROOT = '';

export const WP_JSON = `${API_ROOT}/wp-json`;
export const FINANCE_API = `${WP_JSON}/finance/v1`;

// SnowflakeConnect — where the live standings come from. The finance manager
// statuses shown on this dashboard are the same ones the Pacesetter finance
// page scores, read straight from the API rather than waiting for the nightly
// texting job to write them into WordPress.
//
// Cross-origin, unlike the WordPress calls above: the API sets an explicit
// Access-Control-Allow-Origin for this site and allows the X-API-Key header,
// so the browser can call it directly.
//
// The key is the same shared secret the Pacesetter dashboard builds with
// (VITE_API_KEY there). Without it the dashboard still works — the status
// columns just fall back to whatever the nightly job last wrote.
export const SNOWFLAKE_API_BASE = (
  import.meta.env.VITE_SNOWFLAKE_API_BASE ?? 'https://snowflake.rohrmanacademy.com/api'
).replace(/\/$/, '');

export const SNOWFLAKE_API_KEY = import.meta.env.VITE_SNOWFLAKE_API_KEY ?? '';

// The new Rohrman Academy. It issues a token of the same shape as WordPress's,
// with itself as the issuer (`iss`), which is how the two kinds are told
// apart. People who exist only there sign in with it (see README).
// Cross-origin: the Academy allows this site's origin.
export const ACADEMY_URL = (
  import.meta.env.VITE_ACADEMY_URL || 'https://app.rohrmanacademy.com'
).replace(/\/+$/, '');

export const ACADEMY_ISSUER = import.meta.env.VITE_ACADEMY_ISSUER || 'https://app.rohrmanacademy.com';

export const FORGOT_PASSWORD_URL = `${ACADEMY_URL}/forgot`;
