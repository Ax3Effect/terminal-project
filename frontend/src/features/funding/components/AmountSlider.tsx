interface AmountSliderProps {
    value: number;
    onChange: (val: number) => void;
}

const TICKS = [0, 25, 50, 75, 100];

const AmountSlider = ({ value, onChange }: AmountSliderProps) => {
    return (
        <div className="mb-4 mt-2">
            <div className="relative h-6 flex items-center">
                {/* Track */}
                <div className="absolute w-full h-1.5 bg-border rounded-full overflow-hidden">
                    <div
                        className="h-full transition-all duration-75 bg-primary/50"
                        style={{ width: `${value}%` }}
                    />
                </div>

                {/* Ticks */}
                <div className="absolute w-full h-1.5 flex justify-between px-0.5 pointer-events-none">
                    {TICKS.map((tick) => (
                        <div
                            key={tick}
                            className={`w-[2px] h-full ${value >= tick ? 'bg-primary' : 'bg-black/50'}`}
                        />
                    ))}
                </div>

                {/* Input Range */}
                <input
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={value}
                    onChange={(e) => onChange(Number(e.target.value))}
                    className="absolute w-full h-full opacity-0 cursor-pointer z-20"
                />

                {/* Custom Thumb */}
                <div
                    className="absolute h-4 w-4 rounded-full flex items-center justify-center shadow-lg pointer-events-none transition-all duration-75 z-10 bg-primary"
                    style={{ left: `calc(${value}% - 8px)` }}
                >
                    <div className="w-1.5 h-1.5 bg-card rounded-full" />
                </div>
            </div>

            {/* Percentage Labels */}
            <div className="flex justify-between mt-1 px-0.5">
                {TICKS.map((tick) => (
                    <button
                        key={tick}
                        onClick={() => onChange(tick)}
                        className={`text-3xs font-medium transition-colors ${
                            value === tick
                                ? 'text-primary'
                                : 'text-muted-foreground hover:text-foreground'
                        }`}
                    >
                        {tick}%
                    </button>
                ))}
            </div>
        </div>
    );
};

export default AmountSlider;
