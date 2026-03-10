import { useState, useEffect } from 'react';
import { Link } from '@tanstack/react-router';
import { Settings2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { setupNotificationSoundUnlock } from '../utils/notificationSound';
import { useTerminalNotificationPreferences } from '../utils/notificationPreferences';
import { NAV_ITEMS } from '../data/constants';

interface HeaderProps {
    activeTab: string;
    onLogout: () => void;
    userLabel?: string;
    isGuest?: boolean;
}

const TAB_PATHS: Record<string, string> = {
    trade: '/trade',
    funding: '/funding',
    factory: '/execution',
    'hedged-mm': '/execution/hedged-mm',
    'funding-arb': '/execution/funding-arb',
    portfolio: '/portfolio',
    agency: '/agency',
    keys: '/keys',
};

const Header = ({ activeTab, onLogout, userLabel: _userLabel, isGuest = false }: HeaderProps) => {
    const [showSettingsDialog, setShowSettingsDialog] = useState(false);
    const { preferences, setNotificationsEnabled, setSoundEnabled } = useTerminalNotificationPreferences();
    const visibleNavItems = (isGuest
        ? NAV_ITEMS.filter((item) => item.id === 'trade' || item.id === 'funding')
        : NAV_ITEMS).filter((item) => item.id !== 'factory');

    useEffect(() => {
        setupNotificationSoundUnlock();
    }, []);

    const isExecutionActive =
        activeTab === 'factory' ||
        activeTab === 'hedged-mm' ||
        activeTab === 'funding-arb';

    return (
        <header className="w-full h-12 min-h-12 flex items-center justify-between px-4 bg-background sticky top-0 z-50">
            {/* Left: Brand */}
            <div className="flex items-center gap-3">
                <span className="text-sm font-semibold tracking-wide text-foreground">
                    Terminal
                </span>
            </div>

            {/* Center: Navigation */}
            <nav className="absolute left-1/2 -translate-x-1/2 flex items-end h-full">
                {visibleNavItems.map((item) => {
                    if (item.id === 'factory') {
                        return (
                            <Link
                                key={item.id}
                                to={TAB_PATHS[item.id] ?? '/execution'}
                                className={`px-4 h-full flex items-center text-xs font-medium tracking-wide transition-colors border-b-2 ${isExecutionActive
                                    ? 'text-foreground border-text-muted'
                                    : 'text-muted-foreground border-transparent hover:text-foreground'
                                    }`}
                            >
                                {item.label}
                            </Link>
                        );
                    }

                    // Regular nav items
                    return (
                        <Link
                            key={item.id}
                            to={TAB_PATHS[item.id] ?? '/trade'}
                            className={`px-4 h-full flex items-center text-xs font-medium tracking-wide transition-colors border-b-2 ${activeTab === item.id
                                ? 'text-foreground border-text-muted'
                                : 'text-muted-foreground border-transparent hover:text-foreground'
                                }`}
                        >
                            {item.label}
                        </Link>
                    );
                })}

                {/* Keys - Simple nav item */}
                {!isGuest && (
                    <Link
                        to={TAB_PATHS.keys}
                        className={`px-4 h-full flex items-center text-xs font-medium tracking-wide transition-colors border-b-2 ${activeTab === 'keys'
                            ? 'text-foreground border-text-muted'
                            : 'text-muted-foreground border-transparent hover:text-foreground'
                            }`}
                    >
                        Keys
                    </Link>
                )}
            </nav>

            {/* Right: User & Disconnect */}
            <div className="flex items-center gap-2">
                {isGuest && (
                    <span className="text-2xs text-muted-foreground">GUEST MODE</span>
                )}

                <Dialog open={showSettingsDialog} onOpenChange={setShowSettingsDialog}>
                    <DialogTrigger asChild>
                        <Button
                            type="button"
                            variant="outline"
                            size="icon-sm"
                            aria-label="Open terminal notification settings"
                        >
                            <Settings2 />
                        </Button>
                    </DialogTrigger>
                    <DialogContent className="sm:max-w-md">
                        <DialogHeader>
                            <DialogTitle>Terminal settings</DialogTitle>
                            <DialogDescription>
                                Choose how terminal notifications should appear.
                            </DialogDescription>
                        </DialogHeader>

                        <div className="flex flex-col gap-4">
                            <label
                                htmlFor="terminal-notifications-enabled"
                                className="flex items-start justify-between gap-4"
                            >
                                <span className="flex flex-col gap-1">
                                    <span className="text-sm font-medium text-foreground">Show notifications</span>
                                    <span className="text-sm text-muted-foreground">
                                        Display terminal notifications in the bottom-right corner.
                                    </span>
                                </span>
                                <Switch
                                    id="terminal-notifications-enabled"
                                    checked={preferences.notificationsEnabled}
                                    onCheckedChange={setNotificationsEnabled}
                                />
                            </label>

                            <Separator />

                            <label
                                htmlFor="terminal-notification-sound-enabled"
                                className="flex items-start justify-between gap-4"
                            >
                                <span className="flex flex-col gap-1">
                                    <span className="text-sm font-medium text-foreground">Play notification sound</span>
                                    <span className="text-sm text-muted-foreground">
                                        Play a short tick when a terminal notification appears.
                                    </span>
                                </span>
                                <Switch
                                    id="terminal-notification-sound-enabled"
                                    checked={preferences.soundEnabled}
                                    disabled={!preferences.notificationsEnabled}
                                    onCheckedChange={setSoundEnabled}
                                />
                            </label>
                        </div>
                    </DialogContent>
                </Dialog>

                <button
                    onClick={onLogout}
                    className="group flex items-center gap-2 rounded-xl text-2xs text-muted-foreground hover:text-white transition-colors px-3 py-1.5 bg-input hover:bg-white/10"
                >
                    <span>{isGuest ? 'EXIT GUEST' : 'DISCONNECT'}</span>
                </button>
            </div>
        </header>
    );
};

export default Header;

