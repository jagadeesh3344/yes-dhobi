import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import dayjs from 'dayjs';
import type { OrderStatus, PickupRequestStatus, RiderVehicle } from '@prisma/client';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { asyncHandler, paginated, parseBody, parsePagination, parseQuery } from '../../lib/http.js';
import { badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { compact, maskAccount, toTitle } from '../../lib/utils.js';
import { requireRider } from '../../middleware/auth.js';
import { materializeDocuments } from '../../services/storage.js';
import { notifyAdmins, notifyUser } from '../../services/notifications.js';
import { addEvent, broadcastOrder, hasReached, loadOrder, orderInclude, serializeOrder, transitionOrder } from '../../services/orders.js';
import { acceptRequest, cancelRiderAssignment, declineRequest, serializeRequest } from '../../services/dispatch.js';
import { earningsSummary, partyBalance } from '../../services/ledger.js';
import { repriceOrderFromVerification } from '../../services/pricing.js';
import { createUpiQrCode, fetchQrPayments, razorpayConfigured } from '../../services/razorpay.js';
import { markPaid } from '../payments/payments.routes.js';
import { realtime } from '../../realtime/socket.js';
import { requestPayout } from '../payouts/payouts.service.js';

export const ridersRouter = Router();
ridersRouter.use(requireRider);

const VEHICLE_MAP: Record<string, RiderVehicle> = {
  motorcycle: 'MOTORCYCLE',
  bike: 'MOTORCYCLE',
  scooter: 'SCOOTER',
  bicycle: 'BICYCLE',
  cycle: 'BICYCLE',
  'electric bike': 'ELECTRIC_BIKE',
  electric_bike: 'ELECTRIC_BIKE',
  ebike: 'ELECTRIC_BIKE',
  van: 'VAN',
};
const vehicleSchema = z.string().transform((v, ctx) => {
  const m = VEHICLE_MAP[v.toLowerCase().trim()] ?? (Object.values(VEHICLE_MAP).includes(v as RiderVehicle) ? (v as RiderVehicle) : undefined);
  if (!m) ctx.addIssue({ code: 'custom', message: 'vehicleType must be Motorcycle, Scooter, Bicycle, Electric Bike or Van' });
  return m as RiderVehicle;
});

const docValue = z.string().min(1).optional();

async function me(riderId: string) {
  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    include: { user: { select: { id: true, name: true, phone: true, email: true, avatarUrl: true, status: true } }, zone: true },
  });
  if (!rider) throw notFound('Rider');
  return { ...rider, bankAccountNumber: maskAccount(rider.bankAccountNumber), aadhaarNumber: rider.aadhaarNumber ? `XXXX XXXX ${rider.aadhaarNumber.slice(-4)}` : null };
}

/** How long a rejected applicant must wait before re-submitting documents. */
const REAPPLY_AFTER_HOURS = 24;
const REJECTED_MESSAGE = 'Your proposal has been rejected. Please try again after 24 hours.';

function assertApproved(status: string) {
  if (status === 'REJECTED') throw forbidden(REJECTED_MESSAGE);
  if (status !== 'APPROVED') throw forbidden('Your application is still under review');
}

/**
 * When a rejected rider may apply again, measured from the admin's decision.
 * Returns null when they are free to re-submit now.
 */
async function reapplyBlockedUntil(riderId: string): Promise<Date | null> {
  const last = await prisma.verification.findFirst({
    where: { riderId, status: 'REJECTED' },
    orderBy: { reviewedAt: 'desc' },
    select: { reviewedAt: true },
  });
  if (!last?.reviewedAt) return null;
  const until = dayjs(last.reviewedAt).add(REAPPLY_AFTER_HOURS, 'hour');
  return until.isAfter(dayjs()) ? until.toDate() : null;
}

// ---- Profile & onboarding ----------------------------------------------------

ridersRouter.get('/me', asyncHandler(async (req, res) => res.json(await me(req.user!.riderId!))));

ridersRouter.patch(
  '/me',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      z.object({ name: z.string().min(2).optional(), email: z.string().email().optional(), dateOfBirth: z.coerce.date().optional(), zoneId: z.number().int().nullable().optional(), upiId: z.string().optional(), profilePhoto: docValue }),
      req.body,
    );
    if (body.name || body.email) await prisma.user.update({ where: { id: req.user!.id }, data: compact({ name: body.name, email: body.email }) });
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId } });
    const docs = body.profilePhoto ? await materializeDocuments({ profilePhoto: body.profilePhoto }, `riders/${req.user!.riderId}`) : {};
    if (docs.profilePhoto) await prisma.user.update({ where: { id: req.user!.id }, data: { avatarUrl: docs.profilePhoto } });
    await prisma.rider.update({
      where: { id: req.user!.riderId },
      data: compact({ dateOfBirth: body.dateOfBirth, zoneId: body.zoneId, upiId: body.upiId, documents: { ...(rider?.documents as object), ...docs } }),
    });
    res.json(await me(req.user!.riderId!));
  }),
);

