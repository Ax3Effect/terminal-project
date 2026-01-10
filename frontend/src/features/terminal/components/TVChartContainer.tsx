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

interface TVChartContainerProps {
  activeExchange: { name: string };
  activeTicker: { pair: string };
}

const getSymbolString = (exchange: { name: string }, ticker: { pair: string }) => {
  const pair = ticker.pair.replace("/", "-").replace("-PERP", "");
  return `${exchange.name}:${pair}`;
};

const toResolution = (value: string) => value as ResolutionString;

export const TVChartContainer = ({
  activeExchange,
  activeTicker,
}: TVChartContainerProps) => {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const tvWidgetRef = useRef<any>(null);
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

  return <div ref={chartContainerRef} style={{ height: "100%", width: "100%" }} />;
};
