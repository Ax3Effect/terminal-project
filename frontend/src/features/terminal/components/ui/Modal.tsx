import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    title?: ReactNode;
    children: ReactNode;
    width?: string; // e.g. 'max-w-md', 'max-w-xl', 'w-[500px]'
    className?: string;
}

const Modal = ({
    isOpen,
    onClose,
    title,
    children,
    width = 'max-w-lg',
    className = ''
}: ModalProps) => {
    // Close on Escape key
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };
        if (isOpen) {
            window.addEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'hidden'; // Lock scroll
        }
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            document.body.style.overflow = 'unset'; // Unlock scroll
        };
    }, [isOpen, onClose]);

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            {/* Backdrop */}
            <div
                className="absolute inset-0 bg-black/60 backdrop-blur-[2px] animate-in fade-in duration-200"
                onClick={onClose}
            />

            {/* Modal Content */}
            <div
                className={`
                    relative z-[101] w-full ${width} 
                    bg-bg-dropdown border border-border rounded-xl shadow-2xl 
                    flex flex-col max-h-[90vh] overflow-hidden
                    animate-in fade-in zoom-in-95 slide-in-from-bottom-2 duration-200
                    ${className}
                `}
                role="dialog"
                aria-modal="true"
            >
                {/* Header */}
                <div className="flex items-center justify-between px-5 py-4 border-b border-border bg-bg-dropdown shrink-0">
                    <div className="text-lg font-bold text-text-primary tracking-wide">
                        {title}
                    </div>

                    <button
                        onClick={onClose}
                        className="p-1.5 rounded-md text-text-muted hover:text-white hover:bg-bg-hover transition-colors group"
                        aria-label="Close modal"
                    >
                        <X className="w-5 h-5 transition-transform group-hover:rotate-90 group-active:scale-95" />
                    </button>
                </div>

                {/* Body */}
                <div className="p-5 overflow-y-auto custom-scrollbar">
                    {children}
                </div>
            </div>
        </div>
    );
};

export default Modal;
