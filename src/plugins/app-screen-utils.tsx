import type { ComponentType, ReactNode } from "react";
import { resolveAlias } from "@/lib/plugins/alias";
import { AppUnavailable } from "./app-page-gate";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Screen = ComponentType<any>;
export type AppPageProps = { app: string; page: string } & Record<string, unknown>;

export function findScreen(screens: Record<string, Record<string, Screen>>, app: string, name: string): Screen | undefined {
	return screens[resolveAlias(app)]?.[name];
}

/** The screen, or the fallback when the build does not have it. */
export function renderScreen(screens: Record<string, Record<string, Screen>>, app: string, name: string, props: Record<string, unknown>, fallback: ReactNode) {
	const Component = findScreen(screens, app, name);
	return Component ? <Component {...props} /> : fallback;
}

/** The screen, or the "not available" notice when the build has no such app. */
export function renderAppPage(screens: Record<string, Record<string, Screen>>, { app, page, ...props }: AppPageProps) {
	return renderScreen(screens, app, page, props, <AppUnavailable />);
}
