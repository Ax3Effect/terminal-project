import { useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ExchangeAccount } from '../../../types/types';

interface MMConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair: string };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
}

const MMConfigurator = ({ activeTicker, activeExchange, onClose }: MMConfiguratorProps) => {
    const [asset] = useState(activeTicker?.pair?.split('/')[0] || 'BTC');
    const [spreadPercent, setSpreadPercent] = useState('0.1');
    const [orderSize, setOrderSize] = useState('');
    const [levels, setLevels] = useState('3');
    const [isDeploying, setIsDeploying] = useState(false);

    const handleDeploy = async () => {
        setIsDeploying(true);
        // TODO: Implement actual deploy logic
        console.log('Deploying MM strategy:', { asset, spreadPercent, orderSize, levels });
        setTimeout(() => {
            setIsDeploying(false);
            onClose();
        }, 1000);
    };

    const isValid = asset && spreadPercent && orderSize && levels && parseFloat(spreadPercent) > 0;

    return (
        <div className="p-4">
            <div className="flex items-center justify-between mb-4">
                <div>
                    <h3 className="text-sm font-medium text-foreground">Market Making</h3>
                    <p className="text-2xs text-muted-foreground">Provide liquidity with bid/ask spread</p>
                </div>
                <button
                    onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground"
                >
                    <X className="w-4 h-4" />
                </button>
            </div>

            <div className="grid grid-cols-5 gap-3">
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

                {/* Spread % */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Spread %</label>
                    <div className="relative">
                        <Input
                            type="number"
                            value={spreadPercent}
                            onChange={(e) => setSpreadPercent(e.target.value)}
                            step={0.01}
                            min={0.01}
                            placeholder="0.1"
                            className="h-9 text-sm text-right pr-6 bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">%</span>
                    </div>
                </div>

                {/* Order Size */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Order Size</label>
                    <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground">$</span>
                        <Input
                            type="number"
                            value={orderSize}
                            onChange={(e) => setOrderSize(e.target.value)}
                            placeholder="1000"
                            className="h-9 text-sm text-right pl-6 bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                    </div>
                </div>

                {/* Levels */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Levels</label>
                    <Input
                        type="number"
                        value={levels}
                        onChange={(e) => setLevels(e.target.value)}
                        min={1}
                        max={10}
                        className="h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                </div>

                {/* Deploy */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                    <Button
                        onClick={handleDeploy}
                        disabled={!isValid || isDeploying}
                        className="w-full h-9 bg-primary hover:bg-brand-600 text-black text-sm font-medium disabled:bg-input disabled:text-muted-foreground"
                    >
                        {isDeploying ? 'Deploying...' : 'Deploy'}
                    </Button>
                </div>
            </div>
        </div>
    );
};

export default MMConfigurator;
