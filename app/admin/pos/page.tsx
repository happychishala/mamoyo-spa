import type { Metadata } from "next";
import { getOutlets, getSession } from "@/lib/auth";
import { readDb } from "@/lib/db";
import { cafeMenu } from "@/lib/content";
import { todayISO } from "@/lib/format";
import TillPOS, { type TillItem, type TodaySale } from "@/components/admin/TillPOS";

export const metadata: Metadata = { title: "POS" };
export const dynamic = "force-dynamic";

export default async function PosPage() {
  const session = await getSession();
  if (!session) return null;

  const db = await readDb();
  const isRetail = (item: (typeof db.inventory)[number]) =>
    (item.purpose ?? (item.retailPrice ? "retail" : "internal")) === "retail";

  // Café: the chef-managed menu once any items exist, else the built-in menu.
  const chefItems = db.cafeMenuItems.filter((m) => m.available);
  const cafe: TillItem[] =
    chefItems.length > 0
      ? chefItems.map((m) => ({ outlet: "Café", group: m.section, name: m.name, price: m.price }))
      : cafeMenu.flatMap((s) => s.items.map((i) => ({ outlet: "Café" as const, group: s.title, name: i.name, price: i.price })));

  // Bar sells by the bottle and/or by the shot ("shot:<id>" pours a fraction of
  // a unit); Spa is the rest of the retail stock. Both are per branch.
  const stock: TillItem[] = [];
  for (const item of db.inventory) {
    if (!isRetail(item)) continue;
    const location = item.location ?? "Kabulonga";
    const bar = item.category === "Bar";
    if (typeof item.retailPrice === "number" && item.retailPrice > 0) {
      stock.push({
        outlet: bar ? "Bar" : "Spa",
        group: bar ? "Bottles" : item.category,
        name: [item.name, item.volume].filter(Boolean).join(" "),
        price: item.retailPrice,
        id: item.id,
        stock: item.quantity,
        location,
      });
    }
    if (bar && item.shotPrice && item.shotPrice > 0 && item.shotsPerUnit && item.shotsPerUnit > 0) {
      stock.push({
        outlet: "Bar",
        group: "Shots",
        name: `${item.name} (shot)`,
        price: item.shotPrice,
        id: `shot:${item.id}`,
        stock: Math.floor(item.quantity * item.shotsPerUnit),
        location,
      });
    }
  }
  stock.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));

  const today = todayISO();
  const sales: TodaySale[] = db.receipts
    .filter((r) => r.date === today && /^(POS|PRD)-/.test(r.invoiceNumber))
    .map((r) => ({
      id: r.id,
      ref: r.invoiceNumber,
      customer: r.customer,
      method: r.method,
      amount: r.amount,
      location: r.location ?? "Kabulonga",
    }));

  return (
    <TillPOS
      items={[...cafe, ...stock]}
      tabs={db.openTabs}
      today={sales}
      outlets={await getOutlets()}
    />
  );
}
