import { Router } from 'express';
import { z } from 'zod';
import type { RateUnit } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler, parseBody } from '../../lib/http.js';
import { conflict, notFound } from '../../lib/errors.js';
import { compact } from '../../lib/utils.js';
import { realtime } from '../../realtime/socket.js';
import {
  type DeliveryFeeTier,
  getSettings,
  invalidateSettings,
  resolveDeliveryFeeTiers,
} from '../../services/settings.js';
import { serializePromotion, serializeService, serializeSurcharge } from './serializers.js';

/** Admin: service categories, sub-categories, catalog items, zones, promotions, surcharges. */
export const adminCatalogRouter = Router();

function emitCatalogUpdated(entity: string) {
  realtime.toAll('catalog:updated', { at: Date.now(), entity });
}

// ---- Service categories -----------------------------------------------------

const UNIT_IN: Record<string, RateUnit> = { '/kg': 'KG', kg: 'KG', '/item': 'ITEM', item: 'ITEM', piece: 'ITEM', '/pair': 'PAIR', pair: 'PAIR', '/spot': 'SPOT', spot: 'SPOT' };
const unitIn = z.string().transform((v) => UNIT_IN[v.toLowerCase()] ?? (v.toUpperCase() as RateUnit));

const serviceBody = z.object({
  code: z.string().regex(/^[a-z0-9_]+$/).optional(),
  name: z.string().min(2),
  description: z.string().default(''),
  ratePerKgOrItem: z.number().nonnegative().optional(),
  basePrice: z.number().nonnegative().optional(),
  rateUnit: unitIn.default('/item'),
  leadTimeHours: z.number().int().positive().default(24),
  iconName: z.string().default('Shirt'),
  status: z.string().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

const RETIRED_LEGACY_CODES = new Set(['dry_iron', 'stain_removal', 'wet_cleaning']);

adminCatalogRouter.get(
  '/services',
  asyncHandler(async (_req, res) => {
    const rows = await prisma.serviceCategory.findMany({
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      include: {
        subCategories: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
        _count: { select: { items: true, vendorServices: true } },
      },
    });
    const visible = rows.filter(
      (s) => !(RETIRED_LEGACY_CODES.has(s.code) && !s.isActive && s._count.items === 0),
    );
    res.json({
      data: visible.map((s) => ({
        ...serializeService(s),
        subCategories: s.subCategories,
        itemCount: s._count.items,
        vendorCount: s._count.vendorServices,
      })),
    });
  }),
);

adminCatalogRouter.post(
  '/services',
  asyncHandler(async (req, res) => {
    const b = parseBody(serviceBody, req.body);
    const code = b.code ?? b.name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (await prisma.serviceCategory.findUnique({ where: { code } })) throw conflict(`Service code ${code} already exists`);
    const row = await prisma.serviceCategory.create({
      data: {
        code,
        name: b.name,
        description: b.description,
        basePrice: b.basePrice ?? b.ratePerKgOrItem ?? 0,
        rateUnit: b.rateUnit,
        leadTimeHours: b.leadTimeHours,
        iconName: b.iconName,
        isActive: b.isActive ?? (b.status ? b.status.toLowerCase() === 'active' : true),
        sortOrder: b.sortOrder ?? (await prisma.serviceCategory.count()) + 1,
      },
    });
    // Enable newly created category across active vendors so orders using it can dispatch immediately
    const activeVendors = await prisma.vendor.findMany({ where: { status: 'ACTIVE' }, select: { id: true } });
    if (activeVendors.length > 0) {
      await prisma.vendorService.createMany({
        data: activeVendors.map((v) => ({
          vendorId: v.id,
          serviceCategoryId: row.id,
          price: row.basePrice,
          unit: row.rateUnit === 'KG' ? 'kg' : row.rateUnit === 'PAIR' ? 'pair' : 'piece',
          isEnabled: true,
        })),
        skipDuplicates: true,
      });
    }
    emitCatalogUpdated('service');
    res.status(201).json(serializeService(row));
  }),
);

adminCatalogRouter.patch(
  '/services/:id',
  asyncHandler(async (req, res) => {
    const b = parseBody(serviceBody.partial(), req.body);
    const id = Number(req.params.id);
    if (!(await prisma.serviceCategory.findUnique({ where: { id } }))) throw notFound('Service');
    const row = await prisma.serviceCategory.update({
      where: { id },
      data: compact({
        name: b.name,
        description: b.description,
        basePrice: b.basePrice ?? b.ratePerKgOrItem,
        rateUnit: b.rateUnit,
        leadTimeHours: b.leadTimeHours,
        iconName: b.iconName,
        isActive: b.isActive ?? (b.status ? b.status.toLowerCase() === 'active' : undefined),
        sortOrder: b.sortOrder,
      }),
    });
    if (b.rateUnit === 'KG') {
      await prisma.catalogItem.updateMany({
        where: { serviceCategoryId: id },
        data: { price: 0 },
      });
      await prisma.catalogItem.updateMany({
        where: { serviceCategoryId: id, approxWeightGrams: null },
        data: { approxWeightGrams: 350 },
      });
    }
    emitCatalogUpdated('service');
    res.json(serializeService(row));
  }),
);

adminCatalogRouter.post(
  '/services/:id/toggle',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const s = await prisma.serviceCategory.findUnique({ where: { id } });
    if (!s) throw notFound('Service');
    const updated = await prisma.serviceCategory.update({ where: { id }, data: { isActive: !s.isActive } });
    emitCatalogUpdated('service');
    res.json(serializeService(updated));
  }),
);

