import { useEffect, useRef, ReactNode } from 'react';
import { X } from 'lucide-react';

// ========================================
// MODAL TYPES
// ========================================

export interface ModalProps {
    /** Whether the modal is open */
    isOpen: boolean;
    /** Callback to close the modal */
    onClose: () => void;
    /** Modal title */
    title: string;
    /** Optional subtitle */
    subtitle?: string;
    /** Modal content - can be any JSX */
    children: ReactNode;
    /** Optional footer with action buttons */
    footer?: ReactNode;
    /** Modal size variant */
    size?: 'sm' | 'md' | 'lg';
    /** Whether clicking backdrop closes modal */
    closeOnBackdrop?: boolean;
}

// ========================================
// INPUT COMPONENTS FOR USE IN MODAL
// ========================================

export interface ModalInputProps {
    label: string;
    value: string | number;
    onChange: (value: string) => void;
    placeholder?: string;
    type?: 'text' | 'number';
    suffix?: string;
    prefix?: string;
    disabled?: boolean;
    error?: string;
}

export const ModalInput = ({
    label,
    value,
    onChange,
    placeholder,
    type = 'text',
    suffix,
    prefix,
    disabled = false,
    error
}: ModalInputProps) => (
    <div className="flex flex-col gap-1.5">
        <label className="text-2xs text-muted-foreground font-medium">{label}</label>
        <div className={`flex items-center bg-input border rounded-lg px-3 py-2 transition-colors
            ${error ? 'border-short' : 'border-border hover:border-border-subtle focus-within:border-primary'}`}>
            {prefix && <span className="text-muted-foreground text-2xs mr-2">{prefix}</span>}
            <input
                type={type}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                placeholder={placeholder}
                disabled={disabled}
                className="flex-1 bg-transparent text-foreground text-xs outline-none placeholder:text-muted-foreground/50"
            />
            {suffix && <span className="text-muted-foreground text-2xs ml-2">{suffix}</span>}
        </div>
        {error && <span className="text-short text-3xs">{error}</span>}
    </div>
);

// ========================================
// SLIDER COMPONENT FOR USE IN MODAL
// ========================================

export interface ModalSliderProps {
    label: string;
    value: number;
    onChange: (value: number) => void;
    min: number;
    max: number;
    step?: number;
    suffix?: string;
    showValue?: boolean;
    marks?: number[];
    colorVariant?: 'brand' | 'long' | 'short';
}

