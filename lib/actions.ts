"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  readDb,
  writeDb,
  invoiceTotal,
  invoicePaid,
  staysOverlap,
  settleStayIncome,
  recordAudit,
  type OpenTab,
  type OpenTabItem,
  type DB,
  type Invoice,
  type InvoiceItem,
  type Receipt,
  type PaymentSplit,
  TREATMENT_PAYMENTS,
  type Enquiry,
  type EnquiryType,
  type EnquiryStatus,
  ENQUIRY_TYPES,
  type ReviewSource,
  REVIEW_SOURCES,
  type Booking,
  type BookingItem,
  type BookingStatus,
  type InventoryCategory,
  type InvoiceStatus,
  type PaymentMethod,
  type StayBooking,
  type StayStatus,
  USER_ROLES,
  LOCATIONS,
  type Location,
  type Transaction,
  type TreatmentPayment,
  type UserRole,
  type RoleDefinitionRecord,
  type ChannelProviderName,
  type GiftCard,
  type GiftCardStatus,
  type GiftCardDelivery,
  type Quotation,
  type QuotationStatus,
  type CafeMenuItem,
  type Recipe,
  type RecipeIngredient,
  type WorkShift,
  type Outlet,
  OUTLETS,
} from "./db";
import { savePop } from "./pop-store";
import { docAttachment } from "./pdf/render";
import { suites, bookablePriceMap, cafeMenu } from "./content";
import { bookingNeedsTherapist } from "./facility-services";
import { parseRecipesFromText, type ParsedRecipe } from "./recipe-import";
import { allow, LIMITS } from "./rate-limit";
import {
  alertBooking,
  sendEmail,
  quotationMessage,
  logNotification,
  whatsappAlert,
  invoiceMessage,
  receiptMessage,
  giftCardMessage,
  bookingConfirmation,
  stayConfirmation,
} from "./notify";
import { generateCode, expiryFrom, GIFT_EXPERIENCES, GIFT_MIN_CUSTOM, giftValueLabel, isRedeemable } from "./gift-cards";
import { formatDate, formatMoney, todayISO, addDaysISO } from "./format";
import { requireAdmin, requireRole, requireModule, getOutlets } from "./auth";
import { hashPassword, passwordHashMatches } from "./auth-token";
import { syncStayToChannels } from "./channel-manager";
import { normalizeRoleName } from "./permissions";

export interface ActionResult {
  ok: boolean;
  message: string;
}

/**
 * Read a split payment out of a submitted form. The client posts parallel
 * `payMethod` / `payAmount` fields — one pair per tender. Falls back to a
 * single `method` covering the whole `total` when no split was entered.
 * Returns the tenders plus a `summary` string for the receipt's `method` field.
 */
function readPayments(
  formData: FormData,
  total: number
): { payments: PaymentSplit[]; summary: string } {
  const methods = formData.getAll("payMethod").map((v) => String(v).trim()).filter(Boolean);
  const amounts = formData.getAll("payAmount").map((v) => Number(v));

  const tenders: PaymentSplit[] = methods
    .map((method, i) => ({ method, amount: Number.isFinite(amounts[i]) ? amounts[i] : 0 }))
    .filter((t) => t.amount > 0);

  // Merge duplicate methods so "Cash + Cash" reads as one line.
  const merged: PaymentSplit[] = [];
  for (const t of tenders) {
    const existing = merged.find((m) => m.method === t.method);
    if (existing) existing.amount += t.amount;
    else merged.push({ ...t });
  }

  if (merged.length === 0) {
    const single = String(formData.get("method") ?? "Cash") || "Cash";
    return { payments: [{ method: single, amount: total }], summary: single };
  }
  if (merged.length === 1) {
    return { payments: merged, summary: merged[0].method };
  }
  return { payments: merged, summary: "Split payment" };
}

// Applies a payment to an invoice inside an already-read db: bumps amountPaid,
// flips status to Paid when settled, and issues the receipt + income entry.
// `payments` optionally records the tender breakdown for a split settlement.
function applyInvoicePayment(
  db: DB,
  invoice: Invoice,
  amount: number,
  method: string,
  payments?: PaymentSplit[]
): void {
  const total = invoiceTotal(invoice);
  const paid = Math.min(total, invoicePaid(invoice) + amount);
  invoice.amountPaid = paid;
  invoice.status = paid >= total ? "Paid" : "Sent";

  const maxRct = db.receipts.reduce((max, r) => {
    const n = Number(r.number.split("-").pop());
    return Number.isFinite(n) && n > max ? n : max;
  }, 200);
  db.receipts.unshift({
    id: crypto.randomUUID(),
    number: `RCT-${todayISO().slice(0, 4)}-${String(maxRct + 1).padStart(4, "0")}`,
    invoiceNumber: invoice.number,
    customer: invoice.customer,
    amount,
    method,
    date: todayISO(),
    taxDate: invoice.issueDate < todayISO() ? invoice.issueDate : undefined,
    location: invoice.location ?? "Kabulonga",
    items: invoice.items,
    customerEmail: invoice.customerEmail,
    customerPhone: invoice.customerPhone,
    payments: payments && payments.length > 1 ? payments : undefined,
  });
  db.transactions.unshift({
    id: crypto.randomUUID(),
    date: todayISO(),
    type: "Income",
    category: "Spa services",
    description: `Payment received — ${invoice.number} (${invoice.customer})`,
    amount,
  });
}

function nextInvoiceNumber(db: DB): string {
  const year = todayISO().slice(0, 4);
  const max = db.invoices.reduce((m, i) => {
    const n = Number(i.number.split("-").pop());
    return Number.isFinite(n) && n > m ? n : m;
  }, 100);
  return `INV-${year}-${String(max + 1).padStart(4, "0")}`;
}

function nextSaleRef(db: DB): string {
  const year = todayISO().slice(0, 4);
  const max = db.receipts.reduce((m, r) => {
    const match = /^POS-\d{4}-(\d{4})$/.exec(r.invoiceNumber);
    const n = match ? Number(match[1]) : NaN;
    return Number.isFinite(n) && n > m ? n : m;
  }, 0);
  return `POS-${year}-${String(max + 1).padStart(4, "0")}`;
}

function nextProductRef(db: DB): string {
  const year = todayISO().slice(0, 4);
  const max = db.receipts.reduce((m, r) => {
    const match = /^PRD-\d{4}-(\d{4})$/.exec(r.invoiceNumber);
    const n = match ? Number(match[1]) : NaN;
    return Number.isFinite(n) && n > m ? n : m;
  }, 0);
  return `PRD-${year}-${String(max + 1).padStart(4, "0")}`;
}

/** Build an over-the-counter receipt + income line for a café or product sale. */
function createCounterReceipt(
  db: DB,
  items: Invoice["items"],
  customer: string,
  method: string,
  location: Location,
  ref: string,
  incomeCategory: "Café" | "Retail products" | "Bar",
  payments?: PaymentSplit[]
): Receipt {
  const total = items.reduce((sum, item) => sum + item.qty * item.unitPrice, 0);
  const maxRct = db.receipts.reduce((max, r) => {
    const n = Number(r.number.split("-").pop());
    return Number.isFinite(n) && n > max ? n : max;
  }, 200);
  const receipt: Receipt = {
    id: crypto.randomUUID(),
    number: `RCT-${todayISO().slice(0, 4)}-${String(maxRct + 1).padStart(4, "0")}`,
    invoiceNumber: ref,
    customer: customer.trim() || "Walk-in customer",
    amount: total,
    method,
    date: todayISO(),
    location,
    items,
    payments: payments && payments.length > 1 ? payments : undefined,
  };
  db.receipts.unshift(receipt);
  db.transactions.unshift({
    id: crypto.randomUUID(),
    date: todayISO(),
    type: "Income",
    category: incomeCategory,
    description: `${incomeCategory === "Retail products" ? "Product" : incomeCategory} sale — ${receipt.invoiceNumber} (${receipt.customer})`,
    amount: total,
  });
  // Queue the receipt for the local print bridge (Epson). Harmless if no bridge
  // is running; kept trimmed so the DB blob doesn't grow unbounded.
  db.printJobs.unshift({ id: crypto.randomUUID(), receiptId: receipt.id, status: "pending", createdAt: new Date().toISOString() });
  if (db.printJobs.length > 200) db.printJobs.length = 200;
  return receipt;
}

function createCafeReceipt(
  db: DB,
  items: Invoice["items"],
  customer: string,
  method: string,
  location: Location = "Kabulonga",
  payments?: PaymentSplit[]
): Receipt {
  return createCounterReceipt(db, items, customer, method, location, nextSaleRef(db), "Café", payments);
}

function bookingStartsAt(booking: Pick<Booking, "date" | "time">): Date {
  return new Date(`${booking.date}T${booking.time || "00:00"}:00`);
}

function canEditBooking(booking: Booking): boolean {
  return (
    (booking.status === "Pending" || booking.status === "Confirmed") &&
    bookingStartsAt(booking).getTime() > Date.now()
  );
}

// Intentionally public: this backs the customer-facing booking form.
/**
 * Read the multi-select booking items from a form. Falls back to the legacy
 * single `service` field (with the built-in price map) when no items are posted,
 * so old links and any un-migrated callers still work. Returns the derived
 * `service` summary, total `price` and total service `durationMin`.
 */
function readBookingItems(
  formData: FormData
): { items: BookingItem[]; service: string; price: number; durationMin: number } | null {
  const names = formData.getAll("itemName").map((v) => String(v).trim());
  const prices = formData.getAll("itemPrice").map((v) => Number(v));
  const kinds = formData.getAll("itemKind").map((v) => String(v));
  const qtys = formData.getAll("itemQty").map((v) => Number(v));
  const durations = formData.getAll("itemDuration").map((v) => Number(v));

  let items: BookingItem[] = names
    .map((name, i) => ({
      name,
      price: Number.isFinite(prices[i]) && prices[i] >= 0 ? prices[i] : 0,
      kind: (kinds[i] === "product" ? "product" : "service") as BookingItem["kind"],
      qty: Number.isFinite(qtys[i]) && qtys[i] > 0 ? Math.round(qtys[i]) : 1,
      durationMin: Number.isFinite(durations[i]) && durations[i] > 0 ? Math.round(durations[i]) : undefined,
    }))
    .filter((it) => it.name);

  if (items.length === 0) {
    const service = String(formData.get("service") ?? "").trim();
    if (!service) return null;
    const known = bookablePriceMap[service] ?? { price: 0, durationMin: 60 };
    items = [{ name: service, price: known.price, kind: "service", qty: 1, durationMin: known.durationMin }];
  }

  const price = items.reduce((s, it) => s + it.price * it.qty, 0);
  const durationMin =
    items.filter((it) => it.kind === "service").reduce((s, it) => s + (it.durationMin ?? 0) * it.qty, 0) || 60;
  const serviceItems = items.filter((it) => it.kind === "service");
  const primary = (serviceItems[0] ?? items[0]).name;
  const service = items.length === 1 ? primary : `${primary} +${items.length - 1} more`;

  return { items, service, price, durationMin };
}

/** Invoice lines for a completed booking — itemised from its items, with a
 *  discount line so the invoice total matches the (possibly discounted) price. */
function buildInvoiceItemsFromBooking(booking: Booking): InvoiceItem[] {
  const src: BookingItem[] =
    booking.items && booking.items.length > 0
      ? booking.items
      : [{ name: booking.service, price: booking.price, kind: "service", qty: 1, durationMin: booking.durationMin }];
  const items: InvoiceItem[] = src.map((it) => ({
    // Menu names already carry their duration (e.g. "— 90 min"); only append it
    // for services that don't, like salon/barber walk-ins.
    description:
      it.kind === "service" && it.durationMin && !/\bmin\b/i.test(it.name)
        ? `${it.name} (${it.durationMin} min)`
        : it.name,
    qty: it.qty,
    unitPrice: it.price,
  }));
  const subtotal = items.reduce((s, i) => s + i.qty * i.unitPrice, 0);
  if (subtotal > booking.price) {
    items.push({ description: "Discount", qty: 1, unitPrice: -(subtotal - booking.price) });
  }
  return items;
}

/** A usable phone number: at least 9 digits once spaces and symbols are stripped. */
const isPhone = (phone: string) => phone.replace(/\D/g, "").length >= 9;

