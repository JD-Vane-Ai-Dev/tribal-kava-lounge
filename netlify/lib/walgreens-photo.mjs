import { randomUUID } from "node:crypto";

// Flat print sizes from the Walgreens developer catalog and image requirements.
const PRINTS = new Set(["5x7", "8x10"]);
const POSTERS = new Set(["11x14", "12x18", "16x20", "20x30", "24x36"]);

export class PrintError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function photoClient(env, request = fetch) {
  const apiKey = env.WALGREENS_PHOTO_API_KEY?.trim();
  const affId = env.WALGREENS_PHOTO_AFFILIATE_ID?.trim();
  const platform = env.WALGREENS_PHOTO_UPLOAD_PLATFORM?.trim();
  const mode = env.WALGREENS_PHOTO_MODE || "sandbox";
  const approved = mode === "production" && env.WALGREENS_PHOTO_PRODUCTION_APPROVED === "true";
  const configured = Boolean(apiKey && /^[a-z0-9_-]{1,80}$/i.test(affId || "") && ["ios", "android"].includes(platform));
  const ready = configured && (mode === "sandbox" || approved);
  const origin = approved ? "https://services.walgreens.com" : "https://services-qa.walgreens.com";
  const app = { appVer: "1.0", devInf: "TribalStudio,1.0" };

  async function call(path, fields) {
    if (!ready) throw new PrintError("Walgreens credentials or approval are missing for this environment.", 503);
    try {
      const response = await request(origin + "/api/photo/" + path + "/v3", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey, affId, ...app, ...fields }),
        redirect: "error",
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new PrintError("Walgreens did not accept the request. Check the connection or try again later.", 502);
      return await response.json();
    } catch (error) {
      if (error instanceof PrintError) throw error;
      throw new PrintError("Walgreens did not return a usable response.", 502);
    }
  }

  function check(data) {
    if (!data || data.err || data.errCode || (data.status && data.status !== "success")) {
      throw new PrintError("Walgreens rejected the request. Check the Photo Prints key, affiliate ID, and environment.", 502);
    }
    return data;
  }

  async function catalog() {
    const data = check(await call("products", { act: "getphotoprods" }));
    if (!Array.isArray(data.products)) throw new PrintError("Walgreens did not return a product catalog.", 502);
    return data.products.flatMap(product => {
      const id = String(product.productId || "");
      const size = String(product.productSize || "").toLowerCase().replace(/["″\s]/g, "").replace("×", "x");
      const name = String(product.productDesc || "");
      const rawPrice = String(product.productPrice ?? "").trim();
      const cents = Math.round(Number(rawPrice) * 100);
      const poster = POSTERS.has(size) && /\bposter\b/i.test(name);
      const flatPrint = PRINTS.has(size) && /\bprints?\b/i.test(name);
      if (!id || !name || (!poster && !flatPrint) || /canvas|framed|floating|frame|mount|board|banner|collage|panel|wood/i.test(name)
        || !/^\d+(?:\.\d{1,2})?$/.test(rawPrice) || !Number.isSafeInteger(cents) || cents <= 0) return [];
      const limit = Number(product.vendorQtyLimit);
      const maxQuantity = poster ? 5 : 20;
      return [{ id, size, name, cents, maxQuantity: Number.isInteger(limit) && limit > 0 ? Math.min(limit, maxQuantity) : maxQuantity }];
    });
  }

  async function stores(productId, quantity) {
    const data = check(await call("store", {
      // West Palm Beach pickup area. Walgreens filters stores by the selected product and quantity.
      latitude: "26.7153",
      longitude: "-80.0534",
      act: "photoStores",
      productDetails: [{ productId, qty: String(quantity) }]
    }));
    if (!Array.isArray(data.photoStores)) throw new PrintError("Walgreens did not return pickup stores.", 502);
    return data.photoStores.flatMap(({ photoStoreDetails: store }) => {
      if (!store?.storeNum || !store.promiseTime || !store.street) return [];
      return [{
        id: String(store.storeNum),
        name: String(store.storeName || "Walgreens"),
        address: [store.street, store.city, store.state, store.zip].filter(Boolean).join(", "),
        promise: String(store.promiseTime)
      }];
    });
  }

  async function upload(image) {
    const data = check(await call("creds", { platform, transaction: "photocheckoutv2" }));
    let container;
    try {
      container = new URL(data.cloud?.[0]?.sasKeyToken);
    } catch {
      throw new PrintError("Walgreens did not return valid upload credentials.", 502);
    }
    if (container.protocol !== "https:" || !/^[a-z0-9]+\.blob\.core\.windows\.net$/.test(container.hostname)
      || container.port || container.username || container.password || container.hash
      || !/^\/[a-z0-9-]+\/?$/.test(container.pathname) || !container.searchParams.has("sig")) {
      throw new PrintError("Walgreens returned an invalid upload destination.", 502);
    }
    const uploadId = randomUUID();
    container.pathname = container.pathname.replace(/\/$/, "") + "/Image-" + affId + "-" + uploadId + ".jpg";
    const response = await request(container.href, {
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.timeout(7000),
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(image.length),
        "x-ms-blob-type": "BlockBlob",
        "x-ms-client-request-id": uploadId
      },
      body: image
    });
    if (response.status !== 201) throw new PrintError("Walgreens could not receive the JPEG.", 502);
    return container.origin + container.pathname;
  }

  async function submit({ product, quantity, store, contact, reference, imageUrl }) {
    const data = await call("order/submit", {
      ...contact,
      act: "submitphotoorder",
      storeNum: store.id,
      promiseTime: store.promise,
      affNotes: reference,
      productDetails: [{ productId: product.id, imageDetails: [{ qty: String(quantity), url: imageUrl }] }]
    });
    if (data?.status === "success" && /^[a-z0-9-]{1,80}$/i.test(String(data.vendorOrderId || ""))) {
      return { state: "accepted", orderNumber: String(data.vendorOrderId) };
    }
    if (!data?.vendorOrderId && (data?.err || data?.errCode || ["error", "failure", "failed"].includes(data?.status))) {
      return { state: "rejected" };
    }
    return { state: "unknown" };
  }

  async function status(orderNumber) {
    const data = check(await call("order/status", { act: "orderstatus", orders: [orderNumber] }));
    const order = data.statuses?.find(item => String(item.orderId) === orderNumber && String(item.valid) === "true");
    return order?.orderStatus || null;
  }

  return { mode, ready, catalog, stores, upload, submit, status };
}
