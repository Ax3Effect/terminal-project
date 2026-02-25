import { useEffect, useRef, useState, useCallback } from "react";
import type {
  ChartingLibraryFeatureset,
  ChartingLibraryWidgetOptions,
  IOrderLineAdapter,
  IPositionLineAdapter,
  LanguageCode,
  ResolutionString,
} from "charting_library";
import { LineStyle } from "charting_library";
import { widget } from "charting_library";
import { useQueryClient } from "@tanstack/react-query";
import { ExtendedDatafeed } from "../datafeed/Datafeed";
import type { Orderbook } from "../datafeed/types";
import { colors } from "../styles/theme";
import { requestWithAuth } from "../utils/requestWithAuth";

interface ChartOrder {
  id: string;
  market: string;
  side: string;
  price: number | string | null | undefined;
  size: number | string | null | undefined;
  reduceOnly?: boolean;
}

interface ChartPosition {
  id: string;
  market: string;
  side: string;
  size: number | string;
  entryPrice: number | string | null | undefined;
  unrealizedPnl?: number | string | null | undefined;
}

export interface GridPreviewLine {
  id: string;
  price: number;
  label: string;
  color: 'long' | 'short' | 'sl' | 'tp';
  size?: string;
  opacity?: number; // 0.3 to 1.0 for brightness based on size weight
}

interface TVChartContainerProps {
  activeExchange: { name: string };
  activeTicker: { pair?: string | null };
  openOrders?: ChartOrder[];
  positions?: ChartPosition[];
  credentialId?: string | null;
  gridPreviewLines?: GridPreviewLine[];
  onGridLineMove?: (id: string, newPrice: number) => void;
  onVisibleRangeGetter?: (getter: (() => { min: number; max: number } | null) | null) => void;
  activeTickerB?: { pair?: string | null };
  arbitrageMode?: boolean;
  arbitrageExchanges?: { name: string }[];
}

const getSymbolString = (
  exchange: { name: string },
  ticker: { pair?: string | null }
) => {
  const rawPair =
    typeof ticker.pair === "string" && ticker.pair.trim()
      ? ticker.pair
      : "BTC-USD";
  const pair = rawPair.replace("/", "-").replace("-PERP", "");
  return `${exchange.name}:${pair}`;
};

const toResolution = (value: string) => value as ResolutionString;

const isLongSide = (side: string) => {
  const normalized = side.toLowerCase();
  return normalized === "buy" || normalized === "long";
};

const parseNumber = (value: number | string | null | undefined) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const cleaned = value.replace(/,/g, "").trim();
  if (cleaned === "") return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseSymbol = (market: string) => {
  if (!market) return '';
  if (market.includes('/')) return market.split('/')[0];
  if (market.includes('-')) return market.split('-')[0];
  return market;
};

const CHART_OVERRIDES: NonNullable<ChartingLibraryWidgetOptions["overrides"]> = {
  "paneProperties.background": colors.bg.primary,
  "paneProperties.backgroundType": "solid",
  "paneProperties.vertGridProperties.color": "rgba(255, 255, 255, 0.05)",
  "paneProperties.horzGridProperties.color": "rgba(255, 255, 255, 0.05)",
  "paneProperties.crossHairProperties.color": colors.chart.crosshair,
  "scalesProperties.backgroundColor": colors.bg.primary,
  "scalesProperties.textColor": colors.text.muted,
  "mainSeriesProperties.candleStyle.upColor": colors.long.DEFAULT,
  "mainSeriesProperties.candleStyle.downColor": colors.short.DEFAULT,
  "mainSeriesProperties.candleStyle.borderUpColor": colors.long.DEFAULT,
  "mainSeriesProperties.candleStyle.borderDownColor": colors.short.DEFAULT,
  "mainSeriesProperties.candleStyle.wickUpColor": colors.long.DEFAULT,
  "mainSeriesProperties.candleStyle.wickDownColor": colors.short.DEFAULT,
};

