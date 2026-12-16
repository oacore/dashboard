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
let membershipTier: string | null = null;
/** True once the organisation (and its tier) is registered for the signed-in user. */
let isOrganisationReady = false;
/** Views opened before the organisation loaded; sent with their original time once it has. */
let pendingModuleViews: { context: ModuleViewContext; at: number }[] = [];
let pendingFlushTimer: ReturnType<typeof setTimeout> | null = null;

/** Longest a view waits for the organisation before it is sent without a tier. */
const PENDING_VIEW_TIMEOUT_MS = 10_000;

/** Ignores the immediate re-run of effects under React StrictMode (dev) and rapid re-renders. */
const MODULE_VIEW_DEDUPE_MS = 1000;

/** Converts a route sub-path (e.g. "plugins/discovery") into a person-property-safe key. */
const toPropertyKey = (module: string): string => module.replace(/[^a-z0-9]+/gi, '_').toLowerCase();

/** Tags every event with the build it came from (development / staging / production). */
const registerEnvironment = (): void => {
    posthog.register({ environment: env.MODE });
};

/**
 * @param signedInUserId Id of the user restored from the persisted session, if any. With
 * memory persistence PostHog would otherwise mint a new anonymous id on every page load
 * and merge it into the person on identify(), eventually hitting PostHog's per-person limit.
 */
export const initAnalytics = (signedInUserId?: string | null): void => {
    if (!isPosthogEnabled || isInitialised) return;

    posthog.init(env.POSTHOG_KEY, {
        api_host: env.POSTHOG_HOST,
        person_profiles: 'identified_only',
        // No cookie or localStorage: nothing is stored on the device, so no cookie consent
        // is needed. Users are re-identified from their account on every page load.
        persistence: 'memory',
        ...(signedInUserId && { bootstrap: { distinctID: signedInUserId, isIdentifiedID: true } }),
        // Module views are tracked explicitly; route-level pageviews would duplicate them.
        capture_pageview: false,
        capture_pageleave: false,
        autocapture: false,
        capture_dead_clicks: false,
        capture_performance: false,
        // Off in code, so toggling these in PostHog's project settings can't start extra collection.
        enable_heatmaps: false,
        capture_exceptions: false, // errors go to Sentry
        disable_surveys: true,
        disable_product_tours: true,
        disable_web_experiments: true,
        disable_session_recording: true,
        // No feature flags are used. This also stops remote config, so nothing can be
        // switched on from PostHog's side; everything collected is defined in this file.
        advanced_disable_flags: true,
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

export type OrganisationContext = {
    organisationId: number | string | null | undefined;
    name: string | null | undefined;
    billingType: string | null | undefined;
};

/**
 * Records the organisation and its membership tier (starting / supporting / sustaining)
 * on every following event, so usage can be compared per organisation and per tier.
 */
export const setOrganisationContext = ({ organisationId, name, billingType }: OrganisationContext): void => {
    membershipTier = billingType?.trim().toLowerCase() || 'unknown';

    if (isSentryEnabled) {
        Sentry.setTag('dashboard.membership_tier', membershipTier);
    }

    if (isPosthogEnabled) {
        posthog.register({
            membership_tier: membershipTier,
            organisation_id: organisationId != null ? String(organisationId) : null,
            organisation_name: name || null,
        });
    }

    isOrganisationReady = true;
    flushPendingModuleViews();
};

export const resetAnalyticsUser = (): void => {
    identifiedUserId = null;
    membershipTier = null;
    isOrganisationReady = false;
    pendingModuleViews = [];
    if (pendingFlushTimer) clearTimeout(pendingFlushTimer);
    pendingFlushTimer = null;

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

const captureModuleView = ({ module, moduleLabel, dataProviderId }: ModuleViewContext, at: number): void => {
    if (isSentryEnabled) {
        Sentry.setTag('dashboard.module', module);
        Sentry.setTag('dashboard.data_provider_id', dataProviderId ?? 'none');
    }

    if (!isPosthogEnabled) return;

    const viewedAt = new Date(at).toISOString();

    posthog.capture('dashboard_module_viewed', {
        module,
        module_label: moduleLabel,
        data_provider_id: dataProviderId,
        // Person properties give a ready-made "last time this user opened module X" column.
        $set: {
            ...(membershipTier && { membership_tier: membershipTier }),
            last_dashboard_module: module,
            last_dashboard_activity_at: viewedAt,
            [`last_seen_${toPropertyKey(module)}_at`]: viewedAt,
        },
        $set_once: {
            [`first_seen_${toPropertyKey(module)}_at`]: viewedAt,
        },
    }, { timestamp: new Date(at) });
};

const flushPendingModuleViews = (): void => {
    if (pendingFlushTimer) clearTimeout(pendingFlushTimer);
    pendingFlushTimer = null;
    const pending = pendingModuleViews;
    pendingModuleViews = [];
    pending.forEach(({ context, at }) => captureModuleView(context, at));
};

export const trackModuleView = (context: ModuleViewContext): void => {
    const viewKey = `${identifiedUserId}:${context.dataProviderId}:${context.module}`;
    const now = Date.now();
    if (lastModuleView?.key === viewKey && now - lastModuleView.at < MODULE_VIEW_DEDUPE_MS) return;
    lastModuleView = { key: viewKey, at: now };

    // The organisation request can take several seconds; hold views until the tier is
    // known instead of dropping the ones opened in the meantime.
    if (!isOrganisationReady) {
        pendingModuleViews.push({ context, at: now });
        // Never lose a view: if the organisation doesn't load in time, send it without a tier.
        pendingFlushTimer ??= setTimeout(flushPendingModuleViews, PENDING_VIEW_TIMEOUT_MS);
        return;
    }
    captureModuleView(context, now);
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
