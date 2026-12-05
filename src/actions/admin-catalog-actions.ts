"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { invalidateCatalog } from "@/lib/catalog";
import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { requireAdmin } from "@/auth";
import { db } from "@/db/client";
import {
  cartItems,
  orderItems,
  productDiscounts,
  productImages,
  products,
  skus,
  stockMovements,
  wishlists,
  type Concentration,
  type Condition,
  type FragranceCategory,
  type Fulfillment,
  type Packaging,
  type PricingMode,
  type ProductType,
  type Provenance,
} from "@/db/schema";
import { computeRetailPrice, computeSkuRetailPrice, scaleBySize } from "@/domain/pricing";
import { toCentavos } from "@/domain/money";
import { isManuallyArchivedProduct } from "@/domain/product-archive";
import { formGender, notesText } from "@/domain/product-copy";
import { rateLimit, getRequestKey } from "@/lib/rate-limit";
import { auditLogSubject } from "@/lib/audit";
import { redirectWithMessage } from "@/lib/action-error";
import { validateImage } from "@/lib/blob";
import { movePhotos, photosToMove, selfHostPhotoFromLink, storeProductPhoto } from "@/lib/product-photos";
import { clampRemainingMl } from "@/domain/decant";
import { resolveBottleAvailability } from "@/domain/product-type";
import { parsePhDateBoundary, todayPhDateString } from "@/domain/ph-date";

