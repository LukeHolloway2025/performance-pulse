# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) (or [oxc](https://oxc.rs) when used in [rolldown-vite](https://vite.dev/guide/rolldown)) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Two kinds of account

Since December 2026 the dashboard also accepts a **Rohrman Academy account**
from `app.rohrmanacademy.com`, so that people who exist only in the new Academy
can come in and WordPress can be retired later.

- The sign-in form tries WordPress first, then the Academy
  (`POST app.rohrmanacademy.com/api/identity/token`). Either answer is stored
  in `localStorage` under `user`, the key the sibling dashboards share.
- An Academy token has the same shape as WordPress's, with
  `iss: https://app.rohrmanacademy.com`. For such a token the profile (roles
  and store) comes from the Academy's `/api/identity/me` instead of
  WordPress's `wp/v2/users/me` (`getUserProfile` in `src/authService.ts`).
  The role allowlist and the store restriction are the same for both kinds.
- Someone already signed in to the Academy arrives with a one-time code
  (`#a2code=…`), swapped for a token at `/api/identity/exchange` before the
  app renders (`pickUpHandoff` in `src/authService.ts`).
- "Forgot Password?" goes to `app.rohrmanacademy.com/forgot`.
- The `finance/v1` routes in `api/finance-texts-api.php` do not check a token
  at all, so nothing changed there. The roster sync still reads Finance
  Managers from WordPress accounts only.

`VITE_ACADEMY_URL` points a build at another Academy API (default
`https://app.rohrmanacademy.com`); `VITE_ACADEMY_ISSUER` sets the expected
`iss`.
