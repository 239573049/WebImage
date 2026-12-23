"use client";

import { Minus, Plus } from "lucide-react";
import type { ReactNode } from "react";

import { NumberField } from "@/app/image/components/number-field";
import { RatioGlyph } from "@/app/image/components/ratio-glyph";
import type { ImageDraftController } from "@/app/image/hooks/use-image-draft";
import {
  AUTO_RATIO,
  CUSTOM_RATIO,
  IMAGE_TIERS,
  MAX_CUSTOM_EDGE,
  MAX_IMAGE_COUNT,
  MIN_CUSTOM_EDGE,
  QUALITY_OPTIONS,
  RATIO_SIZES,
  aspectOf,
  clampImageCount,
  isTierAvailable,
  ratioLabel,
  supportsHighResolution,
} from "@/app/image/lib/image-options";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

const RATIO_CHOICES = [AUTO_RATIO, "1:1", "2:3", "3:4", "9:16", "3:2", "4:3", "16:9", CUSTOM_RATIO];

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-medium text-foreground">{label}</span>
        {hint ? <span className="truncate text-xs text-muted-foreground tabular-nums">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

export function ParamControls({ controller }: { controller: ImageDraftController }) {
  const { draft, resolved, models, patch } = controller;
  const modelChoices = models.includes(draft.model) ? models : [draft.model, ...models];
  const isPresetRatio = Boolean(RATIO_SIZES[draft.ratio]);
  const tierHint = supportsHighResolution(draft.model) ? "2K / 4K 仅支持部分画幅" : "2K / 4K 需使用 codex 模型";

  return (
    <div className="space-y-5">
      <Field label="画幅" hint={resolved.dimensions ? `${resolved.dimensions[0]} × ${resolved.dimensions[1]}` : "由模型决定"}>
        <div role="radiogroup" aria-label="画幅" className="grid grid-cols-5 gap-1.5">
          {RATIO_CHOICES.map((ratio) => {
            const active = ratio === draft.ratio;
            const free = ratio === AUTO_RATIO || ratio === CUSTOM_RATIO;
            return (
              <button
                key={ratio}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => patch({ ratio })}
                className={cn(
                  "flex h-[58px] flex-col items-center justify-center gap-1.5 rounded-xl border text-xs tabular-nums outline-none transition-colors focus-visible:ring-4 focus-visible:ring-ring/40",
                  ratio === CUSTOM_RATIO && "col-span-2",
                  active
                    ? "border-primary bg-primary/10 font-medium text-primary"
                    : "border-border bg-field text-muted-foreground hover:border-border-strong hover:text-foreground",
                )}
              >
                <RatioGlyph
                  aspect={ratio === CUSTOM_RATIO ? draft.customWidth / draft.customHeight : aspectOf(ratio, "")}
                  dashed={free}
                />
                {ratioLabel(ratio)}
              </button>
            );
          })}
        </div>
        {draft.ratio === CUSTOM_RATIO ? (
          <div className="flex items-center gap-2 pt-1">
            <NumberField
              label="宽度（像素）"
              value={draft.customWidth}
              min={MIN_CUSTOM_EDGE}
              max={MAX_CUSTOM_EDGE}
              onChange={(customWidth) => patch({ customWidth })}
              className="h-9"
            />
            <span aria-hidden="true" className="text-sm text-muted-foreground">×</span>
            <NumberField
              label="高度（像素）"
              value={draft.customHeight}
              min={MIN_CUSTOM_EDGE}
              max={MAX_CUSTOM_EDGE}
              onChange={(customHeight) => patch({ customHeight })}
              className="h-9"
            />
          </div>
        ) : null}
      </Field>

      {isPresetRatio ? (
        <Field label="清晰度" hint={tierHint}>
          <SegmentedControl
            aria-label="清晰度"
            value={resolved.tier}
            onValueChange={(tier) => patch({ tier })}
            options={IMAGE_TIERS.map((tier) => ({
              value: tier,
              label: tier.toUpperCase(),
              disabled: !isTierAvailable(draft.ratio, tier, draft.model),
            }))}
            className="flex w-full [&>button]:flex-1"
          />
        </Field>
      ) : null}

      <Field label="质量">
        <SegmentedControl
          aria-label="质量"
          value={draft.quality}
          onValueChange={(quality) => patch({ quality })}
          options={QUALITY_OPTIONS}
          className="flex w-full [&>button]:flex-1 [&>button]:px-0"
        />
      </Field>

      <Field label="模型">
        <Select value={draft.model} onValueChange={(model) => patch({ model })}>
          <SelectTrigger aria-label="模型">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {modelChoices.map((model) => (
              <SelectItem key={model} value={model}>
                {model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </div>
  );
}

export function CountStepper({ controller }: { controller: ImageDraftController }) {
  const { draft, patch } = controller;
  return (
    <div role="group" aria-label="张数" className="flex shrink-0 items-center gap-1">
      <Button
        variant="outline"
        size="icon"
        aria-label="减少一张"
        disabled={draft.count <= 1}
        onClick={() => patch({ count: clampImageCount(draft.count - 1) })}
      >
        <Minus />
      </Button>
      <NumberField
        label="生成张数"
        value={draft.count}
        min={1}
        max={MAX_IMAGE_COUNT}
        onChange={(count) => patch({ count })}
        className="h-9 w-12 px-1"
      />
      <Button
        variant="outline"
        size="icon"
        aria-label="增加一张"
        disabled={draft.count >= MAX_IMAGE_COUNT}
        onClick={() => patch({ count: clampImageCount(draft.count + 1) })}
      >
        <Plus />
      </Button>
    </div>
  );
}
