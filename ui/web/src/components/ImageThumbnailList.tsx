import React from "react";
import type { SessionImage } from "./session/parseSession";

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
  return (
    <div className={`${className} flex flex-wrap gap-2`}>
      {images.map((img, idx) => (
        <button key={idx} type="button" onClick={() => onPreview?.(img)} className={btnClassName}>
          <img
            src={`data:${img.mimeType};base64,${img.data}`}
            alt={`${altPrefix} ${idx + 1}`}
            className={imgClassName}
          />
        </button>
      ))}
    </div>
  );
};
