type CloudinaryImagePreset =
  | "hero"
  | "inline"
  | "thumb"
  | "panel"
  | "panel-tall"
  | "panel-wide"
  | "sales"
  | "ig-feed"
  | "ig-story";

type BuildCloudinaryImageUrlInput = {
  cloudName: string;
  publicId: string;
  preset: CloudinaryImagePreset;
  width?: number;
  /** Transformations inserted before the resize component (e.g. e_background_removal). */
  preTransforms?: string[];
  /** Transformations inserted after the resize component, before f_auto/q_auto (e.g. text overlays). */
  postTransforms?: string[];
};

type PresetDimensions = {
  width: number;
  height?: number;
};

const PRESET_DIMENSIONS: Record<CloudinaryImagePreset, PresetDimensions> = {
  hero: { width: 1280 },
  inline: { width: 960 },
  thumb: { width: 320, height: 240 },
  panel: { width: 640, height: 480 },
  "panel-tall": { width: 400, height: 720 }, // 5:9 portrait — panel-01, panel-02, panel-04
  "panel-wide": { width: 800, height: 450 }, // 16:9 landscape — panel-03
  sales: { width: 800 }, // bare w_N scale (no c_ mode) — sales gallery images
  "ig-feed": { width: 1080, height: 1350 }, // 4:5 portrait — Instagram Feed
  "ig-story": { width: 1080, height: 1920 }, // 9:16 vertical — Instagram Story
};

function encodePublicId(publicId: string): string {
  return publicId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return 1;
  const rounded = Math.round(width);
  if (rounded < 1) return 1;
  return rounded;
}

export function buildCloudinaryImageUrl({
  cloudName,
  publicId,
  preset,
  width,
  preTransforms,
  postTransforms,
}: BuildCloudinaryImageUrlInput): string {
  const trimmedCloudName = cloudName.trim();
  const trimmedPublicId = publicId.trim();

  if (!trimmedCloudName) {
    throw new Error("cloudName is required");
  }

  if (!trimmedPublicId) {
    throw new Error("publicId is required");
  }

  const presetDimensions = PRESET_DIMENSIONS[preset];
  const targetWidth = clampWidth(width ?? presetDimensions.width);

  const scaledHeight =
    presetDimensions.height !== undefined
      ? Math.round(
          (targetWidth / presetDimensions.width) * presetDimensions.height,
        )
      : undefined;

  const resizeComponent =
    preset === "sales"
      ? `w_${targetWidth}`
      : preset === "ig-feed" || preset === "ig-story"
        ? `c_pad,b_rgb:0d0d12,h_${scaledHeight ?? 1350},w_${targetWidth}`
        : preset === "thumb" || preset === "panel-tall" || preset === "panel-wide"
          ? `c_fill,g_auto,h_${scaledHeight ?? 240},w_${targetWidth}`
          : `c_limit,w_${targetWidth}`;

  const formatComponent =
    preset === "ig-feed" || preset === "ig-story" ? "f_jpg" : "f_auto";

  const transformations = [
    ...(preTransforms ?? []),
    resizeComponent,
    ...(postTransforms ?? []),
    formatComponent,
    "q_auto",
  ].join("/");
  const encodedPublicId = encodePublicId(trimmedPublicId);

  return `https://res.cloudinary.com/${trimmedCloudName}/image/upload/${transformations}/${encodedPublicId}`;
}


export function buildCloudinaryImageSrcset({
  cloudName,
  publicId,
  preset,
  widths = [480, 768, 1024, 1280],
}: BuildCloudinaryImageUrlInput & { widths?: number[] }): string {
  return widths
    .map(
      (w) =>
        `${buildCloudinaryImageUrl({ cloudName, publicId, preset, width: w })} ${w}w`,
    )
    .join(", ");
}

