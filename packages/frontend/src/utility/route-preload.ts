/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { AsyncComponentLoader, Component } from 'vue';
import type { PathResolvedResult } from '@/lib/nirax.js';

const pageLoaders = new WeakMap<Component, () => Promise<Component>>();
const preloadedPages = new WeakMap<Component, Component>();
const mountedAsAsyncWrapper = new WeakSet<Component>();

function unwrapDefault(mod: unknown): Component {
	if (mod != null && (typeof mod === 'object' || typeof mod === 'function') && 'default' in mod) {
		return (mod as { default: Component }).default;
	}
	return mod as Component;
}

export function createPageLoaders(
	loader: AsyncComponentLoader,
	getWrapper: () => Component,
): {
	asyncLoader: () => Promise<Component>;
	preload: () => Promise<Component>;
} {
	let pending: Promise<Component> | null = null;

	const loadRaw = (): Promise<Component> => {
		if (!pending) {
			pending = Promise.resolve(loader()).then((mod) => unwrapDefault(mod)).catch((err) => {
				pending = null;
				throw err;
			});
		}
		return pending;
	};

	const asyncLoader = (): Promise<Component> => {
		const wrapper = getWrapper();
		mountedAsAsyncWrapper.add(wrapper);
		return loadRaw();
	};

	const preload = (): Promise<Component> => {
		const wrapper = getWrapper();
		const cached = preloadedPages.get(wrapper);
		if (cached) return Promise.resolve(cached);
		return loadRaw().then((comp) => {
			if (!mountedAsAsyncWrapper.has(wrapper)) {
				preloadedPages.set(wrapper, comp);
			}
			return comp;
		});
	};

	return { asyncLoader, preload };
}

export function registerPageLoader(wrapper: Component, preload: () => Promise<Component>): void {
	pageLoaders.set(wrapper, preload);
}

export function resolveLoadedPageComponent(component: Component): Component {
	return preloadedPages.get(component) ?? component;
}

export function preloadPageComponent(component: Component): Promise<Component | null> {
	const cached = preloadedPages.get(component);
	if (cached) return Promise.resolve(cached);
	const preload = pageLoaders.get(component);
	if (!preload) return Promise.resolve(null);
	return preload().catch(() => null);
}

export function preloadResolvedRoute(resolved: PathResolvedResult | null): Promise<void> {
	if (resolved == null) return Promise.resolve();
	const tasks: Promise<unknown>[] = [];
	for (let current: PathResolvedResult | undefined = resolved; current != null; current = current.child) {
		if ('component' in current.route) {
			tasks.push(preloadPageComponent(current.route.component));
		}
	}
	return Promise.all(tasks).then(() => {});
}