export async function createBooking(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  if (!(await allow("booking", LIMITS.publicForm.limit, LIMITS.publicForm.windowSeconds))) {
    return { ok: false, message: "You have made several booking requests already. Please wait a few minutes, or WhatsApp us if it is urgent." };
  }

  const customer = String(formData.get("customer") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const date = String(formData.get("date") ?? "").trim();
  const time = String(formData.get("time") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";
  const parsed = readBookingItems(formData);

  if (!customer || !email || !phone || !parsed || !date || !time) {
    return { ok: false, message: "Please fill in your name, phone, email, at least one treatment or product, date and time." };
  }
  if (!isPhone(phone)) {
    return { ok: false, message: "That phone number looks too short — please include the full number." };
  }

  const db = await readDb();
  const maxRef = db.bookings.reduce((max, b) => {
    const n = Number(b.ref.replace("MS-", ""));
    return Number.isFinite(n) && n > max ? n : max;
  }, 1000);

  const booking: Booking = {
    id: crypto.randomUUID(),
    ref: `MS-${maxRef + 1}`,
    customer,
    email,
    phone,
    service: parsed.service,
    items: parsed.items,
    date,
    time,
    durationMin: parsed.durationMin,
    price: parsed.price,
    status: "Pending",
    location,
    notes: notes || undefined,
    createdAt: todayISO(),
  };

  db.bookings.unshift(booking);
  // Email the guest a confirmation of their request (no-op if email is off or
  // the guest gave no address). Logged in the same write as the booking.
  try {
    await sendEmail(db, email, bookingConfirmation(booking), { kind: "confirmation", reference: booking.ref });
  } catch {
    // sendEmail never throws, but guard anyway — the booking must still save.
  }
  await writeDb(db);

  // Tell the team a booking has landed. Never let a notification failure lose
  // the booking — it is already saved above.
  try {
    await alertBooking(booking);
  } catch {
    // alertBooking logs its own failures; nothing more to do here.
  }

  revalidatePath("/admin/bookings");
  revalidatePath("/admin");

  return {
    ok: true,
    message: `Thank you, ${customer.split(" ")[0]}! Your request (${booking.ref}) at MaMoyo ${location} is in — we'll confirm by email within a few hours.`,
  };
}

/** Self-service: the signed-in user changes their own password. */
export async function changeOwnPassword(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const session = await requireAdmin();
  const current = String(formData.get("current") ?? "");
  const next = String(formData.get("next") ?? "");
  const confirm = String(formData.get("confirm") ?? "");

  // The root "admin" account is authenticated by ADMIN_PASSWORD in the server
  // environment, not a stored hash — it can't be changed from here.
  if (session.username === "admin") {
    return { ok: false, message: "The root admin password is set in the server environment (ADMIN_PASSWORD) and can't be changed here." };
  }
  if (next.length < 8) return { ok: false, message: "Your new password must be at least 8 characters." };
  if (next !== confirm) return { ok: false, message: "The new password and confirmation don't match." };

  const db = await readDb();
  const user = db.users.find((u) => u.username === session.username);
  if (!user) return { ok: false, message: "Your account could not be found. Sign out and back in, then try again." };
  if (!passwordHashMatches(current, user.passwordHash)) {
    return { ok: false, message: "Your current password is incorrect." };
  }

  user.passwordHash = hashPassword(next);
  recordAudit(db, session, "changed own password");
  await writeDb(db);
  return { ok: true, message: "Password updated — use your new password next time you sign in." };
}

export async function updateBookingStatus(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as BookingStatus;
  if (!id || !["Pending", "Confirmed", "Completed", "Cancelled"].includes(status)) return;

  const db = await readDb();
  const booking = db.bookings.find((b) => b.id === id);
  if (!booking || booking.status === status) return;
  recordAudit(db, actor, `booking → ${status}`, booking.ref);

  // Completing a booking logs the treatment into Reports and raises the
  // paperwork: an invoice for the service, plus a receipt + income entry for
  // whatever was paid on the spot (full or partial).
  if (status === "Completed") {
    // Facility-only bookings (jacuzzi, steam room, pool) need no therapist;
    // everything with a hands-on service still does.
    const needsTherapist = bookingNeedsTherapist(booking.items, booking.service);
    if (needsTherapist && !booking.therapist) return;
    const payment = String(formData.get("payment") ?? "Cash") as TreatmentPayment;
    if (!TREATMENT_PAYMENTS.includes(payment)) return;
    const rawPaid = Number(formData.get("amountPaid"));
    const amountPaid = Math.min(
      booking.price,
      Math.max(0, Number.isFinite(rawPaid) ? rawPaid : booking.price)
    );

    if (!db.treatments.some((t) => t.bookingRef === booking.ref)) {
      db.treatments.unshift({
        id: crypto.randomUUID(),
        date: booking.date,
        therapist: booking.therapist ?? "Facility",
        service: booking.service,
        amount: booking.price,
        payment,
        location: booking.location ?? "Kabulonga",
        bookingRef: booking.ref,
        notes: booking.customer,
      });
    }

    // Comps are on the house — no invoice. Everything else gets one.
    if (payment !== "Comp" && booking.price > 0 && !db.invoices.some((i) => i.bookingRef === booking.ref)) {
      const invoice: Invoice = {
        id: crypto.randomUUID(),
        number: nextInvoiceNumber(db),
        customer: booking.customer,
        bookingRef: booking.ref,
        // Carried so the invoice and its receipts can be sent to the guest.
        customerEmail: booking.email || undefined,
        customerPhone: booking.phone || undefined,
        items: buildInvoiceItemsFromBooking(booking),
        issueDate: todayISO(),
        dueDate: addDaysISO(todayISO(), 7),
        status: "Sent",
        location: booking.location ?? "Kabulonga",
        amountPaid: 0,
      };
      db.invoices.unshift(invoice);
      if (amountPaid > 0) applyInvoicePayment(db, invoice, amountPaid, payment);
    }
  }

  booking.status = status;
  await writeDb(db);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/invoices");
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
}

export async function assignBookingTherapist(formData: FormData): Promise<void> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const therapist = String(formData.get("therapist") ?? "").trim();
  if (!id) return;

  const db = await readDb();
  const booking = db.bookings.find((b) => b.id === id);
  if (!booking) return;
  if (therapist && !db.therapists.some((t) => t.active && t.name === therapist)) return;
  const changed = booking.therapist !== (therapist || undefined);
  booking.therapist = therapist || undefined;
  await writeDb(db);

  // Let the therapist know the job is theirs.
  if (changed && booking.therapist) {
    try {
      await alertBooking(booking);
    } catch {
      /* logged by alertBooking */
    }
  }

  revalidatePath("/admin/bookings");
}

export async function updateInvoiceStatus(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as InvoiceStatus;
  // Payments go through recordInvoicePayment; this only moves drafts along.
  if (!id || !["Draft", "Sent", "Overdue"].includes(status)) return;

  const db = await readDb();
  const invoice = db.invoices.find((i) => i.id === id);
  if (!invoice || invoice.status === status || invoice.status === "Paid") return;

  invoice.status = status;
  await writeDb(db);
  revalidatePath("/admin/invoices");
}

export async function recordInvoicePayment(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const amount = Number(formData.get("amount") ?? 0);
  const method = (String(formData.get("method") ?? "Cash") || "Cash") as PaymentMethod;
  if (!id || !(amount > 0)) return;

  const db = await readDb();
  const invoice = db.invoices.find((i) => i.id === id);
  if (!invoice || invoice.status === "Paid") return;

  const due = Math.min(amount, invoiceTotal(invoice) - invoicePaid(invoice));
  const { payments, summary } = readPayments(formData, due);
  applyInvoicePayment(db, invoice, due, summary || method, payments);

  await writeDb(db);
  revalidatePath("/admin/invoices");
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
}

export async function updateChannelIntegrationSetting(formData: FormData): Promise<void> {
  await requireAdmin();
  const provider = String(formData.get("provider") ?? "") as ChannelProviderName;
  const enabled = String(formData.get("enabled") ?? "false") === "true";
  const endpoint = String(formData.get("endpoint") ?? "").trim();
  const apiKey = String(formData.get("apiKey") ?? "").trim();

  if (!["airbnb", "booking.com", "expedia"].includes(provider)) return;

  const db = await readDb();
  const setting = db.channelIntegrations?.find((item) => item.provider === provider);
  if (!setting) return;

  setting.enabled = enabled;
  setting.endpoint = endpoint;
  setting.apiKey = apiKey;
  setting.lastStatus = enabled && !endpoint ? "failed" : setting.lastStatus;
  setting.lastMessage = enabled && !endpoint ? "Endpoint is required when enabled." : setting.lastMessage;

  await writeDb(db);
  revalidatePath("/admin/integrations");
  redirect("/admin/integrations");
}

// ---- Open customer tabs (bar/café running bills) ----

/** The till outlet a line sells from: stock by its inventory category (Bar,
 *  else Spa), anything without a stock id is a café menu item. */
function outletOf(db: DB, itemId?: string): Outlet {
  if (!itemId) return "Café";
  return db.inventory.find((it) => it.id === itemId.replace(/^shot:/, ""))?.category === "Bar" ? "Bar" : "Spa";
}

/** Refuse a sale or bill line from an outlet the user isn't assigned to. */
async function requireOutlets(db: DB, itemIds: (string | undefined)[]): Promise<void> {
  const allowed = await getOutlets();
  const blocked = itemIds.map((id) => outletOf(db, id)).find((o) => !allowed.includes(o));
  if (blocked) throw new Error(`Unauthorized: you aren't assigned to the ${blocked} till.`);
}

function revalidatePos() {
  revalidatePath("/admin/pos");
}

/** Open a new named tab for a customer/table. */
export async function openTab(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";
  if (!name) return;
  const db = await readDb();
  db.openTabs.unshift({
    id: crypto.randomUUID(),
    name,
    location,
    items: [],
    createdBy: actor.username,
    createdAt: new Date().toISOString(),
  });
  await writeDb(db);
  revalidatePos();
}

/** Park the till's current order as an open bill (the "Hold" button). Lines
 *  post parallel description/qty/unitPrice/itemId; an itemId of "shot:<id>"
 *  is a shot poured from that stock item, and an empty one is a café item. */
export async function holdOrder(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const name = String(formData.get("customer") ?? "").trim() || "Walk-in";
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";
  const qtys = formData.getAll("qty").map(Number);
  const prices = formData.getAll("unitPrice").map(Number);
  const ids = formData.getAll("itemId").map(String);
  const items = formData
    .getAll("description")
    .map((d, i) => {
      const raw = ids[i] ?? "";
      return {
        description: String(d).trim(),
        qty: Math.max(1, Math.round(qtys[i] || 1)),
        unitPrice: prices[i],
        itemId: raw.replace(/^shot:/, "") || undefined,
        shot: raw.startsWith("shot:") || undefined,
      };
    })
    .filter((l) => l.description && l.unitPrice >= 0);
  if (items.length === 0) return;
  const db = await readDb();
  await requireOutlets(db, items.map((l) => l.itemId));
  db.openTabs.unshift({
    id: crypto.randomUUID(),
    name,
    location,
    items,
    createdBy: actor.username,
    createdAt: new Date().toISOString(),
  });
  await writeDb(db);
  revalidatePos();
}

/** Add a line to a tab (merges with an identical existing line). */
export async function addTabItem(formData: FormData): Promise<void> {
  await requireAdmin();
  const tabId = String(formData.get("tabId") ?? "");
  const description = String(formData.get("description") ?? "").trim();
  const qty = Math.max(1, Math.round(Number(formData.get("qty") ?? 1)));
  const unitPrice = Number(formData.get("unitPrice") ?? NaN);
  const itemId = String(formData.get("itemId") ?? "").trim() || undefined;
  const shot = String(formData.get("shot") ?? "") === "1";
  if (!tabId || !description || !(unitPrice >= 0)) return;

  const db = await readDb();
  await requireOutlets(db, [itemId]);
  const tab = db.openTabs.find((t) => t.id === tabId);
  if (!tab) return;
  const existing = tab.items.find(
    (i) => i.description === description && i.unitPrice === unitPrice && i.itemId === itemId && Boolean(i.shot) === shot
  );
  if (existing) existing.qty += qty;
  else tab.items.push({ description, qty, unitPrice, itemId, shot: shot || undefined });
  await writeDb(db);
  revalidatePos();
}

/** Set a tab line's quantity (0 removes it). */
export async function setTabItemQty(formData: FormData): Promise<void> {
  await requireAdmin();
  const tabId = String(formData.get("tabId") ?? "");
  const index = Math.round(Number(formData.get("index") ?? -1));
  const qty = Math.round(Number(formData.get("qty") ?? 0));
  const db = await readDb();
  const tab = db.openTabs.find((t) => t.id === tabId);
  if (!tab || index < 0 || index >= tab.items.length) return;
  if (qty <= 0) tab.items.splice(index, 1);
  else tab.items[index].qty = qty;
  await writeDb(db);
  revalidatePos();
}

/** Discard an open tab without charging (a mistake / walk-out). */
export async function closeTab(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const tabId = String(formData.get("tabId") ?? "");
  const db = await readDb();
  const tab = db.openTabs.find((t) => t.id === tabId);
  if (!tab) return;
  db.openTabs = db.openTabs.filter((t) => t.id !== tabId);
  if (tab.items.length > 0) recordAudit(db, actor, "discarded open tab", tab.name);
  await writeDb(db);
  revalidatePos();
}

/** Settle a tab: deduct stock for inventory lines, raise a receipt + income,
 *  close the tab and print the receipt. */
export async function settleTab(formData: FormData): Promise<void> {
  await requireAdmin();
  const tabId = String(formData.get("tabId") ?? "");
  const db = await readDb();
  const tab = db.openTabs.find((t) => t.id === tabId);
  if (!tab || tab.items.length === 0) return;

  const receiptItems: InvoiceItem[] = [];
  const deductions: { item: (typeof db.inventory)[number]; units: number }[] = [];
  for (const line of tab.items) {
    if (line.itemId) {
      const item = db.inventory.find((it) => it.id === line.itemId);
      if (item) {
        if (line.shot && item.shotsPerUnit && item.shotsPerUnit > 0) {
          const shotsInStock = Math.floor(item.quantity * item.shotsPerUnit);
          const sellable = Math.min(line.qty, shotsInStock);
          if (sellable <= 0) continue;
          receiptItems.push({ description: line.description, qty: sellable, unitPrice: line.unitPrice });
          deductions.push({ item, units: sellable / item.shotsPerUnit });
          continue;
        }
        const sellable = Math.min(line.qty, item.quantity);
        if (sellable <= 0) continue;
        receiptItems.push({ description: line.description, qty: sellable, unitPrice: line.unitPrice });
        deductions.push({ item, units: sellable });
        continue;
      }
    }
    receiptItems.push({ description: line.description, qty: line.qty, unitPrice: line.unitPrice });
  }
  if (receiptItems.length === 0) return;

  const total = receiptItems.reduce((sum, i) => sum + i.qty * i.unitPrice, 0);
  const { payments, summary } = readPayments(formData, total);

  for (const { item, units } of deductions) {
    item.quantity = Math.max(0, Math.round((item.quantity - units) * 1000) / 1000);
    item.updatedAt = todayISO();
  }

  const receipt = createCounterReceipt(db, receiptItems, tab.name, summary, tab.location, nextSaleRef(db), "Bar", payments);
  db.openTabs = db.openTabs.filter((t) => t.id !== tabId);
  await writeDb(db);
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/inventory");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/pos");
  revalidatePath("/admin");
  redirect(`/admin/receipts/${receipt.id}/print?auto=1`);
}

