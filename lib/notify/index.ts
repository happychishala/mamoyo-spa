import {
  readDb,
  writeDb,
  type DB,
  type Booking,
  type Invoice,
  type Receipt,
  type Location,
  type NotificationKind,
  type NotificationChannel,
  type NotificationStatus,
} from "../db";
import { locationInfo } from "../content";
import {
  bookingAlert,
  bookingConfirmation,
  stayConfirmation,
  invoiceMessage,
  receiptMessage,
  giftCardMessage,
  quotationMessage,
  type Message,
} from "./messages";

export type { Message };
export { bookingAlert, bookingConfirmation, stayConfirmation, invoiceMessage, receiptMessage, giftCardMessage, quotationMessage };

export interface SendOutcome {
  status: NotificationStatus;
  detail: string;
}

/** Strip a phone number down to the digits wa.me expects. */
export function waDigits(phone: string): string {
  return phone.replace(/[^\d]/g, "");
}

/**
 * A click-to-send WhatsApp link.
 *
 * MaMoyo's numbers are live in the WhatsApp Business app, so nothing here sends
 * on their behalf — the link opens WhatsApp with the message already written and
 * a member of staff presses send. That keeps the existing numbers usable and
 * needs no Meta approval. See lib/notify/README.md for what full automation
 * through the Cloud API would require.
 */
export function whatsappLink(toPhone: string, body: string): string {
  return `https://wa.me/${waDigits(toPhone)}?text=${encodeURIComponent(body)}`;
}

/** The MaMoyo number a guest should be replying to, by branch. */
export function branchPhone(location?: Location): string {
  return locationInfo[location ?? "Kabulonga"].phone;
}

/**
 * WhatsApp the branch's MaMoyo number about a new booking, stay or enquiry
 * through CallMeBot (https://www.callmebot.com). Silent when alerts are off,
 * unless `force` (the test button). Never throws: the booking is already
 * saved, so a failure is logged and returned instead.
 */
