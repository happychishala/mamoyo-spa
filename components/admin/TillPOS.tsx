"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { Minus, Plus, Printer, Trash2, X } from "lucide-react";
import {
  addTabItem,
  closeTab,
  createCafeSale,
  createProductSale,
  holdOrder,
  setTabItemQty,
  settleTab,
} from "@/lib/actions";
import { formatMoney } from "@/lib/format";
import type { Location, OpenTab, Outlet } from "@/lib/db";
import PaymentSplitFields from "./PaymentSplitFields";
import PosStickyBar from "./PosStickyBar";
import { useCheckoutSubmit } from "@/components/site/PaymentProcessingOverlay";

/** One tappable item on the till. `id` is the stock id ("shot:<id>" for a
 *  pour); café items have none. Stock items carry their branch and count. */
export type TillItem = {
  outlet: Outlet;
  group: string;
  name: string;
  price: number;
  id?: string;
  stock?: number;
  location?: Location;
};

export type TodaySale = {
  id: string;
  ref: string;
  customer: string;
  method: string;
  amount: number;
  location: Location;
};

type Line = { key: string; description: string; unitPrice: number; qty: number; id?: string; stock?: number };

const BRANCHES: Location[] = ["Kabulonga", "Twangale"];
const METHODS = ["Cash", "Card", "Mobile Money", "Bank Transfer"];
const BILLS_PER_PAGE = 12;

const keyOf = (it: TillItem) => it.id ?? `cafe:${it.name}`;
const billTotal = (t: OpenTab) => t.items.reduce((s, i) => s + i.qty * i.unitPrice, 0);