export const ModalSlider = ({
    label,
    value,
    onChange,
    min,
    max,
    step = 1,
    suffix = '',
    showValue = true,
    marks,
    colorVariant = 'brand'
}: ModalSliderProps) => {
    const percentage = ((value - min) / (max - min)) * 100;

    const colorClasses = {
        brand: 'bg-primary',
        long: 'bg-long',
        short: 'bg-short'
    };

    return (
        <div className="flex flex-col gap-2">
            <div className="flex justify-between items-center">
                <label className="text-2xs text-muted-foreground font-medium">{label}</label>
                {showValue && (
                    <span className="text-xs text-foreground font-medium">
                        {value}{suffix}
                    </span>
                )}
            </div>
            <div className="relative">
                <input
                    type="range"
                    min={min}
                    max={max}
                    step={step}
                    value={value}
                    onChange={(e) => onChange(Number(e.target.value))}
                    className="w-full h-1.5 bg-accent rounded-full appearance-none cursor-pointer
                        [&::-webkit-slider-thumb]:appearance-none
                        [&::-webkit-slider-thumb]:w-3.5
                        [&::-webkit-slider-thumb]:h-3.5
                        [&::-webkit-slider-thumb]:rounded-full
                        [&::-webkit-slider-thumb]:bg-white
                        [&::-webkit-slider-thumb]:shadow-md
                        [&::-webkit-slider-thumb]:cursor-pointer
                        [&::-webkit-slider-thumb]:transition-transform
                        [&::-webkit-slider-thumb]:hover:scale-110"
                    style={{
                        background: `linear-gradient(to right, var(--color-${colorVariant === 'brand' ? 'brand-500' : colorVariant}) 0%, var(--color-${colorVariant === 'brand' ? 'brand-500' : colorVariant}) ${percentage}%, var(--color-bg-tertiary) ${percentage}%, var(--color-bg-tertiary) 100%)`
                    }}
                />
            </div>
            {marks && (
                <div className="flex justify-between mt-1">
                    {marks.map((mark) => (
                        <button
                            key={mark}
                            onClick={() => onChange(mark)}
                            className={`text-3xs px-1.5 py-0.5 rounded transition-colors
                                ${value === mark
                                    ? `${colorClasses[colorVariant]} text-black font-medium`
                                    : 'text-muted-foreground hover:text-foreground bg-accent hover:bg-accent'
                                }`}
                        >
                            {mark}{suffix}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

// ========================================
// DUAL INPUT (for TP/SL)
// ========================================

export interface ModalDualInputProps {
    label1: string;
    label2: string;
    value1: string;
    value2: string;
    onChange1: (value: string) => void;
    onChange2: (value: string) => void;
    placeholder1?: string;
    placeholder2?: string;
    color1?: 'long' | 'short' | 'default';
    color2?: 'long' | 'short' | 'default';
}

export const ModalDualInput = ({
    label1,
    label2,
    value1,
    value2,
    onChange1,
    onChange2,
    placeholder1,
    placeholder2,
    color1 = 'long',
    color2 = 'short'
}: ModalDualInputProps) => {
    const borderColors = {
        long: 'focus-within:border-long',
        short: 'focus-within:border-short',
        default: 'focus-within:border-primary'
    };

    return (
        <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
                <label className={`text-2xs font-medium ${color1 === 'long' ? 'text-long' : color1 === 'short' ? 'text-short' : 'text-muted-foreground'}`}>
                    {label1}
                </label>
                <div className={`flex items-center bg-input border border-border rounded-lg px-3 py-2 transition-colors hover:border-border-subtle ${borderColors[color1]}`}>
                    <input
                        type="number"
                        value={value1}
                        onChange={(e) => onChange1(e.target.value)}
                        placeholder={placeholder1}
                        className="flex-1 bg-transparent text-foreground text-xs outline-none placeholder:text-muted-foreground/50"
                    />
                </div>
            </div>
            <div className="flex flex-col gap-1.5">
                <label className={`text-2xs font-medium ${color2 === 'long' ? 'text-long' : color2 === 'short' ? 'text-short' : 'text-muted-foreground'}`}>
                    {label2}
                </label>
                <div className={`flex items-center bg-input border border-border rounded-lg px-3 py-2 transition-colors hover:border-border-subtle ${borderColors[color2]}`}>
                    <input
                        type="number"
                        value={value2}
                        onChange={(e) => onChange2(e.target.value)}
                        placeholder={placeholder2}
                        className="flex-1 bg-transparent text-foreground text-xs outline-none placeholder:text-muted-foreground/50"
                    />
                </div>
            </div>
        </div>
    );
};

// ========================================
// MAIN MODAL COMPONENT
// ========================================

const Modal = ({
    isOpen,
    onClose,
    title,
    subtitle,
    children,
    footer,
    size = 'md',
    closeOnBackdrop = true
}: ModalProps) => {
    const modalRef = useRef<HTMLDivElement>(null);

    // Close on Escape key
    useEffect(() => {
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && isOpen) {
                onClose();
            }
        };

        document.addEventListener('keydown', handleEscape);
        return () => document.removeEventListener('keydown', handleEscape);
    }, [isOpen, onClose]);

    // Prevent body scroll when modal is open
    useEffect(() => {
        if (isOpen) {
            document.body.style.overflow = 'hidden';
        } else {
            document.body.style.overflow = '';
        }
        return () => {
            document.body.style.overflow = '';
        };
    }, [isOpen]);

    if (!isOpen) return null;

    const sizeClasses = {
        sm: 'max-w-sm',
        md: 'max-w-md',
        lg: 'max-w-lg'
    };

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
            {/* Backdrop */}
            <div
                className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-fade-in"
                onClick={closeOnBackdrop ? onClose : undefined}
            />

            {/* Modal */}
            <div
                ref={modalRef}
                className={`relative ${sizeClasses[size]} w-full mx-4 bg-card border border-border rounded-xl shadow-2xl animate-scale-in`}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                    <div>
                        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
                        {subtitle && (
                            <p className="text-2xs text-muted-foreground mt-0.5">{subtitle}</p>
                        )}
                    </div>
                    <button
                        onClick={onClose}
                        className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>

                {/* Content */}
                <div className="px-4 py-4">
                    {children}
                </div>

                {/* Footer */}
                {footer && (
                    <div className="px-4 py-3 border-t border-border flex justify-end gap-2">
                        {footer}
                    </div>
                )}
            </div>
        </div>
    );
};

// ========================================
// BUTTON COMPONENTS FOR MODAL FOOTER
// ========================================

export const ModalButton = ({
    children,
    onClick,
    variant = 'secondary',
    disabled = false
}: {
    children: ReactNode;
    onClick: () => void;
    variant?: 'primary' | 'secondary' | 'long' | 'short';
    disabled?: boolean;
}) => {
    const variantClasses = {
        primary: 'bg-primary hover:bg-brand-400 text-black',
        secondary: 'bg-accent hover:bg-accent text-foreground',
        long: 'bg-long hover:bg-long-light text-black',
        short: 'bg-short hover:bg-short-light text-black'
    };

    return (
        <button
            onClick={onClick}
            disabled={disabled}
            className={`px-4 py-2 rounded-lg text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${variantClasses[variant]}`}
        >
            {children}
        </button>
    );
};

export default Modal;