/** Registration step 2 */
ridersRouter.put(
  '/me/vehicle',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      z.object({ vehicleType: vehicleSchema, vehicleNumber: z.string().min(4).max(20), drivingLicenseNumber: z.string().min(5).max(30), drivingLicensePhoto: docValue }),
      req.body,
    );
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId } });
    if (!rider) throw notFound('Rider');
    const docs = await materializeDocuments({ drivingLicense: body.drivingLicensePhoto }, `riders/${rider.id}`);
    await prisma.rider.update({
      where: { id: rider.id },
      data: {
        vehicleType: body.vehicleType,
        vehicleNumber: body.vehicleNumber.toUpperCase(),
        drivingLicenseNumber: body.drivingLicenseNumber.toUpperCase(),
        documents: { ...(rider.documents as object), ...docs },
        onboardingStatus: rider.onboardingStatus === 'PERSONAL_DETAILS' ? 'VEHICLE_DETAILS' : rider.onboardingStatus,
      },
    });
    res.json(await me(rider.id));
  }),
);

/** Registration step 3: documents + bank, submits KYC for admin review. */
ridersRouter.put(
  '/me/documents',
  asyncHandler(async (req, res) => {
    const body = parseBody(
      z.object({
        aadhaarNumber: z.string().regex(/^\d{12}$/).optional(),
        aadhaarFront: docValue,
        aadhaarBack: docValue,
        selfie: docValue,
        profilePhoto: docValue,
        panNumber: z.string().regex(/^[A-Z]{5}\d{4}[A-Z]$/i, 'Invalid PAN'),
        bankAccountNumber: z.string().min(6).max(24),
        ifscCode: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/i, 'Invalid IFSC'),
        bankName: z.string().optional(),
      }),
      req.body,
    );
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId }, include: { user: true } });
    if (!rider) throw notFound('Rider');
    if (rider.onboardingStatus === 'APPROVED') throw unprocessable('Your account is already approved');
    if (rider.onboardingStatus === 'REJECTED' && (await reapplyBlockedUntil(rider.id))) throw forbidden(REJECTED_MESSAGE);

    const docs = await materializeDocuments(
      { aadhaarFront: body.aadhaarFront, aadhaarBack: body.aadhaarBack, selfie: body.selfie, profilePhoto: body.profilePhoto },
      `riders/${rider.id}`,
    );
    const documents = { ...(rider.documents as Record<string, string>), ...docs };

    await prisma.$transaction(async (tx) => {
      await tx.rider.update({
        where: { id: rider.id },
        data: {
          aadhaarNumber: body.aadhaarNumber,
          panNumber: body.panNumber.toUpperCase(),
          bankAccountNumber: body.bankAccountNumber,
          ifscCode: body.ifscCode.toUpperCase(),
          bankName: body.bankName,
          documents,
          onboardingStatus: 'UNDER_REVIEW',
        },
      });
      if (docs.profilePhoto) await tx.user.update({ where: { id: rider.userId }, data: { avatarUrl: docs.profilePhoto } });
      // one open verification per rider
      await tx.verification.updateMany({ where: { riderId: rider.id, status: 'PENDING_REVIEW' }, data: { status: 'REJECTED', rejectionReason: 'Superseded by a newer submission' } });
      await tx.verification.create({
        data: { type: 'RIDER', userId: rider.userId, riderId: rider.id, idNumber: body.aadhaarNumber ?? body.panNumber.toUpperCase(), documents },
      });
    });
    await notifyAdmins({ title: 'New KYC Submitted', message: `Rider ${rider.user.name} submitted documents for review`, type: 'SYSTEM', data: { riderId: rider.id } });
    res.json(await me(rider.id));
  }),
);

/** Post-login identity selfie (rider app "Identity Verification" step). */
ridersRouter.post(
  '/me/selfie',
  asyncHandler(async (req, res) => {
    const { image } = parseBody(z.object({ image: z.string().min(20) }), req.body);
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId } });
    if (!rider) throw notFound('Rider');
    const docs = await materializeDocuments({ selfie: image }, `riders/${rider.id}/selfies`);
    if (!docs.selfie) throw badRequest('Could not read the selfie image');
    const documents = { ...(rider.documents as Record<string, string>), selfie: docs.selfie, selfieAt: new Date().toISOString() };
    await prisma.rider.update({ where: { id: rider.id }, data: { documents } });
    res.json({ verified: true, selfieUrl: docs.selfie, verifiedAt: documents.selfieAt });
  }),
);

