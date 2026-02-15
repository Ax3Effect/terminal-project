import { useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OpenAPI } from '@/client';
import type { ExchangeAccount } from '../../../types/types';

interface AvellanedaConfiguratorProps {
    credentialId?: string | null;
    activeTicker?: { pair: string };
    activeExchange?: ExchangeAccount;
    onClose: () => void;
}

const requestWithAuth = async <T,>(
    path: string,
    options: { method?: 'POST' | 'GET'; body?: unknown } = {},
): Promise<T> => {
    const token =
        typeof OpenAPI.TOKEN === 'function'
            ? await OpenAPI.TOKEN({ method: options.method ?? 'GET', url: path })
            : OpenAPI.TOKEN;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (options.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${OpenAPI.BASE}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (!response.ok) {
        const err = await response.json().catch(() => null);
        throw new Error(err?.detail ?? `Request failed with ${response.status}`);
    }
    return response.json() as Promise<T>;
};

const AvellanedaConfigurator = ({
    credentialId,
    activeTicker,
    activeExchange,
    onClose,
}: AvellanedaConfiguratorProps) => {
    const [asset] = useState(activeTicker?.pair?.split('/')[0] || 'BTC');
    const [orderSize, setOrderSize] = useState('');
    const [maxPosition, setMaxPosition] = useState('');
    const [gamma, setGamma] = useState('0.1');
    const [cooldown, setCooldown] = useState('5');
    const [isDeploying, setIsDeploying] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const gammaNum = parseFloat(gamma);
    const isValid =
        credentialId &&
        activeTicker?.pair &&
        orderSize &&
        parseFloat(orderSize) > 0 &&
        maxPosition &&
        parseFloat(maxPosition) > 0 &&
        gammaNum >= 0.01 &&
        gammaNum <= 10 &&
        parseFloat(cooldown) >= 1;

    const handleDeploy = async () => {
        if (!isValid) return;
        setIsDeploying(true);
        setError(null);

        const market = activeTicker!.pair.replace('/', '-');
        const payload = {
            name: `Avellaneda MM ${market}`,
            exchange_slug: activeExchange?.id || 'extended',
            credential_id: credentialId,
            strategy_type: 'avellaneda',
            config: {
                market,
                order_size: orderSize,
                max_position: maxPosition,
                gamma,
                min_spread_bps: '5',
                post_only: true,
                cooldown_seconds: parseFloat(cooldown),
            },
        };

        try {
            const strategy = await requestWithAuth<{ id: string }>('/api/v1/strategies', {
                method: 'POST',
                body: payload,
            });
            await requestWithAuth(`/api/v1/strategies/${strategy.id}/start`, {
                method: 'POST',
            });
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Deploy failed');
        } finally {
            setIsDeploying(false);
        }
    };

    return (
        <div className="p-4">
            <div className="flex items-center justify-between mb-4">
                <div>
                    <h3 className="text-sm font-medium text-foreground">Avellaneda-Stoikov</h3>
                    <p className="text-2xs text-muted-foreground">Adaptive market making with inventory risk</p>
                </div>
                <button
                    onClick={onClose}
                    className="p-1.5 hover:bg-accent rounded-lg transition-colors text-muted-foreground hover:text-foreground"
                >
                    <X className="w-4 h-4" />
                </button>
            </div>

            {error && (
                <div className="mb-3 px-3 py-2 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg">
                    {error}
                </div>
            )}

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

                {/* Order Size */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Order Size</label>
                    <Input
                        type="number"
                        value={orderSize}
                        onChange={(e) => setOrderSize(e.target.value)}
                        placeholder="0.01"
                        step="any"
                        min={0}
                        className="h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                    <p className="text-[10px] leading-tight text-muted-foreground/60">Per-side qty in base asset</p>
                </div>

                {/* Max Position */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Max Position</label>
                    <Input
                        type="number"
                        value={maxPosition}
                        onChange={(e) => setMaxPosition(e.target.value)}
                        placeholder="0.1"
                        step="any"
                        min={0}
                        className="h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                    <p className="text-[10px] leading-tight text-muted-foreground/60">Stops adding at 90% of limit</p>
                </div>

                {/* Gamma */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Gamma</label>
                    <Input
                        type="number"
                        value={gamma}
                        onChange={(e) => setGamma(e.target.value)}
                        placeholder="0.1"
                        step="0.01"
                        min={0.01}
                        max={10}
                        className="h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                    <p className="text-[10px] leading-tight text-muted-foreground/60">Risk aversion. Low (0.01) = tight spread, high (1+) = wide &amp; safe</p>
                </div>

                {/* Cooldown */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase">Cooldown (s)</label>
                    <Input
                        type="number"
                        value={cooldown}
                        onChange={(e) => setCooldown(e.target.value)}
                        placeholder="5"
                        step="1"
                        min={1}
                        className="h-9 text-sm text-right bg-input border-border [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                    <p className="text-[10px] leading-tight text-muted-foreground/60">Requote interval. 3-5s active, 10-30s passive</p>
                </div>

                {/* Deploy */}
                <div className="space-y-1.5">
                    <label className="text-2xs text-muted-foreground uppercase invisible">Action</label>
                    <Button
                        onClick={handleDeploy}
                        disabled={!isValid || isDeploying}
                        className="w-full h-9 bg-primary hover:bg-primary text-black text-sm font-medium disabled:bg-input disabled:text-muted-foreground"
                    >
                        {isDeploying ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                            'Deploy'
                        )}
                    </Button>
                </div>
            </div>

            {!credentialId && (
                <p className="mt-2 text-2xs text-amber-400">Connect exchange credentials to deploy</p>
            )}
        </div>
    );
};

export default AvellanedaConfigurator;
