import type { PlatformSettings } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { round2 } from '../lib/utils.js';

export interface DeliveryFeeTier {
  id: string;
  minOrder: number;
  maxOrder: number | null;
  fee: number;
}

export const DEFAULT_DELIVERY_FEE_TIERS: DeliveryFeeTier[] = [
  { id: 'tier-1', minOrder: 0, maxOrder: 298.99, fee: 120 },
  { id: 'tier-2', minOrder: 299, maxOrder: 599.99, fee: 60 },
  { id: 'tier-3', minOrder: 600, maxOrder: null, fee: 0 },
];

export function normalizeDeliveryFeeTiers(raw: unknown): DeliveryFeeTier[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  const out: DeliveryFeeTier[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const minOrder = Number(r.minOrder ?? 0);
    const maxOrderRaw = r.maxOrder;
    const maxOrder =
      maxOrderRaw === null || maxOrderRaw === undefined || maxOrderRaw === ''
        ? null
        : Number(maxOrderRaw);
    const fee = Number(r.fee ?? 0);
    if (!Number.isFinite(minOrder) || !Number.isFinite(fee)) continue;
    out.push({
      id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `tier-${i + 1}`,
      minOrder: round2(Math.max(0, minOrder)),
      maxOrder: maxOrder !== null && Number.isFinite(maxOrder) ? round2(Math.max(0, maxOrder)) : null,
      fee: round2(Math.max(0, fee)),
    });
  }
  return out.sort((a, b) => a.minOrder - b.minOrder);
}

export function resolveDeliveryFeeTiers(raw: unknown): DeliveryFeeTier[] {
  const normalized = normalizeDeliveryFeeTiers(raw);
  if (normalized === null) return DEFAULT_DELIVERY_FEE_TIERS;
  return normalized;
}

export function computeDeliveryFeeFromTiers(subtotal: number, tiers: DeliveryFeeTier[]): number {
  if (subtotal <= 0 || tiers.length === 0) return 0;
  // Sort by minOrder descending so overlapping boundary values pick the higher bracket first
  const ordered = [...tiers].sort((a, b) => b.minOrder - a.minOrder);
  for (const tier of ordered) {
    if (subtotal >= tier.minOrder && (tier.maxOrder === null || subtotal <= tier.maxOrder)) {
      return round2(tier.fee);
    }
  }
  return 0;
}

let cache: { value: PlatformSettings; at: number } | null = null;
const TTL_MS = 30_000;

export async function getSettings(force = false): Promise<PlatformSettings> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const value = await prisma.platformSettings.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  });
  cache = { value, at: Date.now() };
  return value;
}

export function invalidateSettings() {
  cache = null;
}
