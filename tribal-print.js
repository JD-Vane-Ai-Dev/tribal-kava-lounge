"use strict";

window.initTribalPrint = function ({ getToken, getTemplate, renderArtwork }) {
  const element = id => document.getElementById("print-" + id);
  const endpoints = "/.netlify/functions/tribal-print";
  const lastOrderKey = "tribal-last-walgreens-order";
  const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const controls = ["generate", "open", "stores", "review", "submit", "track", "size", "headline", "details",
    "product", "quantity", "store", "first", "last", "email", "phone", "terms"];
  let artwork, objectUrl, quote, products = [], lastReference, pending;

  function message(text, bad = false) {
    element("status").textContent = text;
    element("status").classList.toggle("danger", bad);
  }

  function busy(value) {
    controls.forEach(id => { element(id).disabled = value; });
    document.getElementById("campaign").disabled = value;
  }

  async function api(action, signal, fields = {}) {
    const response = await fetch(endpoints, {
      method: "POST",
      headers: { authorization: "Bearer " + getToken(), "content-type": "application/json" },
      body: JSON.stringify({ action, ...fields }),
      cache: "no-store",
      signal
    });
    const result = await response.json().catch(() => ({}));
    signal.throwIfAborted();
    if (!response.ok) throw new Error(result.error || "The Walgreens connection is unavailable.");
    return result;
  }

  function run(work, fallback) {
    return async function (event) {
      event.preventDefault();
      if (pending || !getToken()) return;
      const request = new AbortController();
      pending = request;
      busy(true);
      try {
        await work(request.signal);
      } catch (error) {
        if (!request.signal.aborted) message(fallback || error.message, true);
      } finally {
        if (pending === request) {
          pending = null;
          busy(false);
        }
      }
    };
  }

  function clearReview() {
    quote = null;
    element("confirm").hidden = true;
    element("terms").checked = false;
  }

  function clearStores() {
    clearReview();
    element("store").replaceChildren();
    element("store-fields").hidden = true;
  }

  function clearArtwork() {
    clearStores();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    artwork = null;
    element("preview").hidden = true;
    element("preview").removeAttribute("src");
    element("download").hidden = true;
    element("download").removeAttribute("href");
    element("open").hidden = true;
    element("order").hidden = true;
  }

  async function jpeg(canvas, signal) {
    for (const quality of [0.93, 0.85, 0.73, 0.6]) {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      signal.throwIfAborted();
      if (!blob || blob.size > 2_499_980) continue;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const app = new Uint8Array([255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, 1, 44, 1, 44, 0, 0]);
      // JPEG encoders default to screen resolution. Set the JFIF density to 300 pixels per inch.
      if (bytes[2] === 255 && bytes[3] === 224 && app.slice(4, 9).every((byte, index) => byte === bytes[index + 6])) {
        bytes.set(app.slice(11, 16), 13);
        return new Blob([bytes], { type: "image/jpeg" });
      }
      return new Blob([bytes.subarray(0, 2), app, bytes.subarray(2)], { type: "image/jpeg" });
    }
    throw new Error("This image is too large to send. Try a smaller print size.");
  }

  function choose(select, items, label) {
    select.replaceChildren(...items.map(item => new Option(label(item), item.id)));
  }

  function currentProduct() {
    return products.find(product => product.id === element("product").value);
  }

  function orderFields() {
    const quantity = element("quantity").valueAsNumber;
    if (!element("quantity").reportValidity() || !Number.isInteger(quantity)) throw new Error("Enter a valid print quantity.");
    return { productId: currentProduct()?.id, quantity };
  }

  function setQuantityLimit() {
    element("quantity").max = currentProduct()?.maxQuantity || 1;
    if (element("quantity").valueAsNumber > Number(element("quantity").max)) {
      element("quantity").value = element("quantity").max;
    }
  }

  function saveReference(reference) {
    lastReference = reference;
    try {
      localStorage.setItem(lastOrderKey, reference);
    } catch { /* The receipt still appears for this page session. */ }
  }

  function showReceipt(result) {
    const descriptions = {
      submitting: "Submission is pending. Refresh the status before placing another order.",
      accepted: result.mode === "sandbox" ? "Walgreens accepted the sandbox test." : "Walgreens accepted the print order.",
      unknown: "Walgreens did not confirm whether it received the order. Verify using the Studio reference before placing another order.",
      rejected: "Walgreens declined the order. You can start a new review.",
      upload_failed: "The artwork upload failed. You can start a new review.",
      review: "Studio has a review for this reference."
    };
    const details = [descriptions[result.state] || "Check this order reference with Tribal Studio.", "Studio reference " + result.reference];
    if (result.orderNumber) details.push("Walgreens order " + result.orderNumber);
    if (result.pickupStatus) details.push(result.pickupStatus);
    element("result").textContent = details.join(" · ");
    element("receipt").hidden = false;
  }

  ["size", "headline", "details"].forEach(id => element(id).addEventListener("input", clearArtwork));
  document.getElementById("campaign").addEventListener("change", clearArtwork);
  element("product").addEventListener("change", () => { setQuantityLimit(); clearStores(); });
  element("quantity").addEventListener("input", clearStores);
  element("store").addEventListener("change", clearReview);

  element("generate").addEventListener("click", run(async signal => {
    clearArtwork();
    message("Rendering print artwork…");
    const size = element("size").value;
    const [width, height] = size.split("x").map(value => Number(value) * 300);
    const template = { ...getTemplate() };
    const headline = element("headline").value.trim();
    const details = element("details").value.trim();
    if (headline) {
      template.heading = [headline];
      template.sub = "";
      template.small = details || "770 S Military Trail, Unit A1, West Palm Beach";
    } else if (details) {
      template.small = details;
    }
    const canvas = await renderArtwork(template, width, height, true);
    const blob = await jpeg(canvas, signal);
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    signal.throwIfAborted();
    const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
    artwork = { size, blob, digest };
    objectUrl = URL.createObjectURL(blob);
    element("preview").src = objectUrl;
    element("preview").hidden = false;
    element("download").href = objectUrl;
    element("download").download = "tribal-" + size + "-print.jpg";
    element("download").hidden = false;
    element("open").hidden = false;
    message(width + " × " + height + " pixels · 300 DPI");
  }));

  element("open").addEventListener("click", run(async signal => {
    clearStores();
    element("order").hidden = true;
    message("Checking Walgreens availability…");
    if (lastReference) {
      const last = await api("status", signal, { reference: lastReference });
      showReceipt(last);
      if (last.state === "submitting") throw new Error("The last order is still being submitted. Refresh its status.");
      if (last.state === "unknown" && !window.confirm("Walgreens did not confirm the last order. Open a new checkout only if you have verified that it will not duplicate that order.")) return;
    }
    const connection = await api("connection", signal);
    if (!connection.ready) throw new Error("Walgreens ordering has not been configured for Tribal Studio. You can download the print JPEG here.");
    const result = await api("products", signal);
    products = result.products.filter(product => product.size === artwork.size);
    if (!products.length) throw new Error("Walgreens did not list this size for this account. Choose a different size and generate a new preview.");
    choose(element("product"), products, product => product.name + " · " + money.format(product.cents / 100) + " each");
    setQuantityLimit();
    element("mode").textContent = connection.mode === "sandbox" ? "Sandbox · Test orders only" : "Walgreens photo pickup";
    element("order").hidden = false;
    message("");
  }));

  element("stores").addEventListener("click", run(async signal => {
    clearStores();
    const fields = orderFields();
    message("Finding pickup stores…");
    const result = await api("stores", signal, fields);
    const stores = result.stores;
    if (!stores.length) throw new Error("Walgreens returned no West Palm Beach pickup stores for this size and quantity.");
    choose(element("store"), stores, store => store.name + " · " + store.address);
    element("store-fields").hidden = false;
    message("");
  }));

  element("review").addEventListener("click", run(async signal => {
    clearReview();
    message("Checking the current price and pickup time…");
    quote = await api("review", signal, { ...orderFields(), storeId: element("store").value, digest: artwork.digest });
    const subtotal = money.format(quote.product.cents * quote.quantity / 100);
    element("summary").textContent = [
      quote.quantity + " × " + quote.product.name, subtotal + " before tax",
      quote.store.address, "Walgreens pickup estimate " + quote.store.promise
    ].join(" · ");
    element("submit").textContent = quote.mode === "sandbox" ? "Submit sandbox test" : "Submit to Walgreens";
    element("confirm").hidden = false;
    message("");
  }));

  element("confirm").addEventListener("submit", run(async signal => {
    if (!quote) return;
    const reviewed = quote;
    const contact = { firstName: element("first").value, lastName: element("last").value,
      email: element("email").value, phone: element("phone").value };
    const termsAccepted = element("terms").checked;
    message("Sending the reviewed order to Walgreens…");
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Studio could not read the JPEG."));
      reader.readAsDataURL(artwork.blob);
    });
    signal.throwIfAborted();
    saveReference(reviewed.reference);
    showReceipt({ reference: reviewed.reference, state: "submitting", mode: reviewed.mode });
    try {
      const result = await api("submit", signal, { reference: reviewed.reference, jpeg: dataUrl.split(",")[1], contact, termsAccepted });
      showReceipt(result);
      clearReview();
      element("confirm").reset();
      if (["accepted", "submitting", "unknown"].includes(result.state)) element("order").hidden = true;
      message("");
    } catch (error) {
      if (signal.aborted) return;
      clearReview();
      element("order").hidden = true;
      message(error.message + " Check the order status before submitting again.", true);
    }
  }));

  element("track").addEventListener("click", run(async signal => {
    if (!lastReference) return;
    const result = await api("status", signal, { reference: lastReference });
    showReceipt(result);
    message("");
  }));

  return {
    unlock() {
      try {
        lastReference = localStorage.getItem(lastOrderKey);
      } catch { /* Storage is optional. */ }
      if (lastReference) {
        element("receipt").hidden = false;
        element("result").textContent = "Studio reference " + lastReference;
      }
    },
    lock() {
      pending?.abort();
      pending = null;
      busy(false);
      clearArtwork();
      element("confirm").reset();
      element("headline").value = "";
      element("details").value = "";
      element("receipt").hidden = true;
      message("");
    }
  };
};