export async function createCafeSale(formData: FormData): Promise<void> {
  await requireAdmin();

  const customer = String(formData.get("customer") ?? "").trim() || "Walk-in customer";
  const location = (String(formData.get("location") ?? "Kabulonga") as Location);
  const descriptions = formData.getAll("description").map(String).filter(Boolean);
  const qtys = formData.getAll("qty").map((value) => Number(value));
  const prices = formData.getAll("unitPrice").map((value) => Number(value));

  const items: InvoiceItem[] = descriptions
    .map((description, idx) => ({
      description,
      qty: Number.isFinite(qtys[idx]) && qtys[idx] > 0 ? qtys[idx] : 1,
      unitPrice: Number.isFinite(prices[idx]) && prices[idx] >= 0 ? prices[idx] : 0,
    }))
    .filter((item) => item.description && item.qty > 0 && item.unitPrice >= 0);

  if (items.length === 0) return;

  const total = items.reduce((sum, item) => sum + item.qty * item.unitPrice, 0);
  const { payments, summary } = readPayments(formData, total);

  const db = await readDb();
  await requireOutlets(db, [undefined]);
  const receipt = createCafeReceipt(db, items, customer, summary, location, payments);
  await writeDb(db);
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
  redirect(`/admin/receipts/${receipt.id}/print?auto=1`);
}

/**
 * Sell products from inventory over the counter: validates stock, decrements it,
 * records the sale as income and prints a receipt. Accepts split payments.
 */
export async function createProductSale(formData: FormData): Promise<void> {
  await requireAdmin();

  const customer = String(formData.get("customer") ?? "").trim() || "Walk-in customer";
  const location = String(formData.get("location") ?? "Kabulonga") as Location;
  const ids = formData.getAll("itemId").map(String);
  const qtys = formData.getAll("qty").map((value) => Number(value));

  const db = await readDb();
  await requireOutlets(db, ids);

  // A line is either a whole unit or, when the id is "shot:<itemId>", one or
  // more shots poured from that item's stock (deducts a fraction of a unit).
  const lines: {
    item: (typeof db.inventory)[number];
    qty: number;
    unitPrice: number;
    description: string;
    deductUnits: number;
  }[] = [];
  for (let i = 0; i < ids.length; i++) {
    const raw = ids[i];
    const qty = Number.isFinite(qtys[i]) && qtys[i] > 0 ? Math.round(qtys[i]) : 0;
    if (qty <= 0) continue;

    if (raw.startsWith("shot:")) {
      const item = db.inventory.find((it) => it.id === raw.slice(5));
      if (!item || !item.shotPrice || item.shotPrice <= 0 || !item.shotsPerUnit || item.shotsPerUnit <= 0) continue;
      const shotsInStock = Math.floor(item.quantity * item.shotsPerUnit);
      const sellable = Math.min(qty, shotsInStock);
      if (sellable <= 0) continue;
      lines.push({
        item,
        qty: sellable,
        unitPrice: item.shotPrice,
        description: `${item.name} (shot)`,
        deductUnits: sellable / item.shotsPerUnit,
      });
    } else {
      const item = db.inventory.find((it) => it.id === raw);
      if (!item || !item.retailPrice || item.retailPrice <= 0) continue;
      const sellable = Math.min(qty, item.quantity);
      if (sellable <= 0) continue;
      lines.push({
        item,
        qty: sellable,
        unitPrice: item.retailPrice,
        description: `${item.name}${item.brand ? ` — ${item.brand}` : ""}`,
        deductUnits: sellable,
      });
    }
  }

  if (lines.length === 0) return;

  const items: InvoiceItem[] = lines.map(({ description, qty, unitPrice }) => ({
    description,
    qty,
    unitPrice,
  }));
  const total = items.reduce((sum, item) => sum + item.qty * item.unitPrice, 0);
  const { payments, summary } = readPayments(formData, total);

  // Decrement stock now that the sale is confirmed.
  for (const { item, deductUnits } of lines) {
    item.quantity = Math.max(0, Math.round((item.quantity - deductUnits) * 1000) / 1000);
    item.updatedAt = todayISO();
  }

  const receipt = createCounterReceipt(db, items, customer, summary, location, nextProductRef(db), "Retail products", payments);
  await writeDb(db);
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/inventory");
  revalidatePath("/admin/finance");
  revalidatePath("/admin/daysheet");
  revalidatePath("/admin");
  redirect(`/admin/receipts/${receipt.id}/print?auto=1`);
}

/**
 * Log a treatment done by a therapist (e.g. a walk-in), feeding the daily and
 * monthly reports. Bookings still log their own treatment on completion.
 */
export async function logTreatment(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireAdmin();
  const therapist = String(formData.get("therapist") ?? "").trim();
  const service = String(formData.get("service") ?? "").trim();
  const amount = Number(formData.get("amount") ?? 0);
  const payment = String(formData.get("payment") ?? "Cash") as TreatmentPayment;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("date"))) ? String(formData.get("date")) : todayISO();
  const location = String(formData.get("location") ?? "Kabulonga") as Location;
  const notes = String(formData.get("notes") ?? "").trim();

  if (!therapist || !service || !(amount > 0)) {
    return { ok: false, message: "Please choose a therapist and enter the service and amount." };
  }
  if (!TREATMENT_PAYMENTS.includes(payment)) {
    return { ok: false, message: "Pick a valid payment method." };
  }

  const db = await readDb();
  if (!db.therapists.some((t) => t.name === therapist)) {
    return { ok: false, message: "That therapist isn't on the team list." };
  }
  db.treatments.unshift({
    id: crypto.randomUUID(),
    date,
    therapist,
    service,
    amount,
    payment,
    location,
    notes: notes || undefined,
  });
  // A logged treatment is money in — mirror it into the finance ledger.
  db.transactions.unshift({
    id: crypto.randomUUID(),
    date,
    type: "Income",
    category: "Spa services",
    description: `${service} — ${therapist}${payment === "Comp" ? " (comp)" : ""}`,
    amount: payment === "Comp" ? 0 : amount,
  });
  await writeDb(db);
  revalidatePath("/admin/daysheet");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
  return { ok: true, message: `Logged ${service} for ${therapist} (${formatMoney(amount)}).` };
}

/** Record a business expense. Flows into the finance ledger like any outgoing. */
export async function addExpense(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const category = String(formData.get("category") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const amount = Number(formData.get("amount") ?? 0);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("date"))) ? String(formData.get("date")) : todayISO();
  const method = String(formData.get("method") ?? "").trim();
  const pop = String(formData.get("pop") ?? "");

  if (!category || !description || !(amount > 0)) {
    return { ok: false, message: "Please provide a category, description and a positive amount." };
  }

  const popId = await maybeSavePop(pop);

  const db = await readDb();
  db.transactions.unshift({
    id: crypto.randomUUID(),
    date,
    type: "Expense",
    category,
    description: method ? `${description} (${method})` : description,
    amount,
    popId,
  });
  await writeDb(db);
  revalidatePath("/admin/expenses");
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
  return {
    ok: true,
    message: `Expense of ${formatMoney(amount)} recorded under ${category}${popId ? " with proof of payment" : ""}.`,
  };
}

/** Validate and persist a proof-of-payment data URL; returns its id, or undefined. */
async function maybeSavePop(pop: string): Promise<string | undefined> {
  if (!pop) return undefined;
  // Only accept reasonably-sized image/PDF data URLs (~4MB of base64 ≈ 3MB file).
  if (!/^data:(image\/[a-z.+-]+|application\/pdf);base64,/i.test(pop)) return undefined;
  if (pop.length > 4_200_000) return undefined;
  const id = crypto.randomUUID();
  await savePop(id, pop);
  return id;
}

/** Attach (or replace) a proof-of-payment on an existing expense. */
export async function attachExpensePop(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const pop = String(formData.get("pop") ?? "");
  const popId = await maybeSavePop(pop);
  if (!id || !popId) return;

  const db = await readDb();
  const tx = db.transactions.find((t) => t.id === id && t.type === "Expense");
  if (!tx) return;
  tx.popId = popId;
  await writeDb(db);
  revalidatePath("/admin/expenses");
}

// ---------- Tips (tracked apart from house revenue) ----------

export async function logTip(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireAdmin();
  const therapist = String(formData.get("therapist") ?? "").trim();
  const amount = Number(formData.get("amount") ?? 0);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("date"))) ? String(formData.get("date")) : todayISO();
  const method = String(formData.get("method") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();
  const location = String(formData.get("location") ?? "Kabulonga") as Location;

  if (!therapist || !(amount > 0)) {
    return { ok: false, message: "Choose a therapist and enter a tip amount." };
  }

  const db = await readDb();
  if (!db.therapists.some((t) => t.name === therapist)) {
    return { ok: false, message: "That therapist isn't on the team list." };
  }
  db.tips.unshift({
    id: crypto.randomUUID(),
    date,
    therapist,
    amount,
    method: method || undefined,
    note: note || undefined,
    location,
    createdAt: todayISO(),
  });
  await writeDb(db);
  revalidatePath("/admin/daysheet");
  revalidatePath("/admin/reports");
  return { ok: true, message: `Recorded a ${formatMoney(amount)} tip for ${therapist}.` };
}

export async function deleteTip(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const db = await readDb();
  const before = db.tips.length;
  db.tips = db.tips.filter((t) => t.id !== id);
  if (db.tips.length !== before) {
    await writeDb(db);
    revalidatePath("/admin/daysheet");
  }
}

// ---------- Quotations ----------

