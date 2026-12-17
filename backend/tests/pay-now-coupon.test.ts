/**
 * Pay Now vs Pay on Delivery.
 *
 *  - The PAYNOW10 coupon is redeemable only when the customer pays upfront and
 *    only on a basket of at least ₹299.
 *  - The handover OTP a customer reads out to the rider is withheld until the
 *    order has actually been paid for, so a cash order cannot be collected
 *    without paying.
 *
 * Runs against the DATABASE_URL in .env (seeded).  `npm test`
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.OTP_DEV_MODE = 'true';

let app: Express;
let prisma: typeof import('../src/lib/prisma.js')['prisma'];

const api = () => request(app);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

let customerToken = '';
let customerId = '';
let addressId = '';

/** A basket under the ₹299 floor (approx 0.5 kg Wash & Iron + 0.5 kg Wash & Fold = ₹115). */
const SMALL = [{ code: 'wi_1', quantity: 2 }, { code: 'wf_5', quantity: 1 }];
/** A basket comfortably over the ₹299 floor (approx 3.5 kg Wash & Fold + 1 kg Wash & Iron = ₹480). */
const LARGE = [{ code: 'wf_5', quantity: 5 }, { code: 'wi_1', quantity: 4 }];

function pickupDate() {
  // A seeded surcharge rule adds a flat fee for a Sunday pickup; skip it so the
  // arithmetic below stays about the coupon.
  const d = new Date(Date.now() + 86400_000);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

beforeAll(async () => {
  const { createApp } = await import('../src/app.js');
  ({ prisma } = await import('../src/lib/prisma.js'));
  app = createApp();

  const phone = `97${Math.floor(10000000 + Math.random() * 89999999)}`;
  await api().post('/api/v1/auth/customer/request-otp').send({ phone });
  const ok = await api()
    .post('/api/v1/auth/customer/verify-otp')
    .send({ phone, otp: '1234', name: 'Coupon Tester', email: `${phone}@example.com` });
  expect(ok.status).toBe(200);
  customerToken = ok.body.accessToken;
  customerId = ok.body.customer?.id ?? ok.body.user.id;

  const addr = await api()
    .post('/api/v1/customers/me/addresses')
    .set(auth(customerToken))
    .send({ label: 'Home', line1: '12-3 Kukatpally Housing Board', city: 'Hyderabad', pincode: '500072', lat: 17.4849, lng: 78.4138 });
  expect(addr.status).toBe(201);
  addressId = addr.body.id;

  // Wallet money so an upfront payment can actually settle in the test.
  await prisma.customer.update({ where: { id: ok.body.customer.id }, data: { walletBalance: 5000 } });
});

describe('PAYNOW10: prepaid only, ₹299 minimum, 7.5% off', () => {
  it('is seeded as advertised-10 / actual-7.5, prepaid only, min 299', async () => {
    const promo = await prisma.promotion.findUnique({ where: { code: 'PAYNOW10' } });
    expect(promo).toBeTruthy();
    expect(Number(promo!.discountValue)).toBe(7.5);
    expect(Number(promo!.minOrder)).toBe(299);
    expect(promo!.prepaidOnly).toBe(true);
  });

  it('refuses the coupon on a basket under ₹299', async () => {
    const res = await api()
      .post('/api/v1/orders/validate-coupon')
      .set(auth(customerToken))
      .send({ code: 'PAYNOW10', items: SMALL, paymentMethod: 'WALLET' });
    expect(res.status).toBe(422);
    expect(res.body.valid).toBe(false);
    expect(res.body.message).toMatch(/minimum order/i);
  });

  it('refuses the coupon when the customer pays on delivery', async () => {
    const res = await api()
      .post('/api/v1/orders/validate-coupon')
      .set(auth(customerToken))
      .send({ code: 'PAYNOW10', items: LARGE, paymentMethod: 'COD' });
    expect(res.status).toBe(422);
    expect(res.body.valid).toBe(false);
    expect(res.body.message).toMatch(/pay now/i);
  });

  it('allows it when both conditions hold, and takes off 7.5%', async () => {
    const res = await api()
      .post('/api/v1/orders/validate-coupon')
      .set(auth(customerToken))
      .send({ code: 'PAYNOW10', items: LARGE, paymentMethod: 'WALLET' });
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);

    const quote = await api()
      .post('/api/v1/orders/quote')
      .set(auth(customerToken))
      .send({ items: LARGE, pickupDate: pickupDate(), promoCode: 'PAYNOW10', paymentMethod: 'WALLET' });
    expect(quote.status).toBe(200);
    // 7.5% of the basket, not the 10% the coupon is advertised with.
    expect(quote.body.discount).toBeCloseTo(quote.body.subtotal * 0.075, 2);
  });

  it('refuses a cash order that tries to carry the coupon', async () => {
    const res = await api()
      .post('/api/v1/orders')
      .set(auth(customerToken))
      .send({
        items: LARGE,
        addressId,
        pickupDate: pickupDate(),
        pickupSlot: 'Instant (10 Mins)',
        promoCode: 'PAYNOW10',
        paymentMethod: 'COD',
      });
    // The order must not be created with a discount it is not entitled to.
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/pay now/i);
  });

  it('grants the discount on an order paid upfront', async () => {
    const res = await api()
      .post('/api/v1/orders')
      .set(auth(customerToken))
      .send({
        items: LARGE,
        addressId,
        pickupDate: pickupDate(),
        pickupSlot: 'Instant (10 Mins)',
        promoCode: 'PAYNOW10',
        paymentMethod: 'WALLET',
      });
    expect(res.status).toBe(201);
    expect(res.body.pricing.discount).toBeCloseTo(res.body.pricing.subtotal * 0.075, 2);
    expect(res.body.pricing.promoCode).toBe('PAYNOW10');
  });
});

