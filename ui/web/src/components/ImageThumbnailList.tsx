import React from "react";
import type { SessionImage } from "./session/parseSession";

const SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

export function safeImageDataUrl(mimeType: string, data: string): string | null {
  const normalized = mimeType.trim().toLowerCase();
  if (!SAFE_IMAGE_MIME_TYPES.has(normalized)) return null;
  if (!data.trim()) return null;
  return `data:${normalized};base64,${data}`;
}

export const ImageThumbnailList: React.FC<{
  images?: SessionImage[];
  altPrefix: string;
  imgClassName?: string;
  btnClassName?: string;
  className?: string;
  onPreview?: (img: SessionImage) => void;
}> = ({
  images,
  altPrefix,
  imgClassName = "max-h-40 max-w-xs object-contain",
  btnClassName = "overflow-hidden rounded-xl transition hover:opacity-90",
  className = "mt-2",
  onPreview,
}) => {
  if (!images || images.length === 0) return null;
  const safeImages = images
    .map((img) => ({ img, src: safeImageDataUrl(img.mimeType, img.data) }))
    .filter((entry): entry is { img: SessionImage; src: string } => entry.src !== null);
  if (safeImages.length === 0) return null;
  return (
    <div className={`${className} flex flex-wrap gap-2`}>
      {safeImages.map(({ img, src }, idx) => (
        <button key={idx} type="button" onClick={() => onPreview?.(img)} className={btnClassName}>
          <img
            src={src}
            alt={`${altPrefix} ${idx + 1}`}
            className={imgClassName}
          />
        </button>
      ))}
    </div>
  );
};