ridersRouter.get(
  '/me/onboarding',
  asyncHandler(async (req, res) => {
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId }, include: { verifications: { orderBy: { submittedAt: 'desc' }, take: 1 } } });
    if (!rider) throw notFound('Rider');
    const latest = rider.verifications[0] ?? null;
    const rejected = rider.onboardingStatus === 'REJECTED';
    const blockedUntil = rejected ? await reapplyBlockedUntil(rider.id) : null;
    res.json({
      status: rider.onboardingStatus,
      latestVerification: latest,
      // the rider app gates the whole app on these fields
      canWork: rider.onboardingStatus === 'APPROVED',
      rejected,
      message: rejected
        ? REJECTED_MESSAGE
        : rider.onboardingStatus === 'APPROVED'
          ? 'You are verified. Go online to start receiving requests.'
          : rider.onboardingStatus === 'UNDER_REVIEW'
            ? 'Your documents are with our team for review.'
            : 'Please finish your registration.',
      rejectionReason: rejected ? (latest?.rejectionReason ?? null) : null,
      canReapply: rejected ? !blockedUntil : false,
      canReapplyAt: blockedUntil,
    });
  }),
);

// ---- Availability & location ------------------------------------------------

ridersRouter.post(
  '/me/availability',
  asyncHandler(async (req, res) => {
    const { availability } = parseBody(z.object({ availability: z.enum(['ONLINE', 'OFFLINE']) }), req.body);
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId } });
    if (!rider) throw notFound('Rider');
    assertApproved(rider.onboardingStatus);
    if (rider.availability === 'ON_DELIVERY' && availability === 'OFFLINE') throw unprocessable('Finish your active delivery before going offline');
    const updated = await prisma.rider.update({ where: { id: rider.id }, data: { availability } });
    realtime.toAdmins('rider:availability', { riderId: rider.id, availability, name: req.user!.name });
    res.json({ availability: updated.availability });
  }),
);

ridersRouter.post(
  '/me/location',
  asyncHandler(async (req, res) => {
    const { lat, lng, orderId } = parseBody(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), orderId: z.string().optional() }), req.body);
    await prisma.rider.update({ where: { id: req.user!.riderId }, data: { currentLat: lat, currentLng: lng, lastLocationAt: new Date() } });
    const payload = { riderId: req.user!.riderId, lat, lng, at: new Date().toISOString() };
    realtime.toAdmins('rider:location', payload);
    const activeOrders = orderId
      ? [{ id: orderId }]
      : await prisma.order.findMany({
          where: { OR: [{ pickupRiderId: req.user!.riderId }, { deliveryRiderId: req.user!.riderId }], status: { in: ['ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY'] } },
          select: { id: true },
        });
    for (const o of activeOrders) realtime.toOrder(o.id, 'rider:location', { ...payload, orderId: o.id });
    res.json({ ok: true });
  }),
);

// ---- Pickup / delivery requests ---------------------------------------------

ridersRouter.get(
  '/me/requests',
  asyncHandler(async (req, res) => {
    const requests = await prisma.pickupRequest.findMany({
      where: { riderId: req.user!.riderId, status: 'OFFERED', expiresAt: { gt: new Date() } },
      include: { order: { include: orderInclude } },
      orderBy: { offeredAt: 'desc' },
    });
    res.json({ data: requests.map(serializeRequest) });
  }),
);

ridersRouter.post(
  '/me/requests/:id/accept',
  asyncHandler(async (req, res) => {
    const rider = await prisma.rider.findUnique({ where: { id: req.user!.riderId } });
    assertApproved(rider?.onboardingStatus ?? '');
    const order = await acceptRequest(req.params.id!, req.user!.riderId!);
    res.json(serializeOrder(order, 'rider', req.user!.riderId));
  }),
);

ridersRouter.post(
  '/me/requests/:id/decline',
  asyncHandler(async (req, res) => {
    await declineRequest(req.params.id!, req.user!.riderId!);
    res.json({ message: 'Request declined' });
  }),
);

// ---- Orders -----------------------------------------------------------------

const ACTIVE: OrderStatus[] = ['ASSIGNED', 'PICKED_UP', 'READY', 'OUT_FOR_DELIVERY'];

