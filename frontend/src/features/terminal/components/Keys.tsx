import { useState, useEffect, useMemo, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
    Key,
    Plus,
    Trash2,
    CheckCircle,
    XCircle,
    Eye,
    EyeOff,
    AlertTriangle,
    RefreshCw,
    ExternalLink,
    ChevronRight,
    ChevronDown,
    Settings,
    Wallet,
    Pencil,
    Check,
    X
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { useExchangeConfigs } from '../hooks/useExchangeConfigs';
import { fetchWithAuth } from '../utils/requestWithAuth';
import { showTerminalError, showTerminalSuccess } from '../utils/terminalToast';

// Types for API Keys
interface ExchangeCredential {
    id: string;
    exchange_id: string;
    exchange_slug: string;
    label: string | null;
    api_key_hint: string | null;
    last_validated_at: string | null;
    validation_status?: string | null;
    validation_error?: string | null;
    created_at: string;
    balance?: number | string | null;
}

interface ExchangeInfo {
    slug: string;
    name: string;
    logo: string;
    description: string;
    requiredFields: string[];
    docUrl: string;
    flow: 'standard' | 'ethereal_wallet_export';
    fieldMeta: Record<
        string,
        {
            label: string;
            placeholder: string;
            helpText: string;
            inputType: 'text' | 'password' | 'number' | 'textarea';
            required: boolean;
        }
    >;
}

interface ParsedEtherealWallet {
    address: string;
    privateKey: string;
}

const parseEtherealWalletExport = (value: string): ParsedEtherealWallet | null => {
    if (!value.trim()) return null;
    const privateKeyMatch = value.match(/^\s*Private Key:\s*(\S+)\s*$/im);
    const addressMatch = value.match(/^\s*Address:\s*(\S+)\s*$/im);
    if (!privateKeyMatch?.[1] || !addressMatch?.[1]) return null;
    return {
        privateKey: privateKeyMatch[1].trim(),
        address: addressMatch[1].trim(),
    };
};

const toFiniteBalance = (value: number | string | null | undefined): number | null => {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
        const parsed = Number(value.replace(/[$,]/g, ''));
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
};

const Keys = () => {
    const { configs } = useExchangeConfigs();
    const queryClient = useQueryClient();
    const exchanges = useMemo<ExchangeInfo[]>(
        () =>
            configs
                .map((config) => {
                    const fieldMeta = config.credential_form.fields.reduce<
                        ExchangeInfo['fieldMeta']
                    >((acc, field) => {
                        acc[field.key] = {
                            label: field.label,
                            placeholder: field.placeholder ?? '',
                            helpText: field.help_text ?? '',
                            inputType: field.input_type,
                            required: field.required,
                        };
                        return acc;
                    }, {});
                    const requiredFields = config.credential_form.fields
                        .filter((field) => field.required)
                        .map((field) => field.key);
                    return {
                        slug: config.slug,
                        name: config.name,
                        logo: config.logo_file ?? '',
                        description: config.points_label,
                        requiredFields,
                        docUrl: config.credential_form.docs_url ?? '',
                        flow: config.credential_form.flow,
                        fieldMeta,
                    };
                })
                .sort((a, b) => a.name.localeCompare(b.name)),
        [configs],
    );

    // State
    const [credentials, setCredentials] = useState<ExchangeCredential[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [selectedExchange, setSelectedExchange] = useState<ExchangeInfo | null>(null);
    const [validatingId, setValidatingId] = useState<string | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<'list' | 'add'>('list');
    const [collapsedExchanges, setCollapsedExchanges] = useState<Set<string>>(new Set());

    // Editing state
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingLabel, setEditingLabel] = useState('');

    // Form state
    const [formData, setFormData] = useState({
        label: '',
        api_key: '',
        api_secret: '',
        passphrase: '',
        public_key: '',
        private_key: '',
        vault: ''
    });
    const [etherealWalletText, setEtherealWalletText] = useState('');
    const [etherealSenderAddress, setEtherealSenderAddress] = useState('');
    const [showSecrets, setShowSecrets] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [successMessage, setSuccessMessage] = useState<string | null>(null);

    // Fetch credentials on mount
    useEffect(() => {
        fetchCredentials();
    }, []);

    useEffect(() => {
        if (!selectedExchange) return;
        const stillExists = exchanges.some((exchange) => exchange.slug === selectedExchange.slug);
        if (!stillExists) {
            setSelectedExchange(null);
        }
    }, [selectedExchange, exchanges]);

    const syncCredentials = useCallback(
        (
            next:
                | ExchangeCredential[]
                | ((prev: ExchangeCredential[]) => ExchangeCredential[]),
            options?: { refreshLinked?: boolean },
        ) => {
            setCredentials((prev) => {
                const value = typeof next === 'function' ? next(prev) : next;
                queryClient.setQueryData(['terminal', 'credentials'], value);
                return value;
            });
            if (options?.refreshLinked) {
                void queryClient.invalidateQueries({ queryKey: ['terminal', 'exchange-accounts'] });
            }
        },
        [queryClient],
    );

    const fetchCredentials = async () => {
        setIsLoading(true);
        try {
            const data = await fetchWithAuth<ExchangeCredential[]>('/api/v1/keys');
            syncCredentials(data, { refreshLinked: true });
        } catch (_err) {
            console.error('Failed to fetch credentials');
        } finally {
            setIsLoading(false);
        }
    };

    const handleAddCredential = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedExchange) return;

        setIsSubmitting(true);
        setError(null);
        setSuccessMessage(null);

        try {
            let apiKey = formData.api_key;
            let publicKey = formData.public_key || null;
            let privateKey = formData.private_key || null;
            let etherealSignerAddress: string | null = null;
            if (selectedExchange.flow === 'ethereal_wallet_export') {
                const parsed = parseEtherealWalletExport(etherealWalletText);
                if (!parsed) {
                    throw new Error('Could not parse wallet export. Include both "Private Key:" and "Address:" lines.');
                }
                const senderAddress = etherealSenderAddress.trim();
                if (!senderAddress) {
                    throw new Error('Owner wallet address is required. Use the wallet address that linked the signer.');
                }
                etherealSignerAddress = parsed.address;
                apiKey = senderAddress;
                publicKey = senderAddress;
                privateKey = parsed.privateKey;
            }
            const payload = {
                exchange_slug: selectedExchange.slug,
                label: formData.label || null,
                api_key: apiKey,
                api_secret: formData.api_secret || null,
                passphrase: formData.passphrase || null,
                public_key: publicKey,
                private_key: privateKey,
                vault: formData.vault ? Number(formData.vault) : null,
                metadata:
                    selectedExchange.flow === 'ethereal_wallet_export'
                        ? {
                            network: 'mainnet',
                            signer_address: etherealSignerAddress,
                            address: etherealSenderAddress.trim() || null,
                        }
                        : undefined,
            };
            const created = await fetchWithAuth<ExchangeCredential>('/api/v1/keys', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
            syncCredentials((prev) => [...prev, created], { refreshLinked: true });
            resetForm();
            setSuccessMessage(`API key for ${selectedExchange.name} added successfully!`);
            showTerminalSuccess('API key added', `${selectedExchange.name} credential saved.`);

            setTimeout(() => {
                setActiveTab('list');
                setSuccessMessage(null);
            }, 2000);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to add credential. Please try again.';
            setError(message);
            showTerminalError('Failed to add API key', message);
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleValidate = async (id: string) => {
        setValidatingId(id);
        try {
            const result = await fetchWithAuth<{
                ok: boolean;
                missing: string[];
                credential?: ExchangeCredential;
                validation?: { reason?: string; error?: string };
            }>(`/api/v1/keys/${id}/validate`, {
                method: 'POST',
            });
            if (result.credential) {
                syncCredentials(prev => prev.map(c =>
                    c.id === id ? { ...c, ...result.credential } : c
                ), { refreshLinked: true });
            } else {
                void queryClient.invalidateQueries({ queryKey: ['terminal', 'exchange-accounts'] });
            }
            if (!result.ok) {
                const missing = result.missing?.length ? `Missing: ${result.missing.join(', ')}` : null;
                const reason = result.credential?.validation_error || result.validation?.reason || result.validation?.error;
                const message = reason || missing || 'Validation failed';
                setError(message);
                showTerminalError('Credential validation failed', message);
            } else {
                setError(null);
                showTerminalSuccess('Credential validated');
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Validation failed';
            setError(message);
            showTerminalError('Credential validation failed', message);
        } finally {
            setValidatingId(null);
        }
    };

    const handleDelete = async (id: string) => {
        setDeletingId(id);
        try {
            await fetchWithAuth(`/api/v1/keys/${id}`, { method: 'DELETE' });
            syncCredentials((prev) => prev.filter(c => c.id !== id), { refreshLinked: true });
            setDeleteConfirmId(null);
            showTerminalSuccess('API key deleted');
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Delete failed';
            setError(message);
            showTerminalError('Failed to delete API key', message);
        } finally {
            setDeletingId(null);
        }
    };

    const handleStartEdit = (cred: ExchangeCredential) => {
        setEditingId(cred.id);
        setEditingLabel(cred.label || '');
    };

    const handleSaveEdit = async (id: string) => {
        try {
            const updated = await fetchWithAuth<ExchangeCredential>(`/api/v1/keys/${id}`, {
                method: 'PATCH',
                body: JSON.stringify({ label: editingLabel || null }),
            });
            syncCredentials((prev) => prev.map(c => (c.id === id ? { ...c, ...updated } : c)));
            setEditingId(null);
            setEditingLabel('');
            showTerminalSuccess('Credential label updated');
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to update label';
            showTerminalError('Failed to update label', message);
        }
    };

    const handleCancelEdit = () => {
        setEditingId(null);
        setEditingLabel('');
    };

    const resetForm = () => {
        setFormData({
            label: '',
            api_key: '',
            api_secret: '',
            passphrase: '',
            public_key: '',
            private_key: '',
            vault: '',
        });
        setEtherealWalletText('');
        setEtherealSenderAddress('');
        setSelectedExchange(null);
        setShowSecrets(false);
        setError(null);
    };

    const getExchangeInfo = (slug: string): ExchangeInfo | undefined => exchanges.find(e => e.slug === slug);

    const toggleExchangeCollapse = (slug: string) => {
        setCollapsedExchanges(prev => {
            const next = new Set(prev);
            if (next.has(slug)) next.delete(slug);
            else next.add(slug);
            return next;
        });
    };

    // Group credentials by exchange
    const groupedCredentials = credentials.reduce((acc, cred) => {
        if (!acc[cred.exchange_slug]) acc[cred.exchange_slug] = [];
        acc[cred.exchange_slug].push(cred);
        return acc;
    }, {} as Record<string, ExchangeCredential[]>);

    const getCredentialsCount = (slug: string): number => groupedCredentials[slug]?.length || 0;

    const formatBalance = (balance?: number | string | null) => {
        const parsed = toFiniteBalance(balance);
        if (parsed === null) return '—';
        return `$${parsed.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };

    const getTotalBalance = (creds: ExchangeCredential[]) => {
        const known = creds
            .map((c) => toFiniteBalance(c.balance))
            .filter((value): value is number => value !== null);
        if (!known.length) return undefined;
        return known.reduce((sum, value) => sum + value, 0);
    };
    const deleteConfirmCredential = deleteConfirmId
        ? credentials.find((credential) => credential.id === deleteConfirmId) ?? null
        : null;

    const getValidationMeta = (cred: ExchangeCredential) => {
        const rawStatus = (cred.validation_status ?? (cred.last_validated_at ? 'valid' : 'pending')).toLowerCase();
        switch (rawStatus) {
            case 'valid':
                return {
                    label: 'Valid',
                    className: 'text-primary bg-green-900/30',
                    icon: <CheckCircle className="w-3 h-3" />,
                    tooltip: 'Verified',
                    error: null as string | null,
                };
            case 'invalid':
                return {
                    label: 'Invalid',
                    className: 'text-red-400 bg-red-900/30',
                    icon: <XCircle className="w-3 h-3" />,
                    tooltip: cred.validation_error || 'Validation failed',
                    error: cred.validation_error || null,
                };
            default:
                return {
                    label: 'Pending',
                    className: 'text-yellow-400 bg-yellow-900/30',
                    icon: <AlertTriangle className="w-3 h-3" />,
                    tooltip: 'Pending verification',
                    error: null as string | null,
                };
        }
    };

    const isVariational = selectedExchange?.slug === 'variational-omni';
    const isEthereal = selectedExchange?.flow === 'ethereal_wallet_export';
    const isHyperliquid = selectedExchange?.slug === 'hyperliquid';
    const credentialsDocsUrl = isHyperliquid
        ? 'https://app.hyperliquid.xyz/API'
        : (selectedExchange?.docUrl ?? '');
    const parsedEtherealWallet = isEthereal ? parseEtherealWalletExport(etherealWalletText) : null;
    const apiKeyFieldMeta = selectedExchange?.fieldMeta.api_key;
    const apiSecretFieldMeta = selectedExchange?.fieldMeta.api_secret;
    const publicKeyFieldMeta = selectedExchange?.fieldMeta.public_key;
    const privateKeyFieldMeta = selectedExchange?.fieldMeta.private_key;
    const vaultFieldMeta = selectedExchange?.fieldMeta.vault;

    return (
        <div className="page-container-padded custom-scrollbar">
            <div className="max-w-5xl mx-auto">
                {/* Header */}
                <div className="mb-6">
                    <h1 className="page-title">API Keys Management</h1>
                    <p className="page-subtitle">Connect your exchange accounts to start trading</p>
                </div>

                {/* Tabs */}
                <div className="flex gap-2 mb-6">
                    <Button
                        onClick={() => setActiveTab('list')}
                        className={`flex items-center gap-2 px-5 py-2.5 rounded-xl font-bold text-sm transition-colors
                                   ${activeTab === 'list'
                                ? 'bg-primary text-black'
                                : 'bg-card border border-border text-foreground hover:text-white hover:border-border-subtle'}`}
                    >
                        <Wallet className="w-4 h-4" />
                        My Accounts ({credentials.length})
                    </Button>
                    <Button
                        onClick={() => { setActiveTab('add'); resetForm(); }}
                        className={`flex items-center gap-2 px-5 py-2.5 rounded-xl font-bold text-sm transition-colors
                                   ${activeTab === 'add'
                                ? 'bg-primary text-black'
                                : 'bg-card border border-border text-foreground hover:text-white hover:border-border-subtle'}`}
                    >
                        <Plus className="w-4 h-4" />
                        Add New Key
                    </Button>
                </div>

                {activeTab === 'list' ? (
                    <>
                        {isLoading ? (
                            <div className="space-y-4">
                                {[1, 2].map(i => (
                                    <div key={i} className="bg-card border border-border rounded-xl p-6">
                                        <div className="skeleton h-6 w-48 mb-3" />
                                        <div className="skeleton h-4 w-32" />
                                    </div>
                                ))}
                            </div>
                        ) : credentials.length === 0 ? (
                            <div className="bg-card border border-border rounded-2xl p-12 text-center">
                                <div className="w-20 h-20 mx-auto mb-6 rounded-2xl bg-input flex items-center justify-center border border-border">
                                    <Key className="w-10 h-10 text-muted-foreground" />
                                </div>
                                <h3 className="text-xl font-bold text-white mb-2">No API Keys Connected</h3>
                                <p className="text-muted-foreground text-sm mb-8 max-w-md mx-auto">
                                    Add your exchange API keys to start trading. Your keys are encrypted and stored securely.
                                </p>
                                <Button
                                    onClick={() => setActiveTab('add')}
                                    className="px-8 py-3.5 bg-primary hover:bg-primary/80 text-black font-bold rounded-xl transition-colors inline-flex items-center gap-2"
                                >
                                    <Plus className="w-5 h-5" />
                                    Add Your First API Key
                                </Button>
                            </div>
                        ) : (
                            <div className="space-y-4">
                                {Object.entries(groupedCredentials).map(([exchangeSlug, creds]) => {
                                    const exchange = getExchangeInfo(exchangeSlug);
                                    const isCollapsed = collapsedExchanges.has(exchangeSlug);
                                    const totalBalance = getTotalBalance(creds);

                                    return (
                                        <div key={exchangeSlug} className="bg-card border border-border rounded-xl overflow-hidden">
                                            {/* Exchange Header - Clickable */}
                                            <Button
                                                onClick={() => toggleExchangeCollapse(exchangeSlug)}
                                                className="w-full px-4 py-3 border-b border-border bg-background/50 flex items-center justify-between hover:bg-accent/30 transition-colors"
                                            >
                                                <div className="flex items-center gap-3">
                                                    {isCollapsed ? <ChevronRight className="w-4 h-4 text-muted-foreground" /> : <ChevronDown className="w-4 h-4 text-muted-foreground" />}
                                                    <div className="w-8 h-8 rounded-lg bg-input flex items-center justify-center overflow-hidden">
                                                        {exchange?.logo ? (
                                                            <img src={exchange.logo} alt={exchange.name} className="w-5 h-5 object-contain" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                                                        ) : (
                                                            <Key className="w-4 h-4 text-muted-foreground" />
                                                        )}
                                                    </div>
                                                    <div className="text-left">
                                                        <span className="text-sm font-bold text-white">{exchange?.name || exchangeSlug}</span>
                                                        <span className="text-xs text-muted-foreground ml-2">({creds.length} accounts)</span>
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-4">
                                                    <span className="text-sm font-bold text-primary">{formatBalance(totalBalance)}</span>
                                                    <span
                                                        onClick={(e) => { e.stopPropagation(); setSelectedExchange(exchange || null); setActiveTab('add'); }}
                                                        className="flex items-center gap-1 px-2 py-1 text-xs font-bold text-primary hover:text-brand-300 bg-primary/10 hover:bg-primary/20 rounded-lg transition-colors"
                                                    >
                                                        <Plus className="w-3 h-3" />
                                                    </span>
                                                </div>
                                            </Button>

                                            {/* Table */}
                                            {!isCollapsed && (
                                                <table className="w-full table-fixed">
                                                    <thead>
                                                        <tr className="text-xs text-muted-foreground uppercase tracking-wide border-b border-border">
                                                            <th className="text-left px-4 py-2 font-medium w-[30%]">Account</th>
                                                            <th className="text-left px-4 py-2 font-medium w-[20%]">API Key</th>
                                                            <th className="text-right px-4 py-2 font-medium w-[20%]">Balance</th>
                                                            <th className="text-center px-4 py-2 font-medium w-[10%]">Status</th>
                                                            <th className="text-right px-4 py-2 font-medium w-[20%]">Actions</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-border">
                                                        {creds.map(cred => {
                                                            const validation = getValidationMeta(cred);
                                                            const isEditing = editingId === cred.id;

                                                            return (
                                                                <tr key={cred.id} className="hover:bg-accent/30 transition-colors group">
                                                                    <td className="px-4 py-3">
                                                                        {isEditing ? (
                                                                            <div className="flex items-center gap-2">
                                                                                <input
                                                                                    type="text"
                                                                                    value={editingLabel}
                                                                                    onChange={(e) => setEditingLabel(e.target.value)}
                                                                                    className="px-2 py-1 bg-input border border-primary rounded text-sm text-white w-32 focus:outline-none"
                                                                                    autoFocus
                                                                                    onKeyDown={(e) => { if (e.key === 'Enter') handleSaveEdit(cred.id); if (e.key === 'Escape') handleCancelEdit(); }}
                                                                                />
                                                                                <Button variant="ghost" size="icon-sm" onClick={() => handleSaveEdit(cred.id)} className="p-1 text-primary hover:text-green-300"><Check className="w-4 h-4" /></Button>
                                                                                <Button variant="ghost" size="icon-sm" onClick={handleCancelEdit} className="p-1 text-red-400 hover:text-red-300"><X className="w-4 h-4" /></Button>
                                                                            </div>
                                                                        ) : (
                                                                            <div className="flex items-center gap-2">
                                                                                <span className="text-sm font-medium text-white">{cred.label || 'Unnamed'}</span>
                                                                                <Button variant="ghost" size="icon-sm" onClick={() => handleStartEdit(cred)} className="p-1 text-muted-foreground hover:text-primary opacity-0 group-hover:opacity-100 transition-opacity"><Pencil className="w-3 h-3" /></Button>
                                                                            </div>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-4 py-3">
                                                                        <span className="font-mono text-xs text-muted-foreground bg-input px-2 py-0.5 rounded">{cred.api_key_hint || '••••••••'}</span>
                                                                    </td>
                                                                    <td className="px-4 py-3 text-right">
                                                                        <span className="text-sm font-medium text-white">{formatBalance(cred.balance)}</span>
                                                                    </td>
                                                                    <td className="px-4 py-3 text-center">
                                                                        <div className="flex flex-col items-center gap-1">
                                                                            <span
                                                                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${validation.className}`}
                                                                                title={validation.tooltip}
                                                                            >
                                                                                {validation.icon}
                                                                                {validation.label}
                                                                            </span>
                                                                            {validation.error && (
                                                                                <span
                                                                                    className="text-[10px] text-red-400/80 max-w-[120px] truncate"
                                                                                    title={validation.error}
                                                                                >
                                                                                    {validation.error}
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                    </td>
                                                                    <td className="px-4 py-3">
                                                                        <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                                                            <Button
                                                                                onClick={() => handleValidate(cred.id)}
                                                                                disabled={validatingId === cred.id}
                                                                                className="p-1.5 rounded bg-input hover:bg-accent text-muted-foreground hover:text-primary transition-colors disabled:opacity-50"
                                                                                title="Test connection"
                                                                            >
                                                                                <RefreshCw className={`w-3.5 h-3.5 ${validatingId === cred.id ? 'animate-spin' : ''}`} />
                                                                            </Button>
                                                                            <Button
                                                                                onClick={() => setDeleteConfirmId(cred.id)}
                                                                                disabled={deletingId === cred.id}
                                                                                className="p-1.5 rounded bg-input hover:bg-red-900/20 text-muted-foreground hover:text-red-400 transition-colors disabled:opacity-50"
                                                                                title="Delete"
                                                                            >
                                                                                <Trash2 className="w-3.5 h-3.5" />
                                                                            </Button>
                                                                        </div>
                                                                    </td>
                                                                </tr>
                                                            );
                                                        })}
                                                    </tbody>
                                                </table>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </>
                ) : (
                    /* Add New Key Form */
                    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        {/* Exchange Selection */}
                        <div className="lg:col-span-1">
                            <div className="bg-card border border-border rounded-2xl p-5">
                                <h2 className="text-base font-bold text-white mb-4 flex items-center gap-2">
                                    <Settings className="w-4 h-4 text-primary" />
                                    Select Exchange
                                </h2>
                                <div className="space-y-2">
                                    {exchanges.map(exchange => {
                                        const count = getCredentialsCount(exchange.slug);
                                        const isSelected = selectedExchange?.slug === exchange.slug;

                                        return (
                                            <Button
                                                key={exchange.slug}
                                                onClick={() => { setSelectedExchange(exchange); setError(null); setSuccessMessage(null); }}
                                                className={`w-full !h-auto !p-3 rounded-xl border transition-colors text-left flex items-center !gap-3
                                                           ${isSelected ? 'bg-primary/10 border-primary/50' : 'bg-input border-border hover:border-border-subtle hover:bg-accent'}`}
                                            >
                                                <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${isSelected ? 'bg-primary/20' : 'bg-card'}`}>
                                                    {exchange.logo ? (
                                                        <img src={exchange.logo} alt={exchange.name} className="w-6 h-6 object-contain" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                                                    ) : (
                                                        <Key className={`w-5 h-5 ${isSelected ? 'text-primary' : 'text-muted-foreground'}`} />
                                                    )}
                                                </div>
                                                <div className="flex-1 min-w-0">
                                                    <div className="flex items-center gap-2">
                                                        <span className={`text-sm font-bold truncate ${isSelected ? 'text-primary' : 'text-white'}`}>{exchange.name}</span>
                                                        {count > 0 && <span className="text-2xs px-1.5 py-0.5 rounded bg-background text-muted-foreground">{count}</span>}
                                                    </div>
                                                    <span className="text-2xs text-muted-foreground line-clamp-1">{exchange.description}</span>
                                                </div>
                                                {isSelected && <CheckCircle className="w-5 h-5 text-primary shrink-0" />}
                                            </Button>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>

                        {/* Form */}
                        <div className="lg:col-span-2">
                            <div className="bg-card border border-border rounded-2xl overflow-hidden">
                                {!selectedExchange ? (
                                    <div className="p-12 text-center">
                                        <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-input flex items-center justify-center border border-border">
                                            <ChevronRight className="w-8 h-8 text-muted-foreground" />
                                        </div>
                                        <h3 className="text-lg font-bold text-white mb-2">Select an Exchange</h3>
                                        <p className="text-muted-foreground text-sm">Choose an exchange from the list to add your API credentials</p>
                                    </div>
                                ) : (
                                    <form onSubmit={handleAddCredential}>
                                        {/* Form Header */}
                                        <div className="px-6 py-4 border-b border-border bg-background/50 flex items-center justify-between">
                                            <div className="flex items-center gap-3">
                                                <div className="w-10 h-10 rounded-xl bg-input flex items-center justify-center">
                                                    {selectedExchange.logo ? <img src={selectedExchange.logo} alt={selectedExchange.name} className="w-6 h-6 object-contain" /> : <Key className="w-5 h-5 text-primary" />}
                                                </div>
                                                <div>
                                                    <h3 className="text-base font-bold text-white">Connect {selectedExchange.name}</h3>
                                                    <p className="text-xs text-muted-foreground">
                                                        {isVariational
                                                            ? 'Paste your VR token to connect'
                                                            : isEthereal
                                                                ? 'Paste your Ethereal wallet export below'
                                                                : 'Enter your API credentials below'}
                                                    </p>
                                                </div>
                                            </div>
                                            {!isVariational && !isEthereal && credentialsDocsUrl && (
                                                <a href={credentialsDocsUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1.5 text-xs text-primary hover:text-brand-300">
                                                    <ExternalLink className="w-3.5 h-3.5" />
                                                    How to get API keys
                                                </a>
                                            )}
                                        </div>

                                        {/* Form Fields */}
                                        <div className="p-6 space-y-5">
                                            {successMessage && (
                                                <div className="p-4 bg-green-900/20 border border-green-500/20 rounded-xl flex items-center gap-3">
                                                    <CheckCircle className="w-5 h-5 text-primary shrink-0" />
                                                    <span className="text-sm text-primary">{successMessage}</span>
                                                </div>
                                            )}
                                            {error && (
                                                <div className="p-4 bg-red-900/20 border border-red-500/20 rounded-xl flex items-center gap-3">
                                                    <XCircle className="w-5 h-5 text-red-400 shrink-0" />
                                                    <span className="text-sm text-red-400">{error}</span>
                                                </div>
                                            )}

                                            <div>
                                                <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">Account Label</label>
                                                <input type="text" value={formData.label} onChange={e => setFormData(prev => ({ ...prev, label: e.target.value }))} placeholder="e.g., Main Trading, Arbitrage Bot" className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors" />
                                            </div>

                                            {isVariational && (
                                                <div className="bg-background/40 border border-border rounded-xl p-4">
                                                    <div className="flex items-center gap-2 text-sm font-semibold text-white mb-3">
                                                        <Key className="w-4 h-4 text-primary" />
                                                        Get your Variational Token (vr-token)
                                                    </div>
                                                    <ol className="space-y-2 text-xs text-muted-foreground list-decimal list-inside">
                                                        <li>Right-click anywhere on the page and select "Inspect".</li>
                                                        <li>Navigate to the "Application" tab in developer tools.</li>
                                                        <li>Click on "Cookies" in the left sidebar.</li>
                                                        <li>Select https://omni.variational.io/ from the cookie list.</li>
                                                        <li>Find the <span className="text-white font-medium">vr-token</span> entry and copy the entire token value.</li>
                                                    </ol>
                                                </div>
                                            )}

                                            {isEthereal && (
                                                <div className="bg-background/40 border border-border rounded-xl p-4 space-y-3">
                                                    <div className="flex items-center gap-2 text-sm font-semibold text-white">
                                                        <Key className="w-4 h-4 text-primary" />
                                                        Ethereal Wallet Setup
                                                    </div>
                                                    <ol className="space-y-2 text-xs text-muted-foreground list-disc list-inside">
                                                        <li>Click "Authorize External Signer" at the "More" top menu.</li>
                                                        <li>Click "Generate New Wallet".</li>
                                                        <li>Click "Link This Wallet".</li>
                                                        <li>Authorize the signature.</li>
                                                        <li>Click "Download Private Key".</li>
                                                        <li>Copy the connected wallet address (owner/sender) that linked this signer.</li>
                                                    </ol>
                                                    <div>
                                                        <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">
                                                            Wallet Export <span className="text-red-400">*</span>
                                                        </label>
                                                        <textarea
                                                            value={etherealWalletText}
                                                            onChange={e => setEtherealWalletText(e.target.value)}
                                                            placeholder={'Private Key: 0x...\nAddress: 0x...'}
                                                            required
                                                            rows={7}
                                                            className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors font-mono resize-none"
                                                        />
                                                    </div>
                                                    <div>
                                                        <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">
                                                            Owner Wallet Address (Sender) <span className="text-red-400">*</span>
                                                        </label>
                                                        <input
                                                            type="text"
                                                            value={etherealSenderAddress}
                                                            onChange={e => setEtherealSenderAddress(e.target.value)}
                                                            placeholder="0x... (wallet used to link the signer)"
                                                            required
                                                            className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors font-mono"
                                                        />
                                                        <div className="text-2xs text-muted-foreground mt-2">
                                                            Use your main connected wallet address, not the exported signer address.
                                                        </div>
                                                    </div>
                                                    <div className="text-xs">
                                                        <div className="text-muted-foreground mb-2">
                                                            Network: <span className="text-white">Mainnet</span>
                                                        </div>
                                                        {parsedEtherealWallet ? (
                                                            <div className="text-primary">
                                                                Parsed signer address: <span className="font-mono">{parsedEtherealWallet.address}</span>
                                                            </div>
                                                        ) : (
                                                            <div className="text-yellow-400">
                                                                Parser expects both "Private Key:" and "Address:" lines.
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            )}

                                            {!isEthereal && (
                                                <div>
                                                <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">
                                                    {apiKeyFieldMeta?.label || 'API Key'} <span className="text-red-400">*</span>
                                                </label>
                                                <input
                                                    type="text"
                                                    value={formData.api_key}
                                                    onChange={e => setFormData(prev => ({ ...prev, api_key: e.target.value }))}
                                                    placeholder={apiKeyFieldMeta?.placeholder || 'Enter your API key'}
                                                    required={apiKeyFieldMeta?.required ?? true}
                                                    className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors font-mono"
                                                />
                                                {isHyperliquid && (
                                                    <div className="text-2xs text-muted-foreground mt-2">
                                                        For Hyperliquid, this is your wallet address (owner address that starts with 0x), not the API agent address.
                                                    </div>
                                                )}
                                                </div>
                                            )}

                                            {selectedExchange.requiredFields.includes('api_secret') && (
                                                <div>
                                                    <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">{apiSecretFieldMeta?.label || 'API Secret'} <span className="text-red-400">*</span></label>
                                                    <input type={showSecrets ? 'text' : (apiSecretFieldMeta?.inputType === 'text' ? 'text' : 'password')} value={formData.api_secret} onChange={e => setFormData(prev => ({ ...prev, api_secret: e.target.value }))} placeholder={apiSecretFieldMeta?.placeholder || 'Enter your API secret'} required={apiSecretFieldMeta?.required ?? true} className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors font-mono" />
                                                </div>
                                            )}

                                            {selectedExchange.requiredFields.includes('public_key') && !isEthereal && (
                                                <div>
                                                    <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">
                                                        {publicKeyFieldMeta?.label || 'Public Key'} <span className="text-red-400">*</span>
                                                    </label>
                                                    <input type={showSecrets ? 'text' : (publicKeyFieldMeta?.inputType === 'text' ? 'text' : 'password')} value={formData.public_key} onChange={e => setFormData(prev => ({ ...prev, public_key: e.target.value }))} placeholder={publicKeyFieldMeta?.placeholder || 'Enter your public key'} required={publicKeyFieldMeta?.required ?? true} className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors font-mono" />
                                                </div>
                                            )}

                                            {selectedExchange.requiredFields.includes('private_key') && !isEthereal && (
                                                <div>
                                                    <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">
                                                        {privateKeyFieldMeta?.label || 'Private Key'} <span className="text-red-400">*</span>
                                                    </label>
                                                    <input
                                                        type={showSecrets ? 'text' : 'password'}
                                                        value={formData.private_key}
                                                        onChange={e => setFormData(prev => ({ ...prev, private_key: e.target.value }))}
                                                        placeholder={privateKeyFieldMeta?.placeholder || 'Enter your private key'}
                                                        required={privateKeyFieldMeta?.required ?? true}
                                                        className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors font-mono"
                                                    />
                                                    {isHyperliquid && (
                                                        <div className="text-2xs text-muted-foreground mt-2">
                                                            Use the private key of the API wallet created at{' '}
                                                            <a
                                                                href="https://app.hyperliquid.xyz/API"
                                                                target="_blank"
                                                                rel="noopener noreferrer"
                                                                className="text-primary hover:underline"
                                                            >
                                                                https://app.hyperliquid.xyz/API
                                                            </a>
                                                            .
                                                        </div>
                                                    )}
                                                </div>
                                            )}

                                            {selectedExchange.requiredFields.includes('vault') && (
                                                <div>
                                                    <label className="block text-xs font-medium text-foreground uppercase tracking-wide mb-2">
                                                        {vaultFieldMeta?.label || 'Vault'} <span className="text-red-400">*</span>
                                                    </label>
                                                    <input type={vaultFieldMeta?.inputType === 'text' ? 'text' : 'number'} value={formData.vault} onChange={e => setFormData(prev => ({ ...prev, vault: e.target.value }))} placeholder={vaultFieldMeta?.placeholder || 'Enter your vault'} required={vaultFieldMeta?.required ?? true} className="w-full px-4 py-3 bg-input border border-border rounded-xl text-white placeholder:text-muted-foreground focus:border-primary focus:outline-none transition-colors" />
                                                </div>
                                            )}

                                            {!isEthereal && (
                                                <Button type="button" variant="ghost" size="sm" onClick={() => setShowSecrets(!showSecrets)} className="h-auto px-0 flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground transition-colors">
                                                    {showSecrets ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                                                    {showSecrets ? 'Hide' : 'Show'} secrets
                                                </Button>
                                            )}
                                        </div>

                                        {/* Form Footer */}
                                        <div className="px-6 py-4 border-t border-border bg-background/50 flex gap-3">
                                            <Button type="button" onClick={() => { resetForm(); setActiveTab('list'); }} className="px-6 py-3 bg-primary hover:bg-primary/80 rounded-xl text-black font-bold transition-colors">Cancel</Button>
                                            <Button type="submit" disabled={isSubmitting} className="flex-1 py-3 bg-primary hover:bg-primary/80 rounded-xl text-black font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2">
                                                {isSubmitting ? (<><RefreshCw className="w-4 h-4 animate-spin" />Connecting...</>) : (<><Plus className="w-4 h-4" />Add API Key</>)}
                                            </Button>
                                        </div>
                                    </form>
                                )}
                            </div>
                        </div>
                    </div>
                )}
            </div>
            <Dialog
                open={Boolean(deleteConfirmId)}
                onOpenChange={(open) => {
                    if (!open && !deletingId) setDeleteConfirmId(null);
                }}
            >
                <DialogContent className="max-w-sm bg-card border border-border rounded-xl">
                    <DialogHeader>
                        <DialogTitle className="text-white">Delete API key</DialogTitle>
                        <DialogDescription className="text-muted-foreground text-xs">
                            {`Are you sure you want to delete the API key${
                                deleteConfirmCredential?.label ? ` "${deleteConfirmCredential.label}"` : ''
                            }? This action cannot be undone.`}
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter className="flex gap-2 pt-2">
                        <Button
                            variant="outline"
                            onClick={() => setDeleteConfirmId(null)}
                            disabled={Boolean(deletingId)}
                            className="h-8 px-3 rounded-lg"
                        >
                            Cancel
                        </Button>
                        <Button
                            variant="destructive"
                            onClick={() => {
                                if (deleteConfirmId) void handleDelete(deleteConfirmId);
                            }}
                            disabled={!deleteConfirmId || Boolean(deletingId)}
                            className="h-8 px-3 rounded-lg"
                        >
                            {deletingId ? 'Deleting...' : 'Delete'}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
};

export default Keys;
