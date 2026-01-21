import { useState, useRef, useEffect } from 'react';
import { ChevronDown } from 'lucide-react';
import { NAV_ITEMS } from '../data/constants';

interface HeaderProps {
    activeTab: string;
    setActiveTab: (tab: string) => void;
    onLogout: () => void;
    userLabel?: string;
}

// Execution submenu items
const EXECUTION_SUBMENU = [
    { id: 'factory', label: 'Strategy Factory' },
    { id: 'hedged-mm', label: 'Hedged Market Making' },
    { id: 'funding-arb', label: 'Funding Arbitrage' },
];

const Header = ({ activeTab, setActiveTab, onLogout, userLabel }: HeaderProps) => {
    const [showExecutionDropdown, setShowExecutionDropdown] = useState(false);
    const executionDropdownRef = useRef<HTMLDivElement>(null);

    // Close dropdown when clicking outside
    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (executionDropdownRef.current && !executionDropdownRef.current.contains(e.target as Node)) {
                setShowExecutionDropdown(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const isExecutionActive = activeTab === 'factory' || EXECUTION_SUBMENU.some(item => item.id === activeTab);

    return (
        <header className="w-full h-12 min-h-12 flex items-center justify-between px-4 bg-bg-primary sticky top-0 z-50">
            {/* Left: Brand */}
            <div className="flex items-center gap-3">
                <span className="text-sm font-semibold tracking-wide text-foreground">
                    Terminal
                </span>
            </div>

            {/* Center: Navigation */}
            <nav className="absolute left-1/2 -translate-x-1/2 flex items-end h-full">
                {NAV_ITEMS.map((item) => {
                    // Special handling for Execution tab with dropdown
                    if (item.id === 'factory') {
                        return (
                            <div key={item.id} className="relative h-full" ref={executionDropdownRef}>
                                <button
                                    onClick={() => setShowExecutionDropdown(!showExecutionDropdown)}
                                    className={`px-4 h-full flex items-center gap-1 text-xs font-medium tracking-wide transition-colors border-b-2 ${isExecutionActive
                                        ? 'text-text-primary border-text-muted'
                                        : 'text-text-muted border-transparent hover:text-text-secondary'
                                        }`}
                                >
                                    {item.label}
                                    <ChevronDown className={`w-3 h-3 transition-transform ${showExecutionDropdown ? 'rotate-180' : ''}`} />
                                </button>

                                {/* Dropdown Menu */}
                                {showExecutionDropdown && (
                                    <div className="absolute top-full left-0 mt-1 bg-bg-dropdown border border-border rounded-lg shadow-xl overflow-hidden min-w-[200px] z-[100]">
                                        {EXECUTION_SUBMENU.map((subItem) => (
                                            <button
                                                key={subItem.id}
                                                onClick={() => {
                                                    setActiveTab(subItem.id);
                                                    setShowExecutionDropdown(false);
                                                }}
                                                className={`w-full px-4 py-2.5 text-left text-xs font-medium hover:bg-bg-hover transition-colors ${activeTab === subItem.id
                                                    ? 'text-brand-400 bg-bg-hover'
                                                    : 'text-text-secondary'
                                                    }`}
                                            >
                                                {subItem.label}
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>
                        );
                    }

                    // Regular nav items
                    return (
                        <button
                            key={item.id}
                            onClick={() => setActiveTab(item.id)}
                            className={`px-4 h-full flex items-center text-xs font-medium tracking-wide transition-colors border-b-2 ${activeTab === item.id
                                ? 'text-text-primary border-text-muted'
                                : 'text-text-muted border-transparent hover:text-text-secondary'
                                }`}
                        >
                            {item.label}
                        </button>
                    );
                })}

                {/* Keys - Simple nav item */}
                <button
                    onClick={() => setActiveTab('keys')}
                    className={`px-4 h-full flex items-center text-xs font-medium tracking-wide transition-colors border-b-2 ${activeTab === 'keys'
                        ? 'text-text-primary border-text-muted'
                        : 'text-text-muted border-transparent hover:text-text-secondary'
                        }`}
                >
                    Keys
                </button>
            </nav>

            {/* Right: User & Disconnect */}
            <div className="flex items-center gap-4">
                <div className="hidden md:flex flex-col items-end">
                    <div className="flex items-center gap-2">
                        <div className="w-1 h-1 bg-green-500 rounded-full shadow-[0_0_5px_rgba(34,197,94,0.8)]" />
                        <span className="text-2xs text-brand-400">
                            {userLabel || "connected"}
                        </span>
                    </div>
                </div>

                <button
                    onClick={onLogout}
                    className="group flex items-center gap-2 rounded-xl text-2xs text-text-muted hover:text-white transition-colors px-3 py-1.5 bg-bg-input hover:bg-white/10"
                >
                    <span>DISCONNECT</span>
                </button>
            </div>
        </header>
    );
};

export default Header;
