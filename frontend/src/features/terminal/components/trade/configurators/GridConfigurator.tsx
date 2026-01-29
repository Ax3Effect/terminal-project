import { useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ExchangeAccount } from '../../../types/types';

interface GridConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair: string };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
}

const GridConfigurator = ({ activeTicker, activeExchange, onClose }: GridConfiguratorProps) => {
    const [asset] = useState(activeTicker?.pair?.split('/')[0] || 'BTC');
    const [priceMin, setPriceMin] = useState('');
    const [priceMax, setPriceMax] = useState('');
    const [gridCount, setGridCount] = useState('10');
    const [amount, setAmount] = useState('');
    const [isDeploying, setIsDeploying] = useState(false);

    const handleDeploy = async () => {
        setIsDeploying(true);
        // TODO: Implement actual deploy logic
        console.log('Deploying Grid strategy:', { asset, priceMin, priceMax, gridCount, amount });
        setTimeout(() => {
            setIsDeploying(false);
            onClose();
        }, 1000);
    };

    const isValid = asset && priceMin && priceMax && gridCount && amount && parseFloat(priceMin) < parseFloat(priceMax);

    return (
        <div className="p-4">
            <div className="flex items-center justify-between mb-4">
                <div>
                    <h3 className="text-sm font-medium text-text-primary">Grid Strategy</h3>
                    <p className="text-2xs text-text-muted">Place orders at fixed price intervals</p>
                </div>
                <button
                    onClick={onClose}
                    className="p-1.5 hover:bg-bg-hover rounded-lg transition-colors text-text-muted hover:text-text-primary"
                >
                    <X className="w-4 h-4" />
                </button>
            </div>

            <div className="grid grid-cols-6 gap-3">
                {/* Asset */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-text-muted uppercase">Asset</label>
                    <div className="flex items-center gap-2 px-3 h-9 bg-bg-input border border-border rounded-lg">
                        {activeExchange?.logoFile && (
                            <img src={activeExchange.logoFile} alt="" className="w-4 h-4 rounded-full" />
                        )}
                        <span className="text-sm font-medium">{asset}/USD</span>
                    </div>
                </div>

                {/* Price Min */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-text-muted uppercase">Price Min</label>
                    <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-text-muted">$</span>
                        <Input
                            type="number"
                            value={priceMin}
                            onChange={(e) => setPriceMin(e.target.value)}
                            placeholder="0.00"
                            className="h-9 text-sm text-right pl-6 bg-bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                    </div>
                </div>

                {/* Price Max */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-text-muted uppercase">Price Max</label>
                    <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-text-muted">$</span>
                        <Input
                            type="number"
                            value={priceMax}
                            onChange={(e) => setPriceMax(e.target.value)}
                            placeholder="0.00"
                            className="h-9 text-sm text-right pl-6 bg-bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                    </div>
                </div>

                {/* Grid Count */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-text-muted uppercase">Grid Count</label>
                    <Input
                        type="number"
                        value={gridCount}
                        onChange={(e) => setGridCount(e.target.value)}
                        min={2}
                        max={100}
                        className="h-9 text-sm text-right bg-bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                </div>

                {/* Amount */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-text-muted uppercase">Total Amount</label>
                    <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-text-muted">$</span>
                        <Input
                            type="number"
                            value={amount}
                            onChange={(e) => setAmount(e.target.value)}
                            placeholder="0.00"
                            className="h-9 text-sm text-right pl-6 bg-bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                    </div>
                </div>

                {/* Deploy */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-text-muted uppercase invisible">Action</label>
                    <Button
                        onClick={handleDeploy}
                        disabled={!isValid || isDeploying}
                        className="w-full h-9 bg-brand-500 hover:bg-brand-600 text-black text-sm font-medium disabled:bg-bg-input disabled:text-text-muted"
                    >
                        {isDeploying ? 'Deploying...' : 'Deploy'}
                    </Button>
                </div>
            </div>
        </div>
    );
};

export default GridConfigurator;
