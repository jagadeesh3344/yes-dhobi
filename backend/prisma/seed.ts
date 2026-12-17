/**
 * Seeds reference data (services, catalog, zones, equipment, promos, surcharges,
 * FAQs, settings) plus an admin user and a small demo fleet.
 * Idempotent: safe to run repeatedly.  `npm run db:seed`
 */
import 'dotenv/config';
import { PrismaClient, type RateUnit } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const ADMIN_PARTNERS = [
  {
    email: 'vastrasolutionspvtltd@gmail.com',
    name: 'Vastra Solutions',
    password: process.env.PARTNER1_PASSWORD ?? 'Yesdhobi@1575',
  },
  {
    email: 'anirudhailaboina@gmail.com',
    name: 'Anirudh',
    password: process.env.PARTNER2_PASSWORD ?? 'Anirudh@2026',
  },
  {
    email: 'kanthgade7@gmail.com',
    name: 'Kanthgade',
    password: process.env.PARTNER3_PASSWORD ?? 'Kanthgade@777',
  },
  {
    email: (process.env.SEED_ADMIN_EMAIL ?? 'admin@yesdhobi.com').toLowerCase(),
    name: 'Yes Dhobi Admin',
    password: process.env.SEED_ADMIN_PASSWORD ?? 'Admin@12345',
  },
];
const DEMO_PASSWORD = 'Partner@123';

// ids 1..9 match SERVICE_ID_MAP in the vendor web app
const SERVICES: { code: string; name: string; description: string; rateUnit: RateUnit; basePrice: number; leadTimeHours: number; iconName: string }[] = [
  { code: 'wash_fold', name: 'Wash & Fold', description: 'Everyday wear washed with premium detergent, tumble dried and folded crisp.', rateUnit: 'KG', basePrice: 100, leadTimeHours: 24, iconName: 'WashingMachine' },
  { code: 'wash_iron', name: 'Wash & Iron', description: 'Machine wash and dry followed by high-quality ironing.', rateUnit: 'KG', basePrice: 130, leadTimeHours: 48, iconName: 'Shirt' },
  { code: 'steam_iron', name: 'Steam Iron', description: 'Professional steam pressing for wrinkle-free crisp garments.', rateUnit: 'ITEM', basePrice: 15, leadTimeHours: 24, iconName: 'Wind' },
  { code: 'dry_iron', name: 'Dry Iron', description: 'Classic dry ironing for cottons and daily wear.', rateUnit: 'ITEM', basePrice: 10, leadTimeHours: 24, iconName: 'Wind' },
  { code: 'dry_cleaning', name: 'Dry Cleaning', description: 'Specialised solvent cleaning for delicate fabrics, suits and designer apparel.', rateUnit: 'ITEM', basePrice: 49, leadTimeHours: 72, iconName: 'Shirt' },
  { code: 'shoe_cleaning', name: 'Shoe Cleaning', description: 'Professional shoe cleaning without harming the material.', rateUnit: 'PAIR', basePrice: 249, leadTimeHours: 48, iconName: 'Footprints' },
  { code: 'stain_removal', name: 'Stain Removal', description: 'Targeted treatment for tough, stubborn fabric spots.', rateUnit: 'SPOT', basePrice: 80, leadTimeHours: 48, iconName: 'Droplets' },
  { code: 'households', name: 'Household', description: 'Heavy-duty wash for sheets, drapes, quilts and thick blankets.', rateUnit: 'ITEM', basePrice: 120, leadTimeHours: 48, iconName: 'BedDouble' },
  { code: 'wet_cleaning', name: 'Wet Cleaning', description: 'Gentle water-based cleaning for garments marked dry-clean-only.', rateUnit: 'ITEM', basePrice: 90, leadTimeHours: 72, iconName: 'Droplets' },
];

