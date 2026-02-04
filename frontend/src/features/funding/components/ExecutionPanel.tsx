import { useState } from 'react';
import { Info, Activity } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ArbOpportunity } from '../types';
import { formatApr, formatLeverage } from '../utils';
import AmountSlider from './AmountSlider';

interface ExecutionPanelProps {
    selectedOpp: ArbOpportunity | undefined;
    onAmountChange?: (amount: number) => void;
}

const ExecutionPanel = ({ selectedOpp, onAmountChange }: ExecutionPanelProps) => {
    const [amounts, setAmounts] = useState<Record<string, string>>({});
    const [sliderVal, setSliderVal] = useState<Record<string, number>>({});
    const [orderType, setOrderType] = useState<Record<string, 'LIMIT' | 'MARKET'>>({});

    const handleAmountChange = (id: string, value: string) => {
        setAmounts((prev) => ({ ...prev, [id]: value }));
        setSliderVal((prev) => ({ ...prev, [id]: 0 }));
        onAmountChange?.(Number(value) || 0);
    };

    const handleSliderChange = (id: string, val: number) => {
        setSliderVal((prev) => ({ ...prev, [id]: val }));
        setAmounts((prev) => ({ ...prev, [id]: '' }));
    };

    const handleOrderTypeChange = (id: string, type: 'LIMIT' | 'MARKET') => {
        setOrderType((prev) => ({ ...prev, [id]: type }));
    };

    if (!selectedOpp) {
        return (
            <div className="w-[320px] shrink-0 h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden">
                <div className="flex-1 overflow-auto p-3">
                    <div className="h-full flex flex-col items-center justify-center text-center text-muted-foreground py-12">
                        <div className="w-12 h-12 rounded-full bg-input flex items-center justify-center mb-4">
                            <Activity className="w-6 h-6 opacity-50" />
                        </div>
                        <h4 className="font-medium text-foreground mb-1">No Opportunity Selected</h4>
                        <p className="text-xs">Select a funding spread from the table.</p>
                    </div>
                </div>
            </div>
        );
    }

    const currentOrderType = orderType[selectedOpp.id] || 'MARKET';
    const currentAmount = Number(amounts[selectedOpp.id] || 0);
    const currentSlider = sliderVal[selectedOpp.id] || 0;

    return (
        <div className="w-[320px] shrink-0 h-full bg-card border border-none rounded-xl flex flex-col overflow-hidden">
            <div className="flex-1 overflow-auto p-3">
                <div className="flex flex-col gap-3">
                    {/* Asset Info Header */}
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            <span className="text-lg font-bold text-white">{selectedOpp.asset}</span>
                            <span className="text-2xs font-bold text-primary bg-primary/10 px-1.5 py-0.5 rounded border border-primary/20">
                                {formatApr(selectedOpp.funding.rYear)} APR
                            </span>
                        </div>
                        <span className="text-2xs text-muted-foreground">Delta Neutral</span>
                    </div>

                    {/* Order Type Selector */}
                    <div className="flex bg-card border border-border rounded-xl p-1">
                        {(['LIMIT', 'MARKET'] as const).map((type) => (
                            <Button
                                key={type}
                                onClick={() => handleOrderTypeChange(selectedOpp.id, type)}
                                variant={currentOrderType === type ? 'secondary' : 'ghost'}
                                className={`flex-1 py-1.5 text-2xs font-bold rounded-xl ${
                                    currentOrderType === type
                                        ? 'text-primary'
                                        : 'text-muted-foreground hover:text-foreground'
                                }`}
                            >
                                {type}
                            </Button>
                        ))}
                    </div>

                    {/* Leverage Info */}
                    <div className="flex justify-between items-center text-2xs text-foreground px-1">
                        <div className="flex items-center gap-1">
                            <span>Leverage</span>
                            <Info className="w-2.5 h-2.5 text-muted-foreground" />
                        </div>
                        <div className="flex items-center gap-2">
                            <span className="text-long font-medium">
                                Long {formatLeverage(selectedOpp.maxLevLong)}
                            </span>
                            <span className="text-muted-foreground">/</span>
                            <span className="text-short font-medium">
                                Short {formatLeverage(selectedOpp.maxLevShort)}
                            </span>
                        </div>
                    </div>

                    {/* Inputs */}
                    <div className="space-y-3">
                        {currentOrderType === 'LIMIT' && (
                            <div className="space-y-1">
                                <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                    <span>Price</span>
                                    <span className="cursor-pointer hover:text-primary decoration-dotted underline">
                                        Last
                                    </span>
                                </div>
                                <div className="relative group">
                                    <Input
                                        type="text"
                                        className="h-11 border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus:outline-none focus:border-primary transition-colors"
                                        placeholder="0.00"
                                    />
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">
                                        USD
                                    </span>
                                </div>
                            </div>
                        )}

                        {/* Amount Input */}
                        <div className="space-y-1">
                            <div className="flex justify-between text-2xs text-muted-foreground px-1">
                                <span>Amount</span>
                                <span className="cursor-pointer hover:text-white text-primary font-bold">
                                    USDC
                                </span>
                            </div>
                            <div className="relative group">
                                <Input
                                    type="text"
                                    value={amounts[selectedOpp.id] || ''}
                                    onChange={(e) => handleAmountChange(selectedOpp.id, e.target.value)}
                                    className="h-11 border-input group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right font-bold text-sm text-white focus:outline-none focus:border-primary transition-colors"
                                    placeholder="0.00"
                                />
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-2xs text-muted-foreground font-bold">
                                    USDC
                                </span>
                            </div>
                        </div>
                    </div>

                    {/* Slider */}
                    <AmountSlider
                        value={currentSlider}
                        onChange={(val) => handleSliderChange(selectedOpp.id, val)}
                    />

                    {/* Summary Stats */}
                    <div className="flex flex-col gap-3 mt-4">
                        <div className="bg-input rounded-xl p-3 space-y-2 border border-border">
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Est. Monthly Yield</span>
                                <span className="text-primary font-bold">
                                    +${((currentAmount * (selectedOpp.funding.rYear / 100)) / 12).toFixed(2)}
                                </span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Margin Required</span>
                                <span className="text-white font-bold">${currentAmount.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between text-2xs">
                                <span className="text-muted-foreground">Est. Fees (0.05%)</span>
                                <span className="text-foreground font-medium">
                                    ${(currentAmount * 0.0005).toFixed(2)}
                                </span>
                            </div>
                            <div className="flex justify-between text-2xs pt-2 border-t border-border mt-2">
                                <span className="text-muted-foreground">Exchanges</span>
                                <div className="flex gap-2">
                                    <span className="text-long font-medium">
                                        {selectedOpp.longEx.split(' ')[0]}
                                    </span>
                                    <span className="text-muted-foreground">/</span>
                                    <span className="text-short font-medium">
                                        {selectedOpp.shortEx.split(' ')[0]}
                                    </span>
                                </div>
                            </div>
                        </div>

                        {/* Execute Button */}
                        <Button className="py-3.5 rounded-xl font-medium text-sm text-black transition-all active:scale-[0.98] shadow-lg flex items-center justify-center gap-2 bg-primary hover:bg-primary/80 disabled:bg-primary/50 disabled:cursor-not-allowed disabled:shadow-none">
                            Deploy Strategy
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default ExecutionPanel;
