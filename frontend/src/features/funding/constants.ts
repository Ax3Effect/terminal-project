export const FUNDING_API_URL =
    import.meta.env.VITE_FUNDING_API_URL || 'http://localhost:8001';

export const EXCHANGE_LOGOS: Record<string, string> = {
    'Extended': '/exchanges/ExtendedTerminalLogoMini.png',
    'Variational': '/exchanges/VariationalTerminalLogoMini.png',
    'Ethereal': '/exchanges/etherealTerminalLogoMini.jpg',
};

export const FUNDING_ENABLED_SLUGS_KEY = 'funding:enabledExchangeSlugs';
export const FUNDING_VISIBLE_COLUMNS_KEY = 'funding:visibleColumns';

export const EXCHANGE_ALIASES: Record<string, string> = {
    extended: 'Extended',
    'Extended': 'Extended',
    extendedexchange: 'Extended',
    variational: 'Variational',
    'variational-omni': 'Variational',
    'Variational': 'Variational',
    variationalomni: 'Variational',
    ethereal: 'Ethereal',
    'Ethereal': 'Ethereal',
};
