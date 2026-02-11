import { useState, useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OpenAPI } from '@/client';
import type { TerminalTab, ExchangeCredential } from '../types/types';

const STORAGE_KEYS = {
    tabMode: 'cent_tab_mode',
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

const DEFAULT_TABS: TerminalTab[] = [
    { id: crypto.randomUUID(), exchangeId: 'extended', credentialId: null, label: 'Extended' },
    { id: crypto.randomUUID(), exchangeId: 'ethereal', credentialId: null, label: 'Ethereal' },
];

const fetchWithAuth = async <T,>(path: string): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${OpenAPI.BASE}${path}`, { headers });
    if (!response.ok) throw new Error(`Request failed with ${response.status}`);
    return response.json() as Promise<T>;
};

const readJson = <T,>(key: string, fallback: T): T => {
    try {
        const raw = localStorage.getItem(key);
        if (raw) return JSON.parse(raw) as T;
    } catch {}
    return fallback;
};

export function useTerminalTabs() {
    const [tabMode, setTabModeRaw] = useState<boolean>(() =>
        readJson(STORAGE_KEYS.tabMode, true),
    );
    const [tabs, setTabsRaw] = useState<TerminalTab[]>(() => {
        const saved = readJson<TerminalTab[]>(STORAGE_KEYS.tabs, []);
        if (saved.length > 0) return saved;
        // Auto-create default tabs on first visit
        const defaults = DEFAULT_TABS;
        try { localStorage.setItem(STORAGE_KEYS.tabs, JSON.stringify(defaults)); } catch {}
        return defaults;
    });
    const [activeTabId, setActiveTabIdRaw] = useState<string>(() => {
        const saved = localStorage.getItem(STORAGE_KEYS.activeTab);
        return saved ?? '';
    });
    const [tabSettings, setTabSettingsRaw] = useState<TabSettings>(() =>
        readJson(STORAGE_KEYS.tabSettings, DEFAULT_TAB_SETTINGS),
    );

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

    const setTabMode = useCallback((enabled: boolean) => {
        setTabModeRaw(enabled);
        try { localStorage.setItem(STORAGE_KEYS.tabMode, JSON.stringify(enabled)); } catch {}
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
    });

    const allCredentials = credentialsQuery.data ?? [];
    const credentialsLoading = credentialsQuery.isLoading;

    // Active tab derived
    const activeTab = useMemo(
        () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
        [tabs, activeTabId],
    );
    const activeExchangeId = activeTab?.exchangeId ?? null;
    const activeCredentialId = activeTab?.credentialId ?? null;

    // Initialize tab mode — create default tab from current exchange+credential
    const enableTabMode = useCallback(
        (currentExchangeId: string, currentCredentialId: string | null) => {
            setTabMode(true);
            if (tabs.length > 0) return; // Already has tabs
            const exchangeName = currentExchangeId.charAt(0).toUpperCase() + currentExchangeId.slice(1);
            const cred = allCredentials.find((c) => c.id === currentCredentialId);
            const credLabel = cred?.label || cred?.api_key_hint || null;
            const label = credLabel ? `${exchangeName} · ${credLabel}` : exchangeName;
            const newTab: TerminalTab = {
                id: crypto.randomUUID(),
                exchangeId: currentExchangeId,
                credentialId: currentCredentialId,
                label,
            };
            setTabs([newTab]);
            setActiveTabId(newTab.id);
        },
        [tabs.length, allCredentials, setTabMode, setTabs, setActiveTabId],
    );

    const disableTabMode = useCallback(() => {
        setTabMode(false);
    }, [setTabMode]);

    const setActiveTabCredentialId = useCallback(
        (credentialId: string | null) => {
            if (!activeTabId) return;
            setTabs((prev) => {
                const cred = allCredentials.find((c) => c.id === credentialId);
                const credLabel = cred?.label || cred?.api_key_hint || null;
                return prev.map((t) => {
                    if (t.id !== activeTabId) return t;
                    const exchangeName =
                        t.exchangeId.charAt(0).toUpperCase() + t.exchangeId.slice(1);
                    const label = credLabel ? `${exchangeName} · ${credLabel}` : exchangeName;
                    return { ...t, credentialId, label };
                });
            });
        },
        [activeTabId, allCredentials, setTabs],
    );

    const addTab = useCallback(
        (exchangeId: string, credentialId: string | null) => {
            const exchangeName = exchangeId.charAt(0).toUpperCase() + exchangeId.slice(1);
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
        [allCredentials, setTabs, setActiveTabId],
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
        tabMode,
        setTabMode,
        enableTabMode,
        disableTabMode,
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
