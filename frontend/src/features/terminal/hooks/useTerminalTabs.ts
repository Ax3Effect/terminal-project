import { useState, useCallback, useMemo, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { TerminalTab, ExchangeCredential } from '../types/types';
import { useExchangeConfigs } from './useExchangeConfigs';
import { fetchWithAuth } from '../utils/requestWithAuth';

const STORAGE_KEYS = {
    tabs: 'cent_tabs',
    activeTab: 'cent_active_tab',
    tabTicker: (tabId: string) => `cent_tab_ticker:${tabId}`,
    tabSettings: 'cent_tab_settings',
};

interface TabSettings {
    showLabel: boolean;
    showTicker: boolean;
}

const DEFAULT_TAB_SETTINGS: TabSettings = { showLabel: true, showTicker: true };

const readJson = <T,>(key: string, fallback: T): T => {
    try {
        const raw = localStorage.getItem(key);
        if (raw) return JSON.parse(raw) as T;
    } catch {}
    return fallback;
};

interface UseTerminalTabsOptions {
    disableCredentialsQuery?: boolean;
}

export function useTerminalTabs({ disableCredentialsQuery = false }: UseTerminalTabsOptions = {}) {
    const {
        configs,
        isFetched: exchangeConfigsLoaded,
        resolveExchangeSlug,
    } = useExchangeConfigs();
    const exchangeNameBySlug = useMemo(() => {
        const map = new Map<string, string>();
        configs.forEach((config) => {
            map.set(config.slug, config.name);
        });
        return map;
    }, [configs]);
    const [tabs, setTabsRaw] = useState<TerminalTab[]>(() => {
        const saved = readJson<TerminalTab[]>(STORAGE_KEYS.tabs, []);
        return saved;
    });
    const [activeTabId, setActiveTabIdRaw] = useState<string>(() => {
        const saved = localStorage.getItem(STORAGE_KEYS.activeTab);
        return saved ?? '';
    });
    const [tabSettings, setTabSettingsRaw] = useState<TabSettings>(() =>
        readJson(STORAGE_KEYS.tabSettings, DEFAULT_TAB_SETTINGS),
    );

    useEffect(() => {
        if (tabs.length > 0 || !exchangeConfigsLoaded) return;
        const ranked = [...configs]
            .sort((a, b) => a.routing.landing_priority - b.routing.landing_priority);
        const exchangeList = ranked.map((config) => ({ slug: config.slug, name: config.name }));
        const defaults = exchangeList
            .slice(0, 2)
            .map((exchange) => ({
                id: crypto.randomUUID(),
                exchangeId: exchange.slug,
                credentialId: null,
                label: exchange.name,
            }));
        if (defaults.length === 0) return;
        setTabsRaw(defaults);
        setActiveTabIdRaw(defaults[0].id);
        try {
            localStorage.setItem(STORAGE_KEYS.tabs, JSON.stringify(defaults));
            localStorage.setItem(STORAGE_KEYS.activeTab, defaults[0].id);
        } catch {}
    }, [configs, exchangeConfigsLoaded, tabs.length]);

    useEffect(() => {
        if (tabs.length === 0) {
            if (!activeTabId) return;
            setActiveTabIdRaw('');
            try { localStorage.setItem(STORAGE_KEYS.activeTab, ''); } catch {}
            return;
        }
        const activeExists = tabs.some((tab) => tab.id === activeTabId);
        if (activeExists) return;
        const fallbackId = tabs[0]?.id ?? '';
        if (fallbackId === activeTabId) return;
        setActiveTabIdRaw(fallbackId);
        try { localStorage.setItem(STORAGE_KEYS.activeTab, fallbackId); } catch {}
    }, [activeTabId, tabs]);

    // Persist helpers
    const setTabs = useCallback((next: TerminalTab[] | ((prev: TerminalTab[]) => TerminalTab[])) => {
        setTabsRaw((prev) => {
            const value = typeof next === 'function' ? next(prev) : next;
            try { localStorage.setItem(STORAGE_KEYS.tabs, JSON.stringify(value)); } catch {}
            return value;
        });
    }, []);

    const setActiveTabId = useCallback((id: string) => {
        setActiveTabIdRaw(id);
        try { localStorage.setItem(STORAGE_KEYS.activeTab, id); } catch {}
    }, []);

    const setTabSettings = useCallback((next: TabSettings | ((prev: TabSettings) => TabSettings)) => {
        setTabSettingsRaw((prev) => {
            const value = typeof next === 'function' ? next(prev) : next;
            try { localStorage.setItem(STORAGE_KEYS.tabSettings, JSON.stringify(value)); } catch {}
            return value;
        });
    }, []);

    const renameTab = useCallback((tabId: string, newLabel: string) => {
        setTabs((prev) =>
            prev.map((t) => (t.id === tabId ? { ...t, label: newLabel } : t)),
        );
    }, [setTabs]);

    // Credentials query
    const credentialsQuery = useQuery<ExchangeCredential[], Error>({
        queryKey: ['terminal', 'credentials'],
        queryFn: () => fetchWithAuth('/api/v1/keys'),
        staleTime: 30_000,
        enabled: !disableCredentialsQuery,
    });

    const allCredentials = disableCredentialsQuery ? [] : (credentialsQuery.data ?? []);
    const credentialsLoading = disableCredentialsQuery ? false : credentialsQuery.isLoading;

    useEffect(() => {
        if (disableCredentialsQuery) return;
        if (!credentialsQuery.isSuccess) return;
        setTabs((prev) => {
            let changed = false;
            const next = prev.map((tab) => {
                const exchangeSlug = resolveExchangeSlug(tab.exchangeId) ?? tab.exchangeId;
                const exchangeName =
                    exchangeNameBySlug.get(exchangeSlug)
                    ?? exchangeNameBySlug.get(tab.exchangeId)
                    ?? (exchangeSlug.charAt(0).toUpperCase() + exchangeSlug.slice(1));
                const exchangeCredentials = allCredentials.filter(
                    (credential) => credential.exchange_slug === exchangeSlug,
                );
                const hasCurrentCredential =
                    tab.credentialId !== null &&
                    exchangeCredentials.some((credential) => credential.id === tab.credentialId);
                const nextCredentialId = hasCurrentCredential
                    ? tab.credentialId
                    : (exchangeCredentials[0]?.id ?? null);
                const nextCredential = exchangeCredentials.find(
                    (credential) => credential.id === nextCredentialId,
                );
                const credentialLabel =
                    nextCredential?.label || nextCredential?.api_key_hint || null;
                const nextLabel = credentialLabel
                    ? `${exchangeName} · ${credentialLabel}`
                    : exchangeName;
                if (
                    tab.exchangeId === exchangeSlug &&
                    tab.credentialId === nextCredentialId &&
                    tab.label === nextLabel
                ) {
                    return tab;
                }
                changed = true;
                return {
                    ...tab,
                    exchangeId: exchangeSlug,
                    credentialId: nextCredentialId,
                    label: nextLabel,
                };
            });
            return changed ? next : prev;
        });
    }, [
        allCredentials,
        credentialsQuery.isSuccess,
        disableCredentialsQuery,
        exchangeNameBySlug,
        resolveExchangeSlug,
        setTabs,
    ]);

    // Active tab derived
    const resolvedActiveTabId = useMemo(() => {
        if (!tabs.length) return '';
        return tabs.some((tab) => tab.id === activeTabId) ? activeTabId : tabs[0]?.id ?? '';
    }, [activeTabId, tabs]);
    const activeTab = useMemo(
        () => tabs.find((t) => t.id === resolvedActiveTabId) ?? tabs[0] ?? null,
        [tabs, resolvedActiveTabId],
    );
    const activeExchangeId = activeTab?.exchangeId ?? null;
    const activeCredentialId = activeTab?.credentialId ?? null;

    const setActiveTabCredentialId = useCallback(
        (credentialId: string | null) => {
            const targetTabId = resolvedActiveTabId;
            if (!targetTabId) return;
            setTabs((prev) => {
                const cred = allCredentials.find((c) => c.id === credentialId);
                const credLabel = cred?.label || cred?.api_key_hint || null;
                return prev.map((t) => {
                    if (t.id !== targetTabId) return t;
                    const exchangeName =
                        exchangeNameBySlug.get(t.exchangeId)
                        ?? (t.exchangeId.charAt(0).toUpperCase() + t.exchangeId.slice(1));
                    const label = credLabel ? `${exchangeName} · ${credLabel}` : exchangeName;
                    return { ...t, credentialId, label };
                });
            });
        },
        [allCredentials, exchangeNameBySlug, resolvedActiveTabId, setTabs],
    );

    const addTab = useCallback(
        (exchangeId: string, credentialId: string | null) => {
            const exchangeName =
                exchangeNameBySlug.get(exchangeId)
                ?? (exchangeId.charAt(0).toUpperCase() + exchangeId.slice(1));
            const cred = allCredentials.find((c) => c.id === credentialId);
            const credLabel = cred?.label || cred?.api_key_hint || null;
            const label = credLabel ? `${exchangeName} · ${credLabel}` : exchangeName;
            const newTab: TerminalTab = {
                id: crypto.randomUUID(),
                exchangeId,
                credentialId,
                label,
            };
            setTabs((prev) => [...prev, newTab]);
            setActiveTabId(newTab.id);
        },
        [allCredentials, exchangeNameBySlug, setTabs, setActiveTabId],
    );

    const closeTab = useCallback(
        (tabId: string) => {
            setTabs((prev) => {
                if (prev.length <= 1) return prev; // Don't close last tab
                const idx = prev.findIndex((t) => t.id === tabId);
                const next = prev.filter((t) => t.id !== tabId);
                // If closing active tab, switch to adjacent
                if (tabId === activeTabId) {
                    const newIdx = Math.min(idx, next.length - 1);
                    setActiveTabId(next[newIdx]?.id ?? '');
                }
                // Clean up per-tab ticker
                try { localStorage.removeItem(STORAGE_KEYS.tabTicker(tabId)); } catch {}
                return next;
            });
        },
        [activeTabId, setTabs, setActiveTabId],
    );

    const switchTab = useCallback(
        (tabId: string) => {
            const exists = tabs.some((t) => t.id === tabId);
            if (exists) setActiveTabId(tabId);
        },
        [tabs, setActiveTabId],
    );

    const reorderTabs = useCallback(
        (fromIndex: number, toIndex: number) => {
            setTabs((prev) => {
                if (fromIndex < 0 || toIndex < 0 || fromIndex >= prev.length || toIndex >= prev.length) return prev;
                const next = [...prev];
                const [moved] = next.splice(fromIndex, 1);
                next.splice(toIndex, 0, moved);
                return next;
            });
        },
        [setTabs],
    );

    const setTabTicker = useCallback(
        (pair: string) => {
            if (!activeTabId) return;
            try {
                localStorage.setItem(STORAGE_KEYS.tabTicker(activeTabId), pair);
            } catch {}
        },
        [activeTabId],
    );

    const getTabTicker = useCallback((tabId: string): string | null => {
        try {
            return localStorage.getItem(STORAGE_KEYS.tabTicker(tabId));
        } catch {
            return null;
        }
    }, []);

    return {
        tabMode: true as const,
        tabs,
        activeTabId,
        activeTab,
        activeExchangeId,
        activeCredentialId,
        setActiveTabCredentialId,
        addTab,
        closeTab,
        switchTab,
        reorderTabs,
        renameTab,
        setTabTicker,
        getTabTicker,
        tabSettings,
        setTabSettings,
        allCredentials,
        credentialsLoading,
    };
}