export function buildCloudinaryVideoUrl({
  cloudName,
  publicId,
  width = 1280,
}: {
  cloudName: string;
  publicId: string;
  width?: number;
}): string {
  const trimmedCloudName = cloudName.trim();
  const trimmedPublicId = publicId.trim();

  if (!trimmedCloudName) throw new Error("cloudName is required");
  if (!trimmedPublicId) throw new Error("publicId is required");

  const transformations = [
    `c_limit,w_${clampWidth(width)}`,
    "f_auto",
    "q_auto",
    "vc_auto",
  ].join("/");

  return `https://res.cloudinary.com/${trimmedCloudName}/video/upload/${transformations}/${encodePublicId(trimmedPublicId)}`;
}

export function buildCloudinaryVideoPosterUrl({
  cloudName,
  publicId,
  width = 1280,
}: {
  cloudName: string;
  publicId: string;
  width?: number;
}): string {
  const trimmedCloudName = cloudName.trim();
  const trimmedPublicId = publicId.trim();

  if (!trimmedCloudName) throw new Error("cloudName is required");
  if (!trimmedPublicId) throw new Error("publicId is required");

  return `https://res.cloudinary.com/${trimmedCloudName}/video/upload/fl_screenshot,pg_1,so_0,f_jpg,q_auto,w_${clampWidth(width)}/${encodePublicId(trimmedPublicId)}.jpg`;
}

/**
 * Resolve the Cloudinary cloud name for URL building. Server code prefers
 * process.env.CLOUDINARY_CLOUD_NAME; client bundles fall back to the inlined
 * PUBLIC_CLOUDINARY_CLOUD_NAME. Returns "" when neither is configured so
 * callers can fall back to a raw URL.
 */
export function resolveCloudName(): string {
  const fromServer =
    typeof process !== "undefined"
      ? process.env.CLOUDINARY_CLOUD_NAME
      : undefined;
  return (
    (fromServer ?? import.meta.env.PUBLIC_CLOUDINARY_CLOUD_NAME) ?? ""
  ).trim();
}

/**
 * Extract `{ cloudName, publicId }` from any Cloudinary image delivery URL
 * (raw or already transformed) and return an Instagram Graph API-compatible
 * HTTPS JPEG URL (`f_jpg,q_auto`) sized for Feed (1080x1350) or Story (1080x1920).
 */
export function buildInstagramImageUrl(
  imageUrl: string,
  target: "feed" | "story",
): string | null {
  if (!imageUrl || typeof imageUrl !== "string") return null;
  try {
    const parsed = new URL(imageUrl.trim());
    if (parsed.hostname !== "res.cloudinary.com") {
      return parsed.protocol === "https:" ? parsed.toString() : null;
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (
      segments.length < 4 ||
      segments[1] !== "image" ||
      segments[2] !== "upload"
    ) {
      return parsed.protocol === "https:" ? parsed.toString() : null;
    }

    const cloudName = resolveCloudName() || segments[0];
    let rest = segments.slice(3);

    // Strip leading transformation segments (contain commas, equals, or known flags)
    // and optional version segment (v1234567890)
    const knownTransformTokens = new Set([
      "f_auto",
      "f_jpg",
      "f_png",
      "f_webp",
      "q_auto",
      "fl_screenshot",
    ]);
    while (
      rest.length > 1 &&
      (rest[0].includes(",") ||
        rest[0].includes("=") ||
        knownTransformTokens.has(rest[0]) ||
        /^(?:w|h|c|g|e|l|b|o|r|a|dpr|ar)_[a-z0-9_:.-]+$/i.test(rest[0]))
    ) {
      rest = rest.slice(1);
    }
    if (rest.length > 1 && /^v\d+$/i.test(rest[0])) {
      rest = rest.slice(1);
    }
    if (rest.length === 0) return null;

    const last = rest[rest.length - 1];
    const dot = last.lastIndexOf(".");
    if (dot > 0) {
      rest[rest.length - 1] = last.slice(0, dot);
    }

    const publicId = rest.map((s) => decodeURIComponent(s)).join("/");
    if (!cloudName || !publicId) return null;

    return buildCloudinaryImageUrl({
      cloudName,
      publicId,
      preset: target === "story" ? "ig-story" : "ig-feed",
    });
  } catch {
    return null;
  }
}