function skuSlugPart(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Derives a readable, unique SKU code from the product's brand/name and the
 *  SKU's own size (or label, if sizeless) — e.g. "LATTAFA-KHAMRAH-10". The
 *  admin never types this; it's generated once at creation and never
 *  changes, so every SKU code is guaranteed system-issued. Collisions
 *  (e.g. two 10ml SKUs on the same product) get a "-2", "-3"... suffix. */
async function generateSkuCode(product: { brand: string; name: string }, sizeMl: number | null, label: string) {
  const base = [skuSlugPart(product.brand), skuSlugPart(product.name), sizeMl ? String(sizeMl) : skuSlugPart(label)]
    .filter(Boolean)
    .join("-");
  let candidate = base;
  let suffix = 1;
  for (;;) {
    const existing = await db().select({ id: skus.id }).from(skus).where(eq(skus.sku, candidate)).limit(1);
    if (existing.length === 0) return candidate;
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
}

async function limitAdmin(adminId: string, key: string) {
  const decision = await rateLimit({
    bucket: "ACCOUNT",
    key: await getRequestKey(key, adminId),
    limit: 40,
    windowMs: 60_000,
  });
  if (!decision.allowed) throw new Error("Too many requests. Please slow down.");
}

/** Recomputes every SKU's retail/cost from the product formula (scaled by
 *  sourceMl → sizeMl) and keeps the DIRECT cache (pricingMode/pricingInput)
 *  in sync. Only a RETAIL decant is skipped — it's priced independently. */
async function resyncSkuPricesForProduct(
  productId: string,
  product: {
    type: ProductType;
    costPrice: number;
    pricingMode: PricingMode;
    pricingInput: number;
    sourceMl: number | null;
  },
) {
  const referenceRetailPriceCentavos = computeRetailPrice({
    costPriceCentavos: product.costPrice,
    mode: product.pricingMode,
    input: product.pricingInput,
  });
  const productSkus = await db()
    .select({ id: skus.id, sizeMl: skus.sizeMl, provenance: skus.provenance })
    .from(skus)
    .where(eq(skus.productId, productId));
  for (const sku of productSkus) {
    if (product.type === "DECANT" && sku.provenance === "RETAIL") continue;
    const retailPrice = computeSkuRetailPrice({
      referenceRetailPriceCentavos,
      sourceMl: product.sourceMl,
      sizeMl: sku.sizeMl,
    });
    const costPrice = scaleBySize({ referenceCentavos: product.costPrice, sourceMl: product.sourceMl, sizeMl: sku.sizeMl });
    await db()
      .update(skus)
      .set({ retailPrice, costPrice, pricingMode: "DIRECT", pricingInput: retailPrice, updatedAt: new Date() })
      .where(eq(skus.id, sku.id));
  }
  return referenceRetailPriceCentavos;
}

const productSchema = z.object({
  productId: z.string().optional(),
  type: z.enum(["FULL_BOTTLE", "PARTIAL", "DECANT"]),
  fragranceCategory: z.enum(["NICHE", "DESIGNER", "MIDDLE_EASTERN"]),
  concentration: z
    .enum(["EAU_DE_COLOGNE", "EAU_DE_TOILETTE", "EAU_DE_PARFUM", "PARFUM", "EXTRAIT_DE_PARFUM"])
    .optional(),
  name: z.string().min(2).max(160),
  brand: z.string().min(1).max(120),
  gender: z.enum(["men", "women", "unisex"]).optional(),
  description: z.string().max(2000).optional(),
  notes: z.string().max(2000).optional(),
  sourceMl: z.coerce.number().int().min(0).optional(),
  remainingMl: z.coerce.number().int().min(0).optional(),
  // Entered in pesos (decimals allowed for centavos, e.g. "3500.50"), converted
  // to centavos below — NOT raw centavos. See src/domain/money.ts#toCentavos.
  costPrice: z.coerce.number().min(0),
  pricingMode: z.enum(["PERCENTAGE", "FIXED", "DIRECT"]),
  // Pesos for FIXED/DIRECT (converted to centavos below); a plain percent
  // number for PERCENTAGE (no conversion — it's not a currency amount).
  pricingInput: z.coerce.number().min(0),
  isActive: z.boolean(),
});

export async function upsertProduct(formData: FormData) {
  try {
    return await saveProductForm(formData);
  } catch (error) {
    redirectWithMessage(formData.get("productId") ? `/admin/products/${formData.get("productId")}` : "/admin/products/new", error);
  }
}

async function saveProductForm(formData: FormData) {
  const admin = await requireAdmin();
  await limitAdmin(admin.id, "product-upsert");
  const parsed = productSchema.parse({
    productId: formData.get("productId") || undefined,
    type: formData.get("type"),
    fragranceCategory: formData.get("fragranceCategory"),
    concentration: formData.get("concentration") || undefined,
    name: formData.get("name"),
    brand: formData.get("brand"),
    gender: formData.get("gender") || undefined,
    description: formData.get("description") || undefined,
    notes: formData.get("notes") || undefined,
    sourceMl: formData.get("sourceMl") || undefined,
    remainingMl: formData.get("remainingMl") || undefined,
    costPrice: formData.get("costPrice"),
    pricingMode: formData.get("pricingMode"),
    pricingInput: formData.get("pricingInput"),
    isActive: formData.get("isActive") === "on",
  });
  const values = {
    type: parsed.type as ProductType,
    fragranceCategory: parsed.fragranceCategory as FragranceCategory,
    concentration: (parsed.concentration as Concentration | undefined) ?? null,
    name: parsed.name,
    brand: parsed.brand,
    gender: parsed.gender ?? null,
    description: parsed.description ?? null,
    notes: parsed.notes ?? null,
    sourceMl: parsed.sourceMl ?? null,
    remainingMl: parsed.type === "DECANT" ? clampRemainingMl(parsed.remainingMl ?? 0) : null,
    costPrice: toCentavos(parsed.costPrice),
    pricingMode: parsed.pricingMode as PricingMode,
    pricingInput:
      parsed.pricingMode === "PERCENTAGE" ? Math.round(parsed.pricingInput) : toCentavos(parsed.pricingInput),
    isActive: parsed.isActive,
    updatedAt: new Date(),
  };
  if (parsed.productId) {
    // A field this form doesn't post is left as it is, not cleared: the
    // product page had no Notes box, so every save used to wipe a product's notes.
    // remainingMl too: orders move the pool between page load and Save, and
    // only the Adjust pool form (adjustDecantMl) may set it by hand.
    const { notes, description, ...always } = values;
    await db()
      .update(products)
      .set({
        ...always,
        remainingMl: undefined, // Drizzle leaves an undefined column out of the update.
        ...(formData.has("notes") ? { notes } : {}),
        ...(formData.has("description") ? { description } : {}),
      })
      .where(eq(products.id, parsed.productId));
    await resyncSkuPricesForProduct(parsed.productId, values);
    await auditLogSubject({
      actor: admin.id,
      action: "PRODUCT_UPDATE",
      targetType: "product",
      targetId: parsed.productId,
    });
    revalidatePath("/admin/products");
    revalidatePath(`/admin/products/${parsed.productId}`);
    invalidateCatalog();
    return;
  }
  // "Load details" on New product posts the fragrance it copied. The form only
  // carries the text fields, so the imported fragrance data (note pyramid,
  // accords, perfumers, ratings, Fragrantica link) and the photos are copied
  // from that product here — they're the same for every type of one fragrance.
  const copyFromId = String(formData.get("copyFrom") ?? "").trim();
  const copySource = copyFromId
    ? (await db().select().from(products).where(eq(products.id, copyFromId)))[0]
    : undefined;
  const copied = copySource
    ? {
        notePyramid: copySource.notePyramid,
        accords: copySource.accords,
        perfumers: copySource.perfumers,
        longevity: copySource.longevity,
        sillage: copySource.sillage,
        priceValue: copySource.priceValue,
        longevityBreakout: copySource.longevityBreakout,
        sillageBreakout: copySource.sillageBreakout,
        priceValueBreakout: copySource.priceValueBreakout,
        seasonBreakout: copySource.seasonBreakout,
        genderBreakout: copySource.genderBreakout,
        relationBreakout: copySource.relationBreakout,
        ratingValue: copySource.ratingValue,
        ratingCount: copySource.ratingCount,
        reviewsCount: copySource.reviewsCount,
        releaseYear: copySource.releaseYear,
        fragranticaUrl: copySource.fragranticaUrl,
      }
    : {};
  const inserted = await db().insert(products).values({ ...values, ...copied }).returning();
  if (copySource) {
    const images = await db().select().from(productImages).where(eq(productImages.productId, copySource.id));
    if (images.length > 0) {
      await db()
        .insert(productImages)
        .values(images.map((image) => ({ productId: inserted[0].id, url: image.url, alt: image.alt, position: image.position })));
    }
  }
  await auditLogSubject({
    actor: admin.id,
    action: "PRODUCT_CREATE",
    targetType: "product",
    targetId: inserted[0].id,
    metadata: copySource ? { copiedFrom: copySource.id } : undefined,
  });
  revalidatePath("/admin/products");
  invalidateCatalog();
  return inserted[0].id;
}

export interface ProductCopyDetails {
  name: string;
  brand: string;
  fragranceCategory: FragranceCategory;
  concentration: string;
  gender: string;
  description: string;
  notes: string;
}

/**
 * What "Load details" on New product fills in: the fragrance-level text
 * fields of an existing product. Returned rather than navigated to, so the
 * page keeps everything else already typed (type, cost, pricing).
 */
export async function loadProductCopyDetails(
  productId: string,
): Promise<{ ok: true; details: ProductCopyDetails } | { ok: false; error: string }> {
  await requireAdmin();
  const row = (await db().select().from(products).where(eq(products.id, productId)))[0];
  if (!row) return { ok: false, error: "That fragrance no longer exists — pick another." };
  return {
    ok: true,
    details: {
      name: row.name,
      brand: row.brand,
      fragranceCategory: row.fragranceCategory,
      concentration: row.concentration ?? "",
      gender: formGender(row.gender),
      description: row.description ?? "",
      notes: notesText(row.notes, row.notePyramid),
    },
  };
}

const skuSchema = z.object({
  skuId: z.string().optional(),
  productId: z.string().min(1),
  // No "sku" field: the code is system-generated on creation (see
  // generateSkuCode) and never re-derived on edit — the admin can't set or
  // change it, so it's not part of the submitted form at all.
  label: z.string().min(1).max(120),
  sizeMl: z.coerce.number().int().min(0).optional(),
  condition: z.enum(["BNIB", "SEALED", "FEW_SPRAYS_MISSING"]),
  provenance: z.enum(["RETAIL", "TESTER", "IN_HOUSE"]),
  packaging: z.enum(["WITH_BOX", "BOTTLE_ONLY"]),
  fulfillment: z.enum(["PRE_ORDER", "ON_HAND"]),
  stock: z.coerce.number().int().min(0),
  // FULL_BOTTLE only — see resolveBottleAvailability; meaningless (and
  // forced false below) for PARTIAL/DECANT.
  availableForPreOrder: z.boolean(),
  isTester: z.boolean(),
  isActive: z.boolean(),
  // Only present (and only honored) for a RETAIL-provenance decant SKU — see
  // below. manualCostPrice is entered in pesos; manualPricingInput is pesos
  // for FIXED/DIRECT, a plain percent for PERCENTAGE (same convention as the
  // product's own costPrice/pricingInput fields).
  manualCostPrice: z.coerce.number().min(0).optional(),
  manualPricingMode: z.enum(["PERCENTAGE", "FIXED", "DIRECT"]).optional(),
  manualPricingInput: z.coerce.number().min(0).optional(),
});

export async function upsertSku(formData: FormData) {
  try {
    await saveSkuForm(formData);
  } catch (error) {
    redirectWithMessage(formData.get("skuId") ? `/admin/products/${formData.get("productId")}` : `/admin/products/${formData.get("productId")}/skus/new`, error);
  }
}

async function saveSkuForm(formData: FormData) {
  const admin = await requireAdmin();
  await limitAdmin(admin.id, "sku-upsert");
  const parsed = skuSchema.parse({
    skuId: formData.get("skuId") || undefined,
    productId: formData.get("productId"),
    label: formData.get("label"),
    sizeMl: formData.get("sizeMl") || undefined,
    condition: formData.get("condition"),
    provenance: formData.get("provenance"),
    packaging: formData.get("packaging"),
    fulfillment: formData.get("fulfillment"),
    stock: formData.get("stock"),
    availableForPreOrder: formData.get("availableForPreOrder") === "on",
    isTester: formData.get("isTester") === "on",
    isActive: formData.get("isActive") === "on",
    manualCostPrice: formData.get("manualCostPrice") || undefined,
    manualPricingMode: formData.get("manualPricingMode") || undefined,
    manualPricingInput: formData.get("manualPricingInput") || undefined,
  });
  const product = (
    await db()
      .select({
        brand: products.brand,
        name: products.name,
        type: products.type,
        costPrice: products.costPrice,
        pricingMode: products.pricingMode,
        pricingInput: products.pricingInput,
        sourceMl: products.sourceMl,
      })
      .from(products)
      .where(eq(products.id, parsed.productId))
  )[0];
  if (!product) throw new Error("Product not found");
  // A RETAIL decant is a distinct physical unit bought pre-made from the
  // perfumery — its cost/price genuinely aren't derived from this product's
  // reference formula (that formula assumes scaling a whole bottle you own
  // down to a decant size), so it gets its own Cost price run through its
  // own Percentage/Fixed/Direct pricing formula (same mechanism as the
  // product's), instead of the usual sourceMl->sizeMl scaling. Every other
  // SKU (IN_HOUSE decant, or any full-bottle/partial) keeps the computed
  // path, and just caches the resolved price as DIRECT/retailPrice.
  const isRetailDecant = product.type === "DECANT" && parsed.provenance === "RETAIL";
  let retailPrice: number;
  let costPrice: number;
  let pricingMode: PricingMode;
  let pricingInput: number;
  if (isRetailDecant && parsed.manualPricingMode) {
    costPrice = parsed.manualCostPrice != null ? toCentavos(parsed.manualCostPrice) : 0;
    pricingMode = parsed.manualPricingMode as PricingMode;
    pricingInput =
      pricingMode === "PERCENTAGE" ? Math.round(parsed.manualPricingInput ?? 0) : toCentavos(parsed.manualPricingInput ?? 0);
    retailPrice = computeRetailPrice({ costPriceCentavos: costPrice, mode: pricingMode, input: pricingInput });
  } else {
    const referenceRetailPriceCentavos = computeRetailPrice({
      costPriceCentavos: product.costPrice ?? 0,
      mode: product.pricingMode,
      input: product.pricingInput,
    });
    retailPrice = computeSkuRetailPrice({
      referenceRetailPriceCentavos,
      sourceMl: product.sourceMl,
      sizeMl: parsed.sizeMl ?? null,
    });
    costPrice = scaleBySize({ referenceCentavos: product.costPrice ?? 0, sourceMl: product.sourceMl, sizeMl: parsed.sizeMl ?? null });
    pricingMode = "DIRECT";
    pricingInput = retailPrice;
  }
  // A full bottle has no admin-set Fulfillment any more — it's derived live
  // from Stock + this toggle wherever it's read (resolveBottleAvailability),
  // but the stored column is kept in sync here too so a direct DB read
  // doesn't show a stale value. PARTIAL/DECANT never honor the toggle: it's
  // forced false so it can't linger from a product-type change.
  const isFullBottle = product.type === "FULL_BOTTLE";
  const availableForPreOrder = isFullBottle ? parsed.availableForPreOrder : false;
  const fulfillment = isFullBottle
    ? resolveBottleAvailability({ stock: parsed.stock, availableForPreOrder }).fulfillment
    : (parsed.fulfillment as Fulfillment);
  const values = {
    productId: parsed.productId,
    label: parsed.label,
    sizeMl: parsed.sizeMl ?? null,
    condition: parsed.condition as Condition,
    provenance: parsed.provenance as Provenance,
    packaging: parsed.packaging as Packaging,
    costPrice,
    pricingMode,
    pricingInput,
    retailPrice,
    fulfillment,
    stock: parsed.stock,
    availableForPreOrder,
    isTester: parsed.isTester,
    testerBrand: parsed.isTester ? product.brand : null,
    isActive: parsed.isActive,
    updatedAt: new Date(),
  };
  if (parsed.skuId) {
    // "sku" is deliberately absent from `values` — the code is set once at
    // creation and never re-derived on edit.
    await db().update(skus).set(values).where(eq(skus.id, parsed.skuId));
    await auditLogSubject({
      actor: admin.id,
      action: "SKU_UPDATE",
      targetType: "sku",
      targetId: parsed.skuId,
    });
  } else {
    const sku = await generateSkuCode(product, parsed.sizeMl ?? null, parsed.label);
    const inserted = await db().insert(skus).values({ ...values, sku }).returning();
    await auditLogSubject({
      actor: admin.id,
      action: "SKU_CREATE",
      targetType: "sku",
      targetId: inserted[0].id,
    });
  }
  revalidatePath(`/admin/products/${parsed.productId}`);
  revalidatePath("/shop");
  invalidateCatalog();
  if (!parsed.skuId) redirect(`/admin/products/${parsed.productId}`);
}

export async function adjustDecantMl(formData: FormData) {
  try {
    await saveDecantMl(formData);
  } catch (error) {
    redirectWithMessage(`/admin/products/${formData.get("productId")}`, error);
  }
}

async function saveDecantMl(formData: FormData) {
  const admin = await requireAdmin();
  const productId = String(formData.get("productId") ?? "");
  const rawMl = String(formData.get("remainingMl") ?? "").trim();
  // An empty box is Number("") = 0, which would empty the pool.
  if (!/^\d+$/.test(rawMl)) throw new Error("Enter the remaining ml as a whole number");
  const remainingMl = clampRemainingMl(Number(rawMl));
  const note = String(formData.get("note") ?? "");
  const previous = (
    await db().select({ remainingMl: products.remainingMl }).from(products).where(eq(products.id, productId))
  )[0];
  if (!previous) throw new Error("Product not found");
  await db().update(products).set({ remainingMl, updatedAt: new Date() }).where(eq(products.id, productId));
  const sku = (await db().select({ id: skus.id }).from(skus).where(eq(skus.productId, productId)))[0];
  if (sku) {
    await db().insert(stockMovements).values({
      skuId: sku.id,
      delta: remainingMl - (previous.remainingMl ?? 0),
      reason: "ML_ADJUST",
      note: note || "Admin ml pool adjustment",
    });
  }
  await auditLogSubject({
    actor: admin.id,
    action: "ML_ADJUST",
    targetType: "product",
    targetId: productId,
    metadata: { remainingMl },
  });
  revalidatePath(`/admin/products/${productId}`);
  invalidateCatalog();
}

async function referenceCounts(productId: string) {
  const skuIds = (await db().select({ id: skus.id }).from(skus).where(eq(skus.productId, productId))).map((s) => s.id);
  const orderCount =
    skuIds.length === 0
      ? 0
      : Number((await db().select({ value: count() }).from(orderItems).where(inArray(orderItems.skuId, skuIds)))[0]?.value ?? 0);
  const cartCount =
    skuIds.length === 0
      ? 0
      : Number((await db().select({ value: count() }).from(cartItems).where(inArray(cartItems.skuId, skuIds)))[0]?.value ?? 0);
  const wishCount = Number(
    (await db().select({ value: count() }).from(wishlists).where(eq(wishlists.productId, productId)))[0]?.value ?? 0,
  );
  return { orderCount, cartCount, wishCount };
}

export async function archiveOrDeleteProduct(formData: FormData) {
  const admin = await requireAdmin();
  const productId = String(formData.get("productId") ?? "");
  const refs = await referenceCounts(productId);
  if (refs.orderCount > 0 || refs.cartCount > 0 || refs.wishCount > 0) {
    await db().update(products).set({ isActive: false, updatedAt: new Date() }).where(eq(products.id, productId));
    await db().update(skus).set({ isActive: false, updatedAt: new Date() }).where(eq(skus.productId, productId));
    await auditLogSubject({
      actor: admin.id,
      action: "PRODUCT_ARCHIVE",
      targetType: "product",
      targetId: productId,
    });
  } else {
    await db().delete(products).where(eq(products.id, productId));
    await auditLogSubject({
      actor: admin.id,
      action: "PRODUCT_DELETE",
      targetType: "product",
      targetId: productId,
    });
  }
  revalidatePath("/admin/products");
  invalidateCatalog();
}

/**
 * Undoes an archive: shows the product on the storefront again and switches
 * every size back on (archiving switched them all off, and which ones were on
 * before isn't recorded). A size can be switched off again on the product page.
 */
export async function unarchiveProduct(formData: FormData) {
  const admin = await requireAdmin();
  const productId = String(formData.get("productId") ?? "");
  const product = (await db().select({ isActive: products.isActive }).from(products).where(eq(products.id, productId)))[0];
  if (!product) throw new Error("Product not found");
  const productSkus = await db().select({ isActive: skus.isActive }).from(skus).where(eq(skus.productId, productId));
  // Only an archived product: a stale tab or a double submit on a hidden draft must not publish it.
  if (!isManuallyArchivedProduct(product, productSkus)) return;
  await db().update(products).set({ isActive: true, updatedAt: new Date() }).where(eq(products.id, productId));
  await db().update(skus).set({ isActive: true, updatedAt: new Date() }).where(eq(skus.productId, productId));
  await auditLogSubject({
    actor: admin.id,
    action: "PRODUCT_UNARCHIVE",
    targetType: "product",
    targetId: productId,
  });
  revalidatePath("/admin/products");
  revalidatePath(`/admin/products/${productId}`);
  invalidateCatalog();
}

/**
 * The instant-save behind the "Free tester" checkbox (`TesterToggle`). Only a
 * decant can be a tester — the same rule the SKU form applies by hiding the
 * box on bottles — so a non-decant SKU is refused here too rather than
 * trusting the client. Mirrors upsertSku's handling of `testerBrand`.
 */
export async function setSkuTester(input: {
  skuId: string;
  isTester: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const admin = await requireAdmin();
  const parsed = z.object({ skuId: z.string().min(1), isTester: z.boolean() }).safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request" };
  const row = (
    await db()
      .select({ productId: products.id, type: products.type, brand: products.brand })
      .from(skus)
      .innerJoin(products, eq(products.id, skus.productId))
      .where(eq(skus.id, parsed.data.skuId))
  )[0];
  if (!row) return { ok: false, error: "SKU not found" };
  if (row.type !== "DECANT") return { ok: false, error: "Only a decant can be a free tester" };
  await db()
    .update(skus)
    .set({
      isTester: parsed.data.isTester,
      testerBrand: parsed.data.isTester ? row.brand : null,
      updatedAt: new Date(),
    })
    .where(eq(skus.id, parsed.data.skuId));
  await auditLogSubject({
    actor: admin.id,
    action: "SKU_UPDATE",
    targetType: "sku",
    targetId: parsed.data.skuId,
    metadata: { isTester: parsed.data.isTester },
  });
  // The cached catalog groups a product's sizes by isTester.
  invalidateCatalog();
  revalidatePath(`/admin/products/${row.productId}`);
  return { ok: true };
}

export async function archiveOrDeleteSku(formData: FormData) {
  const admin = await requireAdmin();
  const skuId = String(formData.get("skuId") ?? "");
  const productId = String(formData.get("productId") ?? "");
  const orderCount = Number((await db().select({ value: count() }).from(orderItems).where(eq(orderItems.skuId, skuId)))[0]?.value ?? 0);
  const cartCount = Number((await db().select({ value: count() }).from(cartItems).where(eq(cartItems.skuId, skuId)))[0]?.value ?? 0);
  if (orderCount > 0 || cartCount > 0) {
    await db().update(skus).set({ isActive: false, updatedAt: new Date() }).where(eq(skus.id, skuId));
    await auditLogSubject({ actor: admin.id, action: "SKU_UPDATE", targetType: "sku", targetId: skuId, metadata: { archived: true } });
  } else {
    await db().delete(skus).where(eq(skus.id, skuId));
    await auditLogSubject({ actor: admin.id, action: "SKU_DELETE", targetType: "sku", targetId: skuId });
  }
  revalidatePath(`/admin/products/${productId}`);
  invalidateCatalog();
}

export async function upsertDiscount(formData: FormData) {
  try {
    await saveDiscount(formData);
  } catch (error) {
    redirectWithMessage(`/admin/products/${formData.get("productId")}`, error);
  }
}

async function saveDiscount(formData: FormData) {
  const admin = await requireAdmin();
  const productId = String(formData.get("productId") ?? "");
  const type = z.enum(["PERCENTAGE", "FIXED"]).parse(formData.get("type"));
  // Entered in pesos for FIXED (converted to centavos below); a plain percent for PERCENTAGE.
  // min(0) rather than min(1): 0 is how the admin form removes a discount,
  // not a value ever persisted (see the branch below).
  const rawAmount = z.coerce.number().min(0).parse(formData.get("amount"));
  const amount = type === "FIXED" ? toCentavos(rawAmount) : Math.round(rawAmount);

  // An empty start date defaults to today rather than staying null — a
  // discount with no start should still read as "starts now", not "always
  // started" (isDiscountActive in src/domain/discount.ts treats null as no
  // restriction either way, but the admin form always shows a concrete date,
  // so the stored value should match what it displays). An empty end date
  // does stay null: that's genuinely "no expiration".
  const rawStartsAt = String(formData.get("startsAt") ?? "").trim();
  const startsAt = parsePhDateBoundary(rawStartsAt, "start") ?? parsePhDateBoundary(todayPhDateString(), "start")!;
  const rawEndsAt = String(formData.get("endsAt") ?? "").trim();
  const parsedEndsAt = parsePhDateBoundary(rawEndsAt, "end");
  // An end date on or before the start date can't ever be active — treat it
  // as "no expiration" instead of silently storing a discount that never
  // applies.
  const endsAt = parsedEndsAt && parsedEndsAt > startsAt ? parsedEndsAt : null;

  const [existing] = await db()
    .select({ id: productDiscounts.id })
    .from(productDiscounts)
    .where(eq(productDiscounts.productId, productId));

  if (amount <= 0) {
    if (existing) await db().delete(productDiscounts).where(eq(productDiscounts.id, existing.id));
  } else if (existing) {
    await db()
      .update(productDiscounts)
      .set({ type, amount, startsAt, endsAt, isActive: true })
      .where(eq(productDiscounts.id, existing.id));
  } else {
    await db().insert(productDiscounts).values({ productId, type, amount, startsAt, endsAt, isActive: true });
  }

  await auditLogSubject({ actor: admin.id, action: "DISCOUNT_UPDATE", targetType: "product", targetId: productId });
  revalidatePath(`/admin/products/${productId}`);
  invalidateCatalog();
}

export async function removeProductImage(formData: FormData) {
  const admin = await requireAdmin();
  const imageId = String(formData.get("imageId") ?? "");
  const productId = String(formData.get("productId") ?? "");
  await db()
    .delete(productImages)
    .where(and(eq(productImages.id, imageId), eq(productImages.productId, productId)));
  await auditLogSubject({
    actor: admin.id,
    action: "IMAGE_UPDATE",
    targetType: "product",
    targetId: productId,
    metadata: { removed: imageId },
  });
  revalidatePath(`/admin/products/${productId}`);
  invalidateCatalog();
}

/** Adds a product image either from an uploaded file or a pasted URL — one
 *  form, one Alt text field, whichever of the two the admin actually filled
 *  in. A pasted URL skips the Blob upload entirely (same as how a
 *  Fragrantica-imported product's photo already ends up here: a plain
 *  external URL in `productImages.url`) — useful for reusing an image
 *  that's already hosted somewhere instead of downloading and re-uploading
 *  it as a file. */
export async function addProductImage(formData: FormData) {
  try {
    await saveProductImage(formData);
  } catch (error) {
    redirectWithMessage(`/admin/products/${formData.get("productId")}`, error);
  }
}

async function saveProductImage(formData: FormData) {
  const admin = await requireAdmin();
  const productId = String(formData.get("productId") ?? "");
  const file = formData.get("file");
  const rawUrl = String(formData.get("url") ?? "").trim();
  let url: string;
  // Either way the photo is stored as our own compressed WebP
  // (src/lib/product-photos.ts).
  if (file instanceof File && file.size > 0) {
    const bytes = await file.arrayBuffer();
    validateImage({ type: file.type, bytes });
    url = await storeProductPhoto(productId, bytes);
  } else if (rawUrl) {
    url = await selfHostPhotoFromLink(productId, z.string().trim().url().parse(rawUrl));
  } else {
    throw new Error("Choose a file or paste an image URL");
  }
  await db().insert(productImages).values({
    productId,
    url,
    alt: String(formData.get("alt") ?? ""),
    position: 0,
  });
  await auditLogSubject({ actor: admin.id, action: "IMAGE_UPDATE", targetType: "product", targetId: productId });
  revalidatePath(`/admin/products/${productId}`);
  invalidateCatalog();
}

const PHOTO_MOVE_BATCH = 12;

export type MovePhotosBatchResult =
  | {
      ok: true;
      moved: number;
      oldBytes: number;
      newBytes: number;
      failed: Array<{ id: string; url: string; error: string }>;
      /** Photos still to move, not counting `skipIds`. */
      remaining: number;
    }
  | { ok: false; error: string };

/**
 * The admin Products page's "Move photos" button: moves the next batch of
 * product photos into our own store as compressed WebP (moveProductPhoto in
 * src/lib/product-photos.ts), the same as `npm run photos:self-host`. The
 * button calls this until nothing is left, passing the ids that already
 * failed so they're skipped instead of retried forever. Each moved photo's
 * old and new link go in the audit log, so a move can be undone.
 */
export async function moveProductPhotosBatch(skipIds: string[] = []): Promise<MovePhotosBatchResult> {
  const admin = await requireAdmin();
  const skip = new Set(z.array(z.string()).max(1000).catch([]).parse(skipIds));
  try {
    const todo = (await photosToMove()).filter((row) => !skip.has(row.id));
    const { moved, failed } = await movePhotos(todo.slice(0, PHOTO_MOVE_BATCH));
    if (moved.length > 0) {
      await auditLogSubject({
        actor: admin.id,
        action: "IMAGE_UPDATE",
        targetType: "product",
        targetId: null,
        metadata: { photosMoved: moved.map(({ id, productId, oldUrl, newUrl }) => ({ id, productId, oldUrl, newUrl })) },
      });
      invalidateCatalog();
    }
    return {
      ok: true,
      moved: moved.length,
      oldBytes: moved.reduce((sum, photo) => sum + photo.oldBytes, 0),
      newBytes: moved.reduce((sum, photo) => sum + photo.newBytes, 0),
      failed,
      remaining: todo.length - moved.length - failed.length,
    };
  } catch (error) {
    console.error("[moveProductPhotosBatch]", error);
    return { ok: false, error: "Moving photos failed. Please try again." };
  }
}
