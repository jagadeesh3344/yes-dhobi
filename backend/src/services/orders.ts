import type { OrderStatus, PaymentMethod, PaymentStatus, Prisma } from '@prisma/client';
import { prisma, type Tx } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { initials, maskPhone, toTitle } from '../lib/utils.js';
import { realtime } from '../realtime/socket.js';
import { notifyUser } from './notifications.js';
import { addEarning } from './ledger.js';
import { getSettings } from './settings.js';

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING_PICKUP: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['PICKED_UP', 'PENDING_PICKUP', 'CANCELLED'],
  PICKED_UP: ['IN_LAUNDRY', 'CANCELLED'],
  IN_LAUNDRY: ['WASHING', 'IRONING', 'QUALITY_CHECK', 'READY', 'CANCELLED'],
  WASHING: ['IRONING', 'QUALITY_CHECK', 'READY'],
  IRONING: ['QUALITY_CHECK', 'READY'],
  QUALITY_CHECK: ['READY'],
  READY: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

/** Labels used by the admin panel. */
export const STATUS_LABEL: Record<OrderStatus, string> = {
  PENDING_PICKUP: 'Pending Pickup',
  ASSIGNED: 'Assigned',
  PICKED_UP: 'Picked Up',
  IN_LAUNDRY: 'In Laundry',
  WASHING: 'Washing',
  IRONING: 'Ironing',
  QUALITY_CHECK: 'Quality Check',
  READY: 'Ready',
  OUT_FOR_DELIVERY: 'Out for Delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

/** Steps shown on the customer "Track Order" screen. */
const TRACK_STEPS: { key: string; title: string; subtitle: string; statuses: OrderStatus[] }[] = [
  { key: 'placed', title: 'Order Placed', subtitle: 'We have received your order', statuses: [] },
  { key: 'scheduled', title: 'Pickup Scheduled', subtitle: 'Pending pickup verification', statuses: ['PENDING_PICKUP'] },
  { key: 'rider_on_way', title: 'Rider On Way', subtitle: 'Rider is coming to pick up', statuses: ['ASSIGNED'] },
  { key: 'picked_up', title: 'Clothes Picked Up', subtitle: 'On the way to our facility', statuses: ['PICKED_UP'] },
  { key: 'washing', title: 'Washing In Progress', subtitle: 'Processing at premium facility', statuses: ['IN_LAUNDRY', 'WASHING', 'IRONING'] },
  { key: 'quality', title: 'Quality Check', subtitle: 'Inspecting fabric & ironing standard', statuses: ['QUALITY_CHECK', 'READY'] },
  { key: 'out_for_delivery', title: 'Out For Delivery', subtitle: 'Fresh clothes on their way back', statuses: ['OUT_FOR_DELIVERY'] },
  { key: 'delivered', title: 'Delivered', subtitle: 'Doorstep delivery completed', statuses: ['DELIVERED'] },
];

export function trackingSteps(status: OrderStatus) {
  if (status === 'CANCELLED') {
    return TRACK_STEPS.map((s, i) => ({ key: s.key, title: s.title, subtitle: s.subtitle, state: i === 0 ? 'done' : 'skipped' }));
  }
  let current = TRACK_STEPS.findIndex((s) => s.statuses.includes(status));
  if (current < 0) current = 0;
  return TRACK_STEPS.map((s, i) => ({
    key: s.key,
    title: s.title,
    subtitle: s.subtitle,
    state: i < current ? 'done' : i === current ? (status === 'DELIVERED' ? 'done' : 'current') : 'pending',
  }));
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

// ---------------------------------------------------------------------------
// Loading & serialisation
// ---------------------------------------------------------------------------

export const orderInclude = {
  customer: { include: { user: { select: { id: true, name: true, phone: true, email: true } } } },
  vendor: { select: { id: true, shopName: true, ownerName: true, shopAddress: true, latitude: true, longitude: true, rating: true, userId: true, user: { select: { phone: true } } } },
  pickupRider: { select: { id: true, userId: true, rating: true, vehicleType: true, vehicleNumber: true, currentLat: true, currentLng: true, lastLocationAt: true, user: { select: { name: true, phone: true } } } },
  deliveryRider: { select: { id: true, userId: true, rating: true, vehicleType: true, vehicleNumber: true, currentLat: true, currentLng: true, lastLocationAt: true, user: { select: { name: true, phone: true } } } },
  items: true,
  events: { orderBy: { createdAt: 'asc' as const } },
  zone: true,
} satisfies Prisma.OrderInclude;

export type FullOrder = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export async function loadOrder(idOrNumber: string, client: Tx | typeof prisma = prisma): Promise<FullOrder> {
  if (!idOrNumber || !idOrNumber.trim()) throw notFound('Order');
  const clean = idOrNumber.replace(/^#/, '').trim();
  const strippedYD = clean.replace(/^(YD-)+/i, '');
  const withPrefix = `YD-${strippedYD}`;
  const order = await client.order.findFirst({
    where: {
      OR: [
        { id: idOrNumber },
        { id: clean },
        { orderNumber: clean },
        { orderNumber: withPrefix },
        { orderNumber: strippedYD },
      ],
    },
    include: orderInclude,
  });
  if (!order) throw notFound('Order');
  return order;
}

type Viewer = 'customer' | 'rider' | 'vendor' | 'admin';

/** The happy path, in order. CANCELLED sits outside it. */
const PROGRESSION: OrderStatus[] = [
  'PENDING_PICKUP',
  'ASSIGNED',
  'PICKED_UP',
  'IN_LAUNDRY',
  'WASHING',
  'IRONING',
  'QUALITY_CHECK',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

/**
 * Has the order already got to `target` (or past it)? Used to make the OTP
 * handoffs idempotent: a rider who double-taps, or retries after a slow
 * response, should be told "done" rather than "wrong state", which is what left
 * the app asking for the same OTP twice and then out of step for good.
 */
export function hasReached(status: OrderStatus, target: OrderStatus): boolean {
  if (status === 'CANCELLED') return false;
  return PROGRESSION.indexOf(status) >= PROGRESSION.indexOf(target);
}

/**
 * The customer may cancel only until a rider has been allocated. Once a rider
 * is on the way the app hides the button and support has to step in, so the
 * rider is never sent to a doorstep for an order that vanishes under them.
 */
export function cancellation(o: FullOrder) {
  if (o.status === 'CANCELLED') return { canCancel: false, reason: 'This order is already cancelled' };
  if (o.status === 'DELIVERED') return { canCancel: false, reason: 'This order has been delivered' };
  if (o.pickupRiderId) return { canCancel: false, reason: 'A rider has been allocated. Please contact support to cancel.' };
  if (o.status !== 'PENDING_PICKUP') return { canCancel: false, reason: 'This order can no longer be cancelled online. Please contact support.' };
  return { canCancel: true as const, reason: null };
}

function riderView(r: FullOrder['pickupRider']) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.userId,
    name: r.user.name,
    phone: r.user.phone,
    rating: r.rating,
    vehicleType: r.vehicleType,
    vehicleNumber: r.vehicleNumber,
    currentLat: r.currentLat,
    currentLng: r.currentLng,
    lastLocationAt: r.lastLocationAt,
  };
}

/**
 * Shape an order for a given audience. OTPs are only revealed to the party
 * that must *show* them; the party that *enters* them never sees them.
 *   customerPickupOtp   -> customer shows, pickup rider enters
 *   vendorDropOtp       -> vendor shows, pickup rider enters
 *   vendorHandoverOtp   -> vendor shows, delivery rider enters
 *   customerDeliveryOtp -> customer shows, delivery rider enters
 */
/**
 * The delivery OTP is what the customer reads out to release the clean laundry,
 * so it is also the lever that makes sure a cash order gets paid.
 *
 * Paid upfront ("Pay Now") -> the customer has it as soon as the order is ready.
 * Pay on delivery -> withheld until the payment is recorded as settled, so the
 * rider collects the money first and the customer then releases the laundry.
 *
 * Decided here, on the server. Hiding it in the app would only hide it from
 * honest customers: the value would still be sitting in the API response.
 */
export function customerDeliveryOtpFor(o: { paymentStatus: PaymentStatus; customerDeliveryOtp: string }): string | null {
  return o.paymentStatus === 'PAID' ? o.customerDeliveryOtp : null;
}

/**
 * Pickup OTP gate for Pay Online (UPI / CARD):
 *  - COD orders get the pickup OTP immediately; payment happens at delivery before Delivery OTP is revealed.
 *  - Online orders keep the pickup OTP withheld until the rider confirms weight/photos and the customer pays online.
 */
export function customerPickupOtpFor(o: {
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  customerPickupOtp: string;
}): string | null {
  if (o.paymentMethod === 'COD' || o.paymentStatus === 'PAID') return o.customerPickupOtp;
  return null;
}

export function pickupOtpBlockedReason(o: {
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  weightConfirmedAt: Date | null;
  total: unknown;
}): string | null {
  if (o.paymentMethod === 'COD' || o.paymentStatus === 'PAID') return null;
  if (!o.weightConfirmedAt) {
    return 'Waiting for rider to verify clothes photos & weight. Pay online after confirmation to unlock pickup OTP.';
  }
  return `Exact bill ₹${Number(o.total)} confirmed. Complete online payment to unlock your pickup OTP.`;
}

/** Why the delivery OTP is not visible yet, for the app to explain. */
export function deliveryOtpBlockedReason(o: { paymentStatus: PaymentStatus }): string | null {
  return o.paymentStatus === 'PAID' ? null : 'Complete the payment to reveal your handover OTP.';
}

/**
 * @param viewerRiderId the rider asking, when `viewer` is 'rider'. Used to work
 * out what this particular rider earns on this order: `payout` carries both
 * legs, which is not something a rider can resolve on their own.
 */
export function canCustomerAddItems(o: {
  status: OrderStatus;
  weightConfirmedAt: Date | null;
  paymentStatus: PaymentStatus;
}): boolean {
  return ['PENDING_PICKUP', 'ASSIGNED'].includes(o.status) && o.weightConfirmedAt == null && o.paymentStatus !== 'PAID';
}

export function serializeOrder(o: FullOrder, viewer: Viewer, viewerRiderId?: string | null) {
  const activeRider = o.status === 'READY' || o.status === 'OUT_FOR_DELIVERY' || o.status === 'DELIVERED' ? o.deliveryRider : o.pickupRider;
  const base = {
    id: o.id,
    orderNumber: o.orderNumber,
    displayId: `#${o.orderNumber}`,
    status: o.status,
    statusLabel: STATUS_LABEL[o.status],
    customer: {
      id: o.customer.id,
      userId: o.customer.userId,
      name: o.customer.user.name,
      initials: initials(o.customer.user.name),
      phone: viewer === 'customer' || viewer === 'admin' ? o.customer.user.phone : maskPhone(o.customer.user.phone ?? ''),
      tier: o.customer.tier,
    },
    address: { line: o.addressLine, lat: o.addressLat, lng: o.addressLng, pincode: o.pincode, city: o.city },
    vendor: o.vendor
      ? {
          id: o.vendor.id,
          userId: o.vendor.userId,
          name: o.vendor.shopName,
          ownerName: o.vendor.ownerName,
          address: o.vendor.shopAddress,
          phone: o.vendor.user.phone,
          lat: o.vendor.latitude,
          lng: o.vendor.longitude,
          rating: o.vendor.rating,
        }
      : null,
    pickupRider: riderView(o.pickupRider),
    deliveryRider: riderView(o.deliveryRider),
    rider: riderView(activeRider),
    zone: o.zone ? { id: o.zone.id, name: o.zone.name, city: o.zone.city } : null,
    pickupDate: o.pickupDate,
    pickupSlot: o.pickupSlot,
    isExpress: o.isExpress,
    deliveryEta: o.deliveryEta,
    pickedUpAt: o.pickedUpAt,
    // rider tapped "Arrived at location"
    pickupArrivedAt: o.pickupArrivedAt,
    deliveryArrivedAt: o.deliveryArrivedAt,
    deliveredAt: o.deliveredAt,
    cancelledAt: o.cancelledAt,
    cancelReason: o.cancelReason,
    notes: o.notes,
    serviceSummary: o.serviceSummary,
    itemsCount: o.itemsCount,
    itemsDescription: o.itemsDescription,
    estimatedWeightKg: o.estimatedWeightKg,
    actualWeightKg: o.actualWeightKg,
    estimatedTotal: o.estimatedTotal ?? o.total,
    weightConfirmedAt: o.weightConfirmedAt,
    pickupPhotos: o.pickupPhotos ?? [],
    categoryWeights: o.categoryWeights ?? [],
    vendorVerificationStatus: o.vendorVerificationStatus ?? 'PENDING',
    vendorVerifiedAt: o.vendorVerifiedAt,
    vendorVerifiedNote: o.vendorVerifiedNote,
    distanceKm: o.distanceKm,
    items: o.items,
    pricing: {
      subtotal: o.subtotal,
      discount: o.discount,
      surcharge: o.surcharge,
      deliveryFee: o.deliveryFee,
      tax: o.tax,
      total: o.total,
      promoCode: o.promoCode,
    },
    amount: o.total,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    rating: o.rating,
    ratingComment: o.ratingComment,
    events: o.events,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };

  switch (viewer) {
    case 'customer': {
      const c = cancellation(o);
      return {
        ...base,
        otps: { pickup: customerPickupOtpFor(o), delivery: customerDeliveryOtpFor(o) },
        pickupOtpBlockedReason: pickupOtpBlockedReason(o),
        deliveryOtpBlockedReason: deliveryOtpBlockedReason(o),
        tracking: trackingSteps(o.status),
        // the app hides the Cancel button when this is false
        canCancel: c.canCancel,
        cancelBlockedReason: c.reason,
        canAddItems: canCustomerAddItems(o),
      };
    }
    case 'vendor':
      return {
        ...base,
        otps: { riderDrop: o.vendorDropOtp, riderHandover: o.vendorHandoverOtp },
        payout: o.vendorEarning,
      };
    case 'rider': {
      // What this rider earns on this order. A rider who runs both legs earns
      // both; otherwise only the leg they hold. Without this the apps had to
      // guess from `payout`, which carries both legs regardless of who is
      // asking, and the partner app was printing the whole object.
      const onPickup = Boolean(viewerRiderId) && o.pickupRiderId === viewerRiderId;
      const onDelivery = Boolean(viewerRiderId) && o.deliveryRiderId === viewerRiderId;
      const myPayout =
        onPickup && onDelivery
          ? Number(o.riderPickupPayout) + Number(o.riderDeliveryPayout)
          : onPickup
            ? Number(o.riderPickupPayout)
            : onDelivery
              ? Number(o.riderDeliveryPayout)
              : null;

      return {
        ...base,
        // kept for older app builds that read the two legs directly
        payout: {
          pickup: o.riderPickupPayout,
          delivery: o.riderDeliveryPayout,
        },
        myPayout,
        myLegs: { pickup: onPickup, delivery: onDelivery },
      };
    }
    case 'admin':
      return {
        ...base,
        otps: {
          customerPickup: o.customerPickupOtp,
          vendorDrop: o.vendorDropOtp,
          vendorHandover: o.vendorHandoverOtp,
          customerDelivery: o.customerDeliveryOtp,
        },
        payouts: {
          riderPickup: o.riderPickupPayout,
          riderDelivery: o.riderDeliveryPayout,
          vendor: o.vendorEarning,
          platformCommission: o.platformCommission,
        },
        // flat fields matching the admin panel `Order` type
        customerName: o.customer.user.name,
        customerPhone: o.customer.user.phone,
        customerAddress: o.addressLine,
        partnerName: o.vendor?.shopName ?? '',
        riderName: activeRider?.user.name ?? '',
      };
  }
}

// ---------------------------------------------------------------------------
// Events & broadcast
// ---------------------------------------------------------------------------

export async function addEvent(
  tx: Tx | typeof prisma,
  orderId: string,
  input: { type: string; title: string; description?: string; status?: OrderStatus; actorUserId?: string; meta?: Prisma.InputJsonValue },
) {
  return tx.orderEvent.create({ data: { orderId, ...input } });
}

/** Push the latest order snapshot to everyone interested. */
/**
 * Push an order update to everyone who should see it - exactly once each, and
 * shaped for that audience.
 *
 * It deliberately does NOT broadcast to the `order:{id}` room. Every party is
 * already in their own `user:{id}` room, so a room broadcast delivered a second
 * copy to anyone watching an order (the customer on the tracking screen got
 * every update twice). Worse, the room copy was the *customer* payload, which
 * carries `otps.pickup` and `otps.delivery` - so the rider and the shop, who
 * are also in that room, were handed the very OTPs they are supposed to collect
 * from the customer. The four-OTP handoff only works if the party that enters a
 * code cannot read it.
 *
 * The `order:{id}` room still carries the role-neutral traffic: `rider:location`,
 * `rider:arrived` and `chat:message`.
 */
export async function broadcastOrder(orderId: string) {
  const o = await loadOrder(orderId);
  const sent = new Set<string>();
  const once = (userId: string | undefined, viewer: Viewer, viewerRiderId?: string | null) => {
    if (!userId || sent.has(userId)) return;
    sent.add(userId);
    realtime.toUser(userId, 'order:updated', serializeOrder(o, viewer, viewerRiderId));
  };

  once(o.customer.userId, 'customer');
  once(o.vendor?.userId, 'vendor');
  // each rider is sent their own view, so myPayout is theirs
  once(o.pickupRider?.userId, 'rider', o.pickupRiderId);
  once(o.deliveryRider?.userId, 'rider', o.deliveryRiderId);
  realtime.toAdmins('order:updated', serializeOrder(o, 'admin'));
  return o;
}

const CUSTOMER_MESSAGES: Partial<Record<OrderStatus, string>> = {
  ASSIGNED: 'A rider has been assigned and is on the way to pick up your clothes.',
  PICKED_UP: 'Your clothes have been picked up and are heading to our facility.',
  IN_LAUNDRY: 'Your order has reached our laundry partner.',
  WASHING: 'Washing in progress.',
  IRONING: 'Ironing in progress.',
  QUALITY_CHECK: 'Your clothes are going through quality check.',
  READY: 'Your clothes are ready and will be out for delivery soon.',
  OUT_FOR_DELIVERY: 'Fresh clothes are on their way back to you!',
  DELIVERED: 'Your order has been delivered. Thank you for choosing Yes Dhobi!',
  CANCELLED: 'Your order has been cancelled.',
};

/**
 * What the laundry partner needs to hear about, in their own terms.
 *
 * Only the customer used to be notified of a status change. The shop was sent
 * an `order:updated` socket event and nothing else, so a partner app that is
 * polling (or backgrounded) had no way to learn that the rider had collected
 * the clothes and was on the way to them. PICKED_UP is the one that matters
 * most: it is the shop's cue to expect a drop-off.
 */
const VENDOR_MESSAGES: Partial<Record<OrderStatus, string>> = {
  PICKED_UP: 'The rider has collected the clothes and is on the way to your shop.',
  IN_LAUNDRY: 'The order has been dropped off at your shop.',
  OUT_FOR_DELIVERY: 'The delivery rider has collected this order from your shop.',
  DELIVERED: 'This order has been delivered to the customer.',
  CANCELLED: 'This order has been cancelled.',
};

/** What the rider currently holding a leg of the order needs to hear about. */
const RIDER_MESSAGES: Partial<Record<OrderStatus, string>> = {
  READY: 'The order is washed, packed and ready for collection.',
  CANCELLED: 'This order has been cancelled.',
};

// ---------------------------------------------------------------------------
// Transition
// ---------------------------------------------------------------------------

export interface TransitionOptions {
  actorUserId?: string;
  /** admins may bypass the state machine */
  force?: boolean;
  description?: string;
  reason?: string;
  meta?: Prisma.InputJsonValue;
}

export async function transitionOrder(orderId: string, next: OrderStatus, opts: TransitionOptions = {}) {
  const settings = await getSettings();

  await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { vendor: true } });
    if (!order) throw notFound('Order');
    if (order.status === next) throw conflict(`Order is already ${STATUS_LABEL[next]}`);
    if (!opts.force && !canTransition(order.status, next)) {
      throw unprocessable(`Cannot move order from ${STATUS_LABEL[order.status]} to ${STATUS_LABEL[next]}`);
    }

    const data: Prisma.OrderUpdateInput = { status: next };
    const now = new Date();
    if (next === 'PICKED_UP') data.pickedUpAt = now;
    if (next === 'DELIVERED') {
      data.deliveredAt = now;
      if (order.paymentMethod === 'COD') data.paymentStatus = 'PAID';
    }
    if (next === 'CANCELLED') {
      data.cancelledAt = now;
      data.cancelReason = opts.reason ?? opts.description ?? null;
    }
    if (next === 'PENDING_PICKUP') {
      data.pickupRider = { disconnect: true };
    }

    await tx.order.update({ where: { id: orderId }, data });
    await addEvent(tx, orderId, {
      type: 'STATUS_CHANGE',
      status: next,
      title: STATUS_LABEL[next],
      description: opts.description ?? CUSTOMER_MESSAGES[next],
      actorUserId: opts.actorUserId,
      meta: opts.meta,
    });

    // --- side effects -----------------------------------------------------
    if (next === 'DELIVERED') {
      if (order.vendorId) {
        await addEarning(tx, { type: 'VENDOR', id: order.vendorId }, orderId, Number(order.vendorEarning), `Order ${order.orderNumber}`);
      }
      if (order.deliveryRiderId) {
        await addEarning(tx, { type: 'RIDER', id: order.deliveryRiderId }, orderId, Number(order.riderDeliveryPayout), `Delivery: ${order.orderNumber}`);
        await tx.rider.update({
          where: { id: order.deliveryRiderId },
          data: { totalDeliveries: { increment: 1 }, availability: 'ONLINE' },
        });
      }
    }
    if (next === 'IN_LAUNDRY' && order.pickupRiderId) {
      await addEarning(tx, { type: 'RIDER', id: order.pickupRiderId }, orderId, Number(order.riderPickupPayout), `Pickup: ${order.orderNumber}`);
      await tx.rider.update({ where: { id: order.pickupRiderId }, data: { totalDeliveries: { increment: 1 }, availability: 'ONLINE' } });
    }
    if (next === 'CANCELLED') {
      // stop every open cascade and offer
      await tx.pickupRequest.updateMany({
        where: { orderId, status: 'OFFERED' },
        data: { status: 'CANCELLED', respondedAt: now },
      });
      await tx.vendorRequest.updateMany({
        where: { orderId, status: 'OFFERED' },
        data: { status: 'CANCELLED', respondedAt: now },
      });
      await tx.dispatch.updateMany({
        where: { orderId, status: 'ACTIVE' },
        data: { status: 'CANCELLED', currentOfferId: null, expiresAt: null },
      });
      for (const riderId of [order.pickupRiderId, order.deliveryRiderId]) {
        if (riderId) await tx.rider.update({ where: { id: riderId }, data: { availability: 'ONLINE' } });
      }
      // refund wallet payments automatically
      if (order.paymentStatus === 'PAID' && order.paymentMethod === 'WALLET') {
        const customer = await tx.customer.update({
          where: { id: order.customerId },
          data: { walletBalance: { increment: order.total } },
        });
        await tx.walletTransaction.create({
          data: {
            customerId: order.customerId,
            orderId,
            type: 'REFUND',
            amount: order.total,
            balanceAfter: customer.walletBalance,
            description: `Refund for cancelled order ${order.orderNumber}`,
          },
        });
        await tx.order.update({ where: { id: orderId }, data: { paymentStatus: 'REFUNDED' } });
      }
    }
    if (next === 'PENDING_PICKUP' && order.pickupRiderId) {
      await tx.rider.update({ where: { id: order.pickupRiderId }, data: { availability: 'ONLINE' } });
    }
    void settings;
  });

  // refund captured online payments (wallet refunds happen inside the transaction above)
  if (next === 'CANCELLED') {
    const { refundOrderPayments } = await import('../modules/payments/payments.routes.js');
    await refundOrderPayments(orderId, opts.reason ?? 'Order cancelled').catch((err) => logger.error({ err, orderId }, 'refund sweep failed'));
  }

  const o = await broadcastOrder(orderId);

  // The washing is done and the order is packed: start looking for a delivery
  // rider straight away. This used to happen only if the shop pressed "book
  // rider" - marking the order READY any other way (the status dropdown, an
  // admin, the API) left it sitting there with nobody looking for a rider at
  // all, which is why the second leg took so long to get moving.
  if (next === 'READY' && !o.deliveryRiderId) {
    // imported lazily: dispatch.ts imports this module
    const { startRiderDispatch } = await import('./dispatch.js');
    startRiderDispatch(orderId, 'DELIVERY').catch((err) =>
      logger.warn({ err, orderId }, 'delivery dispatch failed to start'),
    );
  }

  // Tell everyone attached to the order, not just the customer. A missing
  // notification here is why a laundry partner never heard that the rider was
  // on the way: the socket event went out, but nothing was written for a client
  // that is polling or asleep to pick up.
  const title = `Order ${o.orderNumber}: ${STATUS_LABEL[next]}`;
  const payload = { orderId: o.id, status: next } as const;
  const sent = new Set<string>();

  const tell = async (userId: string | null | undefined, message: string | undefined) => {
    if (!userId || !message || sent.has(userId)) return;
    sent.add(userId);
    await notifyUser(userId, { title, message, type: 'ORDER', data: payload });
  };

  await tell(o.customer.userId, CUSTOMER_MESSAGES[next]);
  await tell(o.vendor?.userId, VENDOR_MESSAGES[next]);

  // The rider who should act on this status, if any: READY is for whoever is
  // delivering, everything else concerns the rider on the current leg.
  const riderUserId = next === 'READY' ? o.deliveryRider?.userId : (o.pickupRider?.userId ?? o.deliveryRider?.userId);
  await tell(riderUserId, RIDER_MESSAGES[next]);

  return o;
}
