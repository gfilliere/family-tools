import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";

interface RecipeImageProps {
  src?: string | null;
  className: string;
  loading?: "lazy";
  fallback?: ComponentChildren;
}

export function RecipeImage({ src, className, loading, fallback }: RecipeImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) return <>{fallback}</>;
  return <img class={className} src={src} alt="" loading={loading} onError={() => setFailedSrc(src)} />;
}