export default function TillPOS({
  items,
  tabs,
  today,
  outlets,
}: {
  items: TillItem[];
  tabs: OpenTab[];
  today: TodaySale[];
  /** The outlets this user is assigned to, in display order. */
  outlets: Outlet[];
}) {
  const [outlet, setOutlet] = useState<Outlet>(outlets[0] ?? "Café");
  const [branch, setBranch] = useState<Location>("Kabulonga");
  const [groupPick, setGroupPick] = useState<Record<string, string>>({});
  // Each outlet keeps its own order, like separate tills.
  const [carts, setCarts] = useState<Record<Outlet, Line[]>>({ Café: [], Bar: [], Spa: [] });
  const [customer, setCustomer] = useState("");
  const [billId, setBillId] = useState<string | null>(null);
  const [billPage, setBillPage] = useState(0);
  const [balanced, setBalanced] = useState(true);
  const [busy, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);

  const bills = tabs.filter((t) => t.location === branch);
  const bill = bills.find((t) => t.id === billId) ?? null;
  const pages = Math.max(1, Math.ceil(bills.length / BILLS_PER_PAGE));
  const page = Math.min(billPage, pages - 1);

  const outletItems = useMemo(
    () => items.filter((it) => it.outlet === outlet && (!it.location || it.location === branch)),
    [items, outlet, branch]
  );
  const groups = [...new Set(outletItems.map((it) => it.group))];
  const group = groups.includes(groupPick[outlet]) ? groupPick[outlet] : groups[0];
  const shown = outletItems.filter((it) => it.group === group);

  const cart = carts[outlet];
  const lines: Line[] = bill
    ? bill.items.map((l, i) => ({ key: String(i), description: l.description, unitPrice: l.unitPrice, qty: l.qty }))
    : cart;
  const total = lines.reduce((s, l) => s + l.qty * l.unitPrice, 0);
  const count = lines.reduce((s, l) => s + l.qty, 0);

  const { onSubmit, overlay, active } = useCheckoutSubmit(
    (fd) => (bill ? settleTab(fd) : outlet === "Café" ? createCafeSale(fd) : createProductSale(fd)),
    "payment"
  );

  const editCart = (fn: (c: Line[]) => Line[]) => setCarts((all) => ({ ...all, [outlet]: fn(all[outlet]) }));

  const tap = (it: TillItem) => {
    if (bill) {
      const fd = new FormData();
      fd.set("tabId", bill.id);
      fd.set("description", it.name);
      fd.set("unitPrice", String(it.price));
      fd.set("qty", "1");
      if (it.id) fd.set("itemId", it.id.replace(/^shot:/, ""));
      if (it.id?.startsWith("shot:")) fd.set("shot", "1");
      startTransition(() => addTabItem(fd));
      return;
    }
    const key = keyOf(it);
    editCart((c) =>
      c.some((l) => l.key === key)
        ? c.map((l) => (l.key === key ? { ...l, qty: Math.min(l.qty + 1, l.stock ?? Infinity) } : l))
        : [...c, { key, description: it.name, unitPrice: it.price, qty: 1, id: it.id, stock: it.stock }]
    );
  };

  const setQty = (line: Line, qty: number) => {
    if (bill) {
      const fd = new FormData();
      fd.set("tabId", bill.id);
      fd.set("index", line.key);
      fd.set("qty", String(qty));
      startTransition(() => setTabItemQty(fd));
      return;
    }
    editCart((c) =>
      c
        .map((l) => (l.key === line.key ? { ...l, qty: Math.min(qty, l.stock ?? Infinity) } : l))
        .filter((l) => l.qty > 0)
    );
  };

  const clear = () => {
    if (!bill) return editCart(() => []);
    if (!confirm(`Discard the bill for “${bill.name}” without charging?`)) return;
    const fd = new FormData();
    fd.set("tabId", bill.id);
    setBillId(null);
    startTransition(() => closeTab(fd));
  };

  const hold = () => {
    if (!formRef.current || cart.length === 0) return;
    const fd = new FormData(formRef.current);
    editCart(() => []);
    setCustomer("");
    startTransition(() => holdOrder(fd));
  };

  const switchBranch = (b: Location) => {
    if (b === branch) return;
    setBranch(b);
    setBillId(null);
    setCarts({ Café: [], Bar: [], Spa: [] }); // stock belongs to one branch
  };

  const qtyInCart = (it: TillItem) =>
    bill ? 0 : (cart.find((l) => l.key === keyOf(it))?.qty ?? 0);

  const card = "rounded-xl border border-mist-200 bg-white";
  const todayHere = today.filter((s) => s.location === branch);

  if (outlets.length === 0) {
    return (
      <p className="rounded-xl border border-mist-200 bg-white p-8 text-center text-mist-700">
        You aren&apos;t assigned to any till. Ask an owner to give you an outlet on the Team page.
      </p>
    );
  }

  return (
    <div className="space-y-5 pb-24 xl:pb-0">
      {/* Outlets + branch */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {outlets.map((o) => {
            const n = carts[o].length;
            return (
              <button
                key={o}
                type="button"
                onClick={() => setOutlet(o)}
                aria-pressed={outlet === o}
                className={`inline-flex items-center gap-2 rounded-lg px-5 py-3 text-base transition-colors duration-150 ${
                  outlet === o
                    ? "bg-mist-600 font-medium text-white"
                    : "border border-mist-200 bg-white text-mist-950 hover:border-mist-400"
                }`}
              >
                {o}
                {n > 0 && outlet !== o && (
                  <span className="rounded-full bg-mist-100 px-1.5 text-xs font-semibold text-mist-800">{n}</span>
                )}
              </button>
            );
          })}
        </div>
        <div role="radiogroup" aria-label="Branch" className="inline-flex rounded-lg border border-mist-200 bg-white p-1">
          {BRANCHES.map((b) => (
            <button
              key={b}
              type="button"
              role="radio"
              aria-checked={branch === b}
              onClick={() => switchBranch(b)}
              className={`rounded-md px-4 py-2 text-sm transition-colors duration-150 ${
                branch === b ? "bg-mist-950 font-medium text-white" : "text-mist-700 hover:text-mist-950"
              }`}
            >
              {b}
            </button>
          ))}
        </div>
      </div>

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="min-w-0 space-y-5">
          {/* Open bills */}
          <div className={`${card} flex flex-wrap items-center gap-3 p-4`}>
            <span className="text-sm text-mist-600">Open bills</span>
            {bills.length === 0 && <span className="text-sm text-mist-500">None. Tap Hold to park an order.</span>}
            {bills.slice(page * BILLS_PER_PAGE, (page + 1) * BILLS_PER_PAGE).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setBillId(bill?.id === t.id ? null : t.id)}
                aria-pressed={bill?.id === t.id}
                className={`rounded-lg border px-4 py-2.5 text-base transition-colors duration-150 ${
                  bill?.id === t.id
                    ? "border-mist-600 bg-mist-600 text-white"
                    : "border-mist-200 bg-white text-mist-950 hover:border-mist-400"
                }`}
              >
                {t.name} · {formatMoney(billTotal(t))}
              </button>
            ))}
            {pages > 1 && (
              <span className="ml-auto inline-flex items-center gap-2 text-sm text-mist-600">
                <button type="button" onClick={() => setBillPage(page - 1)} disabled={page === 0} className="rounded-md border border-mist-200 px-2.5 py-1 disabled:opacity-40">
                  Prev
                </button>
                {page + 1}/{pages}
                <button type="button" onClick={() => setBillPage(page + 1)} disabled={page === pages - 1} className="rounded-md border border-mist-200 px-2.5 py-1 disabled:opacity-40">
                  Next
                </button>
              </span>
            )}
          </div>

          {/* Menu */}
          <div className={card}>
            <div className="flex gap-2 overflow-x-auto border-b border-mist-100 p-4 sm:flex-wrap">
              {groups.map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setGroupPick((p) => ({ ...p, [outlet]: g }))}
                  aria-pressed={group === g}
                  className={`shrink-0 rounded-md px-5 py-2.5 text-base transition-colors duration-150 ${
                    group === g ? "bg-cocoa-700 text-white" : "bg-sand-100 text-mist-950 hover:bg-sand-200"
                  }`}
                >
                  {g}
                </button>
              ))}
              {groups.length === 0 && (
                <p className="text-sm text-mist-600">
                  {outlet === "Café"
                    ? "No café items yet. Add them in Chef."
                    : `No ${outlet === "Bar" ? "bar stock" : "spa products"} priced at ${branch}. Set a sale price in Inventory.`}
                </p>
              )}
            </div>
            {shown.length > 0 && (
              <div className={`grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 2xl:grid-cols-4 ${busy ? "opacity-70" : ""}`}>
                {shown.map((it) => {
                  const inCart = qtyInCart(it);
                  const out = it.stock !== undefined && (it.stock <= 0 || inCart >= it.stock);
                  return (
                    <button
                      key={keyOf(it)}
                      type="button"
                      onClick={() => tap(it)}
                      disabled={out}
                      className={`relative flex min-h-24 flex-col justify-between gap-3 rounded-lg border p-4 text-left transition-colors duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 ${
                        inCart > 0 ? "border-mist-500 bg-mist-50" : "border-mist-200 bg-white hover:border-mist-400"
                      }`}
                    >
                      <span className="text-[0.95rem] leading-snug text-mist-950">{it.name}</span>
                      <span className="flex items-end justify-between gap-2">
                        <span className="text-mist-600">{formatMoney(it.price)}</span>
                        {it.stock !== undefined && (
                          <span className={`text-xs ${it.stock <= 3 ? "text-amber-700" : "text-mist-500"}`}>
                            {it.stock <= 0 ? "Out" : `${it.stock} left`}
                          </span>
                        )}
                      </span>
                      {inCart > 0 && (
                        <span className="absolute right-2 top-2 grid h-6 min-w-6 place-items-center rounded-full bg-mist-600 px-1.5 text-xs font-semibold text-white">
                          {inCart}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Current order */}
        <form id="till-order" ref={formRef} onSubmit={onSubmit} className={`${card} scroll-mt-24 xl:sticky xl:top-6`}>
          <div className="flex items-center justify-between gap-3 border-b border-mist-100 p-4">
            <h2 className="text-xs font-semibold uppercase tracking-[0.2em] text-mist-700">
              {bill ? "Open bill" : "Current order"}
            </h2>
            {bill ? (
              <button
                type="button"
                onClick={() => setBillId(null)}
                className="inline-flex items-center gap-1 text-sm text-mist-600 hover:text-mist-950"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" /> {bill.name}
              </button>
            ) : (
              <input
                name="customer"
                value={customer}
                onChange={(e) => setCustomer(e.target.value)}
                placeholder="Table or customer"
                aria-label="Table or customer"
                className="w-44 rounded-lg border border-mist-200 px-3 py-2 text-sm text-mist-950 outline-none focus:border-mist-500"
              />
            )}
          </div>

          <input type="hidden" name="location" value={branch} />
          {bill && <input type="hidden" name="tabId" value={bill.id} />}

          <div className={`max-h-80 overflow-y-auto p-4 ${busy ? "opacity-70" : ""}`}>
            {lines.length === 0 ? (
              <p className="py-6 text-center text-mist-600">Tap items to start an order.</p>
            ) : (
              <ul className="space-y-2">
                {lines.map((l) => (
                  <li key={l.key} className="flex items-center gap-2">
                    {!bill && (
                      <>
                        <input type="hidden" name="description" value={l.description} />
                        <input type="hidden" name="qty" value={l.qty} />
                        <input type="hidden" name="unitPrice" value={l.unitPrice} />
                        <input type="hidden" name="itemId" value={l.id ?? ""} />
                      </>
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm text-mist-950">{l.description}</span>
                    <button type="button" onClick={() => setQty(l, l.qty - 1)} aria-label={`One less ${l.description}`} className="rounded-md border border-mist-200 p-1.5 text-mist-700 hover:bg-mist-50">
                      <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="w-6 text-center text-sm font-semibold tabular-nums text-mist-950">{l.qty}</span>
                    <button type="button" onClick={() => setQty(l, l.qty + 1)} aria-label={`One more ${l.description}`} className="rounded-md border border-mist-200 p-1.5 text-mist-700 hover:bg-mist-50">
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="w-20 text-right text-sm tabular-nums text-mist-950">{formatMoney(l.qty * l.unitPrice)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-4 border-t border-mist-100 p-4">
            <div className="flex items-baseline justify-between">
              <span className="text-mist-700">Total</span>
              <span className="font-serif text-3xl tabular-nums text-cocoa-700">{formatMoney(total)}</span>
            </div>

            <PaymentSplitFields total={total} methods={METHODS} onBalancedChange={setBalanced} />

            {bill && bill.items.length > 0 && (
              <a
                href={`/admin/pos/tab/${bill.id}/bill`}
                target="_blank"
                rel="noopener"
                className="flex items-center justify-center gap-2 rounded-lg border border-mist-200 py-2.5 text-sm text-mist-800 hover:border-mist-400"
              >
                <Printer className="h-4 w-4" aria-hidden="true" /> Print bill
              </a>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={clear}
                disabled={lines.length === 0 && !bill}
                aria-label={bill ? "Discard bill" : "Clear order"}
                title={bill ? "Discard bill" : "Clear order"}
                className="grid w-14 place-items-center rounded-lg border border-mist-200 text-mist-600 hover:border-red-300 hover:text-red-600 disabled:opacity-40"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
              {!bill && (
                <button
                  type="button"
                  onClick={hold}
                  disabled={cart.length === 0 || busy}
                  className="rounded-lg border border-mist-200 px-5 py-3.5 text-mist-800 hover:border-mist-400 disabled:opacity-40"
                >
                  Hold
                </button>
              )}
              <button
                type="submit"
                disabled={lines.length === 0 || !balanced || active || busy}
                className="flex-1 rounded-lg bg-mist-600 py-3.5 text-lg font-medium text-white transition-colors duration-150 hover:bg-mist-700 disabled:cursor-not-allowed disabled:bg-mist-300"
              >
                Pay {formatMoney(total)}
              </button>
            </div>
          </div>
        </form>
      </div>

      {/* Today's sales */}
      <div className={`${card} overflow-hidden`}>
        <h2 className="p-5 text-xs font-semibold uppercase tracking-[0.2em] text-mist-700">
          Today at {branch} · {todayHere.length} {todayHere.length === 1 ? "sale" : "sales"} ·{" "}
          {formatMoney(todayHere.reduce((s, r) => s + r.amount, 0))}
        </h2>
        {todayHere.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="border-y border-mist-100 bg-sand-50 text-left text-xs uppercase tracking-[0.15em] text-mist-600">
                <tr>
                  <th className="px-5 py-3 font-medium">Order</th>
                  <th className="px-5 py-3 font-medium">Customer</th>
                  <th className="px-5 py-3 font-medium">Paid by</th>
                  <th className="px-5 py-3 text-right font-medium">Total</th>
                  <th className="px-5 py-3 font-medium">Receipt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-mist-100">
                {todayHere.map((s) => (
                  <tr key={s.id}>
                    <td className="px-5 py-3 font-medium text-mist-700">{s.ref}</td>
                    <td className="px-5 py-3 text-mist-950">{s.customer}</td>
                    <td className="px-5 py-3 text-mist-800">{s.method}</td>
                    <td className="px-5 py-3 text-right tabular-nums text-mist-950">{formatMoney(s.amount)}</td>
                    <td className="px-5 py-3">
                      <a href={`/admin/receipts/${s.id}/print`} target="_blank" rel="noopener" className="text-mist-600 hover:text-mist-950">
                        Reprint
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <PosStickyBar count={count} total={total} targetId="till-order" />
      {overlay}
    </div>
  );
}
