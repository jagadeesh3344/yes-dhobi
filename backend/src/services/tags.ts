import { prisma } from '../lib/prisma.js';
import { notFound } from '../lib/errors.js';

/**
 * Computes the 2-letter uppercase service code from a service name.
 * - Multi-word (ignoring symbols like '&'): first letter of first two words
 *   e.g. "Wash & Iron" -> "WI", "Wash & Fold" -> "WF", "Dry Cleaning" -> "DC"
 * - Single-word: first two letters, e.g. "Household" -> "HO"
 */
export function serviceCodeFromName(serviceName: string): string {
  const words = serviceName
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  }
  const single = (words[0] ?? 'YD').toUpperCase();
  return single.length >= 2 ? single.slice(0, 2) : single.padEnd(2, 'X');
}

export interface TagDescriptor {
  orderItemId: string | null;
  tagId: string;
  serviceCode: string;
  serviceName: string;
  itemName: string;
  pieceNumber: number;
  totalPieces: number;
  rackSlot: string;
}

/**
 * Generates deterministic per-piece Tag IDs for an order:
 *   SERVICE_CODE-ORDER_ID-PIECE_NUMBER/TOTAL_PIECES
 * Piece numbering restarts at 1 for each distinct service within the order.
 */
export function buildTagDescriptors(
  orderNumber: number | string,
  items: { id: string; name: string; serviceName: string; quantity: number }[],
): TagDescriptor[] {
  const numericOrderId = String(orderNumber).replace(/\D/g, '') || String(orderNumber);

  // Group items by normalized service name while preserving appearance order.
  const serviceGroups = new Map<
    string,
    { serviceName: string; serviceCode: string; items: typeof items; totalPieces: number }
  >();

  for (const item of items) {
    const sName = item.serviceName.trim() || 'Laundry';
    const key = sName.toLowerCase();
    const pieces = Math.max(1, Math.ceil(Number(item.quantity) || 1));
    const existing = serviceGroups.get(key);
    if (existing) {
      existing.items.push(item);
      existing.totalPieces += pieces;
    } else {
      serviceGroups.set(key, {
        serviceName: sName,
        serviceCode: serviceCodeFromName(sName),
        items: [item],
        totalPieces: pieces,
      });
    }
  }

  const result: TagDescriptor[] = [];
  let rackIndex = 0;

  for (const group of serviceGroups.values()) {
    const rackLetter = String.fromCharCode(65 + (rackIndex % 26)); // Rack A, Rack B, ...
    rackIndex += 1;
    let pieceNumber = 0;

    for (const item of group.items) {
      const pieces = Math.max(1, Math.ceil(Number(item.quantity) || 1));
      for (let i = 0; i < pieces; i++) {
        pieceNumber += 1;
        const slot = String(pieceNumber).padStart(2, '0');
        result.push({
          orderItemId: item.id,
          tagId: `${group.serviceCode}-${numericOrderId}-${pieceNumber}/${group.totalPieces}`,
          serviceCode: group.serviceCode,
          serviceName: group.serviceName,
          itemName: item.name,
          pieceNumber,
          totalPieces: group.totalPieces,
          rackSlot: `Rack ${rackLetter} (Slot ${slot})`,
        });
      }
    }
  }

  return result;
}