function nextQuotationNumber(db: DB): string {
  const year = todayISO().slice(0, 4);
  const max = (db.quotations ?? []).reduce((m, q) => {
    const n = Number(q.number.split("-").pop());
    return Number.isFinite(n) && n > m ? n : m;
  }, 0);
  return `QUO-${year}-${String(max + 1).padStart(4, "0")}`;
}

/** Pull repeated description/qty/unitPrice fields into invoice line items. */
function readLineItems(formData: FormData): InvoiceItem[] {
  const descriptions = formData.getAll("description").map(String);
  const qtys = formData.getAll("qty").map((v) => Number(v));
  const prices = formData.getAll("unitPrice").map((v) => Number(v));
  return descriptions
    .map((description, i) => ({
      description: description.trim(),
      qty: Number.isFinite(qtys[i]) && qtys[i] > 0 ? qtys[i] : 1,
      unitPrice: Number.isFinite(prices[i]) && prices[i] >= 0 ? prices[i] : 0,
    }))
    .filter((item) => item.description && item.qty > 0 && item.unitPrice >= 0);
}

export async function createQuotation(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const customer = String(formData.get("customer") ?? "").trim();
  const customerEmail = String(formData.get("customerEmail") ?? "").trim();
  const customerPhone = String(formData.get("customerPhone") ?? "").trim();
  const location = String(formData.get("location") ?? "Kabulonga") as Location;
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("issueDate"))) ? String(formData.get("issueDate")) : todayISO();
  const validUntil = /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("validUntil"))) ? String(formData.get("validUntil")) : addDaysISO(todayISO(), 30);
  const notes = String(formData.get("notes") ?? "").trim();
  const items = readLineItems(formData);

  if (!customer) return { ok: false, message: "Enter the client's name." };
  if (items.length === 0) return { ok: false, message: "Add at least one line item with a description and price." };

  const db = await readDb();
  const quotation: Quotation = {
    id: crypto.randomUUID(),
    number: nextQuotationNumber(db),
    customer,
    customerEmail: customerEmail || undefined,
    customerPhone: customerPhone || undefined,
    items,
    issueDate,
    validUntil,
    status: "Draft",
    location,
    notes: notes || undefined,
    createdAt: todayISO(),
  };
  db.quotations.unshift(quotation);
  await writeDb(db);
  revalidatePath("/admin/quotations");
  return { ok: true, message: `Quotation ${quotation.number} created for ${customer}.` };
}

export async function updateQuotationStatus(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as QuotationStatus;
  if (!id || !["Draft", "Sent", "Accepted", "Declined", "Expired"].includes(status)) return;

  const db = await readDb();
  const quotation = db.quotations.find((q) => q.id === id);
  if (!quotation || quotation.status === "Converted") return;
  quotation.status = status;
  await writeDb(db);
  revalidatePath("/admin/quotations");
}

/** Turn an accepted quotation into a sent invoice. */
export async function convertQuotationToInvoice(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");

  const db = await readDb();
  const quotation = db.quotations.find((q) => q.id === id);
  if (!quotation || quotation.status === "Converted") return;

  const number = nextInvoiceNumber(db);
  db.invoices.unshift({
    id: crypto.randomUUID(),
    number,
    customer: quotation.customer,
    items: quotation.items,
    issueDate: todayISO(),
    dueDate: addDaysISO(todayISO(), 14),
    status: "Sent",
    location: quotation.location,
    customerEmail: quotation.customerEmail,
    customerPhone: quotation.customerPhone,
  });
  quotation.status = "Converted";
  quotation.convertedInvoice = number;
  await writeDb(db);
  revalidatePath("/admin/quotations");
  revalidatePath("/admin/invoices");
  redirect("/admin/invoices");
}

export async function deleteQuotation(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const db = await readDb();
  const before = db.quotations.length;
  db.quotations = db.quotations.filter((q) => q.id !== id);
  if (db.quotations.length !== before) {
    await writeDb(db);
    revalidatePath("/admin/quotations");
  }
}

// ---------- Chef: café menu + recipes ----------

function revalidateChef() {
  revalidatePath("/admin/chef");
  revalidatePath("/admin/pos");
}

/** One-time: seed the editable café menu from the built-in menu so the chef
 *  starts from the current offering instead of a blank slate. */
export async function importCafeMenu(): Promise<void> {
  await requireModule("chef");
  const db = await readDb();
  // Add the built-in café items, skipping any already on the menu (by name), so
  // it can be run even when the menu has items — never overwrites existing ones.
  const have = new Set(db.cafeMenuItems.map((m) => m.name.toLowerCase()));
  const now = todayISO();
  let added = false;
  for (const section of cafeMenu) {
    for (const item of section.items) {
      if (have.has(item.name.toLowerCase())) continue;
      db.cafeMenuItems.push({
        id: crypto.randomUUID(),
        section: section.title,
        name: item.name,
        description: item.description,
        price: item.price,
        available: true,
        createdAt: now,
      });
      have.add(item.name.toLowerCase());
      added = true;
    }
  }
  if (added) {
    await writeDb(db);
    revalidateChef();
  }
}

export async function addCafeMenuItem(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireModule("chef");
  const section = String(formData.get("section") ?? "").trim() || "Other";
  const name = String(formData.get("name") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const price = Number(formData.get("price") ?? 0);

  if (!name || !(price >= 0)) {
    return { ok: false, message: "Give the item a name and a price." };
  }

  const db = await readDb();
  db.cafeMenuItems.push({
    id: crypto.randomUUID(),
    section,
    name,
    description: description || undefined,
    price: Math.round(price * 100) / 100,
    available: true,
    createdAt: todayISO(),
  });
  await writeDb(db);
  revalidateChef();
  return { ok: true, message: `Added “${name}” to ${section}.` };
}

/** Promote a recipe to the café menu as a sellable item at an owner-set price.
 *  The recipe stays in the recipe book; this creates a linked till item. */
export async function addRecipeToMenu(formData: FormData): Promise<void> {
  await requireModule("chef");
  const id = String(formData.get("id") ?? "");
  const price = Number(formData.get("price") ?? NaN);
  const section = String(formData.get("section") ?? "").trim();
  if (!id || !(price > 0)) return;

  const db = await readDb();
  const recipe = db.recipes.find((r) => r.id === id);
  if (!recipe) return;
  // Don't create a duplicate till item for the same dish.
  if (db.cafeMenuItems.some((m) => m.name.toLowerCase() === recipe.name.toLowerCase())) return;

  db.cafeMenuItems.push({
    id: crypto.randomUUID(),
    section: section || recipe.category || "Kitchen",
    name: recipe.name,
    description: recipe.category || undefined,
    price: Math.round(price * 100) / 100,
    available: true,
    createdAt: todayISO(),
  });
  await writeDb(db);
  revalidateChef();
}

export async function updateCafeMenuItem(formData: FormData): Promise<void> {
  await requireModule("chef");
  const id = String(formData.get("id") ?? "");
  const db = await readDb();
  const item = db.cafeMenuItems.find((m) => m.id === id);
  if (!item) return;

  // Availability toggle …
  const toggle = String(formData.get("toggle") ?? "");
  if (toggle === "available") {
    item.available = !item.available;
    await writeDb(db);
    revalidateChef();
    return;
  }
  // … or a field edit.
  const price = Number(formData.get("price") ?? NaN);
  if (Number.isFinite(price) && price >= 0) item.price = Math.round(price * 100) / 100;
  const section = String(formData.get("section") ?? "").trim();
  if (section) item.section = section;
  const description = formData.get("description");
  if (description !== null) {
    const d = String(description).trim();
    item.description = d || undefined;
  }
  await writeDb(db);
  revalidateChef();
}

export async function deleteCafeMenuItem(formData: FormData): Promise<void> {
  await requireModule("chef");
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const db = await readDb();
  const before = db.cafeMenuItems.length;
  db.cafeMenuItems = db.cafeMenuItems.filter((m) => m.id !== id);
  if (db.cafeMenuItems.length !== before) {
    await writeDb(db);
    revalidateChef();
  }
}

/** Persist a drag-arranged café menu: section order + each item's position. */
export async function saveCafeMenuArrangement(
  groups: { section: string; ids: string[] }[]
): Promise<void> {
  await requireModule("menu");
  if (!Array.isArray(groups) || groups.length === 0) return;

  const db = await readDb();
  db.cafeMenuOrder = groups.map((g) => String(g.section));
  for (const g of groups) {
    (g.ids ?? []).forEach((id, idx) => {
      const item = db.cafeMenuItems.find((m) => m.id === id);
      if (item) {
        item.sort = idx;
        item.section = g.section; // supports moving an item between sections
      }
    });
  }
  await writeDb(db);
  revalidateChef();
  revalidatePath("/admin/menu");
  revalidatePath("/cafe/menu");
}

export interface RecipeExtractResult {
  ok: boolean;
  message: string;
  recipes?: ParsedRecipe[];
}

/** Read an uploaded recipe PDF and return the recipes it contains (not saved).
 *  Extraction runs in the Node runtime via unpdf, dynamically imported so it
 *  stays out of the common bundle. */
export async function extractRecipesFromPdf(
  _prev: RecipeExtractResult | null,
  formData: FormData
): Promise<RecipeExtractResult> {
  await requireModule("chef");
  const file = formData.get("pdf") as File | null;
  if (!file || typeof file.arrayBuffer !== "function" || file.size === 0) {
    return { ok: false, message: "Choose a PDF file to import." };
  }
  if (file.size > 12 * 1024 * 1024) {
    return { ok: false, message: "That PDF is too large — 12 MB maximum." };
  }

  let text = "";
  try {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(await file.arrayBuffer()));
    text = (await extractText(pdf, { mergePages: true })).text;
  } catch {
    return { ok: false, message: "Couldn't read that PDF. Make sure it's a text PDF, not a scanned image." };
  }

  const recipes = parseRecipesFromText(text);
  if (recipes.length === 0) {
    return {
      ok: false,
      message:
        "No recipes found. This reads AZURE-style technical fiches best (an Ingredient / Quantity table per recipe). You can still add recipes manually.",
    };
  }
  return {
    ok: true,
    message: `Found ${recipes.length} recipe${recipes.length === 1 ? "" : "s"} — review and add the ones you want.`,
    recipes,
  };
}

/** Save recipes the user confirmed from a PDF import into the recipe book. */
export async function importParsedRecipes(recipesJson: string): Promise<ActionResult> {
  const actor = await requireModule("chef");
  let parsed: ParsedRecipe[];
  try {
    parsed = JSON.parse(recipesJson);
  } catch {
    return { ok: false, message: "Could not read the selected recipes." };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, message: "Select at least one recipe to add." };
  }

  const db = await readDb();
  const have = new Set(db.recipes.map((r) => r.name.toLowerCase()));
  let added = 0;
  let skipped = 0;
  for (const r of parsed) {
    const name = String(r?.name ?? "").trim();
    const ingredients = Array.isArray(r?.ingredients)
      ? r.ingredients
          .filter((i) => i && i.name)
          .map((i) => ({
            name: String(i.name).trim(),
            qty: i.qty ? String(i.qty) : undefined,
            unit: i.unit ? String(i.unit) : undefined,
          }))
      : [];
    if (!name || ingredients.length === 0 || have.has(name.toLowerCase())) {
      skipped++;
      continue;
    }
    have.add(name.toLowerCase());
    db.recipes.unshift({
      id: crypto.randomUUID(),
      name,
      category: r.category ? String(r.category) : undefined,
      yield: r.yield ? String(r.yield) : undefined,
      ingredients,
      method: r.method ? String(r.method) : undefined,
      notes: r.notes ? String(r.notes) : undefined,
      createdAt: todayISO(),
    });
    added++;
  }

  if (added > 0) {
    recordAudit(db, actor, `imported ${added} recipe(s) from PDF`);
    await writeDb(db);
    revalidatePath("/admin/chef");
  }
  return {
    ok: added > 0,
    message:
      added > 0
        ? `Added ${added} recipe${added === 1 ? "" : "s"}${skipped ? ` (${skipped} skipped — already in the book or incomplete)` : ""}.`
        : "Nothing added — those recipes are already in the book.",
  };
}

/** Read the shared recipe form fields (name, category, yield, method, notes,
 *  ingredient rows) from a FormData. */
