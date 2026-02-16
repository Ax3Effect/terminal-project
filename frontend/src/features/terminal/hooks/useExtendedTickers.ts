import { useExchangeTickers } from './useExchangeTickers';

export const useExtendedTickers = () => {
  const { tickers, isLoading, error } = useExchangeTickers('extended');
  return { tickers, isLoading, error };
};
