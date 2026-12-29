"use client";

import { renderAppPage, type AppPageProps } from "./app-screen-utils";
import { appPages } from "./generated-app-pages";

/** `AppPage` for addresses that open without signing in (booking pages, shared files, guest calls): the server renders these. */
export function AppPage(props: AppPageProps) {
	return renderAppPage(appPages, props);
}
