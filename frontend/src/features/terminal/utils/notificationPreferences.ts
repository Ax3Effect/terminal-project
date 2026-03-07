import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cent_terminal_notification_preferences';

export type TerminalNotificationPreferences = {
    notificationsEnabled: boolean;
    soundEnabled: boolean;
};

const DEFAULT_PREFERENCES: TerminalNotificationPreferences = {
    notificationsEnabled: true,
    soundEnabled: false,
};

const listeners = new Set<() => void>();
let hasStorageListener = false;

const arePreferencesEqual = (
    left: TerminalNotificationPreferences,
    right: TerminalNotificationPreferences,
) =>
    left.notificationsEnabled === right.notificationsEnabled &&
    left.soundEnabled === right.soundEnabled;

const normalizePreferences = (
    value: Partial<TerminalNotificationPreferences> | null | undefined,
): TerminalNotificationPreferences => ({
    notificationsEnabled: value?.notificationsEnabled ?? DEFAULT_PREFERENCES.notificationsEnabled,
    soundEnabled: value?.soundEnabled ?? DEFAULT_PREFERENCES.soundEnabled,
});

const readStoredPreferences = (): TerminalNotificationPreferences => {
    if (typeof window === 'undefined') {
        return DEFAULT_PREFERENCES;
    }

    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) {
            return DEFAULT_PREFERENCES;
        }
        return normalizePreferences(JSON.parse(raw) as Partial<TerminalNotificationPreferences>);
    } catch {
        return DEFAULT_PREFERENCES;
    }
};

let currentPreferences = readStoredPreferences();

const persistPreferences = () => {
    if (typeof window === 'undefined') {
        return;
    }

    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(currentPreferences));
    } catch {}
};

const notifySubscribers = () => {
    listeners.forEach((listener) => listener());
};

const syncFromStorage = () => {
    const nextPreferences = readStoredPreferences();
    if (!arePreferencesEqual(currentPreferences, nextPreferences)) {
        currentPreferences = nextPreferences;
    }
};

const ensureStorageListener = () => {
    if (typeof window === 'undefined' || hasStorageListener) {
        return;
    }

    hasStorageListener = true;
    window.addEventListener('storage', (event) => {
        if (event.key !== STORAGE_KEY) {
            return;
        }
        syncFromStorage();
        notifySubscribers();
    });
};

export const getTerminalNotificationPreferences = (): TerminalNotificationPreferences => {
    syncFromStorage();
    return currentPreferences;
};

export const updateTerminalNotificationPreferences = (
    updates:
        | Partial<TerminalNotificationPreferences>
        | ((current: TerminalNotificationPreferences) => Partial<TerminalNotificationPreferences>),
) => {
    const nextUpdates = typeof updates === 'function' ? updates(currentPreferences) : updates;
    const nextPreferences = normalizePreferences({ ...currentPreferences, ...nextUpdates });
    if (arePreferencesEqual(currentPreferences, nextPreferences)) {
        return;
    }
    currentPreferences = nextPreferences;
    persistPreferences();
    notifySubscribers();
};

export const subscribeToTerminalNotificationPreferences = (listener: () => void) => {
    ensureStorageListener();
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

export const useTerminalNotificationPreferences = () => {
    const preferences = useSyncExternalStore(
        subscribeToTerminalNotificationPreferences,
        getTerminalNotificationPreferences,
        () => DEFAULT_PREFERENCES,
    );

    return {
        preferences,
        setNotificationsEnabled: (notificationsEnabled: boolean) => {
            updateTerminalNotificationPreferences({ notificationsEnabled });
        },
        setSoundEnabled: (soundEnabled: boolean) => {
            updateTerminalNotificationPreferences({ soundEnabled });
        },
    };
};
