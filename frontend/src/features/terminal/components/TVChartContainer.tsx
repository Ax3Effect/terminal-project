import { useEffect, useRef, useState } from "react";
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
  gridPreviewLines?: GridPreviewLine[];
  onGridLineMove?: (id: string, newPrice: number) => void;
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

export const TVChartContainer = ({
  activeExchange,
  activeTicker,
  openOrders = [],
  positions = [],
  gridPreviewLines = [],
  onGridLineMove,
  arbitrageMode = false,
  arbitrageExchanges = [],
}: TVChartContainerProps) => {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const tvWidgetRef = useRef<any>(null);
  const chartReadyRef = useRef(false);
  const orderLinesRef = useRef(new Map<string, IOrderLineAdapter>());
  const orderMetaRef = useRef(
    new Map<string, { price: number; size: string; side: string; reduceOnly: boolean }>()
  );
  const positionLinesRef = useRef(new Map<string, IPositionLineAdapter>());
  const positionMetaRef = useRef(new Map<string, { price: number; size: string; side: string }>());
  const gridPreviewLinesRef = useRef(new Map<string, IOrderLineAdapter>());
  const onGridLineMoveRef = useRef(onGridLineMove);
  onGridLineMoveRef.current = onGridLineMove;
  const lastSymbolRef = useRef<string | null>(null);
  const compareStudyIdRef = useRef<string | null>(null);
  const [cssUrl, setCssUrl] = useState<string>("");
  const [chartReady, setChartReady] = useState(false);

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
        "paneProperties.crossHairProperties.color": colors.chart.crosshair,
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
      setChartReady(true);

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

    const chart = tvWidgetRef.current.activeChart();

    const removeOrderLine = (line: IOrderLineAdapter) => {
      try {
        line.remove();
      } catch (error) {
        // Ignore removal errors for stale entities
      }
    };

    const removePositionLine = (line: IPositionLineAdapter) => {
      try {
        line.remove();
      } catch (error) {
        // Ignore removal errors for stale entities
      }
    };

    const clearAllLines = () => {
      orderLinesRef.current.forEach((line) => removeOrderLine(line));
      positionLinesRef.current.forEach((line) => removePositionLine(line));
      gridPreviewLinesRef.current.forEach((line) => removeOrderLine(line));
      orderLinesRef.current.clear();
      orderMetaRef.current.clear();
      positionLinesRef.current.clear();
      positionMetaRef.current.clear();
      gridPreviewLinesRef.current.clear();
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

    const styleOrderLine = (
      line: IOrderLineAdapter,
      options: { price: number; label: string; quantity: string; color: string }
    ) => {
      line
        .setPrice(options.price)
        .setText(options.label)
        .setQuantity(options.quantity)
        .setLineColor(options.color)
        .setLineStyle(LineStyle.Dashed)
        .setLineWidth(2)
        .setBodyTextColor(options.color)
        .setQuantityTextColor(options.color)
        .setBodyBorderColor(options.color)
        .setQuantityBorderColor(options.color)
        .setExtendLeft(true)
        .setEditable(false)
        .setCancellable(false);
    };

    const stylePositionLine = (
      line: IPositionLineAdapter,
      options: { price: number; label: string; quantity: string; color: string }
    ) => {
      line
        .setPrice(options.price)
        .setText(options.label)
        .setQuantity(options.quantity)
        .setLineColor(options.color)
        .setLineStyle(LineStyle.Dashed)
        .setLineWidth(3)
        .setBodyTextColor(options.color)
        .setQuantityTextColor(options.color)
        .setBodyBorderColor(options.color)
        .setQuantityBorderColor(options.color)
        .setExtendLeft(true);
    };

    const syncLines = () => {
      const symbol = getSymbolString(activeExchange, activeTicker);
      if (lastSymbolRef.current !== symbol) {
        clearAllLines();
        lastSymbolRef.current = symbol;
      }

      const currentOrders = new Map(openOrders.map((order) => [order.id, order]));
      const currentPositions = new Map(positions.map((pos) => [pos.id, pos]));

      orderLinesRef.current.forEach((line, orderId) => {
        if (!currentOrders.has(orderId)) {
          removeOrderLine(line);
          orderLinesRef.current.delete(orderId);
          orderMetaRef.current.delete(orderId);
        }
      });

      positionLinesRef.current.forEach((line, positionId) => {
        if (!currentPositions.has(positionId)) {
          removePositionLine(line);
          positionLinesRef.current.delete(positionId);
          positionMetaRef.current.delete(positionId);
        }
      });

      for (const order of openOrders) {
        const price = parseNumber(order.price);
        if (price === null) {
          const existing = orderLinesRef.current.get(order.id);
          if (existing) {
            removeOrderLine(existing);
            orderLinesRef.current.delete(order.id);
            orderMetaRef.current.delete(order.id);
          }
          continue;
        }
        const sizeText = formatValue(order.size);
        const side = order.side || "";
        const reduceOnly = Boolean(order.reduceOnly);
        const meta = { price, size: sizeText, side, reduceOnly };
        const prevMeta = orderMetaRef.current.get(order.id);
        if (prevMeta && prevMeta.price === meta.price && prevMeta.size === meta.size && prevMeta.side === meta.side && prevMeta.reduceOnly === meta.reduceOnly) {
          continue;
        }

        const lineColor = isLongSide(side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        const label = `${isLongSide(side) ? "BUY" : "SELL"}${reduceOnly ? " RO" : ""}`.trim();
        const existingLine = orderLinesRef.current.get(order.id);
        const line = existingLine ?? chart.createOrderLine({ disableUndo: true });
        styleOrderLine(line, { price, label, quantity: sizeText, color: lineColor });
        orderLinesRef.current.set(order.id, line);
        orderMetaRef.current.set(order.id, meta);
      }

      for (const position of positions) {
        const price = parseNumber(position.entryPrice);
        if (price === null) {
          const existing = positionLinesRef.current.get(position.id);
          if (existing) {
            removePositionLine(existing);
            positionLinesRef.current.delete(position.id);
            positionMetaRef.current.delete(position.id);
          }
          continue;
        }
        const sizeText = formatValue(position.size);
        const side = position.side || "";
        const meta = { price, size: sizeText, side };
        const prevMeta = positionMetaRef.current.get(position.id);
        if (prevMeta && prevMeta.price === meta.price && prevMeta.size === meta.size && prevMeta.side === meta.side) {
          continue;
        }

        const lineColor = isLongSide(side) ? colors.long.DEFAULT : colors.short.DEFAULT;
        const label = `POS ${isLongSide(side) ? "LONG" : "SHORT"}`.trim();
        const existingLine = positionLinesRef.current.get(position.id);
        const line = existingLine ?? chart.createPositionLine({ disableUndo: true });
        stylePositionLine(line, { price, label, quantity: sizeText, color: lineColor });
        positionLinesRef.current.set(position.id, line);
        positionMetaRef.current.set(position.id, meta);
      }
    };

    try {
      syncLines();
    } catch (error) {
      console.error("Failed to sync chart lines", error);
    }
  }, [activeExchange.name, activeTicker.pair, openOrders, positions]);

  // Grid preview lines
  useEffect(() => {
    if (!tvWidgetRef.current || !chartReadyRef.current) return;

    const chart = tvWidgetRef.current.activeChart();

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
      const baseColor = gridColorMap[preview.color] || colors.text.muted;
      const opacity = preview.opacity ?? 1;
      const lineColor = opacity < 1 ? applyOpacity(baseColor, opacity) : baseColor;
      const isSlTp = preview.color === 'sl' || preview.color === 'tp';
      const isDraggable = draggableIds.has(preview.id);
      const isScaledOrder = preview.id.startsWith('scaled-order-');
      const isScaledBoundary = preview.id === 'scaled-from' || preview.id === 'scaled-to';

      const existing = gridPreviewLinesRef.current.get(preview.id);
      const isNew = !existing;
      const line = existing ?? chart.createOrderLine({ disableUndo: true });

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

      line
        .setPrice(preview.price)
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
      const symbolB = `${arbitrageExchanges[1].name}:${pair}`;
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
  }, [arbitrageMode, arbitrageExchanges, chartReady, activeTicker.pair]);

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
