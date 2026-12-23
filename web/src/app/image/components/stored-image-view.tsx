"use client";

import { useEffect, useRef, useState } from "react";

import { getStoredImageSrc, rememberNaturalSize } from "@/app/image/lib/image-assets";
import { cn } from "@/lib/utils";
import type { StoredImage } from "@/store/image-conversations";

type StoredImageViewProps = {
  image: StoredImage;
  alt: string;
  className?: string;
  /** 立即解码。默认等进入可视区（所在滚动容器标记 data-scroll-root）再解码 base64 */
  eager?: boolean;
  onNaturalSize?: (size: [number, number]) => void;
};

export function StoredImageView({ image, alt, className, eager = false, onNaturalSize }: StoredImageViewProps) {
  const holderRef = useRef<HTMLSpanElement>(null);
  const [isVisible, setIsVisible] = useState(eager);

  useEffect(() => {
    const element = holderRef.current;
    if (isVisible || !element) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsVisible(true);
        }
      },
      { root: element.closest("[data-scroll-root]"), rootMargin: "400px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [isVisible]);

  if (!isVisible) {
    return <span ref={holderRef} aria-hidden="true" className={cn("block bg-muted", className)} />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- blob: 地址，next/image 无法优化
    <img
      src={getStoredImageSrc(image)}
      alt={alt}
      decoding="async"
      draggable={false}
      className={cn("block object-cover", className)}
      onLoad={(event) => {
        const size: [number, number] = [event.currentTarget.naturalWidth, event.currentTarget.naturalHeight];
        rememberNaturalSize(image.id, size);
        onNaturalSize?.(size);
      }}
    />
  );
}
