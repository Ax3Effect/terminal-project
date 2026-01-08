import { useState, useEffect } from 'react';
import type { ChangeEvent } from 'react';
import { Info } from 'lucide-react';
import { TICKER_DATA, EXCHANGE_ACCOUNTS } from '../../data/constants';
import Modal from '../ui/Modal';

interface TradeOrderFormProps {
    activeTicker?: typeof TICKER_DATA[0];
    activeExchange?: typeof EXCHANGE_ACCOUNTS[0];
}

const TradeOrderForm = ({
    activeTicker = TICKER_DATA[0],
    activeExchange = EXCHANGE_ACCOUNTS[0]
}: TradeOrderFormProps) => {
    // State
    const [marginMode, setMarginMode] = useState<'CROSS' | 'ISOLATED'>('CROSS');
    const [leverage, setLeverage] = useState(20);
    const [orderType, setOrderType] = useState('LIMIT');
    const [amountMode, setAmountMode] = useState<'USD' | 'ASSET'>('ASSET'); // Default to Asset (BTC)
    const [price, setPrice] = useState('86420.50');
    const [amount, setAmount] = useState('');
    const [sliderVal, setSliderVal] = useState(0);
    const [isLeverageModalOpen, setIsLeverageModalOpen] = useState(false);

    // Advanced Checks
    const [reduceOnly, setReduceOnly] = useState(false);
    const [postOnly, setPostOnly] = useState(false);
    const [tpSl, setTpSl] = useState(false);

    // TP/SL Values
    const [tpPrice, setTpPrice] = useState('');
    const [slPrice, setSlPrice] = useState('');

    // Derived Data
    const asset = activeTicker.pair.split('-')[0];
    const balance = parseFloat(
        (activeExchange.balance || '$0').replace(/,/g, '').replace('$', ''),
    );

    // Calculations
    const currentPrice = parseFloat(activeTicker.price.replace(/,/g, ''));
    // Strip commas from price state before parsing
    const executionPrice = orderType === 'MARKET' ? currentPrice : (parseFloat(price.replace(/,/g, '')) || currentPrice);

    const calculateOrderValue = () => {
        // Strip commas from amount state before parsing
        const amt = parseFloat(amount.replace(/,/g, '')) || 0;
        if (amountMode === 'USD') return amt;
        return amt * executionPrice;
    };

    const orderValue = calculateOrderValue();
    const marginRequired = orderValue / leverage;
    const estFees = orderValue * 0.0005;

    // Slider Logic
    useEffect(() => {
        if (sliderVal === 0) return;
        const maxOrderValue = balance * leverage * 0.99;
        const targetOrderValue = maxOrderValue * (sliderVal / 100);

        if (amountMode === 'USD') {
            setAmount(formatInput(targetOrderValue.toFixed(2)));
        } else {
            setAmount(formatInput((targetOrderValue / executionPrice).toFixed(6)));
        }
    }, [sliderVal, marginMode, leverage, balance, amountMode]);

    // Helper: Clean and format number with commas
    const formatInput = (val: string) => {
        // 1. Clean: remove all non-numeric chars except dot
        const clean = val.replace(/[^0-9.]/g, '');
        if (clean === '') return '';

        // 2. Prevent multiple dots
        const parts = clean.split('.');
        if (parts.length > 2) return val; // basic safeguard, return prev val or ignore? simplified: use first split

        // 3. Format Integer part with commas
        const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');

        // 4. Return formatted
        return parts.length > 1 ? `${intPart}.${parts[1]}` : intPart;
    };

    const handlePriceChange = (val: string) => {
        setPrice(formatInput(val));
    };

    const handleAmountChange = (val: string) => {
        setAmount(formatInput(val));
        setSliderVal(0);
    };

    const toggleMarginMode = () => {
        setMarginMode(prev => prev === 'CROSS' ? 'ISOLATED' : 'CROSS');
    };

    // Custom Slider Component
    const renderSlider = () => {
        const handleSliderChange = (e: ChangeEvent<HTMLInputElement>) => {
            setSliderVal(Number(e.target.value));
        };

        return (
            <div className="relative h-6 flex items-center mb-4 mt-2">
                {/* Track */}
                <div className="absolute w-full h-1.5 bg-bg-border rounded-full overflow-hidden">
                    <div
                        className="h-full bg-brand-500/50"
                        style={{ width: `${sliderVal}%` }}
                    />
                </div>

                {/* Ticks */}
                <div className="absolute w-full h-1.5 flex justify-between px-0.5 pointer-events-none">
                    {[0, 25, 50, 75, 100].map(tick => (
                        <div key={tick} className="w-[1px] h-full bg-black/50" />
                    ))}
                </div>

                {/* Input Range (Hidden default UI, used for interaction) */}
                <input
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={sliderVal}
                    onChange={handleSliderChange}
                    className="absolute w-full h-full opacity-0 cursor-pointer z-20"
                />

                {/* Custom Thumb */}
                <div
                    className="absolute h-4 w-4 bg-brand-500 rounded-full flex items-center justify-center shadow-lg pointer-events-none transition-all duration-75 z-10"
                    style={{ left: `calc(${sliderVal}% - 8px)` }}
                >
                    <div className="w-1.5 h-1.5  bg-bg-primary rounded-full" />
                </div>
            </div>
        );
    };

    return (
        <>
            <div className="h-full bg-bg-primary border border-border rounded-xl flex flex-col justify-between overflow-hidden   p-3">
                {/* TOP SECTION */}
                <div className="flex flex-col gap-4">
                    {/* 2. Margin Mode & Leverage */}
                    <div className="flex items-center justify-between">
                        <button
                            onClick={toggleMarginMode}
                            className="bg-bg-input hover:bg-white/10 text-white  text-2xs font-bold px-3 py-1.5 rounded-xl transition-colors border border-border active:scale-95"
                        >
                            {marginMode}
                        </button>

                        <button
                            onClick={() => setIsLeverageModalOpen(true)}
                            className="bg-bg-input hover:bg-white/10 text-white text-2xs font-bold px-3 py-1.5 rounded-xl transition-colors border border-border active:scale-95"
                        >
                            {leverage}x
                        </button>
                    </div>
                    {/* 1. Order Type Selector (Top) */}
                    <div className="flex bg-bg-primary border border-border rounded-xl p-1">
                        {['LIMIT', 'MARKET', 'STOP'].map(type => (
                            <button
                                key={type}
                                onClick={() => setOrderType(type)}
                                className={`flex-1 py-1.5 text-2xs font-bold rounded-xl transition-colors ${orderType === type ? 'bg-bg-input text-brand-400 shadow-sm' : 'text-text-muted hover:text-text-secondary'
                                    }`}
                            >
                                {type}
                            </button>
                        ))}
                    </div>
                    {/* 3. Available Balance */}
                    <div className="flex justify-between items-center  text-2xs text-text-secondary px-1">
                        <div className="flex items-center gap-1">
                            <span>Available</span>
                            <Info className="w-2.5 h-2.5 text-text-tertiary" />
                        </div>
                        <span className="text-white font-medium  ">{activeExchange.balance}</span>
                    </div>

                    {/* 4. Inputs */}
                    <div className="space-y-3">
                        {/* Price Input */}
                        {orderType !== 'MARKET' && (
                            <div className="space-y-1">
                                <div className="flex justify-between  text-2xs text-text-muted px-1">
                                    <span>Price</span>
                                    <span className="cursor-pointer hover:text-brand-400 decoration-dotted underline">Last</span>
                                </div>
                                <div className="relative group">
                                    <input
                                        type="text"
                                        value={price}
                                        onChange={e => handlePriceChange(e.target.value)}
                                        className="w-full bg-bg-primary border border-border group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right   font-bold text-sm text-white focus:outline-none focus:border-border-500 transition-colors"
                                        placeholder="0.00"
                                    />
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2  text-2xs text-text-tertiary font-bold">USD</span>
                                </div>
                            </div>
                        )}

                        {/* Amount Input */}
                        <div className="space-y-1">
                            <div className="flex justify-between  text-2xs text-text-muted px-1">
                                <span>Amount</span>
                                <div className="flex gap-2">
                                    <span
                                        className={`cursor-pointer hover:text-white ${amountMode === 'ASSET' ? 'text-brand-400 font-bold' : ''}`}
                                        onClick={() => setAmountMode('ASSET')}
                                    >
                                        {asset}
                                    </span>
                                    <span
                                        className={`cursor-pointer hover:text-white ${amountMode === 'USD' ? 'text-brand-400 font-bold' : ''}`}
                                        onClick={() => setAmountMode('USD')}
                                    >
                                        USD
                                    </span>
                                </div>
                            </div>
                            <div className="relative group">
                                <input
                                    type="text"
                                    value={amount}
                                    onChange={e => handleAmountChange(e.target.value)}
                                    className="w-full bg-bg-primary border border-border group-hover:border-white/20 rounded-xl px-3 py-2.5 text-right   font-bold text-sm text-white focus:outline-none focus:border-border-500 transition-colors"
                                    placeholder="0.00"
                                />
                                <span className="absolute left-3 top-1/2 -translate-y-1/2  text-2xs text-text-tertiary font-bold">
                                    {amountMode === 'USD' ? 'USD' : asset}
                                </span>
                            </div>
                        </div>
                    </div>

                    {/* 5. Custom Slider */}
                    {renderSlider()}

                    {/* 6. Additional Options (Checkboxes) */}
                    <div className="flex items-center justify-between py-1 border-t border-border border-b">
                        <div className="flex items-center gap-4">
                            <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                <input type="checkbox" checked={reduceOnly} onChange={() => setReduceOnly(!reduceOnly)} className="peer sr-only" />
                                <div className="w-3 h-3 border border-gray-600 rounded-[2px] peer-checked:bg-brand-500 peer-checked:border-border-500 transition-colors flex items-center justify-center">
                                    <span className="opacity-0 peer-checked:opacity-100 text-[8px] text-black font-bold">✓</span>
                                </div>
                                <span className=" text-2xs text-text-secondary group-hover:text-gray-300">Reduce Only</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                                <input type="checkbox" checked={postOnly} onChange={() => setPostOnly(!postOnly)} className="peer sr-only" />
                                <div className="w-3 h-3 border border-gray-600 rounded-[2px] peer-checked:bg-brand-500 peer-checked:border-border-500 transition-colors flex items-center justify-center">
                                    <span className="opacity-0 peer-checked:opacity-100 text-[8px] text-black font-bold">✓</span>
                                </div>
                                <span className=" text-2xs text-text-secondary group-hover:text-gray-300">Post Only</span>
                            </label>
                        </div>
                        <label className="flex items-center gap-2 cursor-pointer group select-none relative">
                            <input type="checkbox" checked={tpSl} onChange={() => setTpSl(!tpSl)} className="peer sr-only" />
                            <div className="w-3 h-3 border border-gray-600 rounded-[2px] peer-checked:bg-brand-500 peer-checked:border-border-500 transition-colors flex items-center justify-center">
                                <span className="opacity-0 peer-checked:opacity-100 text-[8px] text-black font-bold">✓</span>
                            </div>
                            <span className=" text-2xs text-text-secondary group-hover:text-gray-300">TP/SL</span>
                        </label>
                    </div>

                    {/* TP/SL Inputs (Conditional) */}
                    {tpSl && (
                        <div className="grid grid-cols-2 gap-3 animate-in fade-in slide-in-from-top-2 duration-200">
                            <div className="space-y-1">
                                <span className=" text-2xs text-long font-bold px-1">Take Profit</span>
                                <div className="relative">
                                    <input
                                        type="text"
                                        value={tpPrice}
                                        onChange={e => setTpPrice(e.target.value)}
                                        className="w-full bg-bg-primary border border-border rounded-xl px-2 py-1.5 text-right   text-xs text-white focus:outline-none focus:border-long placeholder-gray-700"
                                        placeholder="Price"
                                    />
                                </div>
                            </div>
                            <div className="space-y-1">
                                <span className=" text-2xs text-short font-bold px-1">Stop Loss</span>
                                <div className="relative">
                                    <input
                                        type="text"
                                        value={slPrice}
                                        onChange={e => setSlPrice(e.target.value)}
                                        className="w-full bg-bg-primary border border-border rounded-xl px-2 py-1.5 text-right   text-xs text-white focus:outline-none focus:border-short placeholder-gray-700"
                                        placeholder="Price"
                                    />
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* BOTTOM SECTION */}
                <div className="flex flex-col gap-3 mt-4">
                    {/* Summary Stats */}
                    <div className="bg-bg-input rounded-xl p-3 space-y-2 border border-border">
                        <div className="flex justify-between  text-2xs">
                            <span className="text-text-muted">Order Value</span>
                            <span className="text-white font-bold  ">${orderValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                        <div className="flex justify-between  text-2xs">
                            <span className="text-text-muted">Margin Required</span>
                            <span className="text-white font-bold  ">${marginRequired.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                        <div className="flex justify-between  text-2xs">
                            <span className="text-text-muted">Available After</span>
                            <span className="text-white font-bold  ">${(balance - marginRequired - estFees).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                    </div>

                    {/* Buy / Sell Buttons */}
                    <div className="grid grid-cols-2 gap-3">
                        <button
                            disabled={orderValue === 0 || orderValue > balance * leverage}
                            className="py-3.5 rounded-xl font-bold text-sm text-black transition-all active:scale-[0.98] shadow-lg flex items-center justify-center gap-2 bg-long hover:bg-long-light disabled:bg-long/50 disabled:cursor-not-allowed disabled:shadow-none"
                        >
                            BUY / LONG
                        </button>
                        <button
                            disabled={orderValue === 0 || orderValue > balance * leverage}
                            className="py-3.5 rounded-xl font-bold text-sm text-black transition-all active:scale-[0.98] shadow-lg flex items-center justify-center gap-2 bg-short hover:bg-red-400 disabled:bg-short/50 disabled:cursor-not-allowed disabled:shadow-none"
                        >
                            SELL / SHORT
                        </button>
                    </div>
                </div>
            </div>
            < Modal
                isOpen={isLeverageModalOpen}
                onClose={() => setIsLeverageModalOpen(false)}
                title="Adjust Leverage"
                width="max-w-sm"
            >
                <div className="flex flex-col gap-6">
                    {/* Current Value Display */}
                    <div className="flex items-center justify-between">
                        <span className="text-text-muted text-sm">Current Leverage</span>
                        <span className="text-3xl font-bold text-brand-400">{leverage}x</span>
                    </div>

                    {/* Slider */}
                    <div className="relative h-8 flex items-center">
                        <div className="absolute w-full h-2 bg-bg-tertiary rounded-full overflow-hidden">
                            <div
                                className="h-full bg-gradient-to-r from-brand-500 to-brand-400"
                                style={{ width: `${(leverage / 125) * 100}%` }}
                            />
                        </div>
                        <input
                            type="range"
                            min="1"
                            max="125"
                            step="1"
                            value={leverage}
                            onChange={(e) => setLeverage(Number(e.target.value))}
                            className="absolute w-full h-full opacity-0 cursor-pointer"
                        />
                        <div
                            className="absolute h-6 w-6 bg-white rounded-full shadow-lg border-2 border-brand-500 pointer-events-none flex items-center justify-center transition-all"
                            style={{ left: `calc(${(leverage / 125) * 100}% - 12px)` }}
                        >
                            <div className="w-1.5 h-1.5 rounded-full bg-brand-500" />
                        </div>
                    </div>

                    {/* Presets */}
                    <div className="grid grid-cols-5 gap-2">
                        {[5, 10, 25, 50, 100].map(val => (
                            <button
                                key={val}
                                onClick={() => setLeverage(val)}
                                className={`py-1.5 rounded-xl text-xs font-bold transition-all ${leverage === val
                                    ? 'bg-brand-500 text-black shadow-lg shadow-brand-500/20'
                                    : 'bg-bg-input text-text-muted hover:bg-bg-hover hover:text-white'
                                    }`}
                            >
                                {val}x
                            </button>
                        ))}
                    </div>

                    {/* Info */}
                    <div className="bg-brand-500/10 border border-brand-500/20 rounded-xl p-3 flex items-start gap-3">
                        <Info className="w-4 h-4 text-brand-400 shrink-0 mt-0.5" />
                        <div className="space-y-1">
                            <p className="text-xs text-brand-300 font-bold">Max Leverage: 125x</p>
                            <p className="text-[10px] text-brand-400/80 leading-relaxed">
                                High leverage increases liquidation risk. Always manage your risk exposure carefully.
                            </p>
                        </div>
                    </div>

                    {/* Confirm Button */}
                    <button
                        onClick={() => setIsLeverageModalOpen(false)}
                        className="w-full py-3 bg-brand-500 hover:bg-brand-400 text-black font-bold rounded-xl transition-all active:scale-[0.98]"
                    >
                        Confirm
                    </button>
                </div>
            </Modal >
            )

        </>
    )
}
export default TradeOrderForm;