function summarizeTags(
  order: {
    id: string;
    orderNumber: string;
    customer: { user: { name: string | null; phone: string | null } };
  },
  tags: {
    id: string;
    orderItemId: string | null;
    tagId: string;
    serviceCode: string;
    serviceName: string;
    itemName: string;
    pieceNumber: number;
    totalPieces: number;
    rackSlot: string | null;
    isTagged: boolean;
    taggedAt: Date | null;
    printedAt: Date | null;
  }[],
) {
  const byService = new Map<
    string,
    {
      serviceCode: string;
      serviceName: string;
      totalPieces: number;
      taggedCount: number;
      rackName: string;
    }
  >();

  for (const t of tags) {
    const key = t.serviceName.toLowerCase();
    const rackName = (t.rackSlot ?? 'Rack A').split('(')[0]!.trim();
    const cur = byService.get(key);
    if (cur) {
      cur.totalPieces += 1;
      if (t.isTagged) cur.taggedCount += 1;
    } else {
      byService.set(key, {
        serviceCode: t.serviceCode,
        serviceName: t.serviceName,
        totalPieces: 1,
        taggedCount: t.isTagged ? 1 : 0,
        rackName,
      });
    }
  }

  const taggedCount = tags.filter((t) => t.isTagged).length;
  const cleanNum = order.orderNumber.replace(/^#?(YD-)?/i, '');
  return {
    orderId: order.id,
    orderNumber: cleanNum,
    displayOrderId: `#YD-${cleanNum}`,
    customerName: order.customer.user.name ?? order.customer.user.phone ?? 'Customer',
    totalPieces: tags.length,
    taggedCount,
    allTagged: tags.length > 0 && taggedCount === tags.length,
    services: [...byService.values()],
    tags,
  };
}

/** Ensures GarmentTag rows exist for the order and returns the full tagging summary. */
export async function ensureOrderTags(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      customer: { include: { user: { select: { name: true, phone: true } } } },
      items: { orderBy: { id: 'asc' } },
      garmentTags: { orderBy: [{ serviceCode: 'asc' }, { pieceNumber: 'asc' }] },
    },
  });
  if (!order) throw notFound('Order');

  const expected = buildTagDescriptors(order.orderNumber, order.items);
  const existingTagIds = new Set(order.garmentTags.map((t) => t.tagId));
  const needsSync =
    order.garmentTags.length !== expected.length ||
    expected.some((d) => !existingTagIds.has(d.tagId));

  if (needsSync && expected.length > 0) {
    // Preserve tagged/printed flags if any tagId already existed
    const prevByTagId = new Map(order.garmentTags.map((t) => [t.tagId, t]));
    await prisma.$transaction([
      prisma.garmentTag.deleteMany({ where: { orderId: order.id } }),
      prisma.garmentTag.createMany({
        data: expected.map((d) => {
          const prev = prevByTagId.get(d.tagId);
          return {
            orderId: order.id,
            orderItemId: d.orderItemId,
            tagId: d.tagId,
            serviceCode: d.serviceCode,
            serviceName: d.serviceName,
            itemName: d.itemName,
            pieceNumber: d.pieceNumber,
            totalPieces: d.totalPieces,
            rackSlot: prev?.rackSlot ?? d.rackSlot,
            isTagged: prev?.isTagged ?? false,
            taggedAt: prev?.taggedAt ?? null,
            printedAt: prev?.printedAt ?? null,
          };
        }),
      }),
    ]);

    const fresh = await prisma.garmentTag.findMany({
      where: { orderId: order.id },
      orderBy: [{ serviceCode: 'asc' }, { pieceNumber: 'asc' }],
    });
    return summarizeTags(order, fresh);
  }

  return summarizeTags(order, order.garmentTags);
}

export async function markGarmentTag(orderId: string, tagRecordId: string, rackSlot?: string) {
  await ensureOrderTags(orderId);
  const tag = await prisma.garmentTag.findFirst({
    where: { id: tagRecordId, orderId },
  });
  if (!tag) throw notFound('Garment tag');

  await prisma.garmentTag.update({
    where: { id: tag.id },
    data: {
      isTagged: true,
      taggedAt: tag.taggedAt ?? new Date(),
      ...(rackSlot && rackSlot.trim() ? { rackSlot: rackSlot.trim() } : {}),
    },
  });

  return ensureOrderTags(orderId);
}

export async function markAllGarmentTags(orderId: string) {
  await ensureOrderTags(orderId);
  const now = new Date();
  await prisma.garmentTag.updateMany({
    where: { orderId, isTagged: false },
    data: { isTagged: true, taggedAt: now },
  });
  return ensureOrderTags(orderId);
}

export async function recordGarmentTagPrints(orderId: string, tagRecordIds?: string[]) {
  await ensureOrderTags(orderId);
  await prisma.garmentTag.updateMany({
    where: {
      orderId,
      ...(tagRecordIds?.length ? { id: { in: tagRecordIds } } : {}),
    },
    data: { printedAt: new Date() },
  });
  return ensureOrderTags(orderId);
}