adminCatalogRouter.delete(
  '/services/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const used = await prisma.orderItem.count({ where: { OR: [{ serviceCategoryId: id }, { catalogItem: { serviceCategoryId: id } }] } });
    if (used > 0) {
      await prisma.$transaction([
        prisma.serviceCategory.update({ where: { id }, data: { isActive: false } }),
        prisma.catalogItem.updateMany({ where: { serviceCategoryId: id }, data: { isActive: false } }),
      ]);
      emitCatalogUpdated('service');
      res.json({ message: 'Service is referenced by orders; it has been deactivated instead of deleted' });
      return;
    }
    await prisma.$transaction([
      prisma.vendorService.deleteMany({ where: { serviceCategoryId: id } }),
      prisma.catalogItem.deleteMany({ where: { serviceCategoryId: id } }),
      prisma.serviceCategory.delete({ where: { id } }),
    ]);
    emitCatalogUpdated('service');
    res.json({ message: 'Service deleted' });
  }),
);

// ---- Sub-categories ---------------------------------------------------------

const subCategoryBody = z.object({
  serviceCategoryId: z.number().int(),
  name: z.string().trim().min(1).max(60),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().default(true),
});

adminCatalogRouter.get(
  '/subcategories',
  asyncHandler(async (req, res) => {
    const serviceCategoryId = req.query.serviceCategoryId ? Number(req.query.serviceCategoryId) : undefined;
    const rows = await prisma.subCategory.findMany({
      where: serviceCategoryId ? { serviceCategoryId } : undefined,
      orderBy: [{ serviceCategoryId: 'asc' }, { sortOrder: 'asc' }, { id: 'asc' }],
      include: { _count: { select: { items: true } } },
    });
    res.json({ data: rows.map((r) => ({ ...r, itemCount: r._count.items })) });
  }),
);

adminCatalogRouter.post(
  '/subcategories',
  asyncHandler(async (req, res) => {
    const b = parseBody(subCategoryBody, req.body);
    if (!(await prisma.serviceCategory.findUnique({ where: { id: b.serviceCategoryId } }))) throw notFound('Service category');
    if (await prisma.subCategory.findUnique({ where: { serviceCategoryId_name: { serviceCategoryId: b.serviceCategoryId, name: b.name } } })) {
      throw conflict(`Sub-category "${b.name}" already exists in this category`);
    }
    const row = await prisma.subCategory.create({
      data: {
        serviceCategoryId: b.serviceCategoryId,
        name: b.name,
        isActive: b.isActive,
        sortOrder: b.sortOrder ?? (await prisma.subCategory.count({ where: { serviceCategoryId: b.serviceCategoryId } })) + 1,
      },
    });
    emitCatalogUpdated('subcategory');
    res.status(201).json(row);
  }),
);

adminCatalogRouter.patch(
  '/subcategories/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = await prisma.subCategory.findUnique({ where: { id } });
    if (!existing) throw notFound('Sub-category');
    const b = parseBody(subCategoryBody.omit({ serviceCategoryId: true }).partial(), req.body);
    const row = await prisma.$transaction(async (tx) => {
      const updated = await tx.subCategory.update({ where: { id }, data: compact(b) });
      if (b.name && b.name !== existing.name) {
        await tx.catalogItem.updateMany({
          where: { serviceCategoryId: existing.serviceCategoryId, OR: [{ subCategoryId: id }, { subCategory: existing.name }] },
          data: { subCategory: b.name, subCategoryId: id },
        });
      }
      return updated;
    });
    emitCatalogUpdated('subcategory');
    res.json(row);
  }),
);

