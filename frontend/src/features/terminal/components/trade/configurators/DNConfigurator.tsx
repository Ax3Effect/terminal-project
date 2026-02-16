import { useMemo, useState } from 'react';
import { X, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { ExchangeAccount } from '../../../types/types';
import { useExchangeConfigs } from '../../../hooks/useExchangeConfigs';

interface DNConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair: string };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
}

const DNConfigurator = ({ activeTicker, activeExchange, onClose }: DNConfiguratorProps) => {
    const { configs } = useExchangeConfigs();
    const exchangeOptions = useMemo(
        () =>
            configs
                .filter((config) => String(config.status).toLowerCase() === 'active')
                .map((config) => ({ id: config.slug, label: config.name })),
        [configs],
    );
    const [asset] = useState(activeTicker?.pair?.split('/')[0] || 'BTC');
    const [longExchange, setLongExchange] = useState(activeExchange?.id || '');
    const [shortExchange, setShortExchange] = useState('');
    const [size, setSize] = useState('');
    const [stopLoss, setStopLoss] = useState('5');
    const [isDeploying, setIsDeploying] = useState(false);

    const handleDeploy = async () => {
        setIsDeploying(true);
        // TODO: Implement actual deploy logic
        console.log('Deploying DN strategy:', { asset, longExchange, shortExchange, size, stopLoss });
        setTimeout(() => {
            setIsDeploying(false);
            onClose();
        }, 1000);
    };

    const isValid = asset && longExchange && shortExchange && size && longExchange !== shortExchange;

    const exchangeLabel = (id: string) => exchangeOptions.find(e => e.id === id)?.label || 'Select...';

    return (
        <div className="p-4">
            <div className="flex items-center justify-between mb-4">
                <div>
                    <h3 className="text-sm font-medium text-foreground">Delta Neutral</h3>
                    <p className="text-2xs text-muted-foreground">Hedged position across exchanges</p>
                </div>
                <button
                    onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground"
                >
                    <X className="w-4 h-4" />
                </button>
            </div>

            <div className="grid grid-cols-6 gap-3">
                {/* Asset */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Asset</label>
                    <div className="flex items-center gap-2 px-3 h-9 bg-input border border-border rounded-lg">
                        {activeExchange?.logoFile && (
                            <img src={activeExchange.logoFile} alt="" className="w-4 h-4 rounded-full" />
                        )}
                        <span className="text-sm font-medium">{asset}/USD</span>
                    </div>
                </div>

                {/* Long Exchange */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Long Exchange</label>
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <button className="w-full h-9 px-3 bg-input border border-border rounded-lg text-sm flex items-center justify-between hover:bg-accent transition-colors">
                                <span className={longExchange ? 'text-foreground' : 'text-muted-foreground'}>{exchangeLabel(longExchange)}</span>
                                <ChevronDown className="w-3 h-3 text-muted-foreground" />
                            </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="bg-card border-border min-w-[var(--radix-dropdown-menu-trigger-width)]">
                            {exchangeOptions.map(ex => (
                                <DropdownMenuItem
                                    key={ex.id}
                                    onClick={() => setLongExchange(ex.id)}
                                    className={`text-xs cursor-pointer ${longExchange === ex.id ? 'text-primary' : 'text-foreground'}`}
                                >
                                    {ex.label}
                                </DropdownMenuItem>
                            ))}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>

                {/* Short Exchange */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Short Exchange</label>
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <button className="w-full h-9 px-3 bg-input border border-border rounded-lg text-sm flex items-center justify-between hover:bg-accent transition-colors">
                                <span className={shortExchange ? 'text-foreground' : 'text-muted-foreground'}>{exchangeLabel(shortExchange)}</span>
                                <ChevronDown className="w-3 h-3 text-muted-foreground" />
                            </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="bg-card border-border min-w-[var(--radix-dropdown-menu-trigger-width)]">
                            {exchangeOptions.map(ex => (
                                <DropdownMenuItem
                                    key={ex.id}
                                    onClick={() => setShortExchange(ex.id)}
                                    className={`text-xs cursor-pointer ${shortExchange === ex.id ? 'text-primary' : 'text-foreground'}`}
                                >
                                    {ex.label}
                                </DropdownMenuItem>
                            ))}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>

                {/* Size */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Size</label>
                    <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                        <Input
                            type="number"
                            value={size}
                            onChange={(e) => setSize(e.target.value)}
                            placeholder="10000"
                            className="h-9 text-sm text-right pl-6 bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                    </div>
                </div>

                {/* Stop Loss */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Stop Loss</label>
                    <div className="relative">
                        <Input
                            type="number"
                            value={stopLoss}
                            onChange={(e) => setStopLoss(e.target.value)}
                            min={1}
                            max={50}
                            step={0.5}
                            className="h-9 text-sm text-right pr-6 bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">%</span>
                    </div>
                </div>

                {/* Deploy */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                    <Button
                        onClick={handleDeploy}
                        disabled={!isValid || isDeploying}
                        className="w-full h-9 bg-primary hover:bg-primary text-black text-sm font-medium disabled:bg-input disabled:text-muted-foreground"
                    >
                        {isDeploying ? 'Deploying...' : 'Deploy'}
                    </Button>
                </div>
            </div>
        </div>
    );
};

export default DNConfigurator;