ridersRouter.get(
  '/me/orders',
  asyncHandler(async (req, res) => {
    const q = parseQuery(z.object({ status: z.enum(['active', 'history', 'all']).default('active') }), req.query);
    const p = parsePagination(req.query);
    const riderId = req.user!.riderId!;
    const where = {
      OR: [{ pickupRiderId: riderId }, { deliveryRiderId: riderId }],
      ...(q.status === 'active' ? { status: { in: ACTIVE } } : q.status === 'history' ? { status: { in: ['IN_LAUNDRY', 'WASHING', 'IRONING', 'QUALITY_CHECK', 'DELIVERED', 'CANCELLED'] as OrderStatus[] } } : {}),
    };
    const [orders, total] = await Promise.all([
      prisma.order.findMany({ where, include: orderInclude, orderBy: { updatedAt: 'desc' }, skip: p.skip, take: p.limit }),
      prisma.order.count({ where }),
    ]);
    res.json(
      paginated(
        orders.map((o) => ({
          ...serializeOrder(o, 'rider', riderId),
          myLeg: o.deliveryRiderId === riderId && ['READY', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(o.status) ? 'DELIVERY' : o.pickupRiderId === riderId ? 'PICKUP' : 'DELIVERY',
        })),
        total,
        p,
      ),
    );
  }),
);

async function riderOrder(orderId: string, riderId: string) {
  const order = await loadOrder(orderId);
  if (order.pickupRiderId !== riderId && order.deliveryRiderId !== riderId) throw notFound('Order');
  return order;
}

ridersRouter.get(
  '/me/orders/:id',
  asyncHandler(async (req, res) => {
    res.json(serializeOrder(await riderOrder(req.params.id!, req.user!.riderId!), 'rider', req.user!.riderId));
  }),
);

/**
 * Assigned rider cancels/releases an order before pickup/delivery handoff.
 * Immediately triggers reassignment to the next nearest available rider.
 */
ridersRouter.post(
  '/me/orders/:id/cancel',
  asyncHandler(async (req, res) => {
    const body = parseBody(z.object({ reason: z.string().max(300).optional() }), req.body ?? {});
    const result = await cancelRiderAssignment(req.params.id!, req.user!.riderId!, body.reason);
    res.json({
      order: serializeOrder(result.order, 'rider', req.user!.riderId),
      candidatesNotified: result.candidatesNotified,
    });
  }),
);

/**
 * "Arrived at location". The rider taps this when they reach the doorstep (or
 * the shop) so the customer and the admin panel stop wondering where they are.
 * It is a timestamp, not an order status, so the state machine is untouched and
 * the OTP handoff that follows is unchanged.
 */
ridersRouter.post(
  '/me/orders/:id/arrived',
  asyncHandler(async (req, res) => {
    const riderId = req.user!.riderId!;
    const order = await riderOrder(req.params.id!, riderId);
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) throw unprocessable(`Order is ${order.status.toLowerCase()}`);

    // which leg is this rider on right now?
    const leg = order.deliveryRiderId === riderId && ['READY', 'OUT_FOR_DELIVERY'].includes(order.status) ? 'DELIVERY' : 'PICKUP';
    if (leg === 'PICKUP' && order.pickupRiderId !== riderId) throw forbidden('You are not the pickup rider for this order');
    if (leg === 'PICKUP' && order.status !== 'ASSIGNED') throw unprocessable('You can only mark arrival before the pickup is confirmed');

    const already = leg === 'PICKUP' ? order.pickupArrivedAt : order.deliveryArrivedAt;
    if (already) {
      res.json({ leg, arrivedAt: already, alreadyMarked: true });
      return;
    }

    const now = new Date();
    await prisma.order.update({
      where: { id: order.id },
      data: leg === 'PICKUP' ? { pickupArrivedAt: now } : { deliveryArrivedAt: now },
    });
    await addEvent(prisma, order.id, {
      type: 'RIDER_ARRIVED',
      title: leg === 'PICKUP' ? 'Rider arrived for pickup' : 'Rider arrived for delivery',
      description: req.user!.name,
      actorUserId: req.user!.id,
      meta: { riderId, leg },
    });

    const full = await broadcastOrder(order.id);
    realtime.toOrder(order.id, 'rider:arrived', { orderId: order.id, leg, riderId, at: now.toISOString() });
    await notifyUser(full.customer.userId, {
      title: leg === 'PICKUP' ? 'Your rider has arrived' : 'Your delivery has arrived',
      message:
        leg === 'PICKUP'
          ? `${req.user!.name} is at your location. Please share your pickup OTP to hand over the clothes.`
          : `${req.user!.name} is at your location with your order.`,
      type: 'ORDER',
      data: { orderId: order.id, leg },
    });

    res.json({ leg, arrivedAt: now, alreadyMarked: false });
  }),
);

/**
 * Every offer this rider has ever had, including the ones they declined and the
 * ones that timed out. The app's History tab needs this - an order they refused
 * never lands on their Orders list, so it has to come from here.
 */