adminCatalogRouter.delete(
  '/subcategories/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const existing = await prisma.subCategory.findUnique({ where: { id } });
    if (!existing) throw notFound('Sub-category');
    await prisma.$transaction(async (tx) => {
      await tx.catalogItem.updateMany({
        where: { serviceCategoryId: existing.serviceCategoryId, OR: [{ subCategoryId: id }, { subCategory: existing.name }] },
        data: { subCategoryId: null, subCategory: null },
      });
      await tx.subCategory.delete({ where: { id } });
    });
    emitCatalogUpdated('subcategory');
    res.json({ message: 'Sub-category deleted' });
  }),
);

// ---- Catalog items ----------------------------------------------------------

const itemBody = z.object({
  code: z.string().regex(/^[a-z0-9_]+$/).optional(),
  serviceCategoryId: z.number().int(),
  subCategoryId: z.number().int().nullable().optional(),
  subCategory: z.string().trim().nullable().optional(),
  name: z.string().trim().min(1),
  price: z.number().nonnegative().default(0),
  approxWeightGrams: z.number().int().positive().max(25000).nullable().optional(),
  unit: z.string().default('pc'),
  iconKey: z.string().default('shirt'),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().optional(),
});

async function resolveSubCategoryLink(serviceCategoryId: number, subCategoryId?: number | null, subCategoryName?: string | null) {
  if (subCategoryId != null) {
    const sc = await prisma.subCategory.findFirst({ where: { id: subCategoryId, serviceCategoryId } });
    if (!sc) throw notFound('Sub-category');
    return { subCategoryId: sc.id, subCategory: sc.name };
  }
  if (subCategoryName && subCategoryName.trim()) {
    const name = subCategoryName.trim();
    const sc = await prisma.subCategory.upsert({
      where: { serviceCategoryId_name: { serviceCategoryId, name } },
      update: {},
      create: { serviceCategoryId, name },
    });
    return { subCategoryId: sc.id, subCategory: sc.name };
  }
  return { subCategoryId: null, subCategory: null };
}

