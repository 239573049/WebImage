"use client";

import { useState } from "react";

import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type NumberFieldProps = {
  value: number;
  min: number;
  max: number;
  label: string;
  className?: string;
  onChange: (value: number) => void;
};

/** 数字输入：编辑过程中允许清空或暂时越界，失焦时收回到合法范围 */
export function NumberField({ value, min, max, label, className, onChange }: NumberFieldProps) {
  const [text, setText] = useState<string | null>(null);
  return (
    <Input
      type="text"
      inputMode="numeric"
      aria-label={label}
      value={text ?? String(value)}
      onChange={(event) => {
        const next = event.target.value.replace(/\D/g, "").slice(0, 5);
        setText(next);
        const parsed = Number(next);
        if (next && parsed >= min && parsed <= max) {
          onChange(parsed);
        }
      }}
      onBlur={() => {
        if (text) {
          onChange(Math.min(max, Math.max(min, Number(text))));
        }
        setText(null);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.currentTarget.blur();
        }
      }}
      className={cn("text-center tabular-nums", className)}
    />
  );
}