describe('the handover OTP is released by payment', () => {
  async function place(paymentMethod: 'COD' | 'WALLET') {
    const res = await api()
      .post('/api/v1/orders')
      .set(auth(customerToken))
      .send({
        items: SMALL,
        addressId,
        pickupDate: pickupDate(),
        pickupSlot: 'Instant (10 Mins)',
        paymentMethod,
      });
    expect(res.status).toBe(201);
    return res.body;
  }

  it('withholds it on a pay-on-delivery order, and says why', async () => {
    const order = await place('COD');
    expect(order.paymentStatus).toBe('PENDING');
    expect(order.otps.delivery).toBeNull();
    expect(order.deliveryOtpBlockedReason).toMatch(/complete the payment/i);

    // and not through the tracking endpoint either
    const track = await api().get(`/api/v1/orders/${order.id}/track`).set(auth(customerToken));
    expect(track.status).toBe(200);
    expect(track.body.otps.delivery).toBeNull();
  });

  it('shows it as soon as the order is paid for', async () => {
    const order = await place('WALLET');
    expect(order.paymentStatus).toBe('PAID');
    expect(order.otps.delivery).toMatch(/^\d{4}$/);
    expect(order.deliveryOtpBlockedReason).toBeNull();

    const track = await api().get(`/api/v1/orders/${order.id}/track`).set(auth(customerToken));
    expect(track.body.otps.delivery).toMatch(/^\d{4}$/);
  });

  it('releases it on a cash order once the payment is recorded', async () => {
    const order = await place('COD');
    expect(order.otps.delivery).toBeNull();

    // what the rider's "cash collected" step does
    await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'PAID' } });

    const after = await api().get(`/api/v1/orders/${order.id}`).set(auth(customerToken));
    expect(after.status).toBe(200);
    expect(after.body.otps.delivery).toMatch(/^\d{4}$/);
    expect(after.body.deliveryOtpBlockedReason).toBeNull();
  });

  it('never withholds it from the rider who has to enter it', async () => {
    const order = await place('COD');
    const row = await prisma.order.findUnique({ where: { id: order.id } });
    // the customer cannot see it yet, but the value still exists for the handoff
    expect(row!.customerDeliveryOtp).toMatch(/^\d{4}$/);
    expect(order.otps.delivery).toBeNull();
  });
});
