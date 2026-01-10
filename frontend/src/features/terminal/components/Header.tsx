import { NAV_ITEMS } from '../data/constants';

interface HeaderProps {
    activeTab: string;
    setActiveTab: (tab: string) => void;
    onLogout: () => void;
    userLabel?: string;
}

const Header = ({ activeTab, setActiveTab, onLogout, userLabel }: HeaderProps) => {
    return (
        <header className="w-full h-12 min-h-12 flex items-center justify-between px-4 bg-bg-primary border-b border-none sticky top-0 z-50">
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
                        className={`px-4 h-full flex items-center text-xs font-medium tracking-wide transition-colors border-b-2 ${activeTab === item.id
                            ? 'text-text-primary border-text-muted'
                            : 'text-text-muted border-transparent hover:text-text-secondary'
                            }`}
                    >
                        {item.label}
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
                    className="group flex items-center gap-2 rounded-xl text-2xs   text-text-muted hover:text-white transition-colors border border-none hover:border-white/20 px-3 py-1.5 bg-bg-input hover:bg-white/10"
                >
                    <span>DISCONNECT</span>
                </button>
            </div>
        </header>
    );
};

export default Header;