adminCatalogRouter.get(
  '/items',
  asyncHandler(async (_req, res) => {
    res.json({
      data: await prisma.catalogItem.findMany({
        orderBy: [{ serviceCategoryId: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
        include: {
          serviceCategory: { select: { id: true, code: true, name: true, rateUnit: true, basePrice: true } },
          subCategoryRel: { select: { id: true, name: true } },
        },
      }),
    });
  }),
);

adminCatalogRouter.post(
  '/items',
  asyncHandler(async (req, res) => {
    const b = parseBody(itemBody, req.body);
    const cat = await prisma.serviceCategory.findUnique({ where: { id: b.serviceCategoryId } });
    if (!cat) throw notFound('Service category');
    const subLink = await resolveSubCategoryLink(cat.id, b.subCategoryId, b.subCategory);
    const baseCode = b.code ?? `${cat.code}_${b.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`;
    let code = baseCode;
    if (await prisma.catalogItem.findUnique({ where: { code } })) {
      code = `${baseCode}_${Date.now().toString(36).slice(-4)}`;
    }
    const created = await prisma.catalogItem.create({
      data: {
        ...b,
        code,
        price: cat.rateUnit === 'KG' ? 0 : b.price,
        subCategoryId: subLink.subCategoryId,
        subCategory: subLink.subCategory,
        sortOrder: b.sortOrder ?? (await prisma.catalogItem.count({ where: { serviceCategoryId: cat.id } })) + 1,
      },
      include: { serviceCategory: { select: { id: true, code: true, name: true, rateUnit: true, basePrice: true } } },
    });
    emitCatalogUpdated('item');
    res.status(201).json(created);
  }),
);

adminCatalogRouter.patch(
  '/items/:id',
  asyncHandler(async (req, res) => {
    const existing = await prisma.catalogItem.findUnique({ where: { id: req.params.id } });
    if (!existing) throw notFound('Catalog item');
    const b = parseBody(itemBody.partial(), req.body);
    const targetCategoryId = b.serviceCategoryId ?? existing.serviceCategoryId;
    const cat = await prisma.serviceCategory.findUnique({ where: { id: targetCategoryId } });
    if (!cat) throw notFound('Service category');

    let subPatch: { subCategoryId?: number | null; subCategory?: string | null } = {};
    if (b.subCategoryId !== undefined || b.subCategory !== undefined) {
      subPatch = await resolveSubCategoryLink(targetCategoryId, b.subCategoryId, b.subCategory);
    }

    const updated = await prisma.catalogItem.update({
      where: { id: req.params.id },
      data: {
        ...compact({
          serviceCategoryId: b.serviceCategoryId,
          name: b.name,
          price: cat.rateUnit === 'KG' ? 0 : b.price,
          unit: b.unit,
          iconKey: b.iconKey,
          isActive: b.isActive,
          sortOrder: b.sortOrder,
        }),
        ...(b.approxWeightGrams !== undefined ? { approxWeightGrams: b.approxWeightGrams } : {}),
        ...subPatch,
      },
      include: { serviceCategory: { select: { id: true, code: true, name: true, rateUnit: true, basePrice: true } } },
    });
    emitCatalogUpdated('item');
    res.json(updated);
  }),
);

adminCatalogRouter.delete(
  '/items/:id',
  asyncHandler(async (req, res) => {
    const used = await prisma.orderItem.count({ where: { catalogItemId: req.params.id } });
    if (used > 0) {
      await prisma.catalogItem.update({ where: { id: req.params.id }, data: { isActive: false } });
      emitCatalogUpdated('item');
      res.json({ message: 'Item is referenced by orders; deactivated instead of deleted', deactivated: true });
      return;
    }
    await prisma.catalogItem.delete({ where: { id: req.params.id } });
    emitCatalogUpdated('item');
    res.json({ message: 'Item deleted', deactivated: false });
  }),
);

// ---- Zones & equipment ------------------------------------------------------

const zoneFields = z.object({
  name: z.string().min(2),
  city: z.string().min(2),
  state: z.string().optional(),
  centerLat: z.number().optional(),
  centerLng: z.number().optional(),
  radiusKm: z.number().positive().optional(),
  isActive: z.boolean().optional(),
  /** admin panel ZoneModal sends Operational | Paused */
  status: z.enum(['Operational', 'Paused']).optional(),
});
const zoneStatus = <T extends { status?: 'Operational' | 'Paused'; isActive?: boolean }>({ status, ...rest }: T) => ({ ...rest, isActive: rest.isActive ?? (status ? status === 'Operational' : undefined) });
const zoneBody = zoneFields.transform((z) => ({ ...zoneStatus(z), isActive: zoneStatus(z).isActive ?? true }));
const zonePatch = zoneFields.partial().transform(zoneStatus);

adminCatalogRouter.get('/zones', asyncHandler(async (_req, res) => res.json({ data: await prisma.zone.findMany({ orderBy: { id: 'asc' }, include: { _count: { select: { riders: true, vendors: true } } } }) })));
adminCatalogRouter.post('/zones', asyncHandler(async (req, res) => res.status(201).json(await prisma.zone.create({ data: parseBody(zoneBody, req.body) }))));
adminCatalogRouter.patch('/zones/:id', asyncHandler(async (req, res) => res.json(await prisma.zone.update({ where: { id: Number(req.params.id) }, data: compact(parseBody(zonePatch, req.body)) }))));
adminCatalogRouter.delete(
  '/zones/:id',
  asyncHandler(async (req, res) => {
    await prisma.zone.update({ where: { id: Number(req.params.id) }, data: { isActive: false } });
    res.json({ message: 'Zone deactivated' });
  }),
);
adminCatalogRouter.get('/equipments', asyncHandler(async (_req, res) => res.json({ data: await prisma.equipment.findMany({ orderBy: { id: 'asc' } }) })));
adminCatalogRouter.post('/equipments', asyncHandler(async (req, res) => res.status(201).json(await prisma.equipment.create({ data: parseBody(z.object({ name: z.string().min(2) }), req.body) }))));

// ---- Promotions -------------------------------------------------------------

const PROMO_TYPE: Record<string, 'PERCENTAGE' | 'FLAT' | 'FREE_DELIVERY'> = { percentage: 'PERCENTAGE', flat: 'FLAT', 'free delivery': 'FREE_DELIVERY', free_delivery: 'FREE_DELIVERY' };
const promoBody = z.object({
  code: z.string().min(2).max(20).transform((c) => c.toUpperCase().trim()),
  title: z.string().min(2),
  description: z.string().optional(),
  type: z.string().transform((t) => PROMO_TYPE[t.toLowerCase()] ?? (t.toUpperCase() as 'PERCENTAGE')),
  discountValue: z.number().nonnegative().default(0),
  minOrder: z.number().nonnegative().default(0),
  maxDiscount: z.number().positive().nullable().optional(),
  maxUses: z.union([z.number().int().positive(), z.literal('Unlimited'), z.null()]).optional().transform((v) => (v === 'Unlimited' ? null : v ?? null)),
  perUserLimit: z.number().int().positive().default(1),
  firstOrderOnly: z.boolean().default(false),
  validFrom: z.coerce.date().optional(),
  validUntil: z.coerce.date().optional(),
  validity: z.coerce.date().optional(),
  isActive: z.boolean().default(true),
});

adminCatalogRouter.get(
  '/promotions',
  asyncHandler(async (_req, res) => {
    res.json({ data: (await prisma.promotion.findMany({ orderBy: { createdAt: 'desc' } })).map(serializePromotion) });
  }),
);

adminCatalogRouter.post(
  '/promotions',
  asyncHandler(async (req, res) => {
    const b = parseBody(promoBody, req.body);
    if (await prisma.promotion.findUnique({ where: { code: b.code } })) throw conflict(`Coupon ${b.code} already exists`);
    const row = await prisma.promotion.create({
      data: { ...b, validity: undefined, validFrom: b.validFrom ?? new Date(), validUntil: b.validUntil ?? b.validity ?? new Date(Date.now() + 30 * 86400_000) } as never,
    });
    res.status(201).json(serializePromotion(row));
  }),
);

async function promoByKey(key: string) {
  const p = await prisma.promotion.findFirst({ where: { OR: [{ id: key }, { code: key.toUpperCase() }] } });
  if (!p) throw notFound('Promotion');
  return p;
}

adminCatalogRouter.patch(
  '/promotions/:key',
  asyncHandler(async (req, res) => {
    const b = parseBody(promoBody.partial(), req.body);
    const p = await promoByKey(req.params.key!);
    const row = await prisma.promotion.update({ where: { id: p.id }, data: compact({ ...b, validity: undefined, validUntil: b.validUntil ?? b.validity }) as never });
    res.json(serializePromotion(row));
  }),
);

adminCatalogRouter.post(
  '/promotions/:key/toggle',
  asyncHandler(async (req, res) => {
    const p = await promoByKey(req.params.key!);
    res.json(serializePromotion(await prisma.promotion.update({ where: { id: p.id }, data: { isActive: !p.isActive } })));
  }),
);

adminCatalogRouter.delete(
  '/promotions/:key',
  asyncHandler(async (req, res) => {
    const p = await promoByKey(req.params.key!);
    if (p.usedCount > 0) {
      await prisma.promotion.update({ where: { id: p.id }, data: { isActive: false } });
      res.json({ message: 'Promotion has redemptions; disabled instead of deleted' });
      return;
    }
    await prisma.promotion.delete({ where: { id: p.id } });
    res.json({ message: 'Promotion deleted' });
  }),
);

// ---- Surcharge rules ----------------------------------------------------------

const surchargeBody = z.object({
  name: z.string().min(2).optional(),
  rule: z.string().min(2).optional(),
  description: z.string().optional(),
  trigger: z.string().optional(),
  kind: z.enum(['MULTIPLIER', 'FLAT', 'PERCENT_DISCOUNT']),
  value: z.number().nonnegative(),
  condition: z.enum(['EXPRESS_SELECTED', 'SUNDAY_PICKUP', 'WEIGHT_OVER', 'HOLIDAY', 'ALWAYS']),
  threshold: z.number().nullable().optional(),
  isActive: z.boolean().optional(),
  status: z.string().optional(),
});

adminCatalogRouter.get('/surcharges', asyncHandler(async (_req, res) => res.json({ data: (await prisma.surchargeRule.findMany({ orderBy: { createdAt: 'asc' } })).map(serializeSurcharge) })));

adminCatalogRouter.post(
  '/surcharges',
  asyncHandler(async (req, res) => {
    const b = parseBody(surchargeBody, req.body);
    const name = b.name ?? b.rule;
    if (!name) throw notFound('Rule name');
    const row = await prisma.surchargeRule.create({
      data: { name, description: b.description ?? b.trigger ?? '', kind: b.kind, value: b.value, condition: b.condition, threshold: b.threshold ?? undefined, isActive: b.isActive ?? (b.status ? b.status.toLowerCase() === 'active' : true) },
    });
    res.status(201).json(serializeSurcharge(row));
  }),
);

adminCatalogRouter.patch(
  '/surcharges/:id',
  asyncHandler(async (req, res) => {
    const b = parseBody(surchargeBody.partial(), req.body);
    const row = await prisma.surchargeRule.update({
      where: { id: req.params.id },
      data: compact({ name: b.name ?? b.rule, description: b.description ?? b.trigger, kind: b.kind, value: b.value, condition: b.condition, threshold: b.threshold, isActive: b.isActive ?? (b.status ? b.status.toLowerCase() === 'active' : undefined) }),
    });
    res.json(serializeSurcharge(row));
  }),
);

adminCatalogRouter.post(
  '/surcharges/:id/toggle',
  asyncHandler(async (req, res) => {
    const r = await prisma.surchargeRule.findUnique({ where: { id: req.params.id } });
    if (!r) throw notFound('Rule');
    res.json(serializeSurcharge(await prisma.surchargeRule.update({ where: { id: r.id }, data: { isActive: !r.isActive } })));
  }),
);

adminCatalogRouter.delete(
  '/surcharges/:id',
  asyncHandler(async (req, res) => {
    await prisma.surchargeRule.delete({ where: { id: req.params.id } });
    res.json({ message: 'Rule deleted' });
  }),
);

// ---- Delivery Fee Tiers -------------------------------------------------------

const deliveryTierBody = z.object({
  minOrder: z.number().min(0),
  maxOrder: z.number().min(0).nullable().optional(),
  fee: z.number().min(0),
});

async function saveDeliveryTiers(tiers: DeliveryFeeTier[]) {
  const sorted = [...tiers].sort((a, b) => a.minOrder - b.minOrder);
  const freeTier = sorted.find((t) => t.fee === 0);
  const lowestPaidTier = sorted.find((t) => t.fee > 0);
  await prisma.platformSettings.upsert({
    where: { id: 1 },
    update: {
      deliveryFeeTiers: sorted as never,
      ...(lowestPaidTier ? { deliveryFee: lowestPaidTier.fee } : { deliveryFee: 0 }),
      ...(freeTier ? { minOrderForFreePickup: freeTier.minOrder } : {}),
    },
    create: { id: 1, deliveryFeeTiers: sorted as never },
  });
  invalidateSettings();
  emitCatalogUpdated('delivery-tiers');
  return sorted;
}

adminCatalogRouter.get(
  '/delivery-tiers',
  asyncHandler(async (_req, res) => {
    const s = await getSettings(true);
    res.json({ data: resolveDeliveryFeeTiers(s.deliveryFeeTiers) });
  }),
);

adminCatalogRouter.post(
  '/delivery-tiers',
  asyncHandler(async (req, res) => {
    const b = parseBody(deliveryTierBody, req.body);
    const s = await getSettings(true);
    const current = resolveDeliveryFeeTiers(s.deliveryFeeTiers);
    const created: DeliveryFeeTier = {
      id: `tier-${Date.now()}`,
      minOrder: b.minOrder,
      maxOrder: b.maxOrder ?? null,
      fee: b.fee,
    };
    const next = await saveDeliveryTiers([...current, created]);
    res.status(201).json({ data: next, tier: created });
  }),
);

adminCatalogRouter.patch(
  '/delivery-tiers/:id',
  asyncHandler(async (req, res) => {
    const b = parseBody(deliveryTierBody.partial(), req.body);
    const s = await getSettings(true);
    const current = resolveDeliveryFeeTiers(s.deliveryFeeTiers);
    const idx = current.findIndex((t) => t.id === req.params.id);
    if (idx === -1) throw notFound('Delivery tier');
    const updated: DeliveryFeeTier = {
      ...current[idx]!,
      ...(b.minOrder !== undefined ? { minOrder: b.minOrder } : {}),
      ...(b.maxOrder !== undefined ? { maxOrder: b.maxOrder } : {}),
      ...(b.fee !== undefined ? { fee: b.fee } : {}),
    };
    current[idx] = updated;
    const next = await saveDeliveryTiers(current);
    res.json({ data: next, tier: updated });
  }),
);

adminCatalogRouter.delete(
  '/delivery-tiers/:id',
  asyncHandler(async (req, res) => {
    const s = await getSettings(true);
    const current = resolveDeliveryFeeTiers(s.deliveryFeeTiers);
    const filtered = current.filter((t) => t.id !== req.params.id);
    if (filtered.length === current.length) throw notFound('Delivery tier');
    const next = await saveDeliveryTiers(filtered);
    res.json({ data: next, message: 'Delivery tier deleted' });
  }),
);
