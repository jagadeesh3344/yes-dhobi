import dayjs from 'dayjs';
import type { PaymentMethod, Prisma, Promotion, RateUnit, SurchargeRule } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { badRequest, notFound, unprocessable } from '../lib/errors.js';
import { round2 } from '../lib/utils.js';
import { materializeDocuments } from './storage.js';
import { getSettings } from './settings.js';

export interface QuoteItemInput {
  /** catalog item code (e.g. wf_1) or id */
  code: string;
  quantity: number;
}

export interface QuoteInput {
  items: QuoteItemInput[];
  /** Explicit weight (in kg) selected per KG category, keyed by category code or id. */
  categoryWeights?: Record<string, number>;
  isExpress?: boolean;
  pickupDate: Date;
  promoCode?: string | null;
  customerId?: string;
  /** How the customer intends to pay. Some coupons are prepaid-only. */
  paymentMethod?: PaymentMethod | null;
}

export interface QuoteLine {
  catalogItemId: string;
  code: string;
  serviceCategoryId: number;
  serviceCode: string;
  name: string;
  serviceName: string;
  quantity: number;
  unit: string;
  rateUnit: RateUnit;
  approxWeightGrams: number | null;
  unitPrice: number;
  lineTotal: number;
}

export interface CategoryBreakdownEntry {
  serviceCategoryId: number;
  code: string;
  name: string;
  rateUnit: RateUnit;
  rate: number;
  estimatedWeightKg: number | null;
  actualWeightKg: number | null;
  itemsCount: number;
  subtotal: number;
  photos?: string[];
}

export interface Quote {
  items: QuoteLine[];
  itemsCount: number;
  itemsDescription: string;
  serviceSummary: string;
  estimatedWeightKg: number;
  isEstimate: boolean;
  categoryBreakdown: CategoryBreakdownEntry[];
  subtotal: number;
  surcharge: number;
  surchargeBreakdown: { rule: string; amount: number }[];
  deliveryFee: number;
  discount: number;
  tax: number;
  total: number;
  promo: { id: string; code: string; title: string } | null;
  promoError: string | null;
}

const DEFAULT_GRAMS_PER_ITEM = 350;

function roundKg(kg: number): number {
  if (kg <= 0) return 0;
  return Math.round(kg * 1000) / 1000;
}

function applySurcharge(rule: SurchargeRule, subtotal: number): number {
  const v = Number(rule.value);
  switch (rule.kind) {
    case 'MULTIPLIER':
      return round2(subtotal * (v - 1));
    case 'FLAT':
      return round2(v);
    case 'PERCENT_DISCOUNT':
      return round2(-(subtotal * v) / 100);
  }
}

function surchargeApplies(rule: SurchargeRule, ctx: { isExpress: boolean; pickupDate: Date; weightKg: number }): boolean {
  switch (rule.condition) {
    case 'EXPRESS_SELECTED':
      return ctx.isExpress;
    case 'SUNDAY_PICKUP':
      return dayjs(ctx.pickupDate).day() === 0;
    case 'WEIGHT_OVER':
      return rule.threshold != null && ctx.weightKg > rule.threshold;
    case 'HOLIDAY':
      return false; // hook a holiday calendar here
    case 'ALWAYS':
      return true;
  }
}

