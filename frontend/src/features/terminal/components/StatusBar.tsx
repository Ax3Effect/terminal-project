import { useState } from 'react';

export const StatusBar = () => {
    const [showPing, setShowPing] = useState(false);
    const ping = 42; // TODO: Replace with actual ping calculation

    return (
        <div className="h-7 bg-card border-t border-border flex items-center justify-between px-4 text-xs text-muted-foreground">
            {/* Left: Status */}
            <div
                className="flex items-center gap-2 cursor-default"
                onMouseEnter={() => setShowPing(true)}
                onMouseLeave={() => setShowPing(false)}
            >
                <div className="flex items-center gap-1.5">
                    <div className="w-2 h-2 rounded-full bg-primary" />
                    <span className="text-foreground font-medium">Online</span>
                </div>
                {showPing && (
                    <span className="text-muted-foreground">
                        {ping}ms
                    </span>
                )}
            </div>

            {/* Right: Docs Link */}
            <a
                href="https://discord.gg/your-server"
                target="_blank"
                rel="noopener noreferrer"
                className="text-muted-foreground hover:text-foreground transition-colors"
            >
                Docs
            </a>
        </div>
    );
};
