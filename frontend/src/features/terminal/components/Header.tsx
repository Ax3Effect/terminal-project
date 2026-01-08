import { NAV_ITEMS } from '../data/constants';

interface HeaderProps {
    activeTab: string;
    setActiveTab: (tab: string) => void;
    onLogout: () => void;
    userLabel?: string;
}

const Header = ({ activeTab, setActiveTab, onLogout, userLabel }: HeaderProps) => {
    return (
        <header className="w-full h-[60px] flex items-center justify-between px-4 bg-bg-primary border-b border-border sticky top-0 z-50">
            {/* Left: Brand */}
            <div className="flex items-center gap-3">
                <span className="text-sm font-semibold tracking-wide text-foreground">
                    Terminal
                </span>
            </div>

            {/* Center: Navigation */}
            <nav className="absolute left-1/2 -translate-x-1/2 flex items-end h-full">
                {NAV_ITEMS.map((item) => (
                    <button
                        key={item.id}
                        onClick={() => setActiveTab(item.id)}
                        className={`relative px-4 h-full flex items-center text-xs tracking-wide transition-all duration-200 group ${activeTab === item.id
                            ? 'text-white'
                            : 'text-text-muted hover:text-gray-300'
                            }`}
                    >
                        <span className="relative z-10">{item.label}</span>

                        {/* Bottom Line Indicator - Shows on active */}
                        {activeTab === item.id && (
                            <div className="absolute bottom-0 left-0 right-0 h-[2px] bg-brand-500" />
                        )}

                        {/* Bottom Line Indicator - Shows on hover (only if not active) */}
                        {activeTab !== item.id && (
                            <div className="absolute bottom-0 left-0 right-0 h-[2px] bg-text-muted opacity-0 group-hover:opacity-100 transition-opacity duration-200" />
                        )}
                    </button>
                ))}
            </nav>

            {/* Right: User & Disconnect */}
            <div className="flex items-center gap-4">
                <div className="hidden md:flex flex-col items-end">
                    <div className="flex items-center gap-2">
                        <div className="w-1 h-1 bg-green-500 rounded-full animate-pulse shadow-[0_0_5px_rgba(34,197,94,0.8)]" />
                        <span className=" text-2xs   text-brand-400">
                            {userLabel || "connected"}
                        </span>
                    </div>
                </div>

                <button
                    onClick={onLogout}
                    className="group flex items-center gap-2  text-2xs   text-text-muted hover:text-white transition-colors border border-border hover:border-white/20 px-3 py-1.5 bg-bg-input hover:bg-white/10"
                >
                    <span>DISCONNECT</span>
                </button>
            </div>
        </header>
    );
};

export default Header;
