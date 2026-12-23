"use client";

import type { ClipboardEvent, KeyboardEvent, RefObject } from "react";

import { pickImageFiles } from "@/app/image/lib/image-assets";
import { Textarea } from "@/components/ui/textarea";

type PromptInputProps = {
  value: string;
  hasReferences: boolean;
  className?: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (value: string) => void;
  onFiles: (files: File[]) => void;
  onSubmit: () => void;
};

export function PromptInput({ value, hasReferences, className, textareaRef, onChange, onFiles, onSubmit }: PromptInputProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法用 Enter 选词时不提交
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    onSubmit();
  };
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = pickImageFiles(event.clipboardData.files);
    if (images.length > 0) {
      event.preventDefault();
      onFiles(images);
    }
  };
  return (
    <Textarea
      ref={textareaRef}
      aria-label="提示词"
      value={value}
      placeholder={hasReferences ? "描述要怎样修改参考图" : "描述你想要的画面：主体、场景、光线、风格"}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      className={className}
    />
  );
}