export async function validatePromotion(
  code: string,
  ctx: { subtotal: number; deliveryFee: number; customerId?: string; paymentMethod?: PaymentMethod | null; ignoreUsageLimitForOrder?: boolean },
): Promise<{ promo: Promotion; discount: number } | { error: string }> {
  const promo = await prisma.promotion.findUnique({ where: { code: code.trim().toUpperCase() } });
  if (!promo || !promo.isActive) return { error: 'Invalid coupon code' };
  const now = new Date();
  if (promo.validFrom > now) return { error: 'This coupon is not active yet' };
  if (promo.validUntil < now) return { error: 'This coupon has expired' };
  if (!ctx.ignoreUsageLimitForOrder && promo.maxUses != null && promo.usedCount >= promo.maxUses) {
    return { error: 'This coupon has been fully redeemed' };
  }
  if (ctx.subtotal < Number(promo.minOrder)) return { error: `Minimum order of ₹${Number(promo.minOrder)} required` };

  if (promo.prepaidOnly && ctx.paymentMethod === 'COD') {
    return { error: 'This coupon is only valid when you pay now, not on delivery' };
  }

  if (ctx.customerId && !ctx.ignoreUsageLimitForOrder) {
    const [uses, orders] = await Promise.all([
      prisma.promotionRedemption.count({ where: { promotionId: promo.id, customerId: ctx.customerId } }),
      promo.firstOrderOnly
        ? prisma.order.count({ where: { customerId: ctx.customerId, status: { not: 'CANCELLED' } } })
        : Promise.resolve(0),
    ]);
    if (uses >= promo.perUserLimit) return { error: 'You have already used this coupon' };
    if (promo.firstOrderOnly && orders > 0) return { error: 'This coupon is only valid on your first order' };
  }

  let discount = 0;
  switch (promo.type) {
    case 'PERCENTAGE':
      discount = (ctx.subtotal * Number(promo.discountValue)) / 100;
      if (promo.maxDiscount != null) discount = Math.min(discount, Number(promo.maxDiscount));
      break;
    case 'FLAT':
      discount = Number(promo.discountValue);
      break;
    case 'FREE_DELIVERY':
      discount = ctx.deliveryFee;
      break;
  }
  return { promo, discount: round2(Math.min(discount, ctx.subtotal + ctx.deliveryFee)) };
}

/**
 * Shared order totals calculator used both when placing an estimated order and
 * when the rider weighs/updates categories at the doorstep.
 */
export async function computeTotalsFromSubtotal(opts: {
  subtotal: number;
  weightKg: number;
  isExpress: boolean;
  pickupDate: Date;
  promoCode?: string | null;
  customerId?: string;
  paymentMethod?: PaymentMethod | null;
  ignoreUsageLimitForOrder?: boolean;
}) {
  const settings = await getSettings();
  const subtotal = round2(opts.subtotal);
  const rules = await prisma.surchargeRule.findMany({ where: { isActive: true } });
  const surchargeBreakdown: { rule: string; amount: number }[] = [];
  for (const rule of rules) {
    if (surchargeApplies(rule, { isExpress: opts.isExpress, pickupDate: opts.pickupDate, weightKg: opts.weightKg })) {
      const amount = applySurcharge(rule, subtotal);
      if (amount !== 0) surchargeBreakdown.push({ rule: rule.name, amount });
    }
  }
  const surcharge = round2(surchargeBreakdown.reduce((s, b) => s + b.amount, 0));
  // Tiered delivery fee: < ₹299 => ₹120 (settings.deliveryFee), ₹299–₹599 => ₹60, >= ₹600 => ₹0 (free)
  const deliveryFee =
    subtotal <= 0 || subtotal >= 600
      ? 0
      : subtotal >= settings.minOrderForFreePickup
        ? 60
        : round2(settings.deliveryFee);

  let discount = 0;
  let promo: Quote['promo'] = null;
  let promoError: string | null = null;
  if (opts.promoCode) {
    const result = await validatePromotion(opts.promoCode, {
      subtotal,
      deliveryFee,
      customerId: opts.customerId,
      paymentMethod: opts.paymentMethod,
      ignoreUsageLimitForOrder: opts.ignoreUsageLimitForOrder,
    });
    if ('error' in result) promoError = result.error;
    else {
      discount = result.discount;
      promo = { id: result.promo.id, code: result.promo.code, title: result.promo.title };
    }
  }

  const taxable = Math.max(0, subtotal + surcharge + deliveryFee - discount);
  const tax = round2((taxable * settings.taxPercent) / 100);
  const total = round2(taxable + tax);

  return { subtotal, surcharge, surchargeBreakdown, deliveryFee, discount, tax, total, promo, promoError };
}

