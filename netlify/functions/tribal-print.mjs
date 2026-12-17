import { getStore } from "@netlify/blobs";
import { createHash, randomUUID } from "node:crypto";
import { authorized, VALID_HOSTS } from "./tribal-ops.mjs";
import { photoClient, PrintError } from "../lib/walgreens-photo.mjs";

const MAX_JPEG = 2_500_000;
const QUOTE_AGE = 15 * 60_000;
const REFERENCE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const headers = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers });
}

function publicReceipt(receipt, reference) {
  const state = receipt.state === "submitting" && Date.now() - receipt.startedAt > 60_000 ? "unknown" : receipt.state;
  return { reference, state, mode: receipt.mode, orderNumber: receipt.orderNumber };
}

function readContact(value) {
  const firstName = String(value?.firstName || "").trim();
  const lastName = String(value?.lastName || "").trim();
  const email = String(value?.email || "").trim();
  const phone = String(value?.phone || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  if (!firstName || !lastName || firstName.length > 60 || lastName.length > 60
    || email.length > 180 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{10}$/.test(phone)) {
    throw new PrintError("Enter the pickup name, email address, and a US phone number.");
  }
  return { firstName, lastName, email, phone };
}

function readJpeg(value, size, expectedDigest) {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_JPEG / 3) * 4) {
    throw new PrintError("The JPEG is too large. Regenerate the print artwork.", 413);
  }
  const image = Buffer.from(value, "base64");
  if (image.length < 15 || image.length > MAX_JPEG || image.readUInt16BE(0) !== 0xffd8
    || image.readUInt16BE(image.length - 2) !== 0xffd9
    || createHash("sha256").update(image).digest("hex") !== expectedDigest) {
    throw new PrintError("The JPEG must match the artwork approved in the order review.");
  }

  const [width, height] = size.split("x").map(inches => Number(inches) * 300);
  for (let index = 2; index + 9 <= image.length;) {
    if (image[index] !== 0xff) break;
    const marker = image[index + 1];
    const length = image.readUInt16BE(index + 2);
    if (marker === 0xda || length < 2 || index + 2 + length > image.length) break;
    if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8
      && image.readUInt16BE(index + 5) === height && image.readUInt16BE(index + 7) === width) return image;
    index += 2 + length;
  }
  throw new PrintError("The JPEG dimensions do not match the selected print size.");
}

export function createPrintHandler({
  makeClient = () => photoClient(process.env),
  makeStore = () => getStore({ name: "tribal-walgreens-orders", consistency: "strong" }),
  isAuthorized = authorized
} = {}) {
  return async function handler(req) {
    const url = new URL(req.url);
    if (!VALID_HOSTS.has(url.hostname)) return json({ error: "Unavailable on preview hosts." }, 404);
    if (!isAuthorized(req)) return json({ error: "Owner code required." }, 401);
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) return json({ error: "Cross-origin action blocked." }, 403);
    if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!req.headers.get("content-type")?.startsWith("application/json")) return json({ error: "JSON required." }, 415);

    try {
      const raw = await req.text();
      if (raw.length > 3_350_000) return json({ error: "Print request is too large." }, 413);
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        throw new PrintError("Invalid print request.");
      }

      const client = makeClient();
      const action = input?.action;
      if (action === "connection") return json({ mode: client.mode, ready: client.ready });
      if (!["products", "stores", "review", "submit", "status"].includes(action)) {
        throw new PrintError("Invalid print operation.");
      }

      if (action === "products") return json({ products: await client.catalog() });
      if (action === "stores" || action === "review") {
        const product = (await client.catalog()).find(item => item.id === input.productId);
        const quantity = input.quantity;
        if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > product.maxQuantity
          || product.cents * quantity >= 99800) throw new PrintError("Select an available print size and quantity.");
        const stores = await client.stores(product.id, quantity);
        if (action === "stores") return json({ stores });
        const store = stores.find(item => item.id === input.storeId);
        if (!store || !DIGEST.test(input.digest || "")) throw new PrintError("Select a pickup store and prepare the artwork.");
        const reference = randomUUID();
        const receipt = { state: "review", mode: client.mode, product, quantity, store, digest: input.digest, createdAt: Date.now() };
        await makeStore().setJSON(reference, receipt);
        return json({ reference, mode: receipt.mode, product, quantity, store });
      }

      const reference = input.reference;
      if (typeof reference !== "string" || !REFERENCE.test(reference)) throw new PrintError("Enter the Studio order reference.");
      const orders = makeStore();
      const entry = await orders.getWithMetadata(reference, { type: "json" });
      if (!entry) throw new PrintError("Studio order reference not found.", 404);
      const receipt = entry.data;
      if (action === "status") {
        const result = publicReceipt(receipt, reference);
        if (receipt.state === "accepted" && receipt.mode === client.mode) {
          try {
            result.pickupStatus = await client.status(receipt.orderNumber);
          } catch {
            result.pickupStatus = null;
          }
        }
        return json(result);
      }

      if (receipt.state !== "review") return json(publicReceipt(receipt, reference));
      if (!entry.etag || receipt.mode !== client.mode || Date.now() - receipt.createdAt > QUOTE_AGE) {
        throw new PrintError("This review expired. Review the order again.");
      }
      if (input.termsAccepted !== true) throw new PrintError("Accept Walgreens’ terms for this order.");
      const contact = readContact(input.contact);
      const image = readJpeg(input.jpeg, receipt.product.size, receipt.digest);
      const current = (await client.catalog()).find(product => product.id === receipt.product.id);
      if (!current || current.cents !== receipt.product.cents || current.size !== receipt.product.size
        || receipt.quantity > current.maxQuantity) throw new PrintError("The print price or availability changed. Review the order again.", 409);

      const pending = { state: "submitting", mode: receipt.mode, startedAt: Date.now() };
      const claimed = await orders.setJSON(reference, pending, { onlyIfMatch: entry.etag });
      if (!claimed.modified) {
        const latest = await orders.get(reference, { type: "json" });
        return json(publicReceipt(latest || pending, reference));
      }

      let imageUrl;
      try {
        imageUrl = await client.upload(image);
      } catch {
        const failed = { ...pending, state: "upload_failed" };
        await orders.setJSON(reference, failed);
        return json(publicReceipt(failed, reference));
      }

      let result;
      try {
        result = await client.submit({ ...receipt, contact, reference, imageUrl });
      } catch {
        result = { state: "unknown" };
      }
      const updated = { ...pending, ...result };
      await orders.setJSON(reference, updated);
      return json(publicReceipt(updated, reference));
    } catch (error) {
      if (error instanceof PrintError) return json({ error: error.message }, error.status);
      console.error("Tribal Walgreens print workflow failed.");
      return json({ error: "Studio could not finish the operation. For a submission, check the order reference before trying again." }, 503);
    }
  };
}

export default createPrintHandler();
