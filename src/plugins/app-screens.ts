/**
 * The screens `AppLayout` and `AppPage` show. The self-hosted build swaps this file for `app-screens-server.ts` on the
 * server (`resolveAlias` in next.config.ts): there these screens only ever print "Loading", because they fetch their
 * data in the browser, and their code is about 15 MB of memory.
 */
export { appPages as appScreens } from "./generated-app-pages";
