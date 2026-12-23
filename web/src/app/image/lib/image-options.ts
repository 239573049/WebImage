/** 生图参数的取值范围与换算规则。纯函数，不依赖浏览器，方便单测。 */

export type ImageTier = "1k" | "2k" | "4k";

export const AUTO_RATIO = "auto";
export const CUSTOM_RATIO = "custom";
export const MAX_IMAGE_COUNT = 100;
export const MIN_CUSTOM_EDGE = 64;
export const MAX_CUSTOM_EDGE = 4096;

export const IMAGE_TIERS: ImageTier[] = ["1k", "2k", "4k"];

/** 每种画幅在各清晰度下的像素尺寸；没有列出的组合表示不支持 */
export const RATIO_SIZES: Record<string, Partial<Record<ImageTier, [number, number]>>> = {
  "1:1": { "1k": [1024, 1024], "2k": [2048, 2048] },
  "2:3": { "1k": [1024, 1536] },
  "3:4": { "1k": [1024, 1365] },
  "9:16": { "1k": [1088, 1920], "2k": [1440, 2560], "4k": [2160, 3840] },
  "3:2": { "1k": [1536, 1024] },
  "4:3": { "1k": [1365, 1024] },
  "16:9": { "1k": [1920, 1088], "2k": [2560, 1440], "4k": [3840, 2160] },
};

export const QUALITY_OPTIONS = [
  { value: "auto", label: "自动" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
];

export type SizeSelection = {
  ratio: string;
  tier: string;
  customWidth: number;
  customHeight: number;
};

export function clampImageCount(value: unknown) {
  return Math.min(MAX_IMAGE_COUNT, Math.max(1, Math.floor(Number(value) || 1)));
}

/** 只有 codex 链路能真正输出 2K / 4K */
export function supportsHighResolution(model: string) {
  return model.toLowerCase().includes("codex");
}

export function isTierAvailable(ratio: string, tier: ImageTier, model: string) {
  if (!RATIO_SIZES[ratio]?.[tier]) {
    return false;
  }
  return tier === "1k" || supportsHighResolution(model);
}

/** 切换画幅或模型后原清晰度可能不再可用：退到不高于它的最高一档 */
export function resolveTier(ratio: string, tier: string, model: string): ImageTier {
  const wanted = Math.max(0, IMAGE_TIERS.indexOf(tier as ImageTier));
  for (let index = wanted; index > 0; index -= 1) {
    if (isTierAvailable(ratio, IMAGE_TIERS[index], model)) {
      return IMAGE_TIERS[index];
    }
  }
  return "1k";
}

/** 当前选择对应的像素尺寸；auto 交给模型决定，返回 null */
export function resolveDimensions(selection: SizeSelection, model: string): [number, number] | null {
  if (selection.ratio === CUSTOM_RATIO) {
    return [selection.customWidth, selection.customHeight];
  }
  const sizes = RATIO_SIZES[selection.ratio];
  if (!sizes) {
    return null;
  }
  return sizes[resolveTier(selection.ratio, selection.tier, model)] ?? null;
}

/** 提交给后端的 size 字段 */
export function resolveRequestSize(selection: SizeSelection, model: string) {
  const dimensions = resolveDimensions(selection, model);
  return dimensions ? `${dimensions[0]}x${dimensions[1]}` : "auto";
}

export function parseSize(size: string): [number, number] | null {
  const match = size.match(/^(\d+)x(\d+)$/);
  if (!match) {
    return null;
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? [width, height] : null;
}

/** 宽 / 高。优先看画幅名，其次看像素尺寸，都没有时按正方形占位 */
export function aspectOf(ratio: string, size: string) {
  const match = ratio.match(/^(\d+):(\d+)$/);
  if (match && Number(match[1]) > 0 && Number(match[2]) > 0) {
    return Number(match[1]) / Number(match[2]);
  }
  if (ratio === AUTO_RATIO) {
    return 1;
  }
  const parsed = parseSize(size);
  return parsed ? parsed[0] / parsed[1] : 1;
}

/** 从历史记录还原画幅选择。旧数据允许"画幅 1:1 + 手填 800x600"，尺寸与画幅表对不上时按自定义处理 */
export function selectionFromTurn(turn: { ratio: string; tier: string; size: string }): SizeSelection {
  const parsed = parseSize(turn.size);
  const fallback = { customWidth: parsed?.[0] ?? 1024, customHeight: parsed?.[1] ?? 1024 };
  if (turn.ratio === AUTO_RATIO) {
    return { ratio: AUTO_RATIO, tier: "1k", ...fallback };
  }
  const sizes = RATIO_SIZES[turn.ratio];
  if (sizes) {
    const known = parsed
      ? IMAGE_TIERS.find((tier) => sizes[tier]?.[0] === parsed[0] && sizes[tier]?.[1] === parsed[1])
      : (turn.tier as ImageTier);
    if (known) {
      return { ratio: turn.ratio, tier: known, ...fallback };
    }
  }
  return parsed ? { ratio: CUSTOM_RATIO, tier: "1k", ...fallback } : { ratio: "1:1", tier: "1k", ...fallback };
}

export function ratioLabel(ratio: string) {
  if (ratio === AUTO_RATIO) return "自动";
  if (ratio === CUSTOM_RATIO) return "自定义";
  return ratio;
}
