import posthog from 'posthog-js';
import * as Sentry from '@sentry/react';
import { env } from '@config/env';
import type { User } from '@/store/authStore';

export type ModuleViewContext = {
    module: string;
    moduleLabel: string;
    dataProviderId: number | null;
};

export type ModuleActionContext = {
    module: string;
    action: string;
    dataProviderId?: number | null;
    properties?: Record<string, unknown>;
};

const isPosthogEnabled = Boolean(env.POSTHOG_KEY);
const isSentryEnabled = Boolean(env.SENTRY_DSN);

let isInitialised = false;
let identifiedUserId: string | null = null;
let lastModuleView: { key: string; at: number } | null = null;

/** Ignores the immediate re-run of effects under React StrictMode (dev) and rapid re-renders. */
const MODULE_VIEW_DEDUPE_MS = 1000;

/** Converts a route sub-path (e.g. "plugins/discovery") into a person-property-safe key. */
const toPropertyKey = (module: string): string => module.replace(/[^a-z0-9]+/gi, '_').toLowerCase();

/** Tags every event with the build it came from (development / staging / production). */
const registerEnvironment = (): void => {
    posthog.register({ environment: env.MODE });
};

export const initAnalytics = (): void => {
    if (!isPosthogEnabled || isInitialised) return;

    posthog.init(env.POSTHOG_KEY, {
        api_host: env.POSTHOG_HOST,
        person_profiles: 'identified_only',
        // Module views are tracked explicitly; route-level pageviews would duplicate them.
        capture_pageview: false,
        capture_pageleave: false,
        autocapture: false,
        capture_dead_clicks: false,
        capture_performance: false,
        disable_surveys: true,
        disable_session_recording: true,
        mask_all_text: true,
    });
    registerEnvironment();
    isInitialised = true;
};

export const identifyUser = (user: User): void => {
    if (identifiedUserId === user.id) return;
    identifiedUserId = user.id;

    if (isSentryEnabled) {
        // Id only: Sentry runs with sendDefaultPii: false, so no email is attached there.
        Sentry.setUser({ id: user.id });
    }

    if (!isPosthogEnabled) return;

    posthog.identify(user.id, {
        email: user.email,
        name: user.name,
        organisation_id: user.organisationId,
    });

    if (user.organisationId) {
        posthog.group('organisation', String(user.organisationId));
    }
};

export const resetAnalyticsUser = (): void => {
    identifiedUserId = null;

    if (isSentryEnabled) {
        Sentry.setUser(null);
    }

    if (isPosthogEnabled) {
        posthog.reset();
        // reset() also clears registered properties, so restore the environment tag;
        // otherwise events after a logout and re-login in the same tab go out untagged.
        registerEnvironment();
    }
};

export const trackModuleView = ({ module, moduleLabel, dataProviderId }: ModuleViewContext): void => {
    const viewKey = `${identifiedUserId}:${dataProviderId}:${module}`;
    const now = Date.now();
    if (lastModuleView?.key === viewKey && now - lastModuleView.at < MODULE_VIEW_DEDUPE_MS) return;
    lastModuleView = { key: viewKey, at: now };

    if (isSentryEnabled) {
        Sentry.setTag('dashboard.module', module);
        Sentry.setTag('dashboard.data_provider_id', dataProviderId ?? 'none');
    }

    if (!isPosthogEnabled) return;

    const viewedAt = new Date(now).toISOString();

    posthog.capture('dashboard_module_viewed', {
        module,
        module_label: moduleLabel,
        data_provider_id: dataProviderId,
        // Person properties give a ready-made "last time this user opened module X" column.
        $set: {
            last_dashboard_module: module,
            last_dashboard_activity_at: viewedAt,
            [`last_seen_${toPropertyKey(module)}_at`]: viewedAt,
        },
        $set_once: {
            [`first_seen_${toPropertyKey(module)}_at`]: viewedAt,
        },
    });
};

export const trackModuleAction = ({
    module,
    action,
    dataProviderId,
    properties,
}: ModuleActionContext): void => {
    if (!isPosthogEnabled) return;

    posthog.capture('dashboard_module_action', {
        module,
        action,
        data_provider_id: dataProviderId ?? null,
        ...properties,
    });
};