ridersRouter.get(
  '/me/requests/history',
  asyncHandler(async (req, res) => {
    const q = parseQuery(z.object({ status: z.enum(['all', 'accepted', 'declined', 'expired', 'rejected']).default('all') }), req.query);
    const p = parsePagination(req.query);
    // "rejected" is what the app calls declined + timed-out together
    const statusFilter =
      q.status === 'all'
        ? {}
        : q.status === 'rejected'
          ? { status: { in: ['DECLINED', 'EXPIRED'] as PickupRequestStatus[] } }
          : { status: q.status.toUpperCase() as PickupRequestStatus };

    const where = { riderId: req.user!.riderId!, ...statusFilter };
    const [rows, total] = await Promise.all([
      prisma.pickupRequest.findMany({ where, include: { order: { include: orderInclude } }, orderBy: { offeredAt: 'desc' }, skip: p.skip, take: p.limit }),
      prisma.pickupRequest.count({ where }),
    ]);

    res.json(
      paginated(
        rows.map((r) => ({
          id: r.id,
          leg: r.leg,
          status: r.status,
          statusLabel: r.status === 'EXPIRED' ? 'Missed' : toTitle(r.status),
          payout: r.payout,
          distanceKm: r.distanceKm,
          offeredAt: r.offeredAt,
          respondedAt: r.respondedAt,
          order: serializeOrder(r.order, 'rider', req.user!.riderId),
        })),
        total,
        p,
      ),
    );
  }),
);

const otpBody = z.object({ otp: z.string().regex(/^\d{4}$/, 'OTP must be 4 digits') });

const verifyCategorySchema = z.object({
  serviceCategoryId: z.number().int().optional(),
  code: z.string().optional(),
  weightKg: z.number().nonnegative().max(200).optional(),
  items: z.array(z.object({ code: z.string().min(1), quantity: z.number().nonnegative() })).optional(),
  photos: z.array(z.string().min(1)).max(100).optional(),
});

/** Rider uploads clothes photos, weighs/updates categories at doorstep, and triggers exact billing. */
ridersRouter.post(
  '/me/orders/:id/weigh',
  asyncHandler(async (req, res) => {
    const b = parseBody(
      z.object({
        weightKg: z.number().positive().max(200).optional(),
        itemsCount: z.number().int().positive().optional(),
        note: z.string().max(300).optional(),
        photo: z.string().optional(),
        photos: z.array(z.string().min(1)).max(100).optional(),
        replacePhotos: z.boolean().optional(),
        categories: z.array(verifyCategorySchema).optional(),
      }),
      req.body,
    );
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.pickupRiderId !== req.user!.riderId) throw forbidden('You are not the pickup rider for this order');
    if (!['ASSIGNED', 'PICKED_UP'].includes(order.status)) throw unprocessable(`Order is ${order.status}`);

    const result = await repriceOrderFromVerification({
      orderId: order.id,
      actorUserId: req.user!.id,
      weightKg: b.weightKg,
      itemsCount: b.itemsCount,
      note: b.note,
      photo: b.photo,
      photos: b.photos,
      replacePhotos: b.replacePhotos,
      categories: b.categories,
    });

    const full = await broadcastOrder(order.id);
    const needsOnlinePayment = result.paymentMethod !== 'COD' && result.paymentStatus !== 'PAID';
    await notifyUser(full.customer.userId, {
      title: needsOnlinePayment ? 'Exact Bill Confirmed — Pay Now' : 'Weight & Photos Confirmed',
      message: needsOnlinePayment
        ? `Order ${full.orderNumber} verified (${result.totalActualWeightKg} kg). Exact total is ₹${result.total}. Pay now to generate your pickup OTP.`
        : `Order ${full.orderNumber} verified (${result.totalActualWeightKg} kg). Final bill is ₹${result.total}.`,
      type: 'ORDER',
      data: { orderId: full.id, exactTotal: result.total, weightKg: result.totalActualWeightKg, paymentRequired: needsOnlinePayment },
    });
    if (full.vendor?.userId) {
      await notifyUser(full.vendor.userId, {
        title: 'Pickup Photos Uploaded',
        message: `${result.allPhotos.length} garment photo(s) are ready to review on order ${full.orderNumber}.`,
        type: 'ORDER',
        data: { orderId: full.id },
      });
    }
    if (result.allPhotos.length > 0) {
      await notifyAdmins({
        title: `Pickup Photos Uploaded • ${full.orderNumber}`,
        message: `Pickup rider uploaded ${result.allPhotos.length} garment photo(s) (${result.totalActualWeightKg} kg • ₹${result.total}).`,
        type: 'ORDER',
        data: { orderId: full.id, pickupPhotosCount: result.allPhotos.length },
      });
    }
    res.json(serializeOrder(full, 'rider', req.user!.riderId));
  }),
);

