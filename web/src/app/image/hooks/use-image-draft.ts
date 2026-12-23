"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { fileToReference, pickImageFiles } from "@/app/image/lib/image-assets";
import {
  AUTO_RATIO,
  CUSTOM_RATIO,
  RATIO_SIZES,
  aspectOf,
  clampImageCount,
  parseSize,
  resolveDimensions,
  resolveRequestSize,
  resolveTier,
  selectionFromTurn,
  type SizeSelection,
} from "@/app/image/lib/image-options";
import { fetchModels, type ImageModel } from "@/lib/api";
import type { ImageTurn, StoredReferenceImage } from "@/store/image-conversations";

const STORAGE_KEYS = {
  ratio: "chatgpt2api:image_last_ratio",
  tier: "chatgpt2api:image_last_tier",
  quality: "chatgpt2api:image_last_quality",
  model: "chatgpt2api:image_last_model",
  count: "chatgpt2api:image_last_count",
  customSize: "chatgpt2api:image_last_custom_size",
};

// 后端未返回默认生图模型时的兜底值
const DEFAULT_IMAGE_MODEL = "gpt-image-2";

export type ImageDraft = SizeSelection & {
  prompt: string;
  model: ImageModel;
  quality: string;
  count: number;
  references: StoredReferenceImage[];
};

function readStoredDraft(): ImageDraft {
  const read = (key: string) => window.localStorage.getItem(key) || "";
  const ratio = read(STORAGE_KEYS.ratio);
  const custom = parseSize(read(STORAGE_KEYS.customSize));
  return {
    prompt: "",
    references: [],
    model: read(STORAGE_KEYS.model) || DEFAULT_IMAGE_MODEL,
    ratio: ratio === AUTO_RATIO || ratio === CUSTOM_RATIO || RATIO_SIZES[ratio] ? ratio : "1:1",
    tier: read(STORAGE_KEYS.tier) || "1k",
    customWidth: custom?.[0] ?? 1024,
    customHeight: custom?.[1] ?? 1024,
    quality: read(STORAGE_KEYS.quality) || "auto",
    count: clampImageCount(read(STORAGE_KEYS.count)),
  };
}

/** 只记住用户主动改过的参数，模型的兜底值不会被当成用户的选择写进去 */
function rememberParams(next: Partial<ImageDraft>) {
  const write = (key: string, value: unknown) => {
    if (value !== undefined) {
      window.localStorage.setItem(key, String(value));
    }
  };
  write(STORAGE_KEYS.ratio, next.ratio);
  write(STORAGE_KEYS.tier, next.tier);
  write(STORAGE_KEYS.quality, next.quality);
  write(STORAGE_KEYS.model, next.model);
  write(STORAGE_KEYS.count, next.count);
}

/** 待提交的提示词、参考图与参数。参数会记到 localStorage，下次打开沿用 */
export function useImageDraft() {
  const [draft, setDraft] = useState(readStoredDraft);
  const [models, setModels] = useState<ImageModel[]>(() => [draft.model]);

  const patch = useCallback((next: Partial<ImageDraft>) => {
    rememberParams(next);
    setDraft((current) => ({ ...current, ...next }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchModels()
      .then((data) => {
        const ids = (Array.isArray(data.data) ? data.data : []).map((item) => String(item.id || "").trim());
        const available = [...new Set(ids)].filter((id) => id.toLowerCase().includes("image"));
        if (cancelled || available.length === 0) {
          return;
        }
        setModels(available);
        const preferred = String(data.default_image_model || "").trim();
        setDraft((current) => {
          // 没有本地记录时用后端默认模型，而不是占位的兜底值
          const remembered = window.localStorage.getItem(STORAGE_KEYS.model);
          if (remembered && available.includes(current.model)) {
            return current;
          }
          return { ...current, model: available.includes(preferred) ? preferred : available[0] };
        });
      })
      .catch(() => {
        // 拿不到型号列表时保留当前模型，仍然可以提交
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { ratio, tier, model, customWidth, customHeight } = draft;
  useEffect(() => {
    window.localStorage.setItem(STORAGE_KEYS.customSize, `${customWidth}x${customHeight}`);
  }, [customWidth, customHeight]);

  const addReferences = useCallback((references: StoredReferenceImage[]) => {
    setDraft((current) => ({ ...current, references: [...current.references, ...references] }));
  }, []);

  const addFiles = useCallback(
    async (files: Iterable<File>) => {
      const images = pickImageFiles(files);
      if (images.length === 0) {
        return;
      }
      try {
        addReferences(await Promise.all(images.map(fileToReference)));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "读取参考图失败");
      }
    },
    [addReferences],
  );

  const removeReference = useCallback((index: number) => {
    setDraft((current) => ({ ...current, references: current.references.filter((_, i) => i !== index) }));
  }, []);

  /** 提交后只清空提示词和参考图，参数保留 */
  const clearInputs = useCallback(() => setDraft((current) => ({ ...current, prompt: "", references: [] })), []);

  const loadFromTurn = useCallback(
    (turn: ImageTurn) =>
      patch({
        ...selectionFromTurn(turn),
        prompt: turn.prompt,
        model: turn.model,
        quality: turn.quality,
        count: clampImageCount(turn.count),
        references: turn.referenceImages,
      }),
    [patch],
  );

  const resolved = useMemo(() => {
    const selection = { ratio, tier, customWidth, customHeight };
    const size = resolveRequestSize(selection, model);
    return {
      size,
      tier: resolveTier(ratio, tier, model),
      dimensions: resolveDimensions(selection, model),
      aspect: aspectOf(ratio, size),
    };
  }, [ratio, tier, customWidth, customHeight, model]);

  return { draft, resolved, models, patch, addReferences, addFiles, removeReference, clearInputs, loadFromTurn };
}

export type ImageDraftController = ReturnType<typeof useImageDraft>;