export async function buildQuote(input: QuoteInput): Promise<Quote> {
  const hasWeights = Boolean(input.categoryWeights && Object.values(input.categoryWeights).some((w) => w > 0));
  if (!input.items.length && !hasWeights) throw badRequest('Add at least one item or weight');

  const codes = input.items.map((i) => i.code);
  const catalog = codes.length
    ? await prisma.catalogItem.findMany({
        where: { OR: [{ code: { in: codes } }, { id: { in: codes } }], isActive: true },
        include: { serviceCategory: true },
      })
    : [];
  const byKey = new Map<string, (typeof catalog)[number]>();
  for (const c of catalog) {
    byKey.set(c.code, c);
    byKey.set(c.id, c);
  }

  const lines: QuoteLine[] = [];
  const catMap = new Map<
    number,
    {
      cat: { id: number; code: string; name: string; rateUnit: RateUnit; basePrice: unknown };
      pieceSubtotal: number;
      itemsCount: number;
      suggestedWeightKg: number;
    }
  >();

  for (const it of input.items) {
    const c = byKey.get(it.code);
    if (!c) throw unprocessable(`Unknown catalog item: ${it.code}`);
    if (!(it.quantity > 0)) continue;

    const isKgCategory = c.serviceCategory.rateUnit === 'KG';
    const unitPrice = isKgCategory ? 0 : Number(c.price);
    const lineTotal = isKgCategory ? 0 : round2(unitPrice * it.quantity);
    const itemWeightKg = c.unit === 'kg' ? it.quantity : ((c.approxWeightGrams ?? DEFAULT_GRAMS_PER_ITEM) / 1000) * it.quantity;

    lines.push({
      catalogItemId: c.id,
      code: c.code,
      serviceCategoryId: c.serviceCategoryId,
      serviceCode: c.serviceCategory.code,
      name: c.name,
      serviceName: c.serviceCategory.name,
      quantity: it.quantity,
      unit: c.unit,
      rateUnit: c.serviceCategory.rateUnit,
      approxWeightGrams: c.approxWeightGrams,
      unitPrice,
      lineTotal,
    });

    const entry = catMap.get(c.serviceCategoryId) ?? {
      cat: c.serviceCategory,
      pieceSubtotal: 0,
      itemsCount: 0,
      suggestedWeightKg: 0,
    };
    entry.pieceSubtotal = round2(entry.pieceSubtotal + lineTotal);
    entry.itemsCount += Math.round(it.quantity);
    entry.suggestedWeightKg += itemWeightKg;
    catMap.set(c.serviceCategoryId, entry);
  }

  // Also include any KG category selected purely by weight without item rows
  if (input.categoryWeights) {
    const missingKeys = Object.entries(input.categoryWeights)
      .filter(([, w]) => w > 0)
      .map(([k]) => k)
      .filter((k) => ![...catMap.values()].some((e) => e.cat.code === k || String(e.cat.id) === k));
    if (missingKeys.length) {
      const numericIds = missingKeys.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      const extraCats = await prisma.serviceCategory.findMany({
        where: { isActive: true, OR: [{ code: { in: missingKeys } }, ...(numericIds.length ? [{ id: { in: numericIds } }] : [])] },
      });
      for (const cat of extraCats) {
        if (!catMap.has(cat.id)) {
          catMap.set(cat.id, { cat, pieceSubtotal: 0, itemsCount: 0, suggestedWeightKg: 0 });
        }
      }
    }
  }

  if (!lines.length && !catMap.size) throw badRequest('Add at least one item or weight');

  const categoryBreakdown: CategoryBreakdownEntry[] = [];
  let subtotal = 0;
  let totalWeightKg = 0;

  for (const entry of catMap.values()) {
    const { cat } = entry;
    const rate = Number(cat.basePrice);
    if (cat.rateUnit === 'KG') {
      const explicitWeight = input.categoryWeights?.[cat.code] ?? input.categoryWeights?.[String(cat.id)];
      const weightKg = roundKg(explicitWeight && explicitWeight > 0 ? explicitWeight : entry.suggestedWeightKg);
      const catSubtotal = round2(weightKg * rate);
      subtotal = round2(subtotal + catSubtotal);
      totalWeightKg = round2(totalWeightKg + weightKg);
      categoryBreakdown.push({
        serviceCategoryId: cat.id,
        code: cat.code,
        name: cat.name,
        rateUnit: 'KG',
        rate,
        estimatedWeightKg: weightKg,
        actualWeightKg: null,
        itemsCount: entry.itemsCount,
        subtotal: catSubtotal,
      });
    } else {
      subtotal = round2(subtotal + entry.pieceSubtotal);
      totalWeightKg = round2(totalWeightKg + entry.suggestedWeightKg);
      categoryBreakdown.push({
        serviceCategoryId: cat.id,
        code: cat.code,
        name: cat.name,
        rateUnit: cat.rateUnit,
        rate,
        estimatedWeightKg: null,
        actualWeightKg: null,
        itemsCount: entry.itemsCount,
        subtotal: entry.pieceSubtotal,
      });
    }
  }

  const totals = await computeTotalsFromSubtotal({
    subtotal,
    weightKg: totalWeightKg,
    isExpress: Boolean(input.isExpress),
    pickupDate: input.pickupDate,
    promoCode: input.promoCode,
    customerId: input.customerId,
    paymentMethod: input.paymentMethod,
  });

  const itemsCount = lines.reduce((s, l) => s + l.quantity, 0) || categoryBreakdown.length;
  const services = categoryBreakdown.map((c) => c.name);
  const itemsDescription = lines.length
    ? lines.map((l) => `${l.quantity} ${l.name}`).join(', ')
    : categoryBreakdown.map((c) => `${c.name}${c.estimatedWeightKg ? ` (${c.estimatedWeightKg} kg)` : ''}`).join(', ');

  return {
    items: lines,
    itemsCount,
    itemsDescription,
    serviceSummary: services.length === 1 ? services[0]! : `${services[0]} +${services.length - 1}`,
    estimatedWeightKg: totalWeightKg,
    isEstimate: categoryBreakdown.some((c) => c.rateUnit === 'KG'),
    categoryBreakdown,
    ...totals,
  };
}

