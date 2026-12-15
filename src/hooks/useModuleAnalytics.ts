import { useEffect } from 'react';
import { menuItems } from '@components/Layout/menuItems';
import { useAuthStore } from '@/store/authStore';
import { useOrganisation } from '@features/Settings/OrganisationalSettings/hooks/useOrganisation';
import { identifyUser, setOrganisationContext, trackModuleView } from '@/services/analytics.service';

type MenuItem = {
    path: string;
    label: string;
    children?: MenuItem[];
};

const flattenMenuLabels = (items: MenuItem[]): Record<string, string> =>
    items.reduce<Record<string, string>>((labels, item) => ({
        ...labels,
        [item.path]: item.label,
        ...(item.children ? flattenMenuLabels(item.children) : {}),
    }), {});

const MODULE_LABELS = flattenMenuLabels(menuItems);

/** Plugins sub-pages are routed but not in the sidebar menu. */
const getModuleLabel = (module: string): string => {
    const label = MODULE_LABELS[module];
    if (label) return label;

    const [parent] = module.split('/');
    return MODULE_LABELS[parent] ? `${MODULE_LABELS[parent]} / ${module}` : module;
};

/**
 * Identifies the signed-in user and records one "module viewed" event per
 * dashboard module visit (route change or data provider switch), tagged with the
 * organisation's membership tier.
 */
export const useModuleAnalytics = (module: string, dataProviderId: number | null): void => {
    const user = useAuthStore((state) => state.user);
    const { organisation, organisationError } = useOrganisation();

    useEffect(() => {
        if (!user) return;
        identifyUser(user);
    }, [user]);

    // Keyed on the id, not the object: /internal/user replaces the persisted user
    // with a new object on load, which would otherwise record the same view twice.
    const userId = user?.id;

    const organisationId = user?.organisationId;
    // Only this user's organisation counts: the store keeps the previous account's after a logout.
    const ownOrganisation = organisation?.id === organisationId ? organisation : undefined;
    const organisationName = ownOrganisation?.name || ownOrganisation?.rorName;
    const billingType = ownOrganisation?.billingPlan?.billingType;
    // Judged from the data, not the shared loading flag, which other components can leave set.
    const isOrganisationSettled = !organisationId || Boolean(ownOrganisation) || Boolean(organisationError);

    // Declared before the view effect so the organisation is registered before the first view is sent.
    useEffect(() => {
        if (!userId || !isOrganisationSettled) return;
        setOrganisationContext({ organisationId, name: organisationName, billingType });
    }, [userId, organisationId, organisationName, billingType, isOrganisationSettled]);

    // Views opened before the organisation loads are held by the service and sent once it has.
    useEffect(() => {
        if (!userId || !module) return;
        trackModuleView({
            module,
            moduleLabel: getModuleLabel(module),
            dataProviderId,
        });
    }, [userId, module, dataProviderId]);
};