export async function whatsappAlert(
  db: DB,
  location: Location,
  kind: NotificationKind,
  reference: string,
  vars: { what: string; details: string; guest: string; phone: string },
  force = false
): Promise<SendOutcome | null> {
  const s = db.whatsappSettings;
  if (!s?.enabled && !force) return null;
  const twangale = location === "Twangale";
  const to = (twangale ? s?.alertTwangale : s?.alertKabulonga) ?? "";
  const key = (twangale ? s?.keyTwangale : s?.keyKabulonga) ?? "";
  const subject = `New ${vars.what}`;
  const log = (outcome: SendOutcome) => {
    logNotification(db, { kind, channel: "whatsapp", recipient: to || "—", subject, reference, outcome });
    return outcome;
  };
  if (!waDigits(to) || !key) {
    return log({ status: "not-configured", detail: `Add the ${location} WhatsApp number and its CallMeBot API key.` });
  }

  const text = `*${subject}* · MaMoyo ${location}\n${vars.details}\nGuest: ${vars.guest}, ${vars.phone}`;
  const url = `https://api.callmebot.com/whatsapp.php?phone=%2B${waDigits(to)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(key)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    // CallMeBot answers with a short HTML page rather than JSON.
    const reply = (await res.text()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (res.ok && /queued|sent/i.test(reply)) return log({ status: "sent", detail: `WhatsApp alert sent to ${to}.` });
    return log({ status: "failed", detail: `CallMeBot: ${reply.slice(0, 160) || `HTTP ${res.status}`}` });
  } catch (err) {
    return log({ status: "failed", detail: `CallMeBot: ${err instanceof Error ? err.message : "request failed"}` });
  }
}

export type EmailAttachment = { filename: string; content: string }; // content = base64

async function sendViaResend(
  settings: DB["emailSettings"],
  to: string,
  message: Message,
  attachments?: EmailAttachment[]
): Promise<SendOutcome> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: settings.fromAddress,
        to: [to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(attachments && attachments.length ? { attachments } : {}),
      }),
    });

    if (res.ok) return { status: "sent", detail: "Delivered to the email provider." };

    const body = await res.text();
    // Surface the provider's own wording — it names the actual problem
    // (unverified domain, bad key) far better than a generic message would.
    return { status: "failed", detail: `Provider returned ${res.status}: ${body.slice(0, 300)}` };
  } catch (err) {
    return { status: "failed", detail: `Could not reach the email provider: ${String(err).slice(0, 200)}` };
  }
}

/** Write an entry to the notification log. Mutates the passed db; caller saves. */
export function logNotification(
  db: DB,
  entry: {
    kind: NotificationKind;
    channel: NotificationChannel;
    recipient: string;
    subject: string;
    reference: string;
    outcome: SendOutcome;
  }
): void {
  db.notifications ??= [];
  db.notifications.unshift({
    id: crypto.randomUUID(),
    kind: entry.kind,
    channel: entry.channel,
    recipient: entry.recipient,
    subject: entry.subject,
    reference: entry.reference,
    status: entry.outcome.status,
    detail: entry.outcome.detail,
    createdAt: new Date().toISOString(),
  });
  // Keep the log to a sensible size — the whole DB is one value in Redis.
  if (db.notifications.length > 500) db.notifications.length = 500;
}

/**
 * Send one email and record the attempt.
 *
 * Never throws: a booking must still be taken if the mail provider is down, so
 * failures are logged and returned rather than raised.
 */
export async function sendEmail(
  db: DB,
  to: string,
  message: Message,
  meta: { kind: NotificationKind; reference: string; attachments?: EmailAttachment[] }
): Promise<SendOutcome> {
  const settings = db.emailSettings;
  let outcome: SendOutcome;

  if (!to?.trim()) {
    outcome = { status: "not-configured", detail: "No recipient address on record." };
  } else if (!settings?.enabled) {
    outcome = { status: "not-configured", detail: "Email sending is switched off in Notifications." };
  } else if (!settings.apiKey || !settings.fromAddress) {
    outcome = { status: "not-configured", detail: "Email provider key or sender address is missing." };
  } else {
    outcome = await sendViaResend(settings, to.trim(), message, meta.attachments);
    settings.lastStatus = outcome.status === "sent" ? "sent" : "failed";
    settings.lastMessage = outcome.detail;
    settings.lastSentAt = new Date().toISOString();
  }

  logNotification(db, {
    kind: meta.kind,
    channel: "email",
    recipient: to || "—",
    subject: message.subject,
    reference: meta.reference,
    outcome,
  });
  return outcome;
}

/**
 * Alert the people who need to know about a booking: the assigned therapist if
 * they have an address on file, plus the branch inbox. Reads and saves the db
 * itself so callers can fire it without threading state through.
 */
export async function alertBooking(booking: Booking): Promise<SendOutcome[]> {
  const db = await readDb();
  const settings = db.emailSettings;
  const branchInbox =
    (booking.location ?? "Kabulonga") === "Twangale"
      ? settings?.alertTwangale
      : settings?.alertKabulonga;

  const wa = await whatsappAlert(db, booking.location ?? "Kabulonga", "booking-alert", booking.ref, {
    what: `booking ${booking.ref}`,
    details: `${booking.service}, ${booking.date} at ${booking.time}`,
    guest: booking.customer,
    phone: booking.phone || "no phone",
  });

  const targets: { to: string; name?: string }[] = [];

  if (booking.therapist) {
    const therapist = db.therapists.find((t) => t.name === booking.therapist && t.active);
    if (therapist?.email) targets.push({ to: therapist.email, name: therapist.name.split(" ")[0] });
  }
  if (branchInbox?.trim()) targets.push({ to: branchInbox.trim() });

  if (targets.length === 0) {
    // Still record it, so the log explains the silence.
    logNotification(db, {
      kind: "booking-alert",
      channel: "email",
      recipient: "—",
      subject: `New booking ${booking.ref}`,
      reference: booking.ref,
      outcome: {
        status: "not-configured",
        detail: "No therapist email and no branch inbox set for this location.",
      },
    });
    await writeDb(db);
    return wa ? [wa] : [];
  }

  const outcomes: SendOutcome[] = wa ? [wa] : [];
  for (const t of targets) {
    outcomes.push(
      await sendEmail(db, t.to, bookingAlert(booking, t.name), {
        kind: "booking-alert",
        reference: booking.ref,
      })
    );
  }
  await writeDb(db);
  return outcomes;
}
