export const resolutionToInterval = (resolution: string): string => {
  const mapping: Record<string, string> = {
    "1": "PT1M",
    "5": "PT5M",
    "15": "PT15M",
    "30": "PT30M",
    "60": "PT1H",
    "120": "PT2H",
    "240": "PT4H",
    "360": "PT6H",
    "720": "PT12H",
    D: "P1D",
    "1D": "P1D",
    W: "P7D",
    "1W": "P7D",
    M: "P30D",
    "1M": "P30D",
  };

  return mapping[resolution] || "PT1H";
};
