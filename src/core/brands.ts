import { z } from "zod";
import type { Lang } from "../agent/lang.js";
import type { Tone } from "../agent/templates.js";

export const ACTIONS = ["reattempt", "address_update", "prepaid", "rto"] as const;
export type BrandAction = (typeof ACTIONS)[number];

export const brandConfigSchema = z.object({
  tone: z.enum(["friendly", "formal"]).default("friendly"),
  allowedActions: z
    .array(z.enum(ACTIONS))
    .min(1)
    .default([...ACTIONS]),
  languages: z
    .array(z.enum(["en", "hi", "hinglish", "ta"]))
    .min(1)
    .default(["en", "hi", "hinglish", "ta"]),
  opsContact: z.string().min(3).optional(),
  autoContact: z.boolean().default(true),
});

export type BrandConfig = z.infer<typeof brandConfigSchema> & { brand: string };

export const DEFAULT_BRAND_CONFIG: Omit<BrandConfig, "brand"> = brandConfigSchema.parse({});

export function resolveBrandConfig(brand: string, stored: unknown | undefined): BrandConfig {
  const parsed = brandConfigSchema.safeParse(stored ?? {});
  return { brand, ...(parsed.success ? parsed.data : DEFAULT_BRAND_CONFIG) };
}

/** If the brand doesn't support the customer's language, fall back to English (or the brand's first language). */
export function brandLanguage(cfg: BrandConfig, lang: Lang): Lang {
  if (cfg.languages.includes(lang)) return lang;
  // Hinglish and Hindi speakers are better served by each other than by English.
  if (lang === "hinglish" && cfg.languages.includes("hi")) return "hi";
  if (lang === "hi" && cfg.languages.includes("hinglish")) return "hinglish";
  return cfg.languages.includes("en") ? "en" : (cfg.languages[0] as Lang);
}

export const toneOf = (cfg: BrandConfig): Tone => cfg.tone;