/** Rider payout for one leg. */
export async function riderLegPayout(distanceKm: number | null | undefined): Promise<number> {
  const s = await getSettings();
  return round2(s.riderBaseFee + s.riderPerKmRate * (distanceKm ?? 3));
}

export interface VerifyCategoryInput {
  serviceCategoryId?: number;
  code?: string;
  weightKg?: number;
  items?: { code: string; quantity: number }[];
  photos?: string[];
}

export interface RiderVerificationInput {
  orderId: string;
  actorUserId: string;
  weightKg?: number;
  itemsCount?: number;
  note?: string;
  photo?: string;
  photos?: string[];
  replacePhotos?: boolean;
  categories?: VerifyCategoryInput[];
}

/**
 * Persists high-resolution doorstep clothes photos, updates per-category actual
 * weight / item counts, and recalculates the exact final bill on the order.
 */
export async function repriceOrderFromVerification(input: RiderVerificationInput) {
  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    include: {
      vendor: { select: { id: true, commissionRate: true } },
      items: { include: { catalogItem: { include: { serviceCategory: true } } } },
    },
  });
  if (!order) throw notFound('Order');

  // Upload any inline data-URL photos to S3 at full resolution; pass existing URLs through
  const categoryPhotoInputs = (input.categories ?? []).flatMap((c) => c.photos ?? []);
  const rawPhotos = [...(input.photos ?? []), ...(input.photo ? [input.photo] : []), ...categoryPhotoInputs];
  const resolvedPhotoMap = new Map<string, string>();
  const uploadedUrls: string[] = [];
  if (rawPhotos.length) {
    const docMap = Object.fromEntries(rawPhotos.map((p, idx) => [`photo_${idx}`, p]));
    const stored = await materializeDocuments(docMap, `orders/${order.id}/pickup`);
    for (let i = 0; i < rawPhotos.length; i++) {
      const raw = rawPhotos[i]!;
      const url = stored[`photo_${i}`];
      if (url) {
        resolvedPhotoMap.set(raw, url);
        uploadedUrls.push(url);
      }
    }
  }
  const existingPhotos = input.replacePhotos ? [] : (order.pickupPhotos ?? []);
  const allPhotos = [...new Set([...existingPhotos, ...uploadedUrls])];
  if (allPhotos.length === 0) {
    throw badRequest('Please capture at least one photo of the clothes before confirming weight.');
  }

  const allServices = await prisma.serviceCategory.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });
  const serviceById = new Map(allServices.map((s) => [s.id, s]));
  const serviceByCode = new Map(allServices.map((s) => [s.code, s]));

  // Start with existing items grouped by serviceCategoryId
  type WorkingItem = {
    catalogItemId: string | null;
    serviceCategoryId: number | null;
    name: string;
    serviceName: string;
    quantity: number;
    unit: string;
    unitPrice: number;
    lineTotal: number;
  };
  const itemsByCat = new Map<number, WorkingItem[]>();
  const uncategorizedItems: WorkingItem[] = [];

  for (const it of order.items) {
    const catId = it.serviceCategoryId ?? it.catalogItem?.serviceCategoryId ?? null;
    const row: WorkingItem = {
      catalogItemId: it.catalogItemId,
      serviceCategoryId: catId,
      name: it.name,
      serviceName: it.serviceName,
      quantity: Number(it.quantity),
      unit: it.unit,
      unitPrice: Number(it.unitPrice),
      lineTotal: Number(it.lineTotal),
    };
    if (catId != null) {
      const list = itemsByCat.get(catId) ?? [];
      list.push(row);
      itemsByCat.set(catId, list);
    } else {
      uncategorizedItems.push(row);
    }
  }

  // Track existing categoryWeights if present
  const existingBreakdown = Array.isArray(order.categoryWeights)
    ? (order.categoryWeights as unknown as CategoryBreakdownEntry[])
    : [];
  const breakdownByCat = new Map<number, CategoryBreakdownEntry>();
  for (const b of existingBreakdown) {
    if (b && typeof b.serviceCategoryId === 'number') breakdownByCat.set(b.serviceCategoryId, { ...b });
  }
  for (const catId of itemsByCat.keys()) {
    if (!breakdownByCat.has(catId)) {
      const cat = serviceById.get(catId);
      if (cat) {
        const list = itemsByCat.get(catId)!;
        breakdownByCat.set(catId, {
          serviceCategoryId: cat.id,
          code: cat.code,
          name: cat.name,
          rateUnit: cat.rateUnit,
          rate: Number(cat.basePrice),
          estimatedWeightKg: cat.rateUnit === 'KG' ? order.estimatedWeightKg : null,
          actualWeightKg: null,
          itemsCount: list.reduce((s, r) => s + Math.round(r.quantity), 0),
          subtotal: cat.rateUnit === 'KG'
            ? round2((order.estimatedWeightKg ?? 0) * Number(cat.basePrice))
            : round2(list.reduce((s, r) => s + r.lineTotal, 0)),
        });
      }
    }
  }

  let itemsChanged = false;

  if (input.categories?.length) {
    // Load any newly added catalog item codes across categories
    const requestedCodes = input.categories.flatMap((c) => (c.items ?? []).map((i) => i.code));
    const catalogRows = requestedCodes.length
      ? await prisma.catalogItem.findMany({
          where: { OR: [{ code: { in: requestedCodes } }, { id: { in: requestedCodes } }] },
          include: { serviceCategory: true },
        })
      : [];
    const catalogByKey = new Map<string, (typeof catalogRows)[number]>();
    for (const c of catalogRows) {
      catalogByKey.set(c.code, c);
      catalogByKey.set(c.id, c);
    }

    for (const cIn of input.categories) {
      const cat =
        (cIn.serviceCategoryId != null ? serviceById.get(cIn.serviceCategoryId) : undefined) ??
        (cIn.code ? serviceByCode.get(cIn.code) : undefined);
      if (!cat) throw unprocessable(`Unknown service category: ${cIn.code ?? cIn.serviceCategoryId}`);

      const isKg = cat.rateUnit === 'KG';
      if (cIn.items) {
        itemsChanged = true;
        const newList: WorkingItem[] = [];
        for (const it of cIn.items) {
          if (it.quantity <= 0) continue;
          const catItem = catalogByKey.get(it.code);
          if (!catItem) throw unprocessable(`Unknown catalog item: ${it.code}`);
          const unitPrice = isKg ? 0 : Number(catItem.price);
          newList.push({
            catalogItemId: catItem.id,
            serviceCategoryId: cat.id,
            name: catItem.name,
            serviceName: cat.name,
            quantity: it.quantity,
            unit: catItem.unit,
            unitPrice,
            lineTotal: isKg ? 0 : round2(unitPrice * it.quantity),
          });
        }
        itemsByCat.set(cat.id, newList);
      }

      const catItems = itemsByCat.get(cat.id) ?? [];
      const itemsCountForCat = catItems.reduce((s, r) => s + Math.round(r.quantity), 0);
      const prev = breakdownByCat.get(cat.id);
      const resolvedCatPhotos = cIn.photos?.length
        ? [
            ...new Set(
              cIn.photos
                .map((p) => resolvedPhotoMap.get(p) ?? p)
                .filter((u) => Boolean(u)),
            ),
          ]
        : prev?.photos;

      if (isKg) {
        const wKg = round2(Number(cIn.weightKg ?? prev?.actualWeightKg ?? prev?.estimatedWeightKg ?? 0));
        if (wKg <= 0 && (itemsCountForCat > 0 || cIn.weightKg !== undefined)) {
          throw badRequest(`Enter a valid weight (kg) for ${cat.name}`);
        }
        breakdownByCat.set(cat.id, {
          serviceCategoryId: cat.id,
          code: cat.code,
          name: cat.name,
          rateUnit: 'KG',
          rate: Number(cat.basePrice),
          estimatedWeightKg: prev?.estimatedWeightKg ?? null,
          actualWeightKg: wKg,
          itemsCount: itemsCountForCat,
          subtotal: round2(wKg * Number(cat.basePrice)),
          ...(resolvedCatPhotos?.length ? { photos: resolvedCatPhotos } : {}),
        });
      } else {
        const pieceSub = round2(catItems.reduce((s, r) => s + r.lineTotal, 0));
        breakdownByCat.set(cat.id, {
          serviceCategoryId: cat.id,
          code: cat.code,
          name: cat.name,
          rateUnit: cat.rateUnit,
          rate: Number(cat.basePrice),
          estimatedWeightKg: null,
          actualWeightKg: null,
          itemsCount: itemsCountForCat,
          subtotal: pieceSub,
          ...(resolvedCatPhotos?.length ? { photos: resolvedCatPhotos } : {}),
        });
      }
    }
  } else if (input.weightKg != null) {
    // Simple weight update: apply to KG categories on the order
    const kgEntries = [...breakdownByCat.values()].filter((b) => b.rateUnit === 'KG');
    if (kgEntries.length === 1) {
      const only = kgEntries[0]!;
      only.actualWeightKg = round2(input.weightKg);
      only.subtotal = round2(only.actualWeightKg * only.rate);
    } else if (kgEntries.length > 1) {
      // Split proportionally by estimatedWeightKg so multiple KG services remain balanced
      const estSum = kgEntries.reduce((s, b) => s + (b.estimatedWeightKg ?? 1), 0) || kgEntries.length;
      for (const b of kgEntries) {
        const share = (b.estimatedWeightKg ?? 1) / estSum;
        b.actualWeightKg = round2(input.weightKg * share);
        b.subtotal = round2(b.actualWeightKg * b.rate);
      }
    }
  }

  const finalBreakdown = [...breakdownByCat.values()].filter(
    (b) => b.itemsCount > 0 || (b.actualWeightKg ?? 0) > 0 || b.subtotal > 0,
  );
  const allWorkingItems = [...itemsByCat.values()].flat().concat(uncategorizedItems);

  const computedSubtotal =
    finalBreakdown.length > 0
      ? round2(finalBreakdown.reduce((s, b) => s + b.subtotal, 0) + uncategorizedItems.reduce((s, r) => s + r.lineTotal, 0))
      : Number(order.subtotal);

  const kgTotal = round2(finalBreakdown.filter((b) => b.rateUnit === 'KG').reduce((s, b) => s + (b.actualWeightKg ?? b.estimatedWeightKg ?? 0), 0));
  const totalActualWeightKg = input.weightKg != null ? round2(input.weightKg) : kgTotal > 0 ? kgTotal : order.actualWeightKg ?? order.estimatedWeightKg ?? 1;

  const totals = await computeTotalsFromSubtotal({
    subtotal: computedSubtotal,
    weightKg: totalActualWeightKg,
    isExpress: order.isExpress,
    pickupDate: order.pickupDate,
    promoCode: order.promoCode,
    customerId: order.customerId,
    paymentMethod: order.paymentMethod,
    ignoreUsageLimitForOrder: true,
  });

  const settings = await getSettings();
  const commissionRate = order.vendor?.commissionRate ?? settings.vendorCommissionRate;
  const vendorEarning = round2(totals.subtotal * (1 - commissionRate / 100));
  const platformCommission = round2(totals.subtotal - vendorEarning);

  const finalItemsCount = input.itemsCount ?? (allWorkingItems.reduce((s, r) => s + Math.round(r.quantity), 0) || order.itemsCount);
  const finalDescription = allWorkingItems.length
    ? allWorkingItems.map((l) => `${l.quantity} ${l.name}`).join(', ')
    : finalBreakdown.map((c) => `${c.name}${c.actualWeightKg ? ` (${c.actualWeightKg} kg)` : ''}`).join(', ');
  const serviceNames = finalBreakdown.length ? finalBreakdown.map((c) => c.name) : [order.serviceSummary];
  const serviceSummary = serviceNames.length === 1 ? serviceNames[0]! : `${serviceNames[0]} +${serviceNames.length - 1}`;
  const serviceCategoryIds = finalBreakdown.length ? finalBreakdown.map((c) => c.serviceCategoryId) : order.serviceCategoryIds;

  await prisma.$transaction(async (tx) => {
    if (itemsChanged) {
      await tx.orderItem.deleteMany({ where: { orderId: order.id } });
      if (allWorkingItems.length) {
        await tx.orderItem.createMany({
          data: allWorkingItems.map((i) => ({
            orderId: order.id,
            catalogItemId: i.catalogItemId,
            serviceCategoryId: i.serviceCategoryId,
            name: i.name,
            serviceName: i.serviceName,
            quantity: i.quantity,
            unit: i.unit,
            unitPrice: i.unitPrice,
            lineTotal: i.lineTotal,
          })),
        });
      }
    }

    await tx.order.update({
      where: { id: order.id },
      data: {
        actualWeightKg: totalActualWeightKg,
        weightConfirmedAt: new Date(),
        pickupPhotos: allPhotos,
        categoryWeights: finalBreakdown as unknown as Prisma.InputJsonValue,
        serviceCategoryIds,
        serviceSummary,
        itemsCount: finalItemsCount,
        itemsDescription: finalDescription,
        subtotal: totals.subtotal,
        surcharge: totals.surcharge,
        deliveryFee: totals.deliveryFee,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total,
        vendorEarning,
        platformCommission,
      },
    });

    if (order.promotionId) {
      await tx.promotionRedemption.updateMany({
        where: { orderId: order.id, promotionId: order.promotionId },
        data: { amount: totals.discount },
      });
    }

    if (order.paymentMethod === 'COD' && order.paymentStatus === 'PENDING') {
      await tx.payment.updateMany({
        where: { orderId: order.id, method: 'COD', status: 'PENDING' },
        data: { amount: totals.total },
      });
    }

    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        type: 'WEIGHED',
        title: `Clothes verified: ${totalActualWeightKg} kg • ₹${totals.total}`,
        description: input.note ?? `${allPhotos.length} photo(s) uploaded`,
        actorUserId: input.actorUserId,
        meta: {
          weightKg: totalActualWeightKg,
          itemsCount: finalItemsCount,
          photos: allPhotos,
          photo: allPhotos[0],
          categoryWeights: finalBreakdown,
          total: totals.total,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  });

  return { allPhotos, totalActualWeightKg, total: totals.total, paymentMethod: order.paymentMethod, paymentStatus: order.paymentStatus };
}
