/**
 * site/config.ts: the site configuration contract for the zero-JS UI kit.
 *
 * A deployment may ship a `site.json` beside its data. It is validated
 * strictly, so a typo fails loudly instead of silently changing the site.
 * When no file is present, clean defaults are returned and the deployment
 * name becomes the title. The helpers here are the XSS boundary for every
 * HTML template in the kit: escape every interpolated string, and only
 * ever emit hrefs that pass safeHref.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AgoraSiteConfigSchema } from '../agora/agent-intake.ts';

export const SiteNavItemSchema = z.strictObject({
  label: z.string().min(1),
  href: z.string().min(1)
});

export const SiteConfigSchema = z.strictObject({
  title: z.string().min(1),
  subtitle: z.string().optional(),
  tagline: z.string().optional(),
  intro: z.string().optional(),
  origin: z.string().url().optional(),
  repoUrl: z.string().url().optional(),
  license: z.string().default('CC-BY-4.0'),
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#1d4ed8'),
  accentDark: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#60a5fa'),
  defaultTheme: z.enum(['light', 'dark', 'system']).default('system'),
  nav: z.array(SiteNavItemSchema).optional(),
  footerNote: z.string().optional(),
  agora: AgoraSiteConfigSchema.optional()
});

export type SiteConfig = z.infer<typeof SiteConfigSchema>;
export type SiteConfigInput = z.input<typeof SiteConfigSchema>;

/**
 * Read `<dir>/site.json` when present (strictly validated), otherwise
 * return clean defaults titled with the deployment name.
 */
export function loadSiteConfig(dir: string, deploymentName: string): SiteConfig {
  const path = join(dir, 'site.json');
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return SiteConfigSchema.parse(parsed);
  }
  return SiteConfigSchema.parse({
    title: deploymentName,
    subtitle: 'Evidence-graded knowledge ledger built with DeepEpisteme',
    license: 'CC-BY-4.0',
    accent: '#1d4ed8',
    accentDark: '#60a5fa',
    defaultTheme: 'system'
  });
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

/** Escape a value for safe interpolation into HTML text or attributes. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

const SAFE_HREF_PREFIXES: readonly string[] = ['http://', 'https://', '/', './', '../', '#'];

/**
 * Return the URL unchanged when it starts with an allowed prefix, else '#'.
 * This rejects javascript:, data:, vbscript: and every other scheme.
 */
export function safeHref(url: string): string {
  const trimmed = String(url ?? '').trim();
  if (trimmed.length === 0) return '#';
  if (/[\u0000-\u0020\u007f]/.test(trimmed)) return '#';
  const lower = trimmed.toLowerCase();
  for (const prefix of SAFE_HREF_PREFIXES) {
    if (lower.startsWith(prefix)) return trimmed;
  }
  return '#';
}
