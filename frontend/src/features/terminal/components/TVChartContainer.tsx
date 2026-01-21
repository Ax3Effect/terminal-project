import { useEffect, useRef, useState } from "react";
import type {
  ChartingLibraryFeatureset,
  ChartingLibraryWidgetOptions,
  LanguageCode,
  ResolutionString,
} from "charting_library";
import { widget } from "charting_library";
import { ExtendedDatafeed } from "../datafeed/Datafeed";
import { colors } from "../styles/theme";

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
}

interface TVChartContainerProps {
  activeExchange: { name: string };
  activeTicker: { pair: string };
  openOrders?: ChartOrder[];
  positions?: ChartPosition[];
}

const getSymbolString = (exchange: { name: string }, ticker: { pair: string }) => {
  const pair = ticker.pair.replace("/", "-").replace("-PERP", "");
  return `${exchange.name}:${pair}`;
};

const toResolution = (value: string) => value as ResolutionString;

export const TVChartContainer = ({
  activeExchange,
  activeTicker,
  openOrders = [],
  positions = [],
}: TVChartContainerProps) => {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const tvWidgetRef = useRef<any>(null);
  const chartReadyRef = useRef(false);
  const orderLinesRef = useRef(new Map<string, string>());
  const orderMetaRef = useRef(
    new Map<string, { price: number; size: string; side: string; reduceOnly: boolean }>()
  );
  const positionLinesRef = useRef(new Map<string, string>());
  const positionMetaRef = useRef(new Map<string, { price: number; size: string; side: string }>());
  const lastSymbolRef = useRef<string | null>(null);
  const [cssUrl, setCssUrl] = useState<string>("");

  useEffect(() => {
    const cssContent = `
      .theme-dark:root {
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
      "use_localstorage_for_settings",
      "header_symbol_search",
      "header_compare",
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
      overrides: {
        "paneProperties.background": colors.bg.primary,
        "paneProperties.backgroundType": "solid",
        "paneProperties.vertGridProperties.color": "rgba(255, 255, 255, 0.05)",
        "paneProperties.horzGridProperties.color": "rgba(255, 255, 255, 0.05)",
        "paneProperties.crossHairProperties.color": `${colors.brand[500]}73`,
        "scalesProperties.backgroundColor": colors.bg.primary,
        "scalesProperties.textColor": colors.text.muted,
        "mainSeriesProperties.candleStyle.upColor": colors.long.DEFAULT,
        "mainSeriesProperties.candleStyle.downColor": colors.short.DEFAULT,
        "mainSeriesProperties.candleStyle.borderUpColor": colors.long.DEFAULT,
        "mainSeriesProperties.candleStyle.borderDownColor": colors.short.DEFAULT,
        "mainSeriesProperties.candleStyle.wickUpColor": colors.long.DEFAULT,
        "mainSeriesProperties.candleStyle.wickDownColor": colors.short.DEFAULT,
      },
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
      // Chart is ready, volume indicator will be created automatically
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
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      if (tvWidgetRef.current) {
        tvWidgetRef.current.remove();
        tvWidgetRef.current = null;
      }
    };
  }, [cssUrl]);

  useEffect(() => {
    if (!tvWidgetRef.current) return;

    try {
      const newSymbol = getSymbolString(activeExchange, activeTicker);
      tvWidgetRef.current.onChartReady(() => {
        tvWidgetRef.current.activeChart().setSymbol(newSymbol, () => {
          console.log("Symbol switched to", newSymbol);
        });
      });
    } catch (error) {
      console.error("Failed to switch symbol", error);
    }
  }, [activeExchange.name, activeTicker.pair]);

  useEffect(() => {
    if (!tvWidgetRef.current || !chartReadyRef.current) return;

    let cancelled = false;
    const chart = tvWidgetRef.current.activeChart();

    const removeLine = (id: string) => {
      try {
        chart.removeEntity(id, { disableUndo: true });
      } catch (error) {
        // Ignore removal errors for stale entities
      }
    };

    const clearAllLines = () => {
      orderLinesRef.current.forEach((entityId) => removeLine(entityId));
      positionLinesRef.current.forEach((entityId) => removeLine(entityId));
      orderLinesRef.current.clear();
      orderMetaRef.current.clear();
      positionLinesRef.current.clear();
      positionMetaRef.current.clear();
    };

    const parseNumber = (value: number | string | null | undefined) => {
      if (value === null || value === undefined) return null;
      if (typeof value === "number") return Number.isFinite(value) ? value : null;
      const cleaned = value.replace(/,/g, "");
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) ? parsed : null;
    };

    const formatValue = (value: number | string | null | undefined) => {
      if (value === null || value === undefined) return "";
      if (typeof value === "number") return value.toString();
      return value;
    };

    const isLongSide = (side: string) => {
      const normalized = side.toLowerCase();
      return normalized === "buy" || normalized === "long";
    };

    const syncLines = async () => {
      const symbol = getSymbolString(activeExchange, activeTicker);
      if (lastSymbolRef.current !== symbol) {
        clearAllLines();
        lastSymbolRef.current = symbol;
      }

      const currentOrders = new Map(openOrders.map((order) => [order.id, order]));
      const currentPositions = new Map(positions.map((pos) => [pos.id, pos]));

      orderLinesRef.current.forEach((entityId, orderId) => {
        if (!currentOrders.has(orderId)) {
          removeLine(entityId);
          orderLinesRef.current.delete(orderId);
          orderMetaRef.current.delete(orderId);
        }
      });

      positionLinesRef.current.forEach((entityId, positionId) => {
        if (!currentPositions.has(positionId)) {
          removeLine(entityId);
          positionLinesRef.current.delete(positionId);
          positionMetaRef.current.delete(positionId);
        }
      });

      for (const order of openOrders) {
        const price = parseNumber(order.price);
        if (price === null) continue;
        const sizeText = formatValue(order.size);
        const side = order.side || "";
        const reduceOnly = Boolean(order.reduceOnly);
        const meta = { price, size: sizeText, side, reduceOnly };
        const prevMeta = orderMetaRef.current.get(order.id);
        if (prevMeta && prevMeta.price === meta.price && prevMeta.size === meta.size && prevMeta.side === meta.side && prevMeta.reduceOnly === meta.reduceOnly) {
          continue;
        }

        const existingId = orderLinesRef.current.get(order.id);
        if (existingId) {
          removeLine(existingId);
          orderLinesRef.current.delete(order.id);
          orderMetaRef.current.delete(order.id);
        }

        const lineColor = isLongSide(side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        const label = `${isLongSide(side) ? "BUY" : "SELL"} ${sizeText}${reduceOnly ? " RO" : ""}`;
        const now = Math.floor(Date.now() / 1000);
        const entityId = await chart.createShape(
          { time: now, price },
          {
            shape: "horizontal_line",
            text: label.trim(),
            lock: true,
            disableSelection: true,
            disableSave: true,
            disableUndo: true,
            zOrder: "top",
            overrides: {
              "linetoolhorzline.linecolor": lineColor,
              "linetoolhorzline.linewidth": 2,
              "linetoolhorzline.textcolor": lineColor,
              "linetoolhorzline.showPrice": true,
            },
          }
        );
        if (cancelled) return;
        orderLinesRef.current.set(order.id, entityId);
        orderMetaRef.current.set(order.id, meta);
      }

      for (const position of positions) {
        const price = parseNumber(position.entryPrice);
        if (price === null) continue;
        const sizeText = formatValue(position.size);
        const side = position.side || "";
        const meta = { price, size: sizeText, side };
        const prevMeta = positionMetaRef.current.get(position.id);
        if (prevMeta && prevMeta.price === meta.price && prevMeta.size === meta.size && prevMeta.side === meta.side) {
          continue;
        }

        const existingId = positionLinesRef.current.get(position.id);
        if (existingId) {
          removeLine(existingId);
          positionLinesRef.current.delete(position.id);
          positionMetaRef.current.delete(position.id);
        }

        const lineColor = isLongSide(side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        const label = `POS ${isLongSide(side) ? "LONG" : "SHORT"} ${sizeText}`;
        const now = Math.floor(Date.now() / 1000);
        const entityId = await chart.createShape(
          { time: now, price },
          {
            shape: "horizontal_line",
            text: label.trim(),
            lock: true,
            disableSelection: true,
            disableSave: true,
            disableUndo: true,
            zOrder: "top",
            overrides: {
              "linetoolhorzline.linecolor": lineColor,
              "linetoolhorzline.linewidth": 3,
              "linetoolhorzline.textcolor": lineColor,
              "linetoolhorzline.showPrice": true,
            },
          }
        );
        if (cancelled) return;
        positionLinesRef.current.set(position.id, entityId);
        positionMetaRef.current.set(position.id, meta);
      }
    };

    syncLines().catch((error) => {
      console.error("Failed to sync chart lines", error);
    });

    return () => {
      cancelled = true;
    };
  }, [activeExchange.name, activeTicker.pair, openOrders, positions]);

  return <div ref={chartContainerRef} style={{ height: "100%", width: "100%" }} />;
};