function readRecipeForm(formData: FormData) {
  const names = formData.getAll("ingredientName").map((v) => String(v).trim());
  const qtys = formData.getAll("ingredientQty").map((v) => String(v).trim());
  const units = formData.getAll("ingredientUnit").map((v) => String(v).trim());
  const ingredients: RecipeIngredient[] = names
    .map((n, i) => ({ name: n, qty: qtys[i] || undefined, unit: units[i] || undefined }))
    .filter((ing) => ing.name);
  return {
    name: String(formData.get("name") ?? "").trim(),
    category: String(formData.get("category") ?? "").trim(),
    yieldText: String(formData.get("yield") ?? "").trim(),
    method: String(formData.get("method") ?? "").trim(),
    notes: String(formData.get("notes") ?? "").trim(),
    ingredients,
  };
}

/** Edit an existing recipe in place. */
export async function updateRecipe(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const actor = await requireModule("chef");
  const id = String(formData.get("id") ?? "");
  const { name, category, yieldText, method, notes, ingredients } = readRecipeForm(formData);
  if (!id) return { ok: false, message: "Recipe not found." };
  if (!name) return { ok: false, message: "Give the recipe a name." };
  if (ingredients.length === 0) return { ok: false, message: "Add at least one ingredient." };

  const db = await readDb();
  const recipe = db.recipes.find((r) => r.id === id);
  if (!recipe) return { ok: false, message: "Recipe not found." };
  recipe.name = name;
  recipe.category = category || undefined;
  recipe.yield = yieldText || undefined;
  recipe.ingredients = ingredients;
  recipe.method = method || undefined;
  recipe.notes = notes || undefined;
  recordAudit(db, actor, "edited recipe", name);
  await writeDb(db);
  revalidatePath("/admin/chef");
  return { ok: true, message: `Recipe “${name}” updated.` };
}

export async function addRecipe(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireModule("chef");
  const { name, category, yieldText, method, notes, ingredients } = readRecipeForm(formData);

  if (!name) return { ok: false, message: "Give the recipe a name." };
  if (ingredients.length === 0) return { ok: false, message: "Add at least one ingredient." };

  const db = await readDb();
  db.recipes.unshift({
    id: crypto.randomUUID(),
    name,
    category: category || undefined,
    yield: yieldText || undefined,
    ingredients,
    method: method || undefined,
    notes: notes || undefined,
    createdAt: todayISO(),
  });
  await writeDb(db);
  revalidatePath("/admin/chef");
  return { ok: true, message: `Recipe “${name}” saved.` };
}

export async function deleteRecipe(formData: FormData): Promise<void> {
  await requireModule("chef");
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const db = await readDb();
  const before = db.recipes.length;
  db.recipes = db.recipes.filter((r) => r.id !== id);
  if (db.recipes.length !== before) {
    await writeDb(db);
    revalidatePath("/admin/chef");
  }
}

// ---------- Work sheet (therapist roster) ----------

export async function addWorkShift(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const date = String(formData.get("date") ?? "");
  const therapist = String(formData.get("therapist") ?? "").trim();
  const location = String(formData.get("location") ?? "Kabulonga") as Location;
  const note = String(formData.get("note") ?? "").trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, message: "Pick a valid date." };
  if (!therapist) return { ok: false, message: "Choose a therapist." };
  if (!LOCATIONS.includes(location)) return { ok: false, message: "Pick a location." };

  const db = await readDb();
  if (!db.therapists.some((t) => t.name === therapist)) {
    return { ok: false, message: "That therapist isn't on the team list." };
  }
  // Avoid duplicate therapist+date+location rows.
  if (db.workShifts.some((s) => s.date === date && s.therapist === therapist && s.location === location)) {
    return { ok: false, message: `${therapist} is already rostered at ${location} that day.` };
  }
  db.workShifts.push({
    id: crypto.randomUUID(),
    date,
    therapist,
    location,
    note: note || undefined,
    createdAt: todayISO(),
  });
  await writeDb(db);
  revalidatePath("/admin/worksheet");
  return { ok: true, message: `${therapist} rostered at ${location} on ${formatDate(date)}.` };
}

export async function deleteWorkShift(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const db = await readDb();
  const before = db.workShifts.length;
  db.workShifts = db.workShifts.filter((s) => s.id !== id);
  if (db.workShifts.length !== before) {
    await writeDb(db);
    revalidatePath("/admin/worksheet");
  }
}

