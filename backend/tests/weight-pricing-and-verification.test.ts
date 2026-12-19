/**
 * End-to-end verification of the hybrid weight/piece pricing & verification workflow:
 *  - Wash & Fold (₹100/kg) and Wash & Iron (₹130/kg) charge by weight while items show approxWeightGrams.
 *  - Other categories (Steam Iron, Dry Cleaning, etc.) remain per-piece.
 *  - Admin Category -> Sub-category -> Item CRUD syncs immediately to public catalog.
 *  - Pay Online order withholds Pickup OTP until rider uploads photos & confirms weight and customer pays.
 *  - Vendor marks pickup photos as VERIFIED and Admin order view reflects it immediately.
 *  - COD order unlocks Delivery OTP only after delivery rider marks cash collected.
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

let adminToken = '';
let customerToken = '';
let riderToken = '';
let vendorToken = '';
let addressId = '';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function pickupDate() {
  const d = new Date(Date.now() + 86400_000);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

beforeAll(async () => {
  const { createApp } = await import('../src/app.js');
  ({ prisma } = await import('../src/lib/prisma.js'));
  app = createApp();

  const adminLogin = await api()
    .post('/api/v1/auth/admin/login')
    .send({ email: 'admin@yesdhobi.com', password: process.env.SEED_ADMIN_PASSWORD ?? 'Admin@12345' });
  expect(adminLogin.status).toBe(200);
  adminToken = adminLogin.body.accessToken;

  const riderLogin = await api().post('/api/v1/auth/rider/login').send({ phone: '9876543210', password: 'Partner@123' });
  expect(riderLogin.status).toBe(200);
  riderToken = riderLogin.body.accessToken;

  const vendorLogin = await api().post('/api/v1/auth/vendor/login').send({ phone: '9123456789', password: 'Partner@123' });
  expect(vendorLogin.status).toBe(200);
  vendorToken = vendorLogin.body.accessToken;

  const phone = `96${Math.floor(10000000 + Math.random() * 89999999)}`;
  await api().post('/api/v1/auth/customer/request-otp').send({ phone });
  const custLogin = await api()
    .post('/api/v1/auth/customer/verify-otp')
    .send({ phone, otp: '1234', name: 'Weight Flow Tester', email: `${phone}@example.com` });
  expect(custLogin.status).toBe(200);
  customerToken = custLogin.body.accessToken;

  const addr = await api()
    .post('/api/v1/customers/me/addresses')
    .set(auth(customerToken))
    .send({ label: 'Home', line1: 'Road 12 Banjara Hills', city: 'Hyderabad', pincode: '500034', lat: 17.4126, lng: 78.439 });
  expect(addr.status).toBe(201);
  addressId = addr.body.id;

  // Put demo rider online near customer and ensure vendor covers area
  await api().patch('/api/v1/riders/me/status').set(auth(riderToken)).send({ availability: 'ONLINE', lat: 17.413, lng: 78.44 });
});

describe('Hybrid Weight + Piece Pricing & Catalog CRUD', () => {
  it('prices Wash & Fold at ₹100/kg and Wash & Iron at ₹130/kg while keeping piece items priced per piece', async () => {
    const quote = await api()
      .post('/api/v1/orders/quote')
      .set(auth(customerToken))
      .send({
        items: [
          { code: 'wf_3', quantity: 4 }, // Jeans (KG item -> ₹0/pc, ~560g watermark)
          { code: 'si_m_8', quantity: 2 }, // Steam Iron Shirt (₹55/pc -> ₹110)
        ],
        categoryWeights: { wash_fold: 5 },
        pickupDate: pickupDate(),
      });
    expect(quote.status).toBe(200);
    // 5 kg * 100 = 500 + 2 * 55 = 110 => 610 subtotal
    expect(quote.body.subtotal).toBe(610);
    expect(quote.body.isEstimate).toBe(true);
    const wfLine = quote.body.items.find((i: { code: string }) => i.code === 'wf_3');
    expect(wfLine.unitPrice).toBe(0);
    expect(wfLine.approxWeightGrams).toBe(560);
    const siLine = quote.body.items.find((i: { code: string }) => i.code === 'si_m_8');
    expect(siLine.unitPrice).toBe(55);
  });

  it('keeps exactly 6 core service categories (2 KG + 4 piece) and syncs category/item CRUD live', async () => {
    const svcRes = await api().get('/api/v1/catalog/services');
    expect(svcRes.status).toBe(200);
    const codes = svcRes.body.data.map((s: { code: string }) => s.code);
    expect(codes).toEqual([
      'wash_fold',
      'wash_iron',
      'steam_iron',
      'dry_cleaning',
      'shoe_cleaning',
      'households',
    ]);
    const kgServices = svcRes.body.data.filter((s: { rateUnit: string }) => s.rateUnit === 'KG');
    expect(kgServices.map((s: { code: string }) => s.code)).toEqual(['wash_fold', 'wash_iron']);

    // Create a temporary 7th category + item, verify live in /catalog/*, then delete and verify removal
    const newCat = await api()
      .post('/api/v1/admin/services')
      .set(auth(adminToken))
      .send({ name: 'Curtain Spa', rateUnit: '/item', basePrice: 150, status: 'Active' });
    expect(newCat.status).toBe(201);

    const newItem = await api()
      .post('/api/v1/admin/items')
      .set(auth(adminToken))
      .send({ serviceCategoryId: newCat.body.id, name: 'Velvet Drape', price: 220 });
    expect(newItem.status).toBe(201);

    const liveAfterAdd = await api().get('/api/v1/catalog/services');
    expect(liveAfterAdd.body.data.some((s: { id: number }) => s.id === newCat.body.id)).toBe(true);

    // Delete item -> disappears from /catalog/items immediately
    const delItem = await api().delete(`/api/v1/admin/items/${newItem.body.id}`).set(auth(adminToken));
    expect(delItem.status).toBe(200);
    const itemsAfterDel = await api().get('/api/v1/catalog/items');
    expect(itemsAfterDel.body.data.some((i: { id: string }) => i.id === newItem.body.id)).toBe(false);

    // Delete category -> disappears from /catalog/services immediately
    const delCat = await api().delete(`/api/v1/admin/services/${newCat.body.id}`).set(auth(adminToken));
    expect(delCat.status).toBe(200);
    const liveAfterDel = await api().get('/api/v1/catalog/services');
    expect(liveAfterDel.body.data.some((s: { id: number }) => s.id === newCat.body.id)).toBe(false);
  });

  it('allows Admin to create a sub-category and item with approxWeightGrams and rename propagates live', async () => {
    const svcRes = await api().get('/api/v1/catalog/services');
    const washFold = svcRes.body.data.find((s: { code: string }) => s.code === 'wash_fold');
    expect(washFold.fromPrice).toBe(100);

    const subRes = await api()
      .post('/api/v1/admin/subcategories')
      .set(auth(adminToken))
      .send({ serviceCategoryId: washFold.id, name: 'Denims & Heavy' });
    expect(subRes.status).toBe(201);

    const itemRes = await api()
      .post('/api/v1/admin/items')
      .set(auth(adminToken))
      .send({
        serviceCategoryId: washFold.id,
        subCategoryId: subRes.body.id,
        name: 'Heavy Cargo Pant',
        approxWeightGrams: 650,
      });
    expect(itemRes.status).toBe(201);
    expect(Number(itemRes.body.price)).toBe(0);
    expect(itemRes.body.approxWeightGrams).toBe(650);
    expect(itemRes.body.subCategory).toBe('Denims & Heavy');

    // Rename sub-category and verify item reflects new name immediately
    const renameRes = await api()
      .patch(`/api/v1/admin/subcategories/${subRes.body.id}`)
      .set(auth(adminToken))
      .send({ name: 'Heavy Wear' });
    expect(renameRes.status).toBe(200);

    const pubItems = await api().get('/api/v1/catalog/items?category=wash_fold');
    const created = pubItems.body.data.find((i: { id: string }) => i.id === itemRes.body.id);
    expect(created.subCategory).toBe('Heavy Wear');

    // Clean up test item & subcategory
    await api().delete(`/api/v1/admin/items/${itemRes.body.id}`).set(auth(adminToken));
    await api().delete(`/api/v1/admin/subcategories/${subRes.body.id}`).set(auth(adminToken));
  });
});

describe('Pay Online Pickup OTP Gate + Rider Photos/Weigh + Vendor Verification', () => {
  it('withholds Pickup OTP until rider weighs/uploads photos and customer pays, then vendor verifies photos', async () => {
    const rider = await prisma.rider.findFirst({ where: { user: { phone: '+919876543210' } } });
    const vendor = await prisma.vendor.findFirst({ where: { user: { phone: '+919123456789' } } });
    expect(rider).toBeTruthy();
    expect(vendor).toBeTruthy();

    const createRes = await api()
      .post('/api/v1/orders')
      .set(auth(customerToken))
      .send({
        items: [{ code: 'wi_1', quantity: 3 }],
        categoryWeights: { wash_iron: 2 },
        addressId,
        pickupDate: pickupDate(),
        pickupSlot: '10-12 PM',
        paymentMethod: 'UPI',
      });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;
    // Pickup OTP must be withheld on Pay Online until paid
    expect(createRes.body.otps.pickup).toBeNull();
    expect(createRes.body.pickupOtpBlockedReason).toMatch(/photos & weight/i);
    expect(Number(createRes.body.pricing.subtotal)).toBe(260); // 2kg * ₹130

    // Pin rider & vendor cleanly for deterministic workflow test
    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'ASSIGNED', pickupRiderId: rider!.id, vendorId: vendor!.id, vendorAcceptedAt: new Date() },
    });

    // Rider tries confirm-pickup before weighing/payment -> blocked
    const dbOrder = await prisma.order.findUnique({ where: { id: orderId } });
    const blockedPickup = await api()
      .post(`/api/v1/riders/me/orders/${orderId}/confirm-pickup`)
      .set(auth(riderToken))
      .send({ otp: dbOrder!.customerPickupOtp });
    expect(blockedPickup.status).toBe(422);

    // Rider uploads clothes photo and confirms actual weight = 3 kg -> subtotal becomes 390
    const weighRes = await api()
      .post(`/api/v1/riders/me/orders/${orderId}/weigh`)
      .set(auth(riderToken))
      .send({
        photos: [TINY_PNG_DATA_URL],
        categories: [{ code: 'wash_iron', weightKg: 3 }],
      });
    expect(weighRes.status).toBe(200);
    expect(weighRes.body.actualWeightKg).toBe(3);
    expect(Number(weighRes.body.pricing.subtotal)).toBe(390);
    expect(weighRes.body.pickupPhotos.length).toBe(1);

    // Customer still has blocked Pickup OTP until they pay the confirmed amount
    const prePayTrack = await api().get(`/api/v1/orders/${orderId}/track`).set(auth(customerToken));
    expect(prePayTrack.body.otps.pickup).toBeNull();
    expect(prePayTrack.body.pickupOtpBlockedReason).toMatch(/complete online payment/i);

    // Customer initiates & confirms mock online payment for the exact confirmed bill
    const intentRes = await api().post('/api/v1/payments/intent').set(auth(customerToken)).send({ orderId, method: 'UPI' });
    expect(intentRes.status).toBe(201);
    expect(intentRes.body.amount).toBe(Number(weighRes.body.pricing.total));

    const confirmPay = await api()
      .post(`/api/v1/payments/${intentRes.body.paymentId}/confirm`)
      .set(auth(customerToken))
      .send({ providerPaymentId: 'mock_tx_123' });
    expect(confirmPay.status).toBe(200);

    // Pickup OTP is now unlocked!
    const postPayOrder = await api().get(`/api/v1/orders/${orderId}`).set(auth(customerToken));
    expect(postPayOrder.body.otps.pickup).toMatch(/^\d{4}$/);

    // Rider confirms pickup & drops off at vendor
    const picked = await api()
      .post(`/api/v1/riders/me/orders/${orderId}/confirm-pickup`)
      .set(auth(riderToken))
      .send({ otp: postPayOrder.body.otps.pickup });
    expect(picked.status).toBe(200);
    expect(picked.body.status).toBe('PICKED_UP');

    const dropped = await api()
      .post(`/api/v1/riders/me/orders/${orderId}/confirm-dropoff`)
      .set(auth(riderToken))
      .send({ otp: dbOrder!.vendorDropOtp });
    expect(dropped.status).toBe(200);
    expect(dropped.body.status).toBe('IN_LAUNDRY');

    // Vendor sees pickupPhotos and verifies clothes -> Admin Panel order reflects VERIFIED
    const vendorView = await api().get(`/api/v1/vendors/me/orders/${orderId}`).set(auth(vendorToken));
    expect(vendorView.status).toBe(200);
    expect(vendorView.body.pickupPhotos.length).toBe(1);

    const verified = await api()
      .post(`/api/v1/vendors/me/orders/${orderId}/verify-images`)
      .set(auth(vendorToken))
      .send({ status: 'VERIFIED', note: 'All 3 shirts counted and verified' });
    expect(verified.status).toBe(200);
    expect(verified.body.vendorVerificationStatus).toBe('VERIFIED');

    const adminOrder = await api().get(`/api/v1/admin/orders/${orderId}`).set(auth(adminToken));
    expect(adminOrder.status).toBe(200);
    expect(adminOrder.body.vendorVerificationStatus).toBe('VERIFIED');
    expect(adminOrder.body.pickupPhotos.length).toBe(1);
  });

  it('unlocks COD Delivery OTP when delivery rider collects cash', async () => {
    const rider = await prisma.rider.findFirst({ where: { user: { phone: '+919876543210' } } });
    const createRes = await api()
      .post('/api/v1/orders')
      .set(auth(customerToken))
      .send({
        items: [{ code: 'wf_1', quantity: 2 }],
        categoryWeights: { wash_fold: 2 },
        addressId,
        pickupDate: pickupDate(),
        pickupSlot: '10-12 PM',
        paymentMethod: 'COD',
      });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;
    // COD gets Pickup OTP immediately, Delivery OTP withheld
    expect(createRes.body.otps.pickup).toMatch(/^\d{4}$/);
    expect(createRes.body.otps.delivery).toBeNull();

    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'OUT_FOR_DELIVERY', deliveryRiderId: rider!.id },
    });

    const codPaid = await api().post(`/api/v1/riders/me/orders/${orderId}/collect-cod`).set(auth(riderToken));
    expect(codPaid.status).toBe(200);
    expect(codPaid.body.paymentStatus).toBe('PAID');

    const customerCheck = await api().get(`/api/v1/orders/${orderId}`).set(auth(customerToken));
    expect(customerCheck.body.otps.delivery).toMatch(/^\d{4}$/);
  });

  it('generates Dynamic UPI QR for COD delivery and unlocks Customer Delivery OTP after payment webhook', async () => {
    const rider = await prisma.rider.findFirst({ where: { user: { phone: '+919876543210' } } });
    const createRes = await api()
      .post('/api/v1/orders')
      .set(auth(customerToken))
      .send({
        items: [{ code: 'wf_1', quantity: 2 }],
        categoryWeights: { wash_fold: 2 },
        addressId,
        pickupDate: pickupDate(),
        pickupSlot: '10-12 PM',
        paymentMethod: 'COD',
      });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;

    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'OUT_FOR_DELIVERY', deliveryRiderId: rider!.id },
    });

    // Delivery OTP is locked before UPI QR payment
    const beforePay = await api().get(`/api/v1/orders/${orderId}`).set(auth(customerToken));
    expect(beforePay.body.otps.delivery).toBeNull();

    // Rider generates Dynamic UPI QR (second call reuses the same pending QR)
    const qr1 = await api().post(`/api/v1/riders/me/orders/${orderId}/cod-qr`).set(auth(riderToken));
    expect(qr1.status).toBe(201);
    expect(qr1.body.paid).toBe(false);
    expect(qr1.body.qrCodeId).toBeTruthy();
    expect(qr1.body.qrImageUrl).toBeTruthy();

    const qr2 = await api().post(`/api/v1/riders/me/orders/${orderId}/cod-qr`).set(auth(riderToken));
    expect(qr2.status).toBe(200);
    expect(qr2.body.qrCodeId).toBe(qr1.body.qrCodeId);

    // Gateway webhook settles payment
    const hook = await api().post('/api/v1/payments/webhook').send({
      paymentId: qr1.body.paymentId,
      providerPaymentId: 'pay_qr_mock_999',
      status: 'PAID',
    });
    expect(hook.status).toBe(200);

    // Rider QR status poll sees paid: true and Customer Delivery OTP unlocks immediately
    const qrStatus = await api().get(`/api/v1/riders/me/orders/${orderId}/cod-qr/status`).set(auth(riderToken));
    expect(qrStatus.status).toBe(200);
    expect(qrStatus.body.paid).toBe(true);

    const afterPay = await api().get(`/api/v1/orders/${orderId}`).set(auth(customerToken));
    expect(afterPay.body.otps.delivery).toMatch(/^\d{4}$/);

    // Rider completes delivery with the unlocked OTP
    const delivered = await api()
      .post(`/api/v1/riders/me/orders/${orderId}/confirm-delivery`)
      .set(auth(riderToken))
      .send({ otp: afterPay.body.otps.delivery, collectedCash: true });
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
  });
});