// mirrors customer/lib/state/cart_manager.dart
const ITEMS: { code: string; service: string; name: string; price: number; approxWeightGrams?: number; unit?: string; iconKey: string; subCategory?: string }[] = [
  { code: 'wf_1', service: 'wash_fold', name: 'Shirt', price: 0, approxWeightGrams: 250, iconKey: 'shirt' },
  { code: 'wf_2', service: 'wash_fold', name: 'T-Shirt', price: 0, approxWeightGrams: 200, iconKey: 'tshirt' },
  { code: 'wf_3', service: 'wash_fold', name: 'Jeans', price: 0, approxWeightGrams: 560, iconKey: 'jeans' },
  { code: 'wf_4', service: 'wash_fold', name: 'Saree', price: 0, approxWeightGrams: 500, iconKey: 'saree' },
  { code: 'wf_5', service: 'wash_fold', name: 'Bedsheet', price: 0, approxWeightGrams: 700, iconKey: 'bedsheet' },
  { code: 'wf_6', service: 'wash_fold', name: 'Towel', price: 0, approxWeightGrams: 400, iconKey: 'towel' },
  { code: 'wf_7', service: 'wash_fold', name: 'Kurta', price: 0, approxWeightGrams: 300, iconKey: 'shirt' },
  { code: 'wf_8', service: 'wash_fold', name: 'Shorts / Pyjamas', price: 0, approxWeightGrams: 250, iconKey: 'jeans' },
  { code: 'wi_1', service: 'wash_iron', name: 'Shirt', price: 0, approxWeightGrams: 250, iconKey: 'shirt' },
  { code: 'wi_2', service: 'wash_iron', name: 'T-Shirt', price: 0, approxWeightGrams: 200, iconKey: 'tshirt' },
  { code: 'wi_3', service: 'wash_iron', name: 'Formal Trousers', price: 0, approxWeightGrams: 450, iconKey: 'jeans' },
  { code: 'wi_4', service: 'wash_iron', name: 'Silk / Cotton Saree', price: 0, approxWeightGrams: 500, iconKey: 'saree' },
  { code: 'wi_5', service: 'wash_iron', name: 'Double Bedsheet', price: 0, approxWeightGrams: 950, iconKey: 'bedsheet' },
  // ==========================================
  // Steam Iron Items (Sub-categories: Home, Kids, Men, Women - 68 Items)
  // ==========================================

  // --- 1. HOME - STEAM IRON (14 Items) ---
  { code: 'si_h_1', service: 'steam_iron', name: 'Bed cover (single)', price: 125, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_2', service: 'steam_iron', name: 'Bed cover (double/king)', price: 175, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_3', service: 'steam_iron', name: 'Bed sheet (single)', price: 59, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_4', service: 'steam_iron', name: 'Bed sheet (double/king)', price: 99, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_5', service: 'steam_iron', name: 'Cushion cover (small)', price: 35, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_6', service: 'steam_iron', name: 'Cushion cover (medium)', price: 59, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_7', service: 'steam_iron', name: 'Pillow cover (embroidery)', price: 49, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_8', service: 'steam_iron', name: 'Quilt cover (single)', price: 125, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_9', service: 'steam_iron', name: 'Quilt cover (double/king)', price: 175, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_10', service: 'steam_iron', name: 'Curtain, no lining (per panel)', price: 119, unit: 'panel', iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_11', service: 'steam_iron', name: 'Curtain, with lining (per panel)', price: 175, unit: 'panel', iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_12', service: 'steam_iron', name: 'Table cloth (small)', price: 45, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_13', service: 'steam_iron', name: 'Table cloth (big)', price: 75, iconKey: 'bed', subCategory: 'Home' },
  { code: 'si_h_14', service: 'steam_iron', name: 'Table runner (fancy)', price: 89, iconKey: 'bed', subCategory: 'Home' },

  // --- 2. KIDS - STEAM IRON (14 Items) ---
  { code: 'si_k_1', service: 'steam_iron', name: 'Blouse/top', price: 35, iconKey: 'shirt', subCategory: 'Kids' },
  { code: 'si_k_2', service: 'steam_iron', name: 'Choli/lehenga dupatta', price: 199, iconKey: 'sparkles', subCategory: 'Kids' },
  { code: 'si_k_3', service: 'steam_iron', name: 'Dress (heavy)', price: 125, iconKey: 'sparkles', subCategory: 'Kids' },
  { code: 'si_k_4', service: 'steam_iron', name: 'Skirt', price: 45, iconKey: 'pants', subCategory: 'Kids' },
  { code: 'si_k_5', service: 'steam_iron', name: 'Frock', price: 59, iconKey: 'sparkles', subCategory: 'Kids' },
  { code: 'si_k_6', service: 'steam_iron', name: 'Kurta + pants/salwar/churidar + dupatta', price: 149, iconKey: 'sparkles', subCategory: 'Kids' },
  { code: 'si_k_7', service: 'steam_iron', name: 'Shorts', price: 25, iconKey: 'pants', subCategory: 'Kids' },
  { code: 'si_k_8', service: 'steam_iron', name: 'T-shirt', price: 35, iconKey: 'shirt', subCategory: 'Kids' },
  { code: 'si_k_9', service: 'steam_iron', name: 'Coat', price: 89, iconKey: 'suit', subCategory: 'Kids' },
  { code: 'si_k_10', service: 'steam_iron', name: 'Jacket', price: 75, iconKey: 'suit', subCategory: 'Kids' },
  { code: 'si_k_11', service: 'steam_iron', name: '2 pc suit', price: 119, iconKey: 'suit', subCategory: 'Kids' },
  { code: 'si_k_12', service: 'steam_iron', name: '3 pc suit', price: 149, iconKey: 'suit', subCategory: 'Kids' },
  { code: 'si_k_13', service: 'steam_iron', name: 'Sweater (full sleeves)', price: 65, iconKey: 'shirt', subCategory: 'Kids' },
  { code: 'si_k_14', service: 'steam_iron', name: 'Sweater (sleeveless)', price: 55, iconKey: 'shirt', subCategory: 'Kids' },

  // --- 3. MEN - STEAM IRON (21 Items) ---
  { code: 'si_m_1', service: 'steam_iron', name: 'Waist coat', price: 75, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_2', service: 'steam_iron', name: 'Kurta pyjama (light)', price: 99, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_3', service: 'steam_iron', name: 'Kurta pyjama (heavy)', price: 175, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_4', service: 'steam_iron', name: 'Coat short', price: 149, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_5', service: 'steam_iron', name: 'Jacket short', price: 125, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_6', service: 'steam_iron', name: 'Overcoat', price: 179, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_7', service: 'steam_iron', name: 'Safari shirt & pant (cotton)', price: 125, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_8', service: 'steam_iron', name: 'Shirt (half/full)', price: 55, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_9', service: 'steam_iron', name: 'Short', price: 35, iconKey: 'pants', subCategory: 'Men' },
  { code: 'si_m_10', service: 'steam_iron', name: 'Suit 2 pc', price: 179, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_11', service: 'steam_iron', name: 'Suit 3 pc', price: 225, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_12', service: 'steam_iron', name: 'Sweater/cardigan (full sleeve)', price: 99, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_13', service: 'steam_iron', name: 'Sweater/cardigan (sleeveless)', price: 85, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_14', service: 'steam_iron', name: 'Shawl/lohi', price: 99, iconKey: 'sparkles', subCategory: 'Men' },
  { code: 'si_m_15', service: 'steam_iron', name: 'Tie', price: 35, iconKey: 'suit', subCategory: 'Men' },
  { code: 'si_m_16', service: 'steam_iron', name: 'Pants/trousers', price: 65, iconKey: 'pants', subCategory: 'Men' },
  { code: 'si_m_17', service: 'steam_iron', name: 'Jeans', price: 69, iconKey: 'pants', subCategory: 'Men' },
  { code: 'si_m_18', service: 'steam_iron', name: 'T-shirt', price: 55, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'si_m_19', service: 'steam_iron', name: 'Dhoti/lungi (silk)', price: 59, iconKey: 'sparkles', subCategory: 'Men' },
  { code: 'si_m_20', service: 'steam_iron', name: 'Shirt & dhoti (silk)', price: 89, iconKey: 'sparkles', subCategory: 'Men' },
  { code: 'si_m_21', service: 'steam_iron', name: 'Undergarment', price: 25, iconKey: 'shirt', subCategory: 'Men' },

  // --- 4. WOMEN - STEAM IRON (19 Items) ---
  { code: 'si_w_1', service: 'steam_iron', name: 'Blouse/top', price: 49, iconKey: 'shirt', subCategory: 'Women' },
  { code: 'si_w_2', service: 'steam_iron', name: 'Choli + lehenga + dupatta', price: 349, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_3', service: 'steam_iron', name: 'Dress (cotton)', price: 109, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_4', service: 'steam_iron', name: 'Dress (heavy)', price: 225, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_5', service: 'steam_iron', name: 'Dupatta', price: 49, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_6', service: 'steam_iron', name: 'Kameez/kurta', price: 59, iconKey: 'shirt', subCategory: 'Women' },
  { code: 'si_w_7', service: 'steam_iron', name: 'Pyjama/pants/salwar/churidar/palazzo', price: 49, iconKey: 'pants', subCategory: 'Women' },
  { code: 'si_w_8', service: 'steam_iron', name: 'Kurta + pyjama/salwar/churidar', price: 99, iconKey: 'shirt', subCategory: 'Women' },
  { code: 'si_w_9', service: 'steam_iron', name: 'Kurta + pyjama/salwar/churidar + dupatta', price: 149, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_10', service: 'steam_iron', name: 'Lehenga/flared skirt', price: 179, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_11', service: 'steam_iron', name: 'Saree (cotton/synthetic/light)', price: 99, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_12', service: 'steam_iron', name: 'Saree (silk/chiffon/georgette/pattu/heavy)', price: 149, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_13', service: 'steam_iron', name: 'Saree (embroidered/heavy)', price: 175, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_14', service: 'steam_iron', name: 'Petticoat', price: 39, iconKey: 'pants', subCategory: 'Women' },
  { code: 'si_w_15', service: 'steam_iron', name: 'Sherwani/achkan', price: 179, iconKey: 'suit', subCategory: 'Women' },
  { code: 'si_w_16', service: 'steam_iron', name: 'Skirt (pencil/pleated/other)', price: 59, iconKey: 'pants', subCategory: 'Women' },
  { code: 'si_w_17', service: 'steam_iron', name: 'Stocking (pair)', price: 35, unit: 'pair', iconKey: 'shirt', subCategory: 'Women' },
  { code: 'si_w_18', service: 'steam_iron', name: 'Stole/scarf', price: 35, iconKey: 'sparkles', subCategory: 'Women' },
  { code: 'si_w_19', service: 'steam_iron', name: 'Shorts', price: 29, iconKey: 'pants', subCategory: 'Women' },
  // ==========================================
  // Dry Cleaning Items (Sub-categories: Men, Women, Kids - 55 Items)
  // ==========================================

  // --- 1. MEN - DRY CLEANING (22 Items) ---
  { code: 'dc_m_1', service: 'dry_cleaning', name: 'Waist Coat', price: 149, iconKey: 'suit', subCategory: 'Men' },
  { code: 'dc_m_2', service: 'dry_cleaning', name: 'Kurta Pyjama (Light)', price: 199, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'dc_m_3', service: 'dry_cleaning', name: 'Kurta Pyjama (Heavy)', price: 349, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'dc_m_4', service: 'dry_cleaning', name: 'Coat Short', price: 299, iconKey: 'coat', subCategory: 'Men' },
  { code: 'dc_m_5', service: 'dry_cleaning', name: 'Jacket Short', price: 249, iconKey: 'jacket', subCategory: 'Men' },
  { code: 'dc_m_6', service: 'dry_cleaning', name: 'Overcoat', price: 359, iconKey: 'coat', subCategory: 'Men' },
  { code: 'dc_m_7', service: 'dry_cleaning', name: 'Safari Shirt & Pant – Cotton', price: 249, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'dc_m_8', service: 'dry_cleaning', name: 'Shirt (Half / Full)', price: 109, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'dc_m_9', service: 'dry_cleaning', name: 'Short', price: 69, iconKey: 'jeans', subCategory: 'Men' },
  { code: 'dc_m_10', service: 'dry_cleaning', name: 'Socks Pair', price: 49, unit: 'pair', iconKey: 'socks', subCategory: 'Men' },
  { code: 'dc_m_11', service: 'dry_cleaning', name: 'Suit 2 Pc', price: 359, iconKey: 'suit', subCategory: 'Men' },
  { code: 'dc_m_12', service: 'dry_cleaning', name: 'Suit 3 Pc', price: 449, iconKey: 'suit', subCategory: 'Men' },
  { code: 'dc_m_13', service: 'dry_cleaning', name: 'Sweater / Cardigan – Full Sleeve', price: 199, iconKey: 'sweater', subCategory: 'Men' },
  { code: 'dc_m_14', service: 'dry_cleaning', name: 'Sweater / Cardigan – Sleeveless', price: 169, iconKey: 'sweater', subCategory: 'Men' },
  { code: 'dc_m_15', service: 'dry_cleaning', name: 'Shawl / Lohi', price: 199, iconKey: 'scarf', subCategory: 'Men' },
  { code: 'dc_m_16', service: 'dry_cleaning', name: 'Tie', price: 69, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'dc_m_17', service: 'dry_cleaning', name: 'Pants / Trousers', price: 129, iconKey: 'pants', subCategory: 'Men' },
  { code: 'dc_m_18', service: 'dry_cleaning', name: 'Jeans', price: 139, iconKey: 'jeans', subCategory: 'Men' },
  { code: 'dc_m_19', service: 'dry_cleaning', name: 'T-Shirt', price: 109, iconKey: 'tshirt', subCategory: 'Men' },
  { code: 'dc_m_20', service: 'dry_cleaning', name: 'Dhoti / Lungi (Silk)', price: 119, iconKey: 'jeans', subCategory: 'Men' },
  { code: 'dc_m_21', service: 'dry_cleaning', name: 'Shirt & Dhoti (Silk)', price: 179, iconKey: 'shirt', subCategory: 'Men' },
  { code: 'dc_m_22', service: 'dry_cleaning', name: 'Undergarment', price: 49, iconKey: 'shirt', subCategory: 'Men' },

  // --- 2. WOMEN - DRY CLEANING (19 Items) ---
  { code: 'dc_w_1', service: 'dry_cleaning', name: 'Blouse / Top', price: 99, iconKey: 'shirt', subCategory: 'Women' },
  { code: 'dc_w_2', service: 'dry_cleaning', name: 'Choli + Lehanga + Dupatta', price: 699, iconKey: 'lehanga', subCategory: 'Women' },
  { code: 'dc_w_3', service: 'dry_cleaning', name: 'Dress (Cotton)', price: 219, iconKey: 'dress', subCategory: 'Women' },
  { code: 'dc_w_4', service: 'dry_cleaning', name: 'Dress (Heavy)', price: 449, iconKey: 'dress', subCategory: 'Women' },
  { code: 'dc_w_5', service: 'dry_cleaning', name: 'Dupatta', price: 99, iconKey: 'dupatta', subCategory: 'Women' },
  { code: 'dc_w_6', service: 'dry_cleaning', name: 'Kameez / Kurta', price: 119, iconKey: 'shirt', subCategory: 'Women' },
  { code: 'dc_w_7', service: 'dry_cleaning', name: 'Pyjama / Pants / Salwar / Churidar / Palazo Pants', price: 99, iconKey: 'pants', subCategory: 'Women' },
  { code: 'dc_w_8', service: 'dry_cleaning', name: 'Kurta + Pyjama / Salwar / Churidar', price: 199, iconKey: 'dress', subCategory: 'Women' },
  { code: 'dc_w_9', service: 'dry_cleaning', name: 'Kurta + Pyjamas / Salwar / Churidar + Dupatta', price: 299, iconKey: 'dress', subCategory: 'Women' },
  { code: 'dc_w_10', service: 'dry_cleaning', name: 'Lehanga / Flared Skirt', price: 359, iconKey: 'lehanga', subCategory: 'Women' },
  { code: 'dc_w_11', service: 'dry_cleaning', name: 'Saree (Cotton / Synthetic / Light)', price: 199, iconKey: 'saree', subCategory: 'Women' },
  { code: 'dc_w_12', service: 'dry_cleaning', name: 'Saree (Silk / Chiffon / Georgette / Pattu / Heavy)', price: 299, iconKey: 'saree', subCategory: 'Women' },
  { code: 'dc_w_13', service: 'dry_cleaning', name: 'Saree (Embroidered / Heavy)', price: 349, iconKey: 'saree', subCategory: 'Women' },
  { code: 'dc_w_14', service: 'dry_cleaning', name: 'Petti Coat', price: 79, iconKey: 'dress', subCategory: 'Women' },
  { code: 'dc_w_15', service: 'dry_cleaning', name: 'Sherwani / Achkan', price: 359, iconKey: 'suit', subCategory: 'Women' },
  { code: 'dc_w_16', service: 'dry_cleaning', name: 'Skirt – Pencil / Pleated / Other', price: 119, iconKey: 'dress', subCategory: 'Women' },
  { code: 'dc_w_17', service: 'dry_cleaning', name: 'Stocking (Pair) – Regular', price: 69, unit: 'pair', iconKey: 'socks', subCategory: 'Women' },
  { code: 'dc_w_18', service: 'dry_cleaning', name: 'Stole / Scarf', price: 69, iconKey: 'scarf', subCategory: 'Women' },
  { code: 'dc_w_19', service: 'dry_cleaning', name: 'Shorts', price: 59, iconKey: 'jeans', subCategory: 'Women' },

  // --- 3. KIDS - DRY CLEANING (14 Items) ---
  { code: 'dc_k_1', service: 'dry_cleaning', name: 'Blouse / Top', price: 69, iconKey: 'shirt', subCategory: 'Kids' },
  { code: 'dc_k_2', service: 'dry_cleaning', name: 'Choli / Lehenga Dupatta', price: 399, iconKey: 'lehanga', subCategory: 'Kids' },
  { code: 'dc_k_3', service: 'dry_cleaning', name: 'Dress (Heavy)', price: 249, iconKey: 'dress', subCategory: 'Kids' },
  { code: 'dc_k_4', service: 'dry_cleaning', name: 'Skirt', price: 89, iconKey: 'dress', subCategory: 'Kids' },
  { code: 'dc_k_5', service: 'dry_cleaning', name: 'Frock', price: 119, iconKey: 'frock', subCategory: 'Kids' },
  { code: 'dc_k_6', service: 'dry_cleaning', name: 'Kurta + Pants / Salwar / Churidar + Dupatta', price: 299, iconKey: 'dress', subCategory: 'Kids' },
  { code: 'dc_k_7', service: 'dry_cleaning', name: 'Shorts', price: 49, iconKey: 'jeans', subCategory: 'Kids' },
  { code: 'dc_k_8', service: 'dry_cleaning', name: 'T-Shirt', price: 69, iconKey: 'tshirt', subCategory: 'Kids' },
  { code: 'dc_k_9', service: 'dry_cleaning', name: 'Coat', price: 179, iconKey: 'coat', subCategory: 'Kids' },
  { code: 'dc_k_10', service: 'dry_cleaning', name: 'Jacket', price: 149, iconKey: 'jacket', subCategory: 'Kids' },
  { code: 'dc_k_11', service: 'dry_cleaning', name: '2 Pc Suit', price: 239, iconKey: 'suit', subCategory: 'Kids' },
  { code: 'dc_k_12', service: 'dry_cleaning', name: '3 Pc Suit', price: 299, iconKey: 'suit', subCategory: 'Kids' },
  { code: 'dc_k_13', service: 'dry_cleaning', name: 'Sweater (Full Sleeves)', price: 129, iconKey: 'sweater', subCategory: 'Kids' },
  { code: 'dc_k_14', service: 'dry_cleaning', name: 'Sweater (Sleeveless)', price: 109, iconKey: 'sweater', subCategory: 'Kids' },
  // Shoe Cleaning Items (Client List: Shoes)
  { code: 'sc_1', service: 'shoe_cleaning', name: 'Canvas (Cloth)', price: 349, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_2', service: 'shoe_cleaning', name: 'Leather Shoes', price: 349, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_3', service: 'shoe_cleaning', name: 'Formal Shoes', price: 349, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_4', service: 'shoe_cleaning', name: 'Sneakers', price: 449, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_5', service: 'shoe_cleaning', name: 'Boots', price: 449, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_6', service: 'shoe_cleaning', name: 'Hiking Shoes', price: 549, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_7', service: 'shoe_cleaning', name: 'Sports Shoes', price: 249, unit: 'pair', iconKey: 'shoes' },
  { code: 'sc_8', service: 'shoe_cleaning', name: 'Suede Leather Shoes', price: 349, unit: 'pair', iconKey: 'shoes' },
  // ==========================================
  // Household Items (Sub-categories: Home Items, Sofa Cleaning, Carpet Cleaning - 38 Items)
  // ==========================================

  // --- 1. HOME - HOUSEHOLD ITEMS (34 Items) ---
  { code: 'hh_h_1', service: 'households', name: 'Bath Mat', price: 49, iconKey: 'mat', subCategory: 'Home Items' },
  { code: 'hh_h_2', service: 'households', name: 'Bath Robe (Small)', price: 59, iconKey: 'shirt', subCategory: 'Home Items' },
  { code: 'hh_h_3', service: 'households', name: 'Bath Robe (Big)', price: 89, iconKey: 'shirt', subCategory: 'Home Items' },
  { code: 'hh_h_4', service: 'households', name: 'Bath Towel', price: 59, iconKey: 'towel', subCategory: 'Home Items' },
  { code: 'hh_h_5', service: 'households', name: 'Bed Cover (Single)', price: 249, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_6', service: 'households', name: 'Bed Cover (Double/King)', price: 349, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_7', service: 'households', name: 'Bed Sheet (Single)', price: 119, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_8', service: 'households', name: 'Bed Sheet (Double/King)', price: 199, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_9', service: 'households', name: 'Blanket (Single)', price: 349, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_10', service: 'households', name: 'Blanket (Double/King)', price: 449, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_11', service: 'households', name: 'Cushion Cover (Small)', price: 69, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_12', service: 'households', name: 'Cushion Cover (Medium)', price: 119, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_13', service: 'households', name: 'Pillow Cover – Cotton', price: 49, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_14', service: 'households', name: 'Pillow Cover – Embroidery', price: 99, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_15', service: 'households', name: 'Quilt (Single)', price: 449, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_16', service: 'households', name: 'Quilt (Double/King)', price: 549, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_17', service: 'households', name: 'Quilt Cover (Single)', price: 249, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_18', service: 'households', name: 'Quilt Cover (Double/King)', price: 349, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_19', service: 'households', name: 'Stuffed Toy (Small)', price: 119, iconKey: 'toy', subCategory: 'Home Items' },
  { code: 'hh_h_20', service: 'households', name: 'Stuffed Toy (Medium)', price: 199, iconKey: 'toy', subCategory: 'Home Items' },
  { code: 'hh_h_21', service: 'households', name: 'Stuffed Toy (Big)', price: 299, iconKey: 'toy', subCategory: 'Home Items' },
  { code: 'hh_h_22', service: 'households', name: 'Curtain – Without Lining (Per Panel)', price: 239, unit: 'panel', iconKey: 'curtain', subCategory: 'Home Items' },
  { code: 'hh_h_23', service: 'households', name: 'Curtain – With Lining (Per Panel)', price: 349, unit: 'panel', iconKey: 'curtain', subCategory: 'Home Items' },
  { code: 'hh_h_24', service: 'households', name: 'Face Towel', price: 39, iconKey: 'towel', subCategory: 'Home Items' },
  { code: 'hh_h_25', service: 'households', name: 'Hand Towel', price: 49, iconKey: 'towel', subCategory: 'Home Items' },
  { code: 'hh_h_26', service: 'households', name: 'Sofa Cover (Per Seat)', price: 119, unit: 'seat', iconKey: 'sofa', subCategory: 'Home Items' },
  { code: 'hh_h_27', service: 'households', name: 'Table Cloth (Small)', price: 89, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_28', service: 'households', name: 'Table Cloth (Big)', price: 149, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_29', service: 'households', name: 'Table Runner – Fancy', price: 179, iconKey: 'bedsheet', subCategory: 'Home Items' },
  { code: 'hh_h_30', service: 'households', name: 'Foot Mat (1 ft × 2 ft)', price: 59, iconKey: 'mat', subCategory: 'Home Items' },
  { code: 'hh_h_31', service: 'households', name: 'Pram', price: 399, iconKey: 'kids', subCategory: 'Home Items' },
  { code: 'hh_h_32', service: 'households', name: 'Suitcase (Small)', price: 249, iconKey: 'suitcase', subCategory: 'Home Items' },
  { code: 'hh_h_33', service: 'households', name: 'Suitcase (Medium)', price: 399, iconKey: 'suitcase', subCategory: 'Home Items' },
  { code: 'hh_h_34', service: 'households', name: 'Suitcase (Big)', price: 499, iconKey: 'suitcase', subCategory: 'Home Items' },

  // --- 2. SOFA CLEANING (3 Items) ---
  { code: 'hh_s_1', service: 'households', name: 'Cotton & Synthetic', price: 299, unit: 'seat', iconKey: 'sofa', subCategory: 'Sofa Cleaning' },
  { code: 'hh_s_2', service: 'households', name: 'Silk, Velvet & Jute', price: 399, unit: 'seat', iconKey: 'sofa', subCategory: 'Sofa Cleaning' },
  { code: 'hh_s_3', service: 'households', name: 'Leather', price: 499, unit: 'seat', iconKey: 'sofa', subCategory: 'Sofa Cleaning' },

  // --- 3. CARPET CLEANING (1 Item) ---
  { code: 'hh_c_1', service: 'households', name: 'Carpet Cleaning', price: 30, unit: 'sq.ft', iconKey: 'carpet', subCategory: 'Carpet Cleaning' },
];

// Zone ids are no longer mirrored in client code: the vendor web app reads
// GET /api/v1/catalog/zones and sends back the ids it was given, so zones can
// be added here (or by an admin) without a front-end change.
const ZONES = [
  { name: 'Lajpat Nagar', city: 'New Delhi', state: 'Delhi', centerLat: 28.5677, centerLng: 77.2433 },
  { name: 'Saket', city: 'New Delhi', state: 'Delhi', centerLat: 28.5245, centerLng: 77.2066 },
  { name: 'Hauz Khas', city: 'New Delhi', state: 'Delhi', centerLat: 28.5494, centerLng: 77.2001 },
  { name: 'Karol Bagh', city: 'New Delhi', state: 'Delhi', centerLat: 28.6519, centerLng: 77.1909 },
  { name: 'Dwarka', city: 'New Delhi', state: 'Delhi', centerLat: 28.5921, centerLng: 77.046 },
  { name: 'Rohini', city: 'New Delhi', state: 'Delhi', centerLat: 28.7495, centerLng: 77.0565 },
  { name: 'Connaught Place', city: 'New Delhi', state: 'Delhi', centerLat: 28.6315, centerLng: 77.2167 },
  { name: 'Janakpuri', city: 'New Delhi', state: 'Delhi', centerLat: 28.6219, centerLng: 77.0878 },
  { name: 'Vasant Kunj', city: 'New Delhi', state: 'Delhi', centerLat: 28.5206, centerLng: 77.1571 },
  { name: 'Greater Kailash', city: 'New Delhi', state: 'Delhi', centerLat: 28.5484, centerLng: 77.2382 },
  { name: 'Indiranagar', city: 'Bangalore', state: 'Karnataka', centerLat: 12.9784, centerLng: 77.6408 },
  { name: 'HSR Layout', city: 'Bangalore', state: 'Karnataka', centerLat: 12.9121, centerLng: 77.6446 },
  { name: 'Koramangala', city: 'Bangalore', state: 'Karnataka', centerLat: 12.9352, centerLng: 77.6245 },
  { name: 'Bellandur', city: 'Bangalore', state: 'Karnataka', centerLat: 12.9257, centerLng: 77.6749 },
  { name: 'Andheri West', city: 'Mumbai', state: 'Maharashtra', centerLat: 19.1364, centerLng: 72.8296 },
  { name: 'Bandra', city: 'Mumbai', state: 'Maharashtra', centerLat: 19.0596, centerLng: 72.8295 },
  { name: 'Kothrud', city: 'Pune', state: 'Maharashtra', centerLat: 18.5074, centerLng: 73.8077 },
  { name: 'Viman Nagar', city: 'Pune', state: 'Maharashtra', centerLat: 18.5679, centerLng: 73.9143 },
  // Hyderabad Zones
  { name: 'Hitec City', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4435, centerLng: 78.3772 },
  { name: 'Madhapur', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4483, centerLng: 78.3915 },
  { name: 'Gachibowli', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4401, centerLng: 78.3489 },
  { name: 'Kondapur', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4699, centerLng: 78.3578 },
  { name: 'Jubilee Hills', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4319, centerLng: 78.4073 },
  { name: 'Banjara Hills', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4156, centerLng: 78.4357 },
  { name: 'Kukatpally', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4948, centerLng: 78.3996 },
  { name: 'Ameerpet', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4375, centerLng: 78.4483 },
  { name: 'Begumpet', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4447, centerLng: 78.4664 },
  { name: 'Secunderabad', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4399, centerLng: 78.4983 },
  { name: 'Manikonda', city: 'Hyderabad', state: 'Telangana', centerLat: 17.3995, centerLng: 78.3842 },
  { name: 'Miyapur', city: 'Hyderabad', state: 'Telangana', centerLat: 17.4968, centerLng: 78.3614 },
];

// ids 1..9 match EQUIPMENT_ID_MAP in the vendor web app
const EQUIPMENT = ['Washing Machine', 'Industrial Dryer', 'Steam Iron', 'Dry cleaning machine', 'Wet Cleaning machine', 'Shoe cleaning', 'Spotting machine', 'Rolling machine', 'Dry Iron'];

const FAQS = [
  { category: 'Pickup', question: 'How do I schedule a pickup?', answer: 'Open the app, choose your items, pick a date and time slot, and confirm. A rider will arrive in your slot with a 4-digit OTP handoff.' },
  { category: 'Pickup', question: 'Can I change my pickup address or time slot?', answer: 'Yes, until a rider is assigned. Open the order and tap Edit, or contact support after assignment.' },
  { category: 'Delivery', question: 'What are your delivery timelines?', answer: 'Wash & Fold and Ironing are delivered within 24 hours, Wash & Iron in 48 hours and Dry Cleaning in 72 hours. Express delivery is available at checkout.' },
  { category: 'Delivery', question: 'How does delivery tracking work?', answer: 'Every order moves through Order Placed, Pickup, Washing, Quality Check, Out for Delivery and Delivered. Track it live from the Track Order screen.' },
  { category: 'Payments', question: 'What payment methods do you support?', answer: 'UPI, credit/debit cards, Yes Dhobi wallet and cash on delivery.' },
  { category: 'Orders', question: 'What if an item is damaged or missing?', answer: 'Raise a ticket from Help & Support within 24 hours of delivery. Our team will investigate and process a refund or re-clean.' },
];

async function main() {
  console.log('Seeding reference data ...');

  // sequences used for order / payout / ticket numbers
  for (const [seq, start] of [
    ['order_number_seq', 100001],
    ['payout_number_seq', 10001],
    ['ticket_number_seq', 1001],
  ] as const) {
    await prisma.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS ${seq} START WITH ${start}`);
  }

  await prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

  for (const [i, s] of SERVICES.entries()) {
    await prisma.serviceCategory.upsert({
      where: { code: s.code },
      // Do not overwrite admin edits to live services on container restart.
      update: {},
      create: { ...s, sortOrder: i + 1 },
    });
  }
  const services = await prisma.serviceCategory.findMany();
  const svc = (code: string) => services.find((s) => s.code === code)!;

  for (const [i, it] of ITEMS.entries()) {
    const categoryId = svc(it.service).id;
    let subCategoryId: number | null = null;
    if (it.subCategory) {
      const sub = await prisma.subCategory.upsert({
        where: { serviceCategoryId_name: { serviceCategoryId: categoryId, name: it.subCategory } },
        update: {},
        create: { serviceCategoryId: categoryId, name: it.subCategory, sortOrder: 0 },
      });
      subCategoryId = sub.id;
    }
    await prisma.catalogItem.upsert({
      where: { code: it.code },
      // Preserve live Admin Panel price / weight / sub-category / name edits across boots.
      update: {},
      create: {
        code: it.code,
        serviceCategoryId: categoryId,
        subCategoryId,
        name: it.name,
        price: it.price,
        approxWeightGrams: it.approxWeightGrams ?? null,
        unit: it.unit ?? 'pc',
        iconKey: it.iconKey,
        subCategory: it.subCategory ?? null,
        sortOrder: i + 1,
      },
    });
  }

  for (const z of ZONES) {
    await prisma.zone.upsert({ where: { name_city: { name: z.name, city: z.city } }, update: { centerLat: z.centerLat, centerLng: z.centerLng }, create: { ...z, radiusKm: 8 } });
  }
  for (const name of EQUIPMENT) await prisma.equipment.upsert({ where: { name }, update: {}, create: { name } });

  const year = new Date();
  year.setFullYear(year.getFullYear() + 1);
  const promos = [
    { code: 'FIRST50', title: '50% Off First Laundry Order', type: 'PERCENTAGE' as const, discountValue: 50, maxDiscount: 150, minOrder: 199, maxUses: 1000, firstOrderOnly: true, description: 'New customers get 50% off (max ₹150).' },
    { code: 'FIRSTORDER', title: '20% Off Your First Order', type: 'PERCENTAGE' as const, discountValue: 20, minOrder: 0, maxUses: null, firstOrderOnly: true, description: 'Get 20% off your very first laundry or dry clean order!' },
    { code: 'FIRST20', title: '20% Off', type: 'PERCENTAGE' as const, discountValue: 20, maxDiscount: 100, minOrder: 149, maxUses: null, firstOrderOnly: false, description: 'Flat 20% off on orders above ₹149.' },
    { code: 'FLAT100', title: '₹100 Off Dry Cleaning', type: 'FLAT' as const, discountValue: 100, minOrder: 499, maxUses: 500, firstOrderOnly: false, description: '₹100 off on orders above ₹499.' },
    { code: 'FREEDEL', title: 'Free Delivery', type: 'FREE_DELIVERY' as const, discountValue: 0, minOrder: 0, maxUses: null, firstOrderOnly: false, description: 'No delivery fee on any order.' },
    // Prepaid promotion. `title` is the advertised line and `discountValue` is
    // what is actually taken off, so the two can be set independently.
    //
    // NOTE for whoever owns the marketing copy: the brief asked for this to be
    // advertised as "up to 10% OFF" while always giving 7.5%. Nobody can reach
    // 10%, and India's CCPA guidelines on misleading advertisements expect an
    // "up to" claim to be achievable by a real customer. Either raise
    // discountValue to 10, or change the title to state 7.5% - the title is
    // just this string.
    {
      code: 'PAYNOW10',
      title: 'Use this coupon to get up to 10% OFF',
      type: 'PERCENTAGE' as const,
      discountValue: 7.5,
      minOrder: 299,
      maxUses: null,
      firstOrderOnly: false,
      prepaidOnly: true,
      description: 'Pay now on orders of ₹299 or more and save 7.5%.',
    },
  ];
  for (const p of promos) {
    await prisma.promotion.upsert({
      where: { code: p.code },
      update: { title: p.title, description: p.description, discountValue: p.discountValue, minOrder: p.minOrder, prepaidOnly: ('prepaidOnly' in p ? p.prepaidOnly : false) },
      create: { ...p, perUserLimit: p.firstOrderOnly ? 1 : 5, validUntil: year },
    });
  }

  if ((await prisma.surchargeRule.count()) === 0) {
    await prisma.surchargeRule.createMany({
      data: [
        { name: 'Express 24-Hr Delivery', description: 'Selected at checkout by user', kind: 'MULTIPLIER', value: 1.5, condition: 'EXPRESS_SELECTED' },
        { name: 'Sunday Pickup Surcharge', description: 'Scheduled slots on Sundays', kind: 'FLAT', value: 50, condition: 'SUNDAY_PICKUP' },
        { name: 'Heavy Load Discount', description: 'Order weight exceeds 10kg', kind: 'PERCENT_DISCOUNT', value: 10, condition: 'WEIGHT_OVER', threshold: 10 },
        { name: 'Festival/Holiday Rate', description: 'Active on national dry days', kind: 'MULTIPLIER', value: 1.2, condition: 'HOLIDAY', isActive: false },
      ],
    });
  }

  if ((await prisma.faq.count()) === 0) await prisma.faq.createMany({ data: FAQS.map((f, i) => ({ ...f, sortOrder: i + 1 })) });

  // ---- users ----------------------------------------------------------------
  for (const adm of ADMIN_PARTNERS) {
    const hash = await bcrypt.hash(adm.password, 10);
    await prisma.user.upsert({
      where: { email_role: { email: adm.email.toLowerCase(), role: 'ADMIN' } },
      update: { name: adm.name, passwordHash: hash, status: 'ACTIVE' },
      create: { role: 'ADMIN', email: adm.email.toLowerCase(), name: adm.name, passwordHash: hash, status: 'ACTIVE' },
    });
  }

  const zones = await prisma.zone.findMany();
  const zone = (name: string) => zones.find((z) => z.name === name)!;
  const partnerHash = await bcrypt.hash(DEMO_PASSWORD, 10);

  const vendors = [
    { phone: '+919123456789', owner: 'Rajesh Kumar', shop: 'Star Bright Laundry', address: 'Shop No. 12, Sector 15, HSR Layout', city: 'Bangalore', lat: 12.9121, lng: 77.6446, zone: 'HSR Layout' },
    { phone: '+919123456790', owner: 'Suresh Pillai', shop: 'Sai Ram Dry Cleaners', address: '4th Block, Koramangala', city: 'Bangalore', lat: 12.9352, lng: 77.6245, zone: 'Koramangala' },
    { phone: '+919123456791', owner: 'Mohan Lal', shop: 'Krishna Dhobi Shop', address: 'Market Complex, Lajpat Nagar', city: 'New Delhi', lat: 28.5677, lng: 77.2433, zone: 'Lajpat Nagar' },
    { phone: '+919123456792', owner: 'Venkat Rao', shop: 'Yes Dhobi Hitec Hub', address: 'Plot 45, Phase 2, Hitec City', city: 'Hyderabad', lat: 17.4435, lng: 78.3772, zone: 'Hitec City' },
  ];
  for (const v of vendors) {
    const existing = await prisma.user.findUnique({ where: { phone_role: { phone: v.phone, role: 'VENDOR' } } });
    if (existing) continue;
    await prisma.user.create({
      data: {
        role: 'VENDOR',
        phone: v.phone,
        name: v.owner,
        passwordHash: partnerHash,
        vendor: {
          create: {
            shopName: v.shop,
            ownerName: v.owner,
            shopAddress: v.address,
            city: v.city,
            latitude: v.lat,
            longitude: v.lng,
            status: 'ACTIVE',
            rating: 4.8,
            ratingCount: 120,
            dailyCapacityKg: 150,
            zones: { create: [{ zoneId: zone(v.zone).id }] },
            services: { create: services.map((s) => ({ serviceCategoryId: s.id, price: s.basePrice, unit: s.rateUnit === 'KG' ? 'kg' : s.rateUnit === 'PAIR' ? 'pair' : 'piece' })) },
            equipments: { create: [{ equipmentId: 1, quantity: 3 }, { equipmentId: 3, quantity: 2 }] },
          },
        },
      },
    });
  }

  const riders = [
    { phone: '+919876543210', name: 'Rahul Yadav', zone: 'HSR Layout', lat: 12.915, lng: 77.64, plate: 'KA-01-EQ-4421' },
    { phone: '+919876543211', name: 'Sunil Kumar', zone: 'Koramangala', lat: 12.934, lng: 77.62, plate: 'KA-05-AB-1234' },
    { phone: '+919876543212', name: 'Zack Colah', zone: 'Lajpat Nagar', lat: 28.568, lng: 77.243, plate: 'DL-3C-AZ-9087' },
    { phone: '+919876543213', name: 'Krishna Reddy', zone: 'Hitec City', lat: 17.4435, lng: 78.3772, plate: 'TS-09-EA-5566' },
  ];
  for (const r of riders) {
    const existing = await prisma.user.findUnique({ where: { phone_role: { phone: r.phone, role: 'RIDER' } } });
    if (existing) continue;
    await prisma.user.create({
      data: {
        role: 'RIDER',
        phone: r.phone,
        name: r.name,
        passwordHash: partnerHash,
        rider: { create: { vehicleType: 'SCOOTER', vehicleNumber: r.plate, zoneId: zone(r.zone).id, onboardingStatus: 'APPROVED', availability: 'ONLINE', currentLat: r.lat, currentLng: r.lng, lastLocationAt: new Date(), rating: 4.9, ratingCount: 80, totalDeliveries: 240, upiId: `${r.name.split(' ')[0]!.toLowerCase()}@okaxis` } },
      },
    });
  }

  const customers = [
    { phone: '+919876511223', name: 'Sneha Kapoor', email: 'sneha@example.com', address: 'Flat 402, Palm Heights, Indiranagar', city: 'Bangalore', pincode: '560038', lat: 12.9784, lng: 77.6408 },
    { phone: '+919712344556', name: 'Amit Patel', email: 'amit@example.com', address: 'Villa 12, Green Glen Layout, Bellandur', city: 'Bangalore', pincode: '560103', lat: 12.9257, lng: 77.6749 },
    { phone: '+919876543000', name: 'Rahul Sharma', email: 'rahul@gmail.com', address: 'Flat 402, Green Glen Layout, Outer Ring Road', city: 'Bangalore', pincode: '560103', lat: 12.93, lng: 77.68 },
  ];
  for (const c of customers) {
    const existing = await prisma.user.findUnique({ where: { phone_role: { phone: c.phone, role: 'CUSTOMER' } } });
    if (existing) continue;
    await prisma.user.create({
      data: {
        role: 'CUSTOMER',
        phone: c.phone,
        name: c.name,
        email: c.email,
        customer: {
          create: {
            referralCode: `${c.name.slice(0, 4).toUpperCase()}${Math.floor(1000 + Math.random() * 9000)}`,
            city: c.city,
            walletBalance: 150,
            addresses: { create: { label: 'Home', line1: c.address, city: c.city, pincode: c.pincode, lat: c.lat, lng: c.lng, isDefault: true } },
          },
        },
      },
    });
  }

  console.log(`Done.
  Partner 1      : vastrasolutionspvtltd@gmail.com / Yesdhobi@1575 (Vastra Solutions)\n  Partner 2      : anirudhailaboina@gmail.com / Anirudh@2026 (Anirudh)
  Vendor login   : 9123456789 / ${DEMO_PASSWORD}   (Star Bright Laundry)
  Rider login    : 9876543210 / ${DEMO_PASSWORD}   (Rahul Yadav)
  Customer OTP   : any phone, OTP 1234 while OTP_DEV_MODE=true`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
