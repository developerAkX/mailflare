"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { appScreens } from "@/plugins/app-screens";
import { LoadingTransition } from "@/components/loading-transition";
import { findScreen, renderAppPage, renderScreen, type AppPageProps } from "./app-screen-utils";

const subscribe = () => () => {};
/** False on the server and while its HTML is being taken over, true from then on and for every later navigation. */
const useInBrowser = () => useSyncExternalStore(subscribe, () => true, () => false);

/** The screen an app's package provides for a page file in src/app, or the "not available" notice when the build has no such app. */
export function AppPage(props: AppPageProps) {
	return useInBrowser() ? renderAppPage(appScreens, props) : null;
}

/** Whether the build has this screen of this app, so a link to it is only offered when it leads somewhere. */
export function hasAppScreen(app: string, page: string): boolean {
	return !!findScreen(appScreens, app, page);
}

/**
 * The frame an app's package provides around its screens; a build without the app shows the screens bare. The server
 * sends the splash these frames start with while they check the session.
 */
export function AppLayout({ app, layout, children }: { app: string; layout: string; children: ReactNode }) {
	const inBrowser = useInBrowser();
	if (!inBrowser) return <LoadingTransition ready={false}>{null}</LoadingTransition>;
	return <>{renderScreen(appScreens, app, layout, { children }, children)}</>;
}

/** A piece of another app's screen, shown only when that app is in the build (nothing otherwise). Booking shows Calendar's upcoming list this way. */
export function AppSlot({ app, name, ...props }: { app: string; name: string } & Record<string, unknown>) {
	return useInBrowser() ? <>{renderScreen(appScreens, app, name, props, null)}</> : null;
}