export const TVChartContainer = ({
  activeExchange,
  activeTicker,
  openOrders = [],
  positions = [],
  credentialId,
  gridPreviewLines = [],
  onGridLineMove,
  onVisibleRangeGetter,
  activeTickerB,
  arbitrageMode = false,
  arbitrageExchanges = [],
}: TVChartContainerProps) => {
  const queryClient = useQueryClient();
  const refreshAfterTrade = useCallback(
    (nextCredentialId: string) => {
      const refetchIfIdle = () => {
        const snapshotKey = ['terminal', 'account-snapshot', nextCredentialId] as const;
        const snapshotState = queryClient.getQueryState(snapshotKey);
        if (snapshotState?.fetchStatus !== 'fetching') {
          void queryClient.refetchQueries({ queryKey: snapshotKey, exact: true });
        }

        const ordersKey = ['terminal', 'open-orders', nextCredentialId] as const;
        const ordersState = queryClient.getQueryState(ordersKey);
        if (ordersState?.fetchStatus !== 'fetching') {
          void queryClient.refetchQueries({ queryKey: ordersKey });
        }

        const tradesKey = ['terminal', 'trade-history', nextCredentialId] as const;
        const tradesState = queryClient.getQueryState(tradesKey);
        if (tradesState?.fetchStatus !== 'fetching') {
          void queryClient.refetchQueries({ queryKey: tradesKey });
        }
      };

      queryClient.invalidateQueries({ queryKey: ['terminal', 'account-snapshot', nextCredentialId] });
      queryClient.invalidateQueries({ queryKey: ['terminal', 'open-orders', nextCredentialId] });
      queryClient.invalidateQueries({ queryKey: ['terminal', 'trade-history', nextCredentialId] });

      refetchIfIdle();
      window.setTimeout(refetchIfIdle, 2000);
      window.setTimeout(refetchIfIdle, 6000);
    },
    [queryClient],
  );
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const tvWidgetRef = useRef<any>(null);
  const chartReadyRef = useRef(false);
  const orderLinesRef = useRef(new Map<string, IOrderLineAdapter>());
  const orderMetaRef = useRef(
    new Map<string, { price: number; size: string; side: string; reduceOnly: boolean }>()
  );
  const positionLinesRef = useRef(new Map<string, IPositionLineAdapter>());
  const positionMetaRef = useRef(new Map<string, { price: number; size: string; side: string; pnl: string }>());
  const gridPreviewLinesRef = useRef(new Map<string, IOrderLineAdapter>());
  const onGridLineMoveRef = useRef(onGridLineMove);
  onGridLineMoveRef.current = onGridLineMove;
  const onVisibleRangeGetterRef = useRef(onVisibleRangeGetter);
  onVisibleRangeGetterRef.current = onVisibleRangeGetter;
  const lastSymbolRef = useRef<string | null>(null);
  const compareStudyIdRef = useRef<string | null>(null);
  const midPriceRef = useRef<number>(0);
  const [cssUrl, setCssUrl] = useState<string>("");
  const [chartReady, setChartReady] = useState(false);
  const symbolSwitchInFlightRef = useRef(false);
  const [symbolSyncVersion, setSymbolSyncVersion] = useState(0);

  const clearAllChartLines = useCallback(() => {
    orderLinesRef.current.forEach((line) => {
      try { line.remove(); } catch { /* ignore */ }
    });
    positionLinesRef.current.forEach((line) => {
      try { line.remove(); } catch { /* ignore */ }
    });
    gridPreviewLinesRef.current.forEach((line) => {
      try { line.remove(); } catch { /* ignore */ }
    });

    orderLinesRef.current.clear();
    orderMetaRef.current.clear();
    positionLinesRef.current.clear();
    positionMetaRef.current.clear();
    gridPreviewLinesRef.current.clear();
  }, []);

  // --- Close position by market ---
  const handleClosePosition = useCallback(async (position: ChartPosition) => {
    if (!credentialId) return;
    const size = Math.abs(typeof position.size === 'number' ? position.size : parseFloat(String(position.size)) || 0);
    if (!size) return;
    const side = isLongSide(position.side) ? 'sell' : 'buy';
    try {
      await requestWithAuth(`/api/v1/accounts/${credentialId}/orders`, {
        method: 'POST',
        body: { market: position.market, side, order_type: 'market', size, reduce_only: true },
      });
      refreshAfterTrade(credentialId);
    } catch (e) {
      console.error('Failed to close position from chart', e);
    }
  }, [credentialId, refreshAfterTrade]);

  // --- Cancel order ---
  const handleCancelOrder = useCallback(async (orderId: string) => {
    if (!credentialId) return;
    try {
      await requestWithAuth(`/api/v1/accounts/${credentialId}/orders/cancel?order_id=${encodeURIComponent(orderId)}`, { method: 'POST' });
      refreshAfterTrade(credentialId);
    } catch (e) {
      console.error('Failed to cancel order from chart', e);
    }
  }, [credentialId, refreshAfterTrade]);

  // Keep refs for callbacks stable
  const handleClosePositionRef = useRef(handleClosePosition);
  handleClosePositionRef.current = handleClosePosition;
  const handleCancelOrderRef = useRef(handleCancelOrder);
  handleCancelOrderRef.current = handleCancelOrder;

  useEffect(() => {
    const cssContent = `
      .theme-dark:root,
      .theme-light:root {
        --tv-color-platform-background: ${colors.bg.primary};
        --tv-color-pane-background: ${colors.bg.primary};
        --tv-color-toolbar-button-text: ${colors.text.muted};
        --tv-color-toolbar-button-text-hover: ${colors.text.primary};
        --tv-color-toolbar-button-background-hover: rgba(255, 255, 255, 0.1);
        --tv-color-toolbar-button-background-active: rgba(0,0,0,0);
        --tv-color-toolbar-button-text-active: ${colors.text.primary};
        --tv-color-item-active-text: #050807;
        --tv-color-toolbar-toggle-button-background-active: ${colors.brand[500]};
        --tv-color-toolbar-divider-background: rgba(255, 255, 255, 0.05);
      }
      
      /* Apply Inter font to all TradingView elements */
      .chart-container,
      .chart-controls-bar,
      .chart-page,
      .chart-markup-table,
      .pane-legend,
      .pane-legend-line,
      .study-legend,
      .chart-gui-wrapper,
      .price-axis,
      .time-axis,
      .apply-common-tooltip,
      .tv-floating-toolbar,
      .chart-controls-bar__btn,
      .button-2ioYhFEY,
      .inner-slot-W2PXlPI_,
      [class*="apply-overflow-tooltip"],
      [class*="highlight-"],
      [class*="item-"],
      [class*="title-"],
      [class*="value-"],
      [class*="container-"],
      [class*="wrapper-"] {
        font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
      }
      
      /* Price/Time axes - match orderbook font weight */
      .price-axis__container,
      .time-axis__container,
      .pane-legend-line,
      .pane-legend-item-value,
      .pane-legend-title,
      [class*="valueValue-"],
      [class*="priceAxisContainer"] {
        font-family: 'Inter', sans-serif !important;
        font-weight: 500 !important;
        letter-spacing: -0.02em !important;
      }
      
      /* Legend values - slightly bolder */
      .pane-legend-item-value-highlighted,
      [class*="mainValue-"] {
        font-weight: 600 !important;
      }
    `;
    const blob = new Blob([cssContent], { type: "text/css" });
    const url = URL.createObjectURL(blob);
    setCssUrl(url);

    return () => {
      URL.revokeObjectURL(url);
    };
  }, []);

  useEffect(() => {
    if (!chartContainerRef.current || !cssUrl) return;
    if (tvWidgetRef.current) return;

    const disabledFeatures: ChartingLibraryFeatureset[] = [
      "header_symbol_search",
      "header_settings",
      "header_screenshot",
      "header_undo_redo",
      "control_bar",
      "header_saveload",
      "study_templates",
      "volume_force_overlay",
      "popup_hints",
    ];

    const widgetOptions: ChartingLibraryWidgetOptions = {
      symbol: getSymbolString(activeExchange, activeTicker),
      datafeed: ExtendedDatafeed,
      interval: toResolution("60"),
      container: chartContainerRef.current,
      library_path: "/static/charting_library/",
      locale: "en" as LanguageCode,
      disabled_features: disabledFeatures,
      enabled_features: ["items_favoriting", "header_resolutions"],
      fullscreen: false,
      autosize: true,
      theme: "dark",
      custom_font_family: "Inter, sans-serif",
      loading_screen: {
        backgroundColor: colors.bg.primary,
        foregroundColor: colors.brand[500],
      },
      custom_css_url: cssUrl,
      overrides: CHART_OVERRIDES,
      favorites: {
        intervals: ["15", "60", "240", "1D"].map(toResolution),
      },
      studies_overrides: {
        "volume.volume.color.0": colors.short.DEFAULT,
        "volume.volume.color.1": colors.long.DEFAULT,
        "volume.volume.transparency": 80,
        "volume.volume ma.transparency": 80,
        "volume.volume ma.linewidth": 5,
        "volume.show ma": false,
        "bollinger bands.upper.linewidth": 7,
      },
    };

    const tvWidget = new widget(widgetOptions);
    tvWidgetRef.current = tvWidget;

    tvWidget.onChartReady(() => {
      chartReadyRef.current = true;
      setChartReady(true);

      // Enforce dark theme/colors even when TradingView restores user settings from storage.
      tvWidget.applyOverrides(CHART_OVERRIDES);
      void tvWidget.changeTheme("dark").then(() => {
        tvWidget.applyOverrides(CHART_OVERRIDES);
      }).catch((error: unknown) => {
        console.warn("Failed to enforce dark chart theme", error);
      });

      // Ensure volume study exists (avoid duplicates) and shrink its pane to ~10%
      const chart = tvWidget.activeChart();
      const studies = chart.getAllStudies();
      const hasVolume = studies.some((s: { name: string }) => s.name === 'Volume');

      const resizePanes = () => {
        try {
          const panes = chart.getPanes();
          if (panes.length >= 2) {
            panes[0].setHeight(90);
            panes[panes.length - 1].setHeight(50);
          }
        } catch (e) {
          // Ignore if pane resizing is not supported
        }
      };

      if (hasVolume) {
        resizePanes();
      } else {
        chart.createStudy('Volume', false, false).then(() => resizePanes());
      }

      // Expose visible price range getter
      onVisibleRangeGetterRef.current?.(() => {
        try {
          const panes = tvWidgetRef.current?.activeChart()?.getPanes();
          if (!panes || panes.length === 0) return null;
          const range = panes[0].getMainSourcePriceRange();
          if (!range) return null;
          const min = range.minValue();
          const max = range.maxValue();
          if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) return null;
          return { min, max };
        } catch {
          return null;
        }
      });
    });

    // ResizeObserver to handle panel resizing
    let resizeObserver: ResizeObserver | null = null;
    if (chartContainerRef.current) {
      resizeObserver = new ResizeObserver(() => {
        // Debounce resize calls
        if (tvWidgetRef.current) {
          try {
            // Force TradingView to recalculate its size
            window.dispatchEvent(new Event('resize'));
          } catch (e) {
            // Ignore errors during resize
          }
        }
      });
      resizeObserver.observe(chartContainerRef.current);
    }

    return () => {
      chartReadyRef.current = false;
      setChartReady(false);
      onVisibleRangeGetterRef.current?.(null);
      symbolSwitchInFlightRef.current = false;
      clearAllChartLines();
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      if (tvWidgetRef.current) {
        tvWidgetRef.current.remove();
        tvWidgetRef.current = null;
      }
    };
  }, [cssUrl, clearAllChartLines]);

  useEffect(() => {
    if (!tvWidgetRef.current) return;
    let disposed = false;
    let fallbackTimer: number | null = null;
    const markSwitchDone = () => {
      if (disposed || !symbolSwitchInFlightRef.current) return;
      symbolSwitchInFlightRef.current = false;
      setSymbolSyncVersion((prev) => prev + 1);
    };

    try {
      const newSymbol = getSymbolString(activeExchange, activeTicker);
      symbolSwitchInFlightRef.current = true;
      clearAllChartLines();
      lastSymbolRef.current = newSymbol;
      tvWidgetRef.current.onChartReady(() => {
        if (disposed) return;
        const currentResolution = tvWidgetRef.current.activeChart().resolution();
        tvWidgetRef.current.setSymbol(newSymbol, currentResolution, () => {
          console.log("Symbol switched to", newSymbol);
          markSwitchDone();
        });
        fallbackTimer = window.setTimeout(() => {
          if (symbolSwitchInFlightRef.current) {
            console.warn("Symbol switch callback timeout, forcing line resync", { newSymbol });
            markSwitchDone();
          }
        }, 2500);
      });
    } catch (error) {
      symbolSwitchInFlightRef.current = false;
      console.error("Failed to switch symbol", error);
    }

    return () => {
      disposed = true;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
      }
    }
  }, [activeExchange.name, activeTicker.pair, clearAllChartLines]);

  // --- Orderbook subscription for real-time PnL on position lines ---
  useEffect(() => {
    if (!tvWidgetRef.current || !chartReadyRef.current) return;
    const rawPair = typeof activeTicker.pair === "string" && activeTicker.pair.trim() ? activeTicker.pair : "BTC-USD";
    const symbol = rawPair.replace("/", "-").replace("-PERP", "");

    const obId = ExtendedDatafeed.subscribeOrderbook(activeExchange.name, symbol, (orderbook: Orderbook) => {
      const bestBid = orderbook.bids?.[0]?.price || 0;
      const bestAsk = orderbook.asks?.[0]?.price || 0;
      const mid = (bestBid && bestAsk) ? (bestBid + bestAsk) / 2 : (bestBid || bestAsk || 0);
      if (mid <= 0) return;
      midPriceRef.current = mid;

      // Update position lines PnL in real time
      positionLinesRef.current.forEach((line, positionId) => {
        const meta = positionMetaRef.current.get(positionId);
        if (!meta) return;
        const absSize = Math.abs(parseFloat(meta.size) || 0);
        if (!absSize || !meta.price) return;
        const priceDiff = isLongSide(meta.side) ? mid - meta.price : meta.price - mid;
        const pnl = priceDiff * absSize;
        const pnlStr = `PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USD`;
        if (meta.pnl === pnlStr) return;
        meta.pnl = pnlStr;
        const pnlColor = pnl >= 0 ? colors.long.DEFAULT : colors.short.DEFAULT;
        const sideColor = isLongSide(meta.side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        try {
          line.setText(pnlStr);
          line.setBodyBackgroundColor('#2a2a2a');
          line.setBodyBorderColor(sideColor);
          line.setBodyTextColor(pnlColor);
        } catch { /* line may be stale */ }
      });
    });

    return () => {
      ExtendedDatafeed.unsubscribe(activeExchange.name, obId);
    };
  }, [activeExchange.name, activeTicker.pair, chartReady]);

  // --- Sync order & position lines ---
  useEffect(() => {
    if (!tvWidgetRef.current || !chartReadyRef.current || symbolSwitchInFlightRef.current) return;

    const chart = tvWidgetRef.current.activeChart();

    const removeOrderLine = (line: IOrderLineAdapter) => {
      try { line.remove(); } catch { /* ignore */ }
    };

    const removePositionLine = (line: IPositionLineAdapter) => {
      try { line.remove(); } catch { /* ignore */ }
    };

    const syncLines = () => {
      const symbol = getSymbolString(activeExchange, activeTicker);
      if (lastSymbolRef.current !== symbol) {
        clearAllChartLines();
        lastSymbolRef.current = symbol;
      }

      const currentOrders = new Map(openOrders.map((order) => [order.id, order]));
      const currentPositions = new Map(positions.map((pos) => [pos.id, pos]));

      // Remove stale order lines
      orderLinesRef.current.forEach((line, orderId) => {
        if (!currentOrders.has(orderId)) {
          removeOrderLine(line);
          orderLinesRef.current.delete(orderId);
          orderMetaRef.current.delete(orderId);
        }
      });

      // Remove stale position lines
      positionLinesRef.current.forEach((line, positionId) => {
        if (!currentPositions.has(positionId)) {
          removePositionLine(line);
          positionLinesRef.current.delete(positionId);
          positionMetaRef.current.delete(positionId);
        }
      });

      // --- Orders: LIMIT / TP / SL with cancel X button ---
      for (const order of openOrders) {
        const price = parseNumber(order.price);
        const absSize = Math.abs(parseNumber(order.size) ?? 0);
        if (price === null || price <= 0 || absSize <= 0) {
          const existing = orderLinesRef.current.get(order.id);
          if (existing) {
            removeOrderLine(existing);
            orderLinesRef.current.delete(order.id);
            orderMetaRef.current.delete(order.id);
          }
          continue;
        }
        const nativeSymbol = parseSymbol(order.market);
        const sizeText = `${absSize.toFixed(4)} ${nativeSymbol}`;
        const side = order.side || "";
        const reduceOnly = Boolean(order.reduceOnly);
        const meta = { price, size: sizeText, side, reduceOnly };
        const prevMeta = orderMetaRef.current.get(order.id);
        if (prevMeta && prevMeta.price === meta.price && prevMeta.size === meta.size && prevMeta.side === meta.side && prevMeta.reduceOnly === meta.reduceOnly) {
          continue;
        }

        const lineColor = isLongSide(side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        const usdValue = (price * absSize).toFixed(2);
        const label = reduceOnly
          ? `LIMIT ${usdValue} USD`
          : `LIMIT ${usdValue} USD`;
        const isNew = !orderLinesRef.current.has(order.id);
        const existingLine = orderLinesRef.current.get(order.id);
        const line = existingLine ?? chart.createOrderLine({ disableUndo: true });

        try {
          line
            .setPrice(price)
            .setText(label)
            .setQuantity(sizeText)
            .setLineColor(lineColor)
            .setLineStyle(LineStyle.Dashed)
            .setLineWidth(1)
            .setBodyTextColor(lineColor)
            .setBodyBackgroundColor('#2a2a2a')
            .setBodyBorderColor(lineColor)
            .setQuantityTextColor(lineColor)
            .setQuantityBackgroundColor('#2a2a2a')
            .setQuantityBorderColor(lineColor)
            .setCancelButtonBorderColor(lineColor)
            .setCancelButtonBackgroundColor('#2a2a2a')
            .setCancelButtonIconColor(lineColor)
            .setExtendLeft(true)
            .setLineLength(50)
            .setEditable(true)
            .setCancellable(true)
            .setCancelTooltip('Cancel order');
        } catch (error) {
          console.warn("Failed to configure order line", { orderId: order.id, error });
          removeOrderLine(line);
          orderLinesRef.current.delete(order.id);
          orderMetaRef.current.delete(order.id);
          continue;
        }

        if (isNew) {
          const orderId = order.id;
          line.onCancel(function () {
            handleCancelOrderRef.current(orderId);
          });
          line.onMove(function (this: IOrderLineAdapter) {
            const newPrice = this.getPrice();
            const m = orderMetaRef.current.get(orderId);
            if (m) m.price = newPrice;
          });
        }

        orderLinesRef.current.set(order.id, line);
        orderMetaRef.current.set(order.id, meta);
      }

      // --- Positions: PNL display with close X button ---
      for (const position of positions) {
        const entryPrice = parseNumber(position.entryPrice);
        const absSize = Math.abs(parseNumber(position.size) ?? 0);
        if (entryPrice === null || entryPrice <= 0 || absSize <= 0) {
          const existing = positionLinesRef.current.get(position.id);
          if (existing) {
            removePositionLine(existing);
            positionLinesRef.current.delete(position.id);
            positionMetaRef.current.delete(position.id);
          }
          continue;
        }
        const nativeSymbol = parseSymbol(position.market);
        const sizeText = `${absSize.toFixed(4)} ${nativeSymbol}`;
        const side = position.side || "";

        // Calculate PnL from mid price or snapshot
        const mid = midPriceRef.current;
        let pnl = parseNumber(position.unrealizedPnl) ?? 0;
        if (mid > 0 && entryPrice > 0 && absSize > 0) {
          const priceDiff = isLongSide(side) ? mid - entryPrice : entryPrice - mid;
          pnl = priceDiff * absSize;
        }
        const pnlStr = `PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USD`;

        const meta = { price: entryPrice, size: sizeText, side, pnl: pnlStr };
        const prevMeta = positionMetaRef.current.get(position.id);
        if (prevMeta && prevMeta.price === meta.price && prevMeta.size === meta.size && prevMeta.side === meta.side && prevMeta.pnl === meta.pnl) {
          continue;
        }

        const lineColor = isLongSide(side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        const pnlColor = pnl >= 0 ? colors.long.DEFAULT : colors.short.DEFAULT;
        const isNew = !positionLinesRef.current.has(position.id);
        const existingLine = positionLinesRef.current.get(position.id);
        const line = existingLine ?? chart.createPositionLine({ disableUndo: true });

        try {
          line
            .setPrice(entryPrice)
            .setText(pnlStr)
            .setQuantity(sizeText)
            .setLineColor(lineColor)
            .setLineStyle(LineStyle.Dotted)
            .setLineWidth(1)
            .setBodyTextColor(pnlColor)
            .setBodyBackgroundColor('#2a2a2a')
            .setBodyBorderColor(lineColor)
            .setQuantityTextColor('#2a2a2a')
            .setQuantityBackgroundColor(lineColor)
            .setQuantityBorderColor(lineColor)
            .setCloseButtonBackgroundColor('#2a2a2a')
            .setCloseButtonBorderColor(colors.short.DEFAULT)
            .setCloseButtonIconColor(colors.short.DEFAULT)
            .setCloseTooltip('Close position (Market)')
            .setExtendLeft(true)
            .setLineLength(65);
        } catch (error) {
          console.warn("Failed to configure position line", { positionId: position.id, error });
          removePositionLine(line);
          positionLinesRef.current.delete(position.id);
          positionMetaRef.current.delete(position.id);
          continue;
        }

        if (isNew) {
          const pos = position;
          line.onClose(function () {
            handleClosePositionRef.current(pos);
          });
        }

        positionLinesRef.current.set(position.id, line);
        positionMetaRef.current.set(position.id, meta);
      }
    };

    try {
      syncLines();
    } catch (error) {
      console.error("Failed to sync chart lines", error);
    }
  }, [activeExchange.name, activeTicker.pair, openOrders, positions, clearAllChartLines, symbolSyncVersion]);

  // Grid preview lines
  useEffect(() => {
    if (!tvWidgetRef.current || !chartReadyRef.current) return;

    let chart: ReturnType<typeof tvWidgetRef.current.activeChart>;
    try {
      chart = tvWidgetRef.current.activeChart();
    } catch {
      return; // Chart not ready during symbol transition
    }

    const gridColorMap: Record<string, string> = {
      long: colors.long.DEFAULT,
      short: colors.short.DEFAULT,
      sl: '#ef4444',   // red-500
      tp: '#22c55e',   // green-500
    };

    const currentIds = new Set(gridPreviewLines.map((l) => l.id));

    // Remove stale
    gridPreviewLinesRef.current.forEach((line, id) => {
      if (!currentIds.has(id)) {
        try { line.remove(); } catch { /* ignore */ }
        gridPreviewLinesRef.current.delete(id);
      }
    });

    // Draggable line IDs (SL, TP, range bounds, mid, scaled bounds)
    const draggableIds = new Set([
      'sl-long', 'sl-short', 'tp-long', 'tp-short',
      'sl-low', 'sl-high',
      'range-low', 'range-high', 'range-mid',
      'scaled-from', 'scaled-to',
    ]);

    // Helper to apply opacity to hex color
    const applyOpacity = (hexColor: string, opacity: number) => {
      // Convert hex to rgb then to rgba
      const hex = hexColor.replace('#', '');
      const r = parseInt(hex.substring(0, 2), 16);
      const g = parseInt(hex.substring(2, 4), 16);
      const b = parseInt(hex.substring(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${opacity})`;
    };

    // Add / update
    for (const preview of gridPreviewLines) {
      const price = Number(preview.price);
      if (!Number.isFinite(price) || price <= 0) {
        const existing = gridPreviewLinesRef.current.get(preview.id);
        if (existing) {
          try { existing.remove(); } catch { /* ignore */ }
          gridPreviewLinesRef.current.delete(preview.id);
        }
        continue;
      }
      const baseColor = gridColorMap[preview.color] || colors.text.muted;
      const opacity = preview.opacity ?? 1;
      const lineColor = opacity < 1 ? applyOpacity(baseColor, opacity) : baseColor;
      const isSlTp = preview.color === 'sl' || preview.color === 'tp';
      const isDraggable = draggableIds.has(preview.id);
      const isScaledOrder = preview.id.startsWith('scaled-order-');
      const isScaledBoundary = preview.id === 'scaled-from' || preview.id === 'scaled-to';

      const existing = gridPreviewLinesRef.current.get(preview.id);
      const isNew = !existing;
      let line: IOrderLineAdapter;
      try {
        line = existing ?? chart.createOrderLine({ disableUndo: true });
      } catch {
        continue; // Chart not ready during symbol transition
      }

      // Determine line style: all scaled lines are solid, boundaries are thicker
      const lineWidth = isSlTp ? 2 : isScaledBoundary ? 2 : 1;
      const lineStyle = isSlTp || isScaledBoundary || isScaledOrder ? LineStyle.Solid : LineStyle.Dotted;

      // For scaled orders: FROM/LAST labels on left (text), intermediate - only size on right
      let textLabel = preview.label;
      let quantityLabel = preview.size || '';
      if (isScaledOrder) {
        // Intermediate lines: only size on right, no label
        textLabel = '';
        quantityLabel = preview.size || '';
      }

      try {
        line
          .setPrice(price)
          .setText(textLabel)
          .setQuantity(quantityLabel)
          .setLineColor(lineColor)
          .setLineStyle(lineStyle)
          .setLineWidth(lineWidth)
          .setBodyTextColor('#ffffff')
          .setBodyBackgroundColor(lineColor)
          .setBodyBorderColor(lineColor)
          .setQuantityTextColor('#ffffff')
          .setQuantityBackgroundColor(lineColor)
          .setQuantityBorderColor(lineColor)
          .setExtendLeft(true)
          .setEditable(isDraggable)
          .setCancellable(false);
      } catch (error) {
        console.warn("Failed to configure grid preview line", { lineId: preview.id, error });
        try { line.remove(); } catch { /* ignore */ }
        gridPreviewLinesRef.current.delete(preview.id);
        continue;
      }

      if (isDraggable && isNew) {
        const lineId = preview.id;
        line.onMove(function (this: IOrderLineAdapter) {
          const newPrice = this.getPrice();
          onGridLineMoveRef.current?.(lineId, newPrice);
        });
      }

      gridPreviewLinesRef.current.set(preview.id, line);
    }
  }, [gridPreviewLines]);

  // Arbitrage mode: overlay second exchange as Compare study, switch to Line chart
  useEffect(() => {
    if (!tvWidgetRef.current || !chartReadyRef.current) return;

    const chart = tvWidgetRef.current.activeChart();

    if (arbitrageMode && arbitrageExchanges.length === 2) {
      // Switch to Line chart type
      chart.setChartType(2);

      // Set symbol to exchange A
      const rawPair =
        typeof activeTicker.pair === "string" && activeTicker.pair.trim()
          ? activeTicker.pair
          : "BTC-USD";
      const pair = rawPair.replace("/", "-").replace("-PERP", "");
      const symbolA = `${arbitrageExchanges[0].name}:${pair}`;
      chart.setSymbol(symbolA);

      // Remove previous compare study if exists
      if (compareStudyIdRef.current) {
        try {
          chart.removeEntity(compareStudyIdRef.current);
        } catch { /* ignore */ }
        compareStudyIdRef.current = null;
      }

      // Add Overlay study for exchange B (actual prices, same right scale, with exchange name)
      const rawPairB =
        typeof activeTickerB?.pair === "string" && activeTickerB.pair.trim()
          ? activeTickerB.pair
          : rawPair;
      const pairB = rawPairB.replace("/", "-").replace("-PERP", "");
      const symbolB = `${arbitrageExchanges[1].name}:${pairB}`;
      chart.createStudy(
        'Overlay',
        true,   // forceOverlay — draw on main pane
        false,  // lock
        { symbol: symbolB },
        {},     // overrides
        { priceScale: 'as-series' }  // same price scale as main series (right)
      ).then((entityId: string) => {
        compareStudyIdRef.current = entityId;
      });
    } else {
      // Remove compare study and switch back to Candles
      if (compareStudyIdRef.current) {
        try {
          chart.removeEntity(compareStudyIdRef.current);
        } catch { /* ignore */ }
        compareStudyIdRef.current = null;
      }
      chart.setChartType(1);
    }
  }, [arbitrageMode, arbitrageExchanges, chartReady, activeTicker.pair, activeTickerB?.pair]);

  return (
    <div style={{ position: "relative", height: "100%", width: "100%" }}>
      {!chartReady && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.bg.primary,
            zIndex: 10,
          }}
        >
          <div style={{ position: "relative", height: 32, overflow: "hidden" }}>
            <img
              src="/logo-full.svg"
              alt="terminal"
              style={{ height: 32, opacity: 0.25 }}
            />
            <div
              style={{
                position: "absolute",
                inset: 0,
                maskImage: "url(/logo-full.svg)",
                WebkitMaskImage: "url(/logo-full.svg)",
                maskSize: "contain",
                WebkitMaskSize: "contain",
                maskRepeat: "no-repeat",
                WebkitMaskRepeat: "no-repeat",
                maskPosition: "center",
                WebkitMaskPosition: "center",
                background:
                  "linear-gradient(90deg, transparent 0%, transparent 30%, rgba(255,255,255,0.9) 50%, transparent 70%, transparent 100%)",
                backgroundSize: "200% 100%",
                animation: "logoSweep 5s ease-in-out infinite",
              }}
            />
          </div>
          <style>{`
            @keyframes logoSweep {
              0% { background-position: 200% 0; }
              100% { background-position: -200% 0; }
            }
          `}</style>
        </div>
      )}
      <div ref={chartContainerRef} style={{ height: "100%", width: "100%" }} />
    </div>
  );
};