// Intentionally public: this backs the customer-facing stay request form.
export async function createStayBooking(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  if (!(await allow("stay", LIMITS.publicForm.limit, LIMITS.publicForm.windowSeconds))) {
    return { ok: false, message: "You have sent several stay requests already. Please wait a few minutes, or WhatsApp us if it is urgent." };
  }

  const suiteId = String(formData.get("suiteId") ?? "");
  const guest = String(formData.get("guest") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const checkIn = String(formData.get("checkIn") ?? "");
  const checkOut = String(formData.get("checkOut") ?? "");
  const guests = Number(formData.get("guests") ?? 1);
  const notes = String(formData.get("notes") ?? "").trim();

  const suite = suites.find((s) => s.id === suiteId);
  if (!suite) {
    return { ok: false, message: "Please choose one of our four studios." };
  }
  if (!guest || !email || !phone || !checkIn || !checkOut) {
    return { ok: false, message: "Please fill in your name, phone, email and your check-in and check-out dates." };
  }
  if (!isPhone(phone)) {
    return { ok: false, message: "That phone number looks too short — please include the full number." };
  }
  if (checkIn < todayISO()) {
    return { ok: false, message: "Check-in can't be in the past — pick today or later." };
  }
  if (checkOut <= checkIn) {
    return { ok: false, message: "Check-out must be after check-in." };
  }
  if (!(guests >= 1 && guests <= suite.sleeps)) {
    return { ok: false, message: `${suite.name} sleeps up to ${suite.sleeps} guests.` };
  }

  const db = await readDb();
  const conflict = db.stays.find(
    (s) =>
      s.suiteId === suiteId &&
      s.status !== "Cancelled" &&
      staysOverlap(checkIn, checkOut, s.checkIn, s.checkOut)
  );
  if (conflict) {
    return {
      ok: false,
      message: `${suite.name} is already booked ${formatDate(conflict.checkIn)} – ${formatDate(conflict.checkOut)}. Try different dates or another studio.`,
    };
  }

  const nights = Math.round(
    (Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000
  );
  const maxRef = db.stays.reduce((max, s) => {
    const n = Number(s.ref.replace("ST-", ""));
    return Number.isFinite(n) && n > max ? n : max;
  }, 3000);

  const stay: StayBooking = {
    id: crypto.randomUUID(),
    ref: `ST-${maxRef + 1}`,
    suiteId,
    guest,
    email,
    phone,
    checkIn,
    checkOut,
    guests,
    nights,
    total: nights * suite.ratePerNight,
    status: "Pending",
    notes: notes || undefined,
    createdAt: todayISO(),
    currency: "USD",
  };

  db.stays.unshift(stay);
  // Confirm the request to the guest by email (no-op if email is off).
  try {
    await sendEmail(db, email, stayConfirmation(stay, suite.name), { kind: "confirmation", reference: stay.ref });
  } catch {
    // sendEmail never throws; the stay must still save regardless.
  }
  // The suites are at Kabulonga, so that branch's number gets the alert.
  await whatsappAlert(db, "Kabulonga", "stay-alert", stay.ref, {
    what: `stay request ${stay.ref}`,
    details: `${suite.name}, ${checkIn} to ${checkOut}, ${guests} ${guests === 1 ? "guest" : "guests"}`,
    guest,
    phone,
  });
  await writeDb(db);
  revalidatePath("/suites");
  revalidatePath("/admin/stays");

  const channelResults = await syncStayToChannels(stay, suite.name, suite.id);
  const channelSummary = channelResults
    .filter((result) => result.status !== "disabled")
    .map((result) => `${result.provider}: ${result.status}`)
    .join(", ");

  return {
    ok: true,
    message: `Thank you, ${guest.split(" ")[0]}! ${suite.name} is held for ${formatDate(checkIn)} – ${formatDate(checkOut)} (${nights} ${nights === 1 ? "night" : "nights"}, $${stay.total.toLocaleString()}). Request ${stay.ref} — we'll confirm by email shortly.${channelSummary ? ` Channel sync: ${channelSummary}.` : ""}`,
  };
}

// Admin walk-in / phone stay — mirrors createStayBooking but confirms on the
// spot and doesn't require an email.
export async function createAdminStay(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireAdmin();
  const suiteId = String(formData.get("suiteId") ?? "");
  const guest = String(formData.get("guest") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const checkIn = String(formData.get("checkIn") ?? "");
  const checkOut = String(formData.get("checkOut") ?? "");
  const guests = Number(formData.get("guests") ?? 1);
  const notes = String(formData.get("notes") ?? "").trim();

  const suite = suites.find((s) => s.id === suiteId);
  if (!suite) return { ok: false, message: "Please choose one of the four studios." };
  if (!guest || !checkIn || !checkOut) {
    return { ok: false, message: "Please fill in the guest name and the check-in and check-out dates." };
  }
  if (checkOut <= checkIn) {
    return { ok: false, message: "Check-out must be after check-in." };
  }
  if (!(guests >= 1 && guests <= suite.sleeps)) {
    return { ok: false, message: `${suite.name} sleeps up to ${suite.sleeps} guests.` };
  }

  const db = await readDb();
  const conflict = db.stays.find(
    (s) =>
      s.suiteId === suiteId &&
      s.status !== "Cancelled" &&
      staysOverlap(checkIn, checkOut, s.checkIn, s.checkOut)
  );
  if (conflict) {
    return {
      ok: false,
      message: `${suite.name} is already booked ${formatDate(conflict.checkIn)} – ${formatDate(conflict.checkOut)}. Try different dates or another studio.`,
    };
  }

  const nights = Math.round(
    (Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000
  );
  const maxRef = db.stays.reduce((max, s) => {
    const n = Number(s.ref.replace("ST-", ""));
    return Number.isFinite(n) && n > max ? n : max;
  }, 3000);

  db.stays.unshift({
    id: crypto.randomUUID(),
    ref: `ST-${maxRef + 1}`,
    suiteId,
    guest,
    email,
    phone,
    checkIn,
    checkOut,
    guests,
    nights,
    total: nights * suite.ratePerNight,
    status: "Confirmed",
    notes: notes ? `Walk-in — ${notes}` : "Walk-in",
    createdAt: todayISO(),
    currency: "USD",
  });
  await writeDb(db);
  revalidatePath("/admin/stays");
  revalidatePath("/admin/calendar");

  return {
    ok: true,
    message: `${suite.name} confirmed for ${guest} — ${formatDate(checkIn)} to ${formatDate(checkOut)} (${nights} ${nights === 1 ? "night" : "nights"}, $${(nights * suite.ratePerNight).toLocaleString()}).`,
  };
}

export async function updateStayStatus(formData: FormData): Promise<void> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as StayStatus;
  if (!id || !["Pending", "Confirmed", "CheckedIn", "CheckedOut", "Cancelled"].includes(status)) return;

  const db = await readDb();
  const stay = db.stays.find((s) => s.id === id);
  if (!stay) return;
  stay.status = status;
  // Checking a guest in (or out) realises the stay revenue: raise the invoice,
  // receipt and income entry. Idempotent on the stay ref, so re-checkout is safe.
  settleStayIncome(db, stay);
  await writeDb(db);
  revalidatePath("/admin/stays");
  revalidatePath("/suites");
  revalidatePath("/admin/invoices");
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
}

// Treatments are only created by completing bookings (walk-ins get an admin
// booking first), so revenue always traces back to a booking and a therapist.

export async function createAdminBooking(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireAdmin();
  const customer = String(formData.get("customer") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const date = String(formData.get("date") ?? "").trim();
  const time = String(formData.get("time") ?? "").trim();
  const discount = Number(formData.get("discount") ?? 0);
  const therapist = String(formData.get("therapist") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";
  const parsed = readBookingItems(formData);

  if (!customer || !parsed || !date || !time) {
    return { ok: false, message: "Please fill in guest name, at least one service or product, date and time." };
  }
  if (!(discount >= 0)) {
    return { ok: false, message: "Discount must be zero or more." };
  }

  const db = await readDb();
  if (therapist && !db.therapists.some((t) => t.active && t.name === therapist)) {
    return { ok: false, message: "That therapist isn't active — pick another." };
  }
  const maxRef = db.bookings.reduce((max, b) => {
    const n = Number(b.ref.replace("MS-", ""));
    return Number.isFinite(n) && n > max ? n : max;
  }, 1000);

  const price = Math.max(0, parsed.price - Math.min(parsed.price, discount));
  const discountNote = discount > 0 ? `Discount K${discount.toLocaleString("en-ZM")}` : "";
  const bookingNotes = ["Walk-in", discountNote, notes].filter(Boolean).join(" — ");

  const booking: Booking = {
    id: crypto.randomUUID(),
    ref: `MS-${maxRef + 1}`,
    customer,
    email,
    phone,
    service: parsed.service,
    items: parsed.items,
    date,
    time,
    durationMin: parsed.durationMin,
    price,
    status: "Confirmed",
    location,
    therapist: therapist || undefined,
    notes: bookingNotes,
    createdAt: todayISO(),
  };

  db.bookings.unshift(booking);
  await writeDb(db);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin");
  return { ok: true, message: `Booking ${booking.ref} created for ${customer} — complete it after the treatment to log the revenue.` };
}

export async function updateAdminBooking(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const returnTo = String(formData.get("returnTo") ?? "/admin/bookings");
  const customer = String(formData.get("customer") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const date = String(formData.get("date") ?? "").trim();
  const time = String(formData.get("time") ?? "").trim();
  const discount = Number(formData.get("discount") ?? 0);
  const therapist = String(formData.get("therapist") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";
  const parsed = readBookingItems(formData);

  if (!id || !customer || !parsed || !date || !time || !(discount >= 0)) {
    return;
  }

  const db = await readDb();
  const booking = db.bookings.find((b) => b.id === id);
  if (!booking) return;
  // Completed bookings are editable for corrections regardless of date; open
  // ones keep the future-only rule.
  const isCompleted = booking.status === "Completed";
  if (!isCompleted && !canEditBooking(booking)) return;
  if (!isCompleted && bookingStartsAt({ date, time }).getTime() <= Date.now()) return;
  if (!isCompleted && therapist && !db.therapists.some((t) => t.active && t.name === therapist)) return;

  const price = Math.max(0, parsed.price - Math.min(parsed.price, discount));
  const discountNote = discount > 0 ? `Discount K${discount.toLocaleString("en-ZM")}` : "";
  const cleanedNotes = notes
    .replace(/(^| — )Discount K[\d,]+/g, "")
    .replace(/^Walk-in( — )?/, "")
    .trim();
  const bookingNotes = ["Walk-in", discountNote, cleanedNotes].filter(Boolean).join(" — ");

  booking.customer = customer;
  booking.phone = phone;
  booking.email = email;
  booking.service = parsed.service;
  booking.items = parsed.items;
  booking.date = date;
  booking.time = time;
  booking.durationMin = parsed.durationMin;
  booking.price = price;
  booking.location = location;
  booking.therapist = therapist || undefined;
  booking.notes = bookingNotes;

  // Keep the logged treatment (Reports source) in step with a corrected
  // completed booking. Invoices/receipts are payment records — to correct
  // billed amounts, delete the booking and re-create it.
  if (isCompleted) {
    const tr = db.treatments.find((t) => t.bookingRef === booking.ref);
    if (tr) {
      tr.service = booking.service;
      tr.amount = booking.price;
      tr.date = booking.date;
      tr.location = booking.location ?? tr.location;
      if (booking.therapist) tr.therapist = booking.therapist;
    }
  }

  recordAudit(db, actor, isCompleted ? "edited completed booking" : "edited booking", booking.ref);
  await writeDb(db);
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/reports");
  revalidatePath("/admin");
  redirect(returnTo.startsWith("/admin/bookings") ? returnTo : "/admin/bookings");
}

/**
 * Delete a booking and cascade its paperwork — the logged treatment, the
 * invoice raised on completion, that invoice's receipts and the income
 * transactions — so Reports and Finance stay correct. Owner/Manager only.
 */
export async function deleteBooking(formData: FormData): Promise<void> {
  const actor = await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  if (!id) return;

  const db = await readDb();
  const booking = db.bookings.find((b) => b.id === id);
  if (!booking) return;
  const ref = booking.ref;
  recordAudit(db, actor, "deleted booking", ref);
  const invoiceNumbers = db.invoices.filter((i) => i.bookingRef === ref).map((i) => i.number);

  db.bookings = db.bookings.filter((b) => b.id !== id);
  db.treatments = db.treatments.filter((t) => t.bookingRef !== ref);
  db.invoices = db.invoices.filter((i) => i.bookingRef !== ref);
  db.receipts = db.receipts.filter((r) => !invoiceNumbers.includes(r.invoiceNumber));
  // Income entries name their invoice number in the description.
  db.transactions = db.transactions.filter((t) => !invoiceNumbers.some((n) => t.description.includes(n)));

  await writeDb(db);
  for (const p of ["/admin/bookings", "/admin/reports", "/admin/invoices", "/admin/receipts", "/admin/finance", "/admin"]) {
    revalidatePath(p);
  }
}

export async function createRole(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner");

  const name = normalizeRoleName(String(formData.get("name") ?? ""));
  const description = String(formData.get("description") ?? "").trim();
  const modules = Array.from(formData.getAll("module")).map(String).filter(Boolean) as RoleDefinitionRecord["modules"];

  if (!name) {
    return { ok: false, message: "Please give the role a name." };
  }
  if (name === "Owner" || name === "Manager" || name === "Staff") {
    return { ok: false, message: "Use the built-in roles for those access levels." };
  }

  const db = await readDb();
  if (db.roles.some((role) => role.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, message: `"${name}" already exists.` };
  }

  db.roles.push({
    id: crypto.randomUUID(),
    name,
    description: description || undefined,
    modules,
    rank: Math.max(...db.roles.map((role) => role.rank), 0) + 1,
    isSystemRole: false,
  });

  await writeDb(db);
  revalidatePath("/admin/team");
  return { ok: true, message: `Role "${name}" created.` };
}

export async function updateRole(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner");

  const roleId = String(formData.get("roleId") ?? "");
  const modules = Array.from(formData.getAll("module")).map(String).filter(Boolean) as RoleDefinitionRecord["modules"];

  if (!roleId) {
    return { ok: false, message: "No role was selected to update." };
  }

  const db = await readDb();
  const role = db.roles.find((entry) => entry.id === roleId);
  if (!role) {
    return { ok: false, message: "That role could not be found." };
  }

  role.modules = modules;
  await writeDb(db);
  revalidatePath("/admin/team");
  return { ok: true, message: `Access for "${role.name}" updated.` };
}

export async function addTherapist(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const name = String(formData.get("name") ?? "").trim();
  const monthlyTarget = Number(formData.get("monthlyTarget") ?? 0);
  const email = String(formData.get("email") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();

  if (!name) return { ok: false, message: "Please give the therapist a name." };
  if (!(monthlyTarget >= 0)) return { ok: false, message: "Target must be zero or more." };

  const db = await readDb();
  if (db.therapists.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, message: `${name} is already on the team — reactivate them instead.` };
  }
  db.therapists.push({
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name,
    monthlyTarget: Math.round(monthlyTarget),
    active: true,
    email: email || undefined,
    phone: phone || undefined,
  });
  await writeDb(db);
  revalidatePath("/admin/team");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/bookings");
  return { ok: true, message: `${name} added to the team.` };
}

export async function setTherapistStatus(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const active = String(formData.get("active") ?? "") === "true";

  const db = await readDb();
  const therapist = db.therapists.find((t) => t.id === id);
  if (!therapist) return;
  therapist.active = active;
  await writeDb(db);
  revalidatePath("/admin/team");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/bookings");
}

export async function addUser(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner");
  const name = String(formData.get("name") ?? "").trim();
  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const role = String(formData.get("role") ?? "") as UserRole;

  if (!name || !username || !password) {
    return { ok: false, message: "Please fill in name, username and password." };
  }
  if (!/^[a-z0-9._-]{3,}$/.test(username) || username === "admin") {
    return { ok: false, message: "Username must be 3+ characters (letters, numbers, . _ -) and not 'admin'." };
  }
  if (password.length < 8) {
    return { ok: false, message: "Password must be at least 8 characters." };
  }
  const db = await readDb();
  const validRoles = [...USER_ROLES, ...db.roles.map((entry) => entry.name)];
  if (!validRoles.includes(role)) {
    return { ok: false, message: "Pick a role." };
  }

  if (db.users.some((u) => u.username === username)) {
    return { ok: false, message: `Username "${username}" is taken.` };
  }
  db.users.push({
    id: crypto.randomUUID(),
    name,
    username,
    role,
    passwordHash: hashPassword(password),
    active: true,
    createdAt: todayISO(),
  });
  await writeDb(db);
  revalidatePath("/admin/team");
  return { ok: true, message: `${name} can now sign in as "${username}" (${role}).` };
}

/** Assign the POS outlets (Café, Bar, Spa) a user may sell from. */
export async function setUserOutlets(formData: FormData): Promise<void> {
  await requireRole("Owner");
  const id = String(formData.get("id") ?? "");
  const picked = formData.getAll("outlet").map(String);
  const db = await readDb();
  const user = db.users.find((u) => u.id === id);
  if (!user) return;
  user.outlets = OUTLETS.filter((o) => picked.includes(o));
  await writeDb(db);
  revalidatePath("/admin/team");
  revalidatePath("/admin/pos");
}

export async function setUserActive(formData: FormData): Promise<void> {
  await requireRole("Owner");
  const id = String(formData.get("id") ?? "");
  const active = String(formData.get("active") ?? "") === "true";

  const db = await readDb();
  const user = db.users.find((u) => u.id === id);
  if (!user) return;
  user.active = active;
  await writeDb(db);
  revalidatePath("/admin/team");
}

/**
 * Clear a user's 2FA enrollment so they set up a new authenticator on their
 * next sign-in — used when a staff member loses or replaces their phone.
 */
export async function resetUserTotp(formData: FormData): Promise<void> {
  await requireRole("Owner");
  const id = String(formData.get("id") ?? "");

  const db = await readDb();
  const user = db.users.find((u) => u.id === id);
  if (!user) return;
  user.totpEnabled = false;
  user.totpSecret = undefined;
  await writeDb(db);
  revalidatePath("/admin/team");
}

/**
 * One-time go-live cleanup: wipe all demo/transactional data so the business
 * starts from zero, while preserving the things that are set up rather than
 * generated — user accounts, roles, 2FA, email settings, integration settings
 * and the therapist team. Requires typing the exact phrase to run.
 */
export async function resetForGoLive(formData: FormData): Promise<void> {
  const actor = await requireRole("Owner");
  if (String(formData.get("confirm") ?? "").trim() !== "GO LIVE") return;

  const db = await readDb();
  // Logged before the wipe; auditLog is deliberately not cleared below.
  recordAudit(db, actor, "ran GO LIVE reset (cleared transactional data)");
  db.bookings = [];
  db.invoices = [];
  db.receipts = [];
  db.transactions = [];
  db.stays = [];
  db.treatments = [];
  db.inventory = [];
  db.reviews = [];
  db.giftCards = [];
  db.enquiries = [];
  db.notifications = [];
  db.quotations = [];
  db.tips = [];
  db.cafeMenuItems = [];
  db.recipes = [];
  db.workShifts = [];
  // Kept on purpose: users, roles, security (2FA), emailSettings,
  // channelIntegrations and therapists.
  await writeDb(db);

  for (const p of [
    "/admin",
    "/admin/bookings",
    "/admin/receipts",
    "/admin/invoices",
    "/admin/finance",
    "/admin/expenses",
    "/admin/inventory",
    "/admin/reports",
    "/admin/daysheet",
    "/admin/worksheet",
    "/admin/quotations",
    "/admin/gift-cards",
    "/admin/enquiries",
    "/admin/reviews",
    "/admin/stays",
    "/admin/notifications",
    "/admin/chef",
    "/admin/pos",
    "/admin/tax",
    "/admin/team",
  ]) {
    revalidatePath(p);
  }
  redirect("/admin/team?reset=done");
}

export async function updateTherapistTarget(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const target = Number(formData.get("target") ?? NaN);
  if (!id || !Number.isFinite(target) || target < 0) return;

  const db = await readDb();
  const therapist = db.therapists.find((t) => t.id === id);
  if (!therapist) return;
  therapist.monthlyTarget = Math.round(target);
  await writeDb(db);
  revalidatePath("/admin/reports");
}

export async function addInventoryItem(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  const brand = String(formData.get("brand") ?? "").trim();
  const volume = String(formData.get("volume") ?? "").trim();
  const category = String(formData.get("category") ?? "") as InventoryCategory;
  const unit = String(formData.get("unit") ?? "").trim() || "pcs";
  const quantity = Number(formData.get("quantity") ?? 0);
  const reorderLevel = Number(formData.get("reorderLevel") ?? 0);
  const retailRaw = String(formData.get("retailPrice") ?? "").trim();
  const retailPrice = retailRaw ? Number(retailRaw) : undefined;
  const shotPriceRaw = String(formData.get("shotPrice") ?? "").trim();
  const shotPrice = shotPriceRaw ? Number(shotPriceRaw) : undefined;
  const shotsRaw = String(formData.get("shotsPerUnit") ?? "").trim();
  const shotsPerUnit = shotsRaw ? Number(shotsRaw) : undefined;
  const purpose = String(formData.get("purpose") ?? "internal") === "retail" ? "retail" : "internal";
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";

  if (!name || !["Spa products", "Café", "Bar"].includes(category)) {
    return { ok: false, message: "Please provide a name and pick a category." };
  }
  if (!(quantity >= 0) || !(reorderLevel >= 0)) {
    return { ok: false, message: "Quantity and reorder level must be zero or more." };
  }
  if (retailPrice !== undefined && !(retailPrice >= 0)) {
    return { ok: false, message: "Retail price must be zero or more, or left blank." };
  }

  const db = await readDb();
  if (
    db.inventory.some(
      (i) =>
        i.name.trim().replace(/\s+/g, " ").toLowerCase() === name.replace(/\s+/g, " ").toLowerCase() &&
        i.category === category &&
        (i.location ?? "Kabulonga") === location
    )
  ) {
    return { ok: false, message: `"${name}" already exists in ${category} at ${location} — adjust its stock instead.` };
  }
  db.inventory.push({
    id: crypto.randomUUID(),
    name,
    brand: brand || undefined,
    volume: volume || undefined,
    category,
    unit,
    quantity: Math.round(quantity),
    reorderLevel: Math.round(reorderLevel),
    updatedAt: todayISO(),
    location,
    purpose,
    // Only customer-purchase items carry a sale price / show in the POS.
    retailPrice: purpose === "retail" && retailPrice && retailPrice > 0 ? retailPrice : undefined,
    shotPrice: purpose === "retail" && shotPrice && shotPrice > 0 ? shotPrice : undefined,
    shotsPerUnit: purpose === "retail" && shotPrice && shotPrice > 0 && shotsPerUnit && shotsPerUnit > 0 ? Math.round(shotsPerUnit) : undefined,
  });
  await writeDb(db);
  revalidatePath("/admin/inventory");
  return { ok: true, message: `${name} added to ${category}.` };
}

/** Set (or clear, with 0/blank) the over-the-counter retail price of an item. */
export async function setRetailPrice(formData: FormData): Promise<void> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const raw = String(formData.get("retailPrice") ?? "").trim();
  const price = raw ? Number(raw) : 0;
  if (!id || !Number.isFinite(price) || price < 0) return;

  const db = await readDb();
  const item = db.inventory.find((i) => i.id === id);
  if (!item) return;
  item.retailPrice = price > 0 ? Math.round(price * 100) / 100 : undefined;
  item.updatedAt = todayISO();
  await writeDb(db);
  revalidatePath("/admin/inventory");
  revalidatePath("/admin/pos");
}

/** Edit an inventory item's details (name, brand, size, category, unit, stock, reorder level). */
export async function updateInventoryItem(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const category = String(formData.get("category") ?? "") as InventoryCategory;
  const unit = String(formData.get("unit") ?? "").trim();
  const quantity = Number(formData.get("quantity") ?? NaN);
  const reorderLevel = Number(formData.get("reorderLevel") ?? NaN);
  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";
  const purpose = String(formData.get("purpose") ?? "internal") === "retail" ? "retail" : "internal";
  if (!id || !name || !["Spa products", "Café", "Bar"].includes(category) || !unit) return;
  if (!(quantity >= 0) || !(reorderLevel >= 0)) return;

  const db = await readDb();
  const item = db.inventory.find((i) => i.id === id);
  if (!item) return;
  item.name = name;
  item.brand = String(formData.get("brand") ?? "").trim() || undefined;
  item.volume = String(formData.get("volume") ?? "").trim() || undefined;
  item.category = category;
  item.unit = unit;
  item.quantity = Math.round(quantity);
  item.reorderLevel = Math.round(reorderLevel);
  item.location = location;
  item.purpose = purpose;
  // Sell-by-the-shot fields (spirits): price per shot + shots per bottle.
  const shotPriceRaw = String(formData.get("shotPrice") ?? "").trim();
  const shotPrice = shotPriceRaw ? Number(shotPriceRaw) : undefined;
  const shotsRaw = String(formData.get("shotsPerUnit") ?? "").trim();
  const shotsPerUnit = shotsRaw ? Number(shotsRaw) : undefined;
  const shotOk = purpose === "retail" && shotPrice && shotPrice > 0 && shotsPerUnit && shotsPerUnit > 0;
  item.shotPrice = shotOk ? shotPrice : undefined;
  item.shotsPerUnit = shotOk ? Math.round(shotsPerUnit as number) : undefined;
  // Switching to internal use pulls it from the POS by clearing its sale prices.
  if (purpose === "internal") item.retailPrice = undefined;
  item.updatedAt = todayISO();
  recordAudit(db, actor, "edited stock item", item.name);
  await writeDb(db);
  revalidatePath("/admin/inventory");
  revalidatePath("/admin/pos");
}

export async function adjustInventory(formData: FormData): Promise<void> {
  const actor = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const amount = Number(formData.get("amount") ?? 0);
  const direction = String(formData.get("direction") ?? "");
  if (!id || !(amount > 0) || !["in", "out"].includes(direction)) return;

  const db = await readDb();
  const item = db.inventory.find((i) => i.id === id);
  if (!item) return;
  const delta = direction === "in" ? Math.round(amount) : -Math.round(amount);
  item.quantity = Math.max(0, item.quantity + delta);
  item.updatedAt = todayISO();
  recordAudit(db, actor, `stock ${direction} ${Math.round(amount)}`, item.name);
  await writeDb(db);
  revalidatePath("/admin/inventory");
}

/** Remove an inventory item — e.g. a duplicate entered twice. Owner/Manager only. */
export async function deleteInventoryItem(formData: FormData): Promise<void> {
  const actor = await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const db = await readDb();
  const item = db.inventory.find((i) => i.id === id);
  if (!item) return;
  db.inventory = db.inventory.filter((i) => i.id !== id);
  recordAudit(db, actor, "deleted stock item", item.name);
  await writeDb(db);
  revalidatePath("/admin/inventory");
  revalidatePath("/admin/pos");
}

export async function addTransaction(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const type = String(formData.get("type") ?? "") as Transaction["type"];
  const category = String(formData.get("category") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const amount = Number(formData.get("amount") ?? 0);
  const date = String(formData.get("date") ?? todayISO());

  if (!["Income", "Expense"].includes(type) || !category || !description || !(amount > 0)) {
    return { ok: false, message: "Please provide a type, category, description and a positive amount." };
  }

  const db = await readDb();
  db.transactions.unshift({
    id: crypto.randomUUID(),
    date,
    type,
    category,
    description,
    amount,
  });
  await writeDb(db);
  revalidatePath("/admin/finance");
  revalidatePath("/admin");
  return { ok: true, message: `${type} of ${amount.toLocaleString()} recorded.` };
}

// ---------- Enquiries (public site → back office) ----------

/** Public: capture a site enquiry (membership, corporate, gift, café, general…). */
export async function createEnquiry(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  if (!(await allow("enquiry", LIMITS.publicForm.limit, LIMITS.publicForm.windowSeconds))) {
    return { ok: false, message: "You have sent several messages already. Please wait a few minutes, or WhatsApp us if it is urgent." };
  }

  const rawType = String(formData.get("type") ?? "General") as EnquiryType;
  const type: EnquiryType = ENQUIRY_TYPES.includes(rawType) ? rawType : "General";
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const location = String(formData.get("location") ?? "").trim();
  const message = String(formData.get("message") ?? "").trim();

  if (!name || !email || !phone || !message) {
    return { ok: false, message: "Please add your name, phone, email and a short message so we can help." };
  }
  if (!isPhone(phone)) {
    return { ok: false, message: "That phone number looks too short — please include the full number." };
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return { ok: false, message: "That email address doesn't look right — please check it." };
  }

  // Any field named detail_<Label> becomes a structured detail line for the back office.
  const details: { label: string; value: string }[] = [];
  for (const [key, value] of formData.entries()) {
    if (key.startsWith("detail_")) {
      const v = String(value).trim();
      if (v) details.push({ label: key.slice(7).replace(/_/g, " "), value: v });
    }
  }

  const db = await readDb();
  const enquiry: Enquiry = {
    id: `enq-${Date.now()}`,
    ref: `ENQ-${1000 + db.enquiries.length + 1}`,
    type,
    name,
    email,
    phone: phone || undefined,
    location: location || undefined,
    message,
    details: details.length ? details : undefined,
    status: "New",
    createdAt: todayISO(),
  };
  db.enquiries.unshift(enquiry);
  await whatsappAlert(db, location === "Twangale" ? "Twangale" : "Kabulonga", "enquiry-alert", enquiry.ref, {
    what: `${type.toLowerCase()} enquiry ${enquiry.ref}`,
    details: message,
    guest: name,
    phone,
  });
  await writeDb(db);
  revalidatePath("/admin/enquiries");
  revalidatePath("/admin");

  return {
    ok: true,
    message:
      "Thank you — your enquiry has reached MaMoyo. We'll respond through your preferred contact method. Time-sensitive requests are best sent by WhatsApp.",
  };
}

/** Admin: move an enquiry through New → In progress → Closed. */
export async function updateEnquiryStatus(formData: FormData): Promise<void> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as EnquiryStatus;
  if (!["New", "In progress", "Closed"].includes(status)) return;
  const db = await readDb();
  const enquiry = db.enquiries.find((e) => e.id === id);
  if (!enquiry) return;
  enquiry.status = status;
  await writeDb(db);
  revalidatePath("/admin/enquiries");
}

// ---------------------------------------------------------------- Reviews
// Reviews are transcribed by staff from a verified platform listing (Google,
// Facebook, TripAdvisor) or a written guest note. Nothing here generates a
// review — every field comes from what the reviewer actually published.

export async function createReview(formData: FormData): Promise<void> {
  await requireAdmin();
  const author = String(formData.get("author") ?? "").trim();
  const quote = String(formData.get("quote") ?? "").trim();
  const source = String(formData.get("source") ?? "Google") as ReviewSource;
  const sourceUrl = String(formData.get("sourceUrl") ?? "").trim();
  const locationRaw = String(formData.get("location") ?? "").trim();
  const reviewedOn = String(formData.get("reviewedOn") ?? "").trim();
  const rating = Number(formData.get("rating") ?? 5);

  if (!author || !quote) return;
  if (!REVIEW_SOURCES.includes(source)) return;
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) return;

  const db = await readDb();
  db.reviews.push({
    id: `rev${Date.now().toString(36)}`,
    author,
    rating: Math.round(rating),
    quote,
    source,
    sourceUrl: sourceUrl || undefined,
    location: LOCATIONS.includes(locationRaw as Location) ? (locationRaw as Location) : undefined,
    reviewedOn: /^\d{4}-\d{2}-\d{2}$/.test(reviewedOn) ? reviewedOn : new Date().toISOString().slice(0, 10),
    published: false,
    createdAt: new Date().toISOString(),
  });
  await writeDb(db);
  revalidatePath("/admin/reviews");
  revalidatePath("/");
}

export async function setReviewPublished(formData: FormData): Promise<void> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const published = String(formData.get("published") ?? "") === "true";
  const db = await readDb();
  const review = db.reviews.find((r) => r.id === id);
  if (!review) return;
  review.published = published;
  await writeDb(db);
  revalidatePath("/admin/reviews");
  revalidatePath("/");
}

export async function deleteReview(formData: FormData): Promise<void> {
  await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const db = await readDb();
  const index = db.reviews.findIndex((r) => r.id === id);
  if (index === -1) return;
  db.reviews.splice(index, 1);
  await writeDb(db);
  revalidatePath("/admin/reviews");
  revalidatePath("/");
}

// ------------------------------------------------------- Notifications
// Email goes out through the provider configured in Back office →
// Notifications. WhatsApp is click-to-send: the back office builds a wa.me
// link and a member of staff presses send, so MaMoyo's numbers stay usable in
// the WhatsApp app. See lib/notify/README.md.

export async function updateEmailSettings(formData: FormData): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const db = await readDb();
  const s = db.emailSettings;

  s.enabled = formData.get("enabled") === "on";
  s.fromAddress = String(formData.get("fromAddress") ?? "").trim();
  s.alertKabulonga = String(formData.get("alertKabulonga") ?? "").trim();
  s.alertTwangale = String(formData.get("alertTwangale") ?? "").trim();

  // Blank means "leave the stored key alone" — the form never renders it back.
  const key = String(formData.get("apiKey") ?? "").trim();
  if (key) s.apiKey = key;

  await writeDb(db);
  revalidatePath("/admin/notifications");
  return { ok: true, message: "Notification settings saved." };
}

export async function updateWhatsappSettings(formData: FormData): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const db = await readDb();
  const prev = db.whatsappSettings;
  // A blank key means "keep the saved one" — the form never renders keys back.
  const text = (name: string) => String(formData.get(name) ?? "").trim();
  db.whatsappSettings = {
    enabled: formData.get("enabled") === "on",
    alertKabulonga: text("alertKabulonga"),
    keyKabulonga: text("keyKabulonga") || prev?.keyKabulonga || "",
    alertTwangale: text("alertTwangale"),
    keyTwangale: text("keyTwangale") || prev?.keyTwangale || "",
  };
  await writeDb(db);
  revalidatePath("/admin/notifications");
  return { ok: true, message: "WhatsApp settings saved." };
}

export async function sendTestWhatsapp(formData: FormData): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const location: Location = formData.get("location") === "Twangale" ? "Twangale" : "Kabulonga";
  const db = await readDb();
  const outcome = await whatsappAlert(
    db,
    location,
    "booking-alert",
    "TEST",
    { what: "test alert", details: "This is a test from the MaMoyo back office.", guest: "MaMoyo team", phone: "-" },
    true
  );
  await writeDb(db);
  revalidatePath("/admin/notifications");
  return outcome?.status === "sent"
    ? { ok: true, message: `Test sent to the ${location} number. It can take a minute to arrive.` }
    : { ok: false, message: outcome?.detail ?? "WhatsApp is not set up." };
}

export async function sendTestEmail(formData: FormData): Promise<ActionResult> {
  await requireRole("Owner", "Manager");
  const to = String(formData.get("to") ?? "").trim();
  if (!to) return { ok: false, message: "Enter an address to send the test to." };

  const db = await readDb();
  const outcome = await sendEmail(
    db,
    to,
    {
      subject: "MaMoyo test email",
      text: "This is a test from the MaMoyo back office. If you are reading it, email notifications are working.",
      html: `<p style="font-family:sans-serif;font-size:14px;">This is a test from the MaMoyo back office.<br>If you are reading it, email notifications are working.</p>`,
    },
    { kind: "booking-alert", reference: "TEST" }
  );
  await writeDb(db);
  revalidatePath("/admin/notifications");

  return outcome.status === "sent"
    ? { ok: true, message: `Test sent to ${to}.` }
    : { ok: false, message: outcome.detail };
}

export async function emailInvoice(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const db = await readDb();
  const invoice = db.invoices.find((i) => i.id === id);
  if (!invoice) return;

  const to = String(formData.get("to") ?? "").trim() || invoice.customerEmail || "";
  if (to && to !== invoice.customerEmail) invoice.customerEmail = to;

  const attachment = await docAttachment(db, "invoice", invoice.id);
  await sendEmail(db, to, invoiceMessage(invoice), {
    kind: "invoice",
    reference: invoice.number,
    attachments: attachment ? [attachment] : undefined,
  });
  await writeDb(db);
  revalidatePath("/admin/invoices");
  revalidatePath("/admin/notifications");
}

export async function emailReceipt(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const db = await readDb();
  const receipt = db.receipts.find((r) => r.id === id);
  if (!receipt) return;

  const to = String(formData.get("to") ?? "").trim() || receipt.customerEmail || "";
  if (to && to !== receipt.customerEmail) receipt.customerEmail = to;

  const attachment = await docAttachment(db, "receipt", receipt.id);
  await sendEmail(db, to, receiptMessage(receipt), {
    kind: "receipt",
    reference: receipt.number,
    attachments: attachment ? [attachment] : undefined,
  });
  await writeDb(db);
  revalidatePath("/admin/receipts");
  revalidatePath("/admin/notifications");
}

/** Record that staff sent something by WhatsApp, so the log stays complete. */
export async function logWhatsappSend(formData: FormData): Promise<void> {
  await requireAdmin();
  const kindRaw = String(formData.get("kind") ?? "invoice");
  const kind = (["invoice", "receipt", "booking-alert", "gift-card", "quotation"].includes(kindRaw)
    ? kindRaw
    : "invoice") as "invoice" | "receipt" | "booking-alert" | "gift-card" | "quotation";
  const reference = String(formData.get("reference") ?? "");
  const recipient = String(formData.get("recipient") ?? "");
  if (!reference) return;

  const label =
    kind === "receipt" ? "Receipt" : kind === "gift-card" ? "Gift card" : kind === "quotation" ? "Quotation" : kind === "booking-alert" ? "Booking" : "Invoice";
  const db = await readDb();
  logNotification(db, {
    kind,
    channel: "whatsapp",
    recipient,
    subject: `${label} ${reference}`,
    reference,
    outcome: { status: "manual", detail: "Opened in WhatsApp for a member of staff to send." },
  });
  await writeDb(db);
  revalidatePath("/admin/notifications");
}

export async function updateTherapistContact(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const email = String(formData.get("email") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();

  const db = await readDb();
  const therapist = db.therapists.find((t) => t.id === id);
  if (!therapist) return;
  therapist.email = email || undefined;
  therapist.phone = phone || undefined;
  await writeDb(db);
  revalidatePath("/admin/team");
  revalidatePath("/admin/notifications");
}

// -------------------------------------------------------- Gift cards
// Issued from the back office, delivered by email or WhatsApp through the same
// notification layer as invoices and receipts, or printed as a presentation card.

export async function issueGiftCard(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  await requireRole("Owner", "Manager");

  const recipientName = String(formData.get("recipientName") ?? "").trim();
  const senderName = String(formData.get("senderName") ?? "").trim();
  if (!recipientName || !senderName) {
    return { ok: false, message: "Who the card is for and who it is from are both needed." };
  }

  // One or more experiences may be chosen; they're combined into one card.
  const experiences = formData.getAll("experience").map((v) => String(v).trim()).filter(Boolean);
  const experience = experiences.join(" + ");
  const rawValue = Number(formData.get("value") ?? 0);
  const value = experience ? 0 : Math.round(rawValue);

  if (!experience) {
    if (!Number.isFinite(value) || value < GIFT_MIN_CUSTOM) {
      return { ok: false, message: `Choose an experience, or a value of at least K${GIFT_MIN_CUSTOM}.` };
    }
  } else if (experiences.some((e) => !GIFT_EXPERIENCES.includes(e))) {
    return { ok: false, message: "One of the selected experiences is not on the gift list." };
  }

  const rawDelivery = String(formData.get("delivery") ?? "Email");
  const delivery: GiftCardDelivery = ["Email", "WhatsApp", "Presentation card"].includes(rawDelivery)
    ? (rawDelivery as GiftCardDelivery)
    : "Email";

  const rawLocation = String(formData.get("location") ?? "Kabulonga") as Location;
  const location = LOCATIONS.includes(rawLocation) ? rawLocation : "Kabulonga";

  const db = await readDb();
  const issuedOn = todayISO();
  const card: GiftCard = {
    id: crypto.randomUUID(),
    code: generateCode(db),
    value,
    experience: experience || undefined,
    balance: value,
    recipientName,
    recipientEmail: String(formData.get("recipientEmail") ?? "").trim() || undefined,
    recipientPhone: String(formData.get("recipientPhone") ?? "").trim() || undefined,
    senderName,
    message: String(formData.get("message") ?? "").trim() || undefined,
    occasion: String(formData.get("occasion") ?? "").trim() || undefined,
    delivery,
    status: "Active",
    issuedOn,
    expiresOn: expiryFrom(issuedOn),
    location,
    corporateAccount: String(formData.get("corporateAccount") ?? "").trim() || undefined,
    redemptions: [],
    createdAt: new Date().toISOString(),
  };

  db.giftCards.unshift(card);
  await writeDb(db);
  revalidatePath("/admin/gift-cards");

  return {
    ok: true,
    message: `Gift card ${card.code} issued for ${recipientName}. Send it, or print it as a presentation card.`,
  };
}

export async function emailGiftCard(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const db = await readDb();
  const card = db.giftCards.find((c) => c.id === id);
  if (!card) return;

  const to = String(formData.get("to") ?? "").trim() || card.recipientEmail || "";
  if (to && to !== card.recipientEmail) card.recipientEmail = to;

  const attachment = await docAttachment(db, "gift-card", card.id);
  await sendEmail(db, to, giftCardMessage(card), {
    kind: "gift-card",
    reference: card.code,
    attachments: attachment ? [attachment] : undefined,
  });
  await writeDb(db);
  revalidatePath("/admin/gift-cards");
  revalidatePath("/admin/notifications");
}

/** Email a quotation to the client, with the PDF attached. */
export async function emailQuotation(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const db = await readDb();
  const quotation = db.quotations.find((q) => q.id === id);
  if (!quotation) return;

  const to = String(formData.get("to") ?? "").trim() || quotation.customerEmail || "";
  if (to && to !== quotation.customerEmail) quotation.customerEmail = to;
  // Sending a draft moves it along to "Sent".
  if (quotation.status === "Draft") quotation.status = "Sent";

  const attachment = await docAttachment(db, "quotation", quotation.id);
  await sendEmail(db, to, quotationMessage(quotation), {
    kind: "quotation",
    reference: quotation.number,
    attachments: attachment ? [attachment] : undefined,
  });
  await writeDb(db);
  revalidatePath("/admin/quotations");
  revalidatePath("/admin/notifications");
}

/** Record a redemption — full for an experience card, partial for a value card. */
export async function redeemGiftCard(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const amount = Number(formData.get("amount") ?? 0);
  const note = String(formData.get("note") ?? "").trim();

  const db = await readDb();
  const card = db.giftCards.find((c) => c.id === id);
  if (!card || card.status !== "Active") return;

  if (card.experience) {
    card.redemptions.push({ date: todayISO(), amount: 0, note: note || card.experience });
    card.status = "Redeemed";
  } else {
    const applied = Math.min(card.balance, Math.max(0, Math.round(amount)));
    if (applied <= 0) return;
    card.balance -= applied;
    card.redemptions.push({ date: todayISO(), amount: applied, note: note || undefined });
    if (card.balance <= 0) card.status = "Redeemed";
  }

  await writeDb(db);
  revalidatePath("/admin/gift-cards");
}

export async function setGiftCardStatus(formData: FormData): Promise<void> {
  await requireRole("Owner", "Manager");
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "") as GiftCardStatus;
  if (!["Active", "Redeemed", "Expired", "Void"].includes(status)) return;

  const db = await readDb();
  const card = db.giftCards.find((c) => c.id === id);
  if (!card) return;
  card.status = status;
  await writeDb(db);
  revalidatePath("/admin/gift-cards");
}

export interface GiftCardLookupResult {
  ok: boolean;
  message: string;
  card?: { label: string; balance: string; status: GiftCardStatus; expiresOn: string; redeemable: boolean };
}

// Intentionally public: lets a guest check their own gift card's balance. The
// code is the card's bearer token, so revealing balance to whoever holds it is
// expected; rate-limited to blunt code-guessing, and returns no personal data.
export async function checkGiftCardBalance(
  _prev: GiftCardLookupResult | null,
  formData: FormData
): Promise<GiftCardLookupResult> {
  if (!(await allow("giftcheck", LIMITS.publicForm.limit, LIMITS.publicForm.windowSeconds))) {
    return { ok: false, message: "You've checked a few times already — please wait a minute and try again." };
  }
  const code = String(formData.get("code") ?? "").trim().toUpperCase();
  if (!code) return { ok: false, message: "Enter the code printed on your gift card." };

  const db = await readDb();
  const card = db.giftCards.find((c) => c.code.toUpperCase() === code);
  if (!card) {
    return { ok: false, message: "We couldn't find a gift card with that code. Check it and try again." };
  }
  return {
    ok: true,
    message: "",
    card: {
      label: giftValueLabel(card),
      balance: card.experience ? giftValueLabel(card) : formatMoney(card.balance),
      status: card.status,
      expiresOn: card.expiresOn,
      redeemable: isRedeemable(card, todayISO()),
    },
  };
}