/** Delivery rider confirms cash collected from a COD customer so the delivery OTP unlocks immediately. */
ridersRouter.post(
  '/me/orders/:id/collect-cod',
  asyncHandler(async (req, res) => {
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.deliveryRiderId !== req.user!.riderId) throw forbidden('You are not the delivery rider for this order');
    if (order.paymentMethod !== 'COD') throw unprocessable('Only Cash on Delivery orders can be marked cash-collected');
    if (order.status !== 'OUT_FOR_DELIVERY') throw unprocessable(`Order is ${order.status}, expected OUT_FOR_DELIVERY`);
    if (order.paymentStatus === 'PAID') {
      res.json(serializeOrder(order, 'rider', req.user!.riderId));
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: order.id }, data: { paymentStatus: 'PAID' } });
      await tx.payment.updateMany({ where: { orderId: order.id, method: 'COD', status: 'PENDING' }, data: { status: 'PAID' } });
      await addEvent(tx, order.id, {
        type: 'PAYMENT',
        title: 'COD cash collected by rider',
        description: `₹${Number(order.total)} received at doorstep`,
        actorUserId: req.user!.id,
      });
    });

    const full = await broadcastOrder(order.id);
    await notifyUser(full.customer.userId, {
      title: 'Cash Payment Confirmed',
      message: `₹${Number(full.total)} received for order ${full.orderNumber}. Your delivery OTP is now unlocked.`,
      type: 'ORDER',
      data: { orderId: full.id },
    });
    res.json(serializeOrder(full, 'rider', req.user!.riderId));
  }),
);

const useRazorpayQr = () => env.PAYMENT_PROVIDER === 'razorpay' && razorpayConfigured();

/** Generate or reuse a single-use Razorpay Dynamic UPI QR for a COD order at delivery. */
ridersRouter.post(
  '/me/orders/:id/cod-qr',
  asyncHandler(async (req, res) => {
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.deliveryRiderId !== req.user!.riderId) throw forbidden('You are not the delivery rider for this order');
    if (order.paymentMethod !== 'COD') throw unprocessable('Dynamic QR is only for Pay on Delivery orders');
    if (order.status !== 'OUT_FOR_DELIVERY') throw unprocessable(`Order is ${order.status}, expected OUT_FOR_DELIVERY`);
    if (order.paymentStatus === 'PAID') {
      res.json({ paid: true, paymentStatus: 'PAID', amount: Number(order.total), orderNumber: order.orderNumber });
      return;
    }

    const amount = Number(order.total);
    const nowSec = Math.floor(Date.now() / 1000);
    const existingPending = await prisma.payment.findFirst({
      where: {
        orderId: order.id,
        status: 'PENDING',
        provider: { in: ['razorpay_qr', 'mock_qr'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    const existingMeta = (existingPending?.meta ?? {}) as { qrImageUrl?: string; expiresAt?: number };
    if (
      existingPending &&
      existingPending.providerOrderId &&
      existingMeta.qrImageUrl &&
      Number(existingPending.amount) === amount &&
      (!existingMeta.expiresAt || existingMeta.expiresAt > nowSec + 60)
    ) {
      res.json({
        paid: false,
        paymentId: existingPending.id,
        provider: existingPending.provider,
        qrCodeId: existingPending.providerOrderId,
        qrImageUrl: existingMeta.qrImageUrl,
        amount,
        expiresAt: existingMeta.expiresAt ?? null,
        orderNumber: order.orderNumber,
      });
      return;
    }

    const expiresAt = nowSec + 15 * 60;
    const provider = useRazorpayQr() ? 'razorpay_qr' : 'mock_qr';
    const payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        customerId: order.customerId,
        method: 'UPI',
        amount: order.total,
        provider,
        providerOrderId: `pending_${crypto.randomBytes(6).toString('hex')}`,
      },
    });

    let qrCodeId = `qr_mock_${crypto.randomBytes(6).toString('hex')}`;
    let qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=${encodeURIComponent(
      `upi://pay?pa=yesdhobi@razorpay&pn=Yes%20Dhobi&am=${amount.toFixed(2)}&cu=INR&tn=${order.orderNumber}`,
    )}`;

    if (useRazorpayQr()) {
      const qr = await createUpiQrCode({
        amountRupees: amount,
        name: `Yes Dhobi ${order.orderNumber}`,
        description: `Order ${order.orderNumber} Pay on Delivery`,
        closeByUnix: expiresAt,
        notes: { orderId: order.id, orderNumber: order.orderNumber, paymentId: payment.id },
      });
      qrCodeId = qr.id;
      qrImageUrl = qr.image_url;
    }

    await prisma.payment.update({
      where: { id: payment.id },
      data: {
        providerOrderId: qrCodeId,
        meta: { qrImageUrl, expiresAt, orderNumber: order.orderNumber } as never,
      },
    });

    res.status(201).json({
      paid: false,
      paymentId: payment.id,
      provider,
      qrCodeId,
      qrImageUrl,
      amount,
      expiresAt,
      orderNumber: order.orderNumber,
    });
  }),
);

/** Poll whether the customer has completed the Dynamic UPI QR payment (checks Razorpay directly as webhook fallback). */
ridersRouter.get(
  '/me/orders/:id/cod-qr/status',
  asyncHandler(async (req, res) => {
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.deliveryRiderId !== req.user!.riderId) throw forbidden('You are not the delivery rider for this order');

    if (order.paymentStatus !== 'PAID' && useRazorpayQr()) {
      const qrPayment = await prisma.payment.findFirst({
        where: { orderId: order.id, status: 'PENDING', provider: 'razorpay_qr' },
        orderBy: { createdAt: 'desc' },
      });
      if (qrPayment?.providerOrderId) {
        const list = await fetchQrPayments(qrPayment.providerOrderId).catch(() => ({ items: [] }));
        const captured = list.items?.find((p) => p.status === 'captured');
        if (captured) {
          await markPaid(qrPayment.id, captured.id, { source: 'qr_poll', method: captured.method ?? 'upi' });
          const refreshed = await loadOrder(order.id);
          res.json({
            paid: true,
            paymentStatus: 'PAID',
            amount: Number(refreshed.total),
            order: serializeOrder(refreshed, 'rider', req.user!.riderId),
          });
          return;
        }
      }
    }

    const paid = order.paymentStatus === 'PAID';
    res.json({
      paid,
      paymentStatus: order.paymentStatus,
      amount: Number(order.total),
      ...(paid ? { order: serializeOrder(order, 'rider', req.user!.riderId) } : {}),
    });
  }),
);

/** Rider collected clothes from the customer (customer shows OTP). */
ridersRouter.post(
  '/me/orders/:id/confirm-pickup',
  asyncHandler(async (req, res) => {
    const { otp } = parseBody(otpBody, req.body);
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.pickupRiderId !== req.user!.riderId) throw forbidden('You are not the pickup rider for this order');
    if (order.paymentMethod !== 'COD' && order.paymentStatus !== 'PAID') {
      throw unprocessable('Customer must complete online payment after weight verification before pickup OTP is accepted.');
    }
    if (otp !== order.customerPickupOtp) throw badRequest('Incorrect pickup OTP');
    // a second tap on the same button is a no-op, not an error
    if (hasReached(order.status, 'PICKED_UP')) {
      res.json({ ...serializeOrder(order, 'rider', req.user!.riderId), alreadyConfirmed: true });
      return;
    }
    if (order.status !== 'ASSIGNED') throw unprocessable(`Order is ${order.status}, expected ASSIGNED`);
    const updated = await transitionOrder(order.id, 'PICKED_UP', { actorUserId: req.user!.id, description: 'Rider collected clothes from customer' });
    res.json(serializeOrder(updated, 'rider', req.user!.riderId));
  }),
);

/** Rider dropped clothes at the vendor (vendor shows OTP). */
ridersRouter.post(
  '/me/orders/:id/confirm-dropoff',
  asyncHandler(async (req, res) => {
    const { otp } = parseBody(otpBody, req.body);
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.pickupRiderId !== req.user!.riderId) throw forbidden('You are not the pickup rider for this order');
    if (otp !== order.vendorDropOtp) throw badRequest('Incorrect vendor OTP');
    if (hasReached(order.status, 'IN_LAUNDRY')) {
      res.json({ ...serializeOrder(order, 'rider', req.user!.riderId), alreadyConfirmed: true });
      return;
    }
    if (order.status !== 'PICKED_UP') throw unprocessable(`Order is ${order.status}, expected PICKED_UP`);
    // the partner search runs while the rider is collecting; it is normally done
    // well before this point, but guard in case no partner has accepted yet
    if (!order.vendorId) throw unprocessable('The laundry partner is still being confirmed. You will get the drop-off address in a moment.');
    const updated = await transitionOrder(order.id, 'IN_LAUNDRY', { actorUserId: req.user!.id, description: `Dropped at ${order.vendor?.shopName ?? 'laundry partner'}` });
    res.json(serializeOrder(updated, 'rider', req.user!.riderId));
  }),
);

/** Delivery rider collected the finished order from the vendor (vendor shows handover OTP). */
ridersRouter.post(
  '/me/orders/:id/confirm-handover',
  asyncHandler(async (req, res) => {
    const { otp } = parseBody(otpBody, req.body);
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.deliveryRiderId !== req.user!.riderId) throw forbidden('You are not the delivery rider for this order');
    if (otp !== order.vendorHandoverOtp) throw badRequest('Incorrect handover OTP');
    if (hasReached(order.status, 'OUT_FOR_DELIVERY')) {
      res.json({ ...serializeOrder(order, 'rider', req.user!.riderId), alreadyConfirmed: true });
      return;
    }
    if (order.status !== 'READY') throw unprocessable(`Order is ${order.status}, expected READY`);
    const updated = await transitionOrder(order.id, 'OUT_FOR_DELIVERY', { actorUserId: req.user!.id, description: 'Rider collected order from laundry partner' });
    res.json(serializeOrder(updated, 'rider', req.user!.riderId));
  }),
);

/** Delivered to customer (customer shows delivery OTP). */
ridersRouter.post(
  '/me/orders/:id/confirm-delivery',
  asyncHandler(async (req, res) => {
    const { otp, collectedCash } = parseBody(otpBody.extend({ collectedCash: z.boolean().optional() }), req.body);
    const order = await riderOrder(req.params.id!, req.user!.riderId!);
    if (order.deliveryRiderId !== req.user!.riderId) throw forbidden('You are not the delivery rider for this order');
    if (otp !== order.customerDeliveryOtp) throw badRequest('Incorrect delivery OTP');
    if (hasReached(order.status, 'DELIVERED')) {
      res.json({ ...serializeOrder(order, 'rider', req.user!.riderId), alreadyConfirmed: true });
      return;
    }
    if (order.status !== 'OUT_FOR_DELIVERY') throw unprocessable(`Order is ${order.status}, expected OUT_FOR_DELIVERY`);
    if (order.paymentMethod === 'COD' && collectedCash === false) throw unprocessable('Collect cash before completing a COD delivery');
    const updated = await transitionOrder(order.id, 'DELIVERED', { actorUserId: req.user!.id, description: 'Delivered to customer' });
    res.json(serializeOrder(updated, 'rider', req.user!.riderId));
  }),
);

// ---- Earnings & payouts -----------------------------------------------------

ridersRouter.get(
  '/me/earnings',
  asyncHandler(async (req, res) => {
    const riderId = req.user!.riderId!;
    const party = { type: 'RIDER' as const, id: riderId };
    const [summary, balance, recent, rider] = await Promise.all([
      earningsSummary(party),
      partyBalance(party),
      prisma.ledgerEntry.findMany({ where: { riderId }, orderBy: { createdAt: 'desc' }, take: 30, include: { order: { select: { orderNumber: true, customer: { select: { user: { select: { name: true } } } } } } } }),
      prisma.rider.findUnique({ where: { id: riderId }, select: { bankName: true, bankAccountNumber: true, upiId: true } }),
    ]);
    res.json({
      ...summary,
      ...balance,
      bank: { bankName: rider?.bankName, account: maskAccount(rider?.bankAccountNumber), upiId: rider?.upiId },
      transactions: recent.map((e) => ({
        id: e.id,
        kind: e.kind,
        amount: e.amount,
        description: e.description,
        orderNumber: e.order?.orderNumber,
        customerName: e.order?.customer.user.name,
        createdAt: e.createdAt,
      })),
    });
  }),
);

ridersRouter.get(
  '/me/payouts',
  asyncHandler(async (req, res) => {
    res.json({ data: await prisma.payout.findMany({ where: { riderId: req.user!.riderId }, orderBy: { requestedAt: 'desc' }, take: 50 }) });
  }),
);

ridersRouter.post(
  '/me/payouts',
  asyncHandler(async (req, res) => {
    const { amount } = parseBody(z.object({ amount: z.number().positive().optional() }), req.body ?? {});
    res.status(201).json(await requestPayout({ type: 'RIDER', id: req.user!.riderId! }, amount));
  }),
);

ridersRouter.get(
  '/me/dashboard',
  asyncHandler(async (req, res) => {
    const riderId = req.user!.riderId!;
    const start = dayjs().startOf('day').toDate();
    const [rider, todayLegs, summary, balance, active] = await Promise.all([
      prisma.rider.findUnique({ where: { id: riderId }, select: { availability: true, rating: true, totalDeliveries: true, onboardingStatus: true } }),
      prisma.ledgerEntry.count({ where: { riderId, kind: 'ORDER_EARNING', createdAt: { gte: start } } }),
      earningsSummary({ type: 'RIDER', id: riderId }),
      partyBalance({ type: 'RIDER', id: riderId }),
      prisma.order.count({ where: { OR: [{ pickupRiderId: riderId }, { deliveryRiderId: riderId }], status: { in: ACTIVE } } }),
    ]);
    res.json({ ...rider, todayTrips: todayLegs, todayEarnings: summary.today.amount, weekEarnings: summary.week.amount, outstanding: balance.outstanding, activeOrders: active });
  }),
);
