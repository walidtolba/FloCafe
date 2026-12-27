'use client';

import { useState } from 'react';
import { useEffect } from 'react';
import {
  ShoppingCart, UtensilsCrossed, Package, Truck, Globe,
  Plus, Minus, Trash2, Pause, MapPin, Phone, SquarePen,
  Wallet, StickyNote, Check, ListPlus
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import api from '@/lib/api';
import type { CustomPaymentMethod } from '@/lib/payment-methods';
import { useCartStore } from '@/store/cart';
import { useHeldOrdersStore } from '@/store/held-orders';
import { useAuthStore } from '@/store/auth';
import { usePosSettingsStore } from '@/store/pos-settings';
import { useTranslations } from 'use-intl';
import toast from 'react-hot-toast';
import type { Table, Order, OrderItem, CartItem, Addon, Product } from '@/lib/types';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { fractionalQuantityStep, roundToQuantityPrecision } from '@/lib/utils';
import { cartVariantUnitPrice } from '@/lib/cart-price';
import { calculateAppliedCharges } from '@/lib/charges';
import { chargesForOrderType, useChargesStore } from '@/store/charges';
import { getCurrencyFractionDigits } from '@countries';

interface Props {
  tables: Table[];
  currency: string;
  submitting: boolean;
  cartTabsBusy?: boolean;
  onHoldingChange?: (holding: boolean) => void;
  onCancelActiveTab?: () => void;
  onPlaceOrder: () => void;
  onShowTablePicker: () => void;
  onEditItem?: (item: CartItem) => void;
  variant?: 'sidebar' | 'drawer';
  existingOrder?: Order | null;
  boxExtraProducts?: Product[];
}

const orderTypeIcons = {
  dine_in: UtensilsCrossed,
  takeaway: Package,
  delivery: Truck,
  online: Globe,
};

function ItemQuantityControl({
  item,
  updateQuantity,
}: {
  item: CartItem;
  updateQuantity: (cartItemId: string, quantity: number) => void;
}) {
  const t = useTranslations('pos');
  const step = fractionalQuantityStep(item.product);
  const [draft, setDraft] = useState(() => String(item.quantity));
  const [lastQuantity, setLastQuantity] = useState(item.quantity);
  if (lastQuantity !== item.quantity) {
    setLastQuantity(item.quantity);
    setDraft(String(item.quantity));
  }

  const commitDraft = () => {
    if (step == null) return;
    const parsed = Number(draft);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDraft(String(item.quantity));
      return;
    }
    const rounded = Math.max(step, roundToQuantityPrecision(parsed, step));
    updateQuantity(item.id, rounded);
    setDraft(String(rounded));
  };

  const stepBy = (sign: 1 | -1) => {
    if (step == null) {
      updateQuantity(item.id, item.quantity + sign);
      return;
    }
    const next = roundToQuantityPrecision(item.quantity + sign * step, step);
    updateQuantity(item.id, next);
    setDraft(String(next));
  };

  if (step == null) {
    return (
      <>
        <button
          onClick={() => stepBy(-1)}
          className="touch-target rounded-full bg-muted transition-colors hover:bg-muted/70 active:bg-muted/70"
          aria-label={t('remove')}
        >
          <Minus size={16} />
        </button>
        <span className="w-6 text-center text-base font-semibold tabular-nums">{item.quantity}</span>
        <button
          onClick={() => stepBy(1)}
          className="touch-target rounded-full bg-muted transition-colors hover:bg-muted/70 active:bg-muted/70"
          aria-label={t('addItems')}
        >
          <Plus size={16} />
        </button>
      </>
    );
  }

  return (
    <>
      <button
        onClick={() => stepBy(-1)}
        className="touch-target rounded-full bg-muted transition-colors hover:bg-muted/70 active:bg-muted/70"
        aria-label={t('remove')}
      >
        <Minus size={16} />
      </button>
      <input
        type="number"
        inputMode="decimal"
        min={step}
        step={step}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commitDraft}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commitDraft();
        }}
        aria-label={t('quantity')}
        className="w-14 text-center text-base font-semibold tabular-nums border border-border bg-card rounded-md px-1 py-0.5 outline-none focus:ring-2 focus:ring-brand/30 focus:border-brand"
      />
      <button
        onClick={() => stepBy(1)}
        className="touch-target rounded-full bg-muted transition-colors hover:bg-muted/70 active:bg-muted/70"
        aria-label={t('addItems')}
      >
        <Plus size={16} />
      </button>
    </>
  );
}

function chipExtras(item: CartItem): Addon[] {
  return (item.product.addon_groups || [])
    .filter((group) => !group.is_required)
    .flatMap((group) => group.addons || [])
    .filter((addon) => addon.is_active);
}

const COLLAPSE_EXTRAS_ABOVE = 4;

function ExtraChips({
  item,
  open,
  onToggle,
}: {
  item: CartItem;
  open: boolean;
  onToggle: (cartItemId: string, addon: Addon) => void;
}) {
  const groups = (item.product.addon_groups || [])
    .filter((group) => !group.is_required)
    .map((group) => ({
      group,
      addons: (group.addons || []).filter((addon) => addon.is_active && (open || item.addons.some((a) => a.id === addon.id))),
    }))
    .filter(({ addons }) => addons.length > 0);
  if (groups.length === 0) return null;

  return (
    <div className="mt-2 space-y-1.5 border-t border-dashed border-border/70 pt-2">
      {groups.map(({ group, addons }) => (
        <div key={group.id} className="flex flex-wrap items-center gap-1.5">
          {open && <span className="me-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{group.name}</span>}
          {addons.map((addon) => {
            const selected = item.addons.some((a) => a.id === addon.id);
            return (
              <button
                key={addon.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onToggle(item.id, addon)}
                className={`inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors ${
                  selected
                    ? 'bg-brand text-white'
                    : 'bg-muted text-muted-foreground hover:text-foreground'
                }`}
              >
                {selected ? <Check size={12} /> : <Plus size={12} />}
                {addon.name}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export default function CartPanel({ tables, submitting, cartTabsBusy = false, onHoldingChange, onCancelActiveTab, onPlaceOrder, onEditItem, variant = 'sidebar', existingOrder, boxExtraProducts = [] }: Props) {
  const cart = useCartStore();
  const cartTabInlineClose = usePosSettingsStore((s) => s.cartTabInlineClose);
  const [holding, setHolding] = useState(false);
  const [boxOpen, setBoxOpen] = useState(true);
  useEffect(() => {
    onHoldingChange?.(holding);
  }, [holding, onHoldingChange]);
  const heldOrders = useHeldOrdersStore();
  const { currentTenant } = useAuthStore();
  const billingType = usePosSettingsStore((s) => s.billingType);
  const t = useTranslations('pos');
  const tCommon = useTranslations('common');
  const tOrders = useTranslations('orders');
  const tSettings = useTranslations('settings');
  const isRestaurant = (currentTenant?.business_type ?? 'restaurant') === 'restaurant';
  const fmt = useFormatCurrency();
  const canHold = isRestaurant && cart.orderType === 'dine_in' && cart.tableId && cart.items.length > 0 && billingType === 'postpaid';

  const isDeliveryOrder = cart.orderType === 'delivery';
  const [customPaymentMethods, setCustomPaymentMethods] = useState<CustomPaymentMethod[]>([]);
  useEffect(() => {
    if (!isDeliveryOrder) return;
    api.get('/payment-methods')
      .then((res) => setCustomPaymentMethods(res.data.payment_methods || []))
      .catch(() => setCustomPaymentMethods([]));
  }, [isDeliveryOrder]);

  const charges = useChargesStore((s) => s.charges);
  const loadCharges = useChargesStore((s) => s.load);
  useEffect(() => {
    void loadCharges();
  }, [loadCharges]);

  // Preview only: the backend recomputes and persists the authoritative amounts.
  const applicableCharges = chargesForOrderType(charges, cart.orderType);
  const appliedCharges = calculateAppliedCharges({
    definitions: applicableCharges,
    orderType: cart.orderType,
    subtotal: cart.subtotal(),
    discountAmount: 0,
    waivedIds: cart.waivedChargeIds,
    optedInIds: cart.optedInChargeIds,
    currencyDecimals: getCurrencyFractionDigits(currentTenant?.currency || ''),
  });
  const chargeTotal = appliedCharges.reduce(
    (sum, charge) => sum + (charge.waived ? 0 : charge.amount),
    0,
  );
  // A charge the merchant left off by default is never applied until the cashier
  // adds it, so it has to be listed here or there is no way to add it.
  const addableCharges = applicableCharges.filter(
    (charge) => !charge.is_default_active && !cart.optedInChargeIds.has(charge.id),
  );

  const handleHold = async () => {
    if (!cart.tableId) {
      toast.error(t('selectTableFirst'));
      return;
    }
    if (cart.items.length === 0) {
      toast.error(t('cartEmpty'));
      return;
    }
    const tableName = tables.find((t) => t.id === cart.tableId)?.name || cart.tableId;
    setHolding(true);
    try {
      await heldOrders.holdOrder(
        cart.tableId,
        cart.items,
        cart.customerId,
        cart.guestCount,
        cart.orderNotes,
        [...cart.waivedChargeIds],
        [...cart.optedInChargeIds],
      );
      cart.clearCart();
      toast.success(t('orderHeldFor', { table: tableName }));
    } catch {
      toast.error(t('holdOrderFailed'));
    } finally {
      setHolding(false);
    }
  };

  const isDrawer = variant === 'drawer';
  const [extrasOpen, setExtrasOpen] = useState<Record<string, boolean>>({});
  const isExtrasOpen = (item: CartItem) => extrasOpen[item.product.id] ?? chipExtras(item).length <= COLLAPSE_EXTRAS_ABOVE;
  const boxIds = new Set(boxExtraProducts.map((p) => p.id));
  const mealItems = cart.items.filter((item) => !boxIds.has(item.product.id));
  const hasBoxExtras = mealItems.length > 0 && boxExtraProducts.length > 0;
  const showBox = boxOpen && hasBoxExtras;
  const boxCount = (product: Product) =>
    cart.items.filter((item) => item.product.id === product.id).reduce((sum, item) => sum + item.quantity, 0);
  const boxTotal = boxExtraProducts.reduce((sum, p) => sum + boxCount(p), 0);
  const changeBox = (product: Product, delta: 1 | -1) => {
    const line = cart.items.find((item) => item.product.id === product.id);
    if (delta === 1) cart.addItem(product, 1);
    else if (line) cart.updateQuantity(line.id, line.quantity - 1);
  };

  return (
    <div
      data-testid="cart-shell"
      className={
        isDrawer
          ? 'flex flex-col w-full'
          : 'pos-cart-shell w-full h-full bg-card rounded-xl border border-border dark:border-border flex flex-col shadow-sm'
      }>
      {/* Order Type */}
      <div className="p-4 border-b border-border dark:border-border space-y-2">
        <div className="flex gap-1 bg-muted rounded-lg p-1">
          {(['dine_in', 'takeaway', 'delivery', 'online'] as const)
            .filter((type) => isRestaurant || type !== 'dine_in')
            .map((type) => {
              const Icon = orderTypeIcons[type];
              const showIcon = type !== 'dine_in' && type !== 'online';
              const label = type === 'dine_in' ? t('orderTypeDineIn') : type === 'takeaway' ? t('orderTypeTakeaway') : type === 'delivery' ? t('orderTypeDelivery') : t('orderTypeOnline');
              return (
                <button
                  key={type}
                  onClick={() => cart.setOrderType(type)}
                  className={`touch-target flex-1 gap-1 px-2 rounded-md text-xs font-medium transition-colors ${showIcon ? '' : 'whitespace-nowrap'} ${
                    cart.orderType === type
                      ? 'bg-card text-brand shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {showIcon && <Icon size={14} />}
                  {label}
                </button>
              );
            })}
        </div>

        {/* Delivery address and phone — shown inline when delivery is selected */}
        {cart.orderType === 'delivery' && (
          <>
            <div className="flex items-center gap-2">
              <MapPin size={14} className="text-muted-foreground shrink-0" />
              <input
                type="text"
                value={cart.deliveryAddress}
                onChange={(e) => cart.setDeliveryAddress(e.target.value)}
                placeholder={t('deliveryAddress')}
                className="flex-1 min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg focus:ring-2 focus:ring-brand focus:border-brand outline-none"
              />
            </div>
            <div className="flex items-center gap-2">
              <Phone size={14} className="text-muted-foreground shrink-0" />
              <input
                type="tel"
                value={cart.deliveryPhone}
                onChange={(e) => cart.setDeliveryPhone(e.target.value)}
                placeholder={t('deliveryPhonePlaceholder')}
                className="flex-1 min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg focus:ring-2 focus:ring-brand focus:border-brand outline-none"
              />
            </div>
          </>
        )}

        {/* Expected collection and courier note: recorded with the order, never a payment */}
        {isDeliveryOrder && (
          <>
            <label className="flex items-center gap-2">
              <Wallet size={14} className="text-muted-foreground shrink-0" />
              <span className="text-sm text-muted-foreground">{t('expectedPayment')}</span>
              <select
                value={cart.expectedPaymentMethodId !== null
                  ? `custom:${cart.expectedPaymentMethodId}`
                  : cart.expectedPaymentMethod}
                onChange={(e) => {
                  const selected = e.target.value;
                  // A configured method travels by identity, so a method named
                  // "Pending" or "Unknown" cannot be read back as a sentinel.
                  const customId = selected.startsWith('custom:')
                    ? Number(selected.slice('custom:'.length))
                    : null;
                  if (customId !== null) {
                    const method = customPaymentMethods.find((candidate) => candidate.id === customId);
                    if (method) {
                      cart.setExpectedPaymentMethod(method.name, method.id);
                      return;
                    }
                    if (customId === cart.expectedPaymentMethodId) return;
                  }
                  cart.setExpectedPaymentMethod(selected, null);
                }}
                className="flex-1 min-w-0 min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg focus:ring-2 focus:ring-brand focus:border-brand outline-none"
              >
                <option value="">{tCommon('unknown')}</option>
                <option value="pending">{tOrders('pending')}</option>
                <option value="cash">{t('methodCash')}</option>
                <option value="card">{t('methodCard')}</option>
                {customPaymentMethods.length > 0 && (
                  <optgroup label={tSettings('paymentMethods')}>
                    {customPaymentMethods.map((method) => (
                      <option key={method.id} value={`custom:${method.id}`}>{method.name}</option>
                    ))}
                  </optgroup>
                )}
                {cart.expectedPaymentMethodId !== null
                  && !customPaymentMethods.some((method) => method.id === cart.expectedPaymentMethodId) && (
                  <option value={`custom:${cart.expectedPaymentMethodId}`}>{cart.expectedPaymentMethod || tCommon('unknown')}</option>
                )}
              </select>
            </label>
            <div className="flex items-center gap-2">
              <StickyNote size={14} className="text-muted-foreground shrink-0" />
              <input
                type="text"
                value={cart.deliveryNote}
                onChange={(e) => cart.setDeliveryNote(e.target.value.slice(0, 200))}
                placeholder={t('deliveryNotePlaceholder')}
                maxLength={200}
                className="flex-1 min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg focus:ring-2 focus:ring-brand focus:border-brand outline-none"
              />
            </div>
          </>
        )}

        {/* Online platform + external order id — shown inline when online is selected */}
        {cart.orderType === 'online' && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Globe size={14} className="text-muted-foreground shrink-0" />
              <input
                type="text"
                value={cart.onlinePlatform}
                onChange={(e) => cart.setOnlinePlatform(e.target.value)}
                placeholder={t('onlinePlatformPlaceholder')}
                className="flex-1 min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg focus:ring-2 focus:ring-brand focus:border-brand outline-none"
              />
            </div>
            <input
              type="text"
              value={cart.externalOrderId}
              onChange={(e) => cart.setExternalOrderId(e.target.value)}
              placeholder={t('externalOrderIdPlaceholder')}
              className="flex-1 min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg focus:ring-2 focus:ring-brand focus:border-brand outline-none"
            />
          </div>
        )}
      </div>

      {/* Cart Items */}
      {/* min-h-0 overrides the content-based automatic minimum size, so a long
          cart scrolls its rows instead of pushing the totals and checkout out. */}
      <div data-testid="cart-items-scroll" className={isDrawer ? 'overflow-y-auto p-4 max-h-[40vh]' : 'pos-cart-items flex-1 min-h-0 overflow-y-auto p-4'}>
        {/* Previously ordered items (add-items mode) */}
        {existingOrder && existingOrder.items && existingOrder.items.filter((i: OrderItem) => i.status !== 'cancelled').length > 0 && (
          <div className="mb-3 pb-3 border-b border-dashed border-border">
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{t('alreadyOrdered')}</p>
            <div className="space-y-1.5">
              {existingOrder.items.filter((i: OrderItem) => i.status !== 'cancelled').map((item: OrderItem) => (
                <div key={item.id} className="flex justify-between items-center">
                  <span className="text-xs text-muted-foreground">{item.quantity}× {item.product_name}</span>
                  <span className="text-xs text-muted-foreground">{fmt(Number(item.total))}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {mealItems.length === 0 ? (
          <div className={`flex flex-col items-center justify-center text-muted-foreground ${existingOrder ? 'py-4' : isDrawer ? 'py-8' : 'h-full'}`}>
            <ShoppingCart size={existingOrder ? 24 : 40} />
            <p className="mt-2 text-sm">{existingOrder ? t('addNewItemsAbove') : t('cartEmpty')}</p>
          </div>
        ) : (
          <div className="space-y-3">
            {mealItems.map((item) => (
              <div key={item.id} className="border-b border-border/60 pb-3 last:border-b-0 last:pb-0">
                <div className="flex items-start gap-2">
                  <p className="min-w-0 flex-1 break-words text-sm font-medium leading-snug text-foreground">
                    {item.variant
                      ? `${item.product.name} (${item.variant.name})`
                      : item.product.name}
                  </p>
                  {chipExtras(item).length > 0 && (
                    <button
                      type="button"
                      onClick={() => setExtrasOpen((prev) => ({ ...prev, [item.product.id]: !isExtrasOpen(item) }))}
                      className={`touch-target -mt-2 shrink-0 rounded-full transition-colors hover:bg-muted active:bg-muted ${isExtrasOpen(item) ? 'text-brand' : 'text-muted-foreground'}`}
                      aria-expanded={isExtrasOpen(item)}
                      aria-label={t(isExtrasOpen(item) ? 'hideExtras' : 'showExtras')}
                      title={t(isExtrasOpen(item) ? 'hideExtras' : 'showExtras')}
                    >
                      <ListPlus size={16} />
                    </button>
                  )}
                  <button
                    onClick={() => cart.removeItem(item.id)}
                    className="touch-target -me-2 -mt-2 shrink-0 rounded-full text-muted-foreground transition-colors hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/40 dark:hover:text-red-400 active:bg-red-50 dark:active:bg-red-950/40"
                    aria-label={t('remove')}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
                <div className="min-w-0">
                  {item.addons.some((a) => !chipExtras(item).some((c) => c.id === a.id)) && (
                    <div className="mt-0.5">
                      {item.addons.filter((a) => !chipExtras(item).some((c) => c.id === a.id)).map((a) => (
                        <p key={a.id} className="break-words text-xs text-muted-foreground">
                          + {a.name}{(a.quantity || 1) > 1 ? ` ×${a.quantity}` : ''} {Number(a.price) > 0 && `(${fmt(Number(a.price) * (a.quantity || 1))})`}
                        </p>
                      ))}
                    </div>
                  )}
                  {item.special_instructions && (
                    <p className="text-xs text-muted-foreground italic mt-0.5 break-words">{item.special_instructions}</p>
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-muted-foreground">
                    {fmt(cartVariantUnitPrice(item, cart.orderType === 'online' && cart.onlinePlatform.trim().length > 0))}
                  </p>
                  <div className="flex items-center gap-1.5">
                    {onEditItem && (
                      <button
                        onClick={() => onEditItem(item)}
                        className="touch-target shrink-0 gap-1 rounded-full bg-amber-100 px-3 text-xs font-medium text-amber-700 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/60 dark:active:bg-amber-950/60 transition-colors hover:bg-amber-200 active:bg-amber-200"
                      >
                        <SquarePen size={12} />
                        {tCommon('edit')}
                      </button>
                    )}
                    <ItemQuantityControl item={item} updateQuantity={cart.updateQuantity} />
                  </div>
                </div>
                <ExtraChips item={item} open={isExtrasOpen(item)} onToggle={cart.toggleItemAddon} />
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Cart Footer */}
      <div data-testid="cart-footer" className="p-3 border-t border-border dark:border-border">
        {cart.items.length > 0 && (
          <div className="mb-2">
            {hasBoxExtras && (
              <div role="tablist" data-testid="cart-box-extras" className="mb-1.5 flex gap-1 rounded-lg bg-muted p-0.5">
                {([['note', t('orderNotesTab')], ['box', t('boxExtras')]] as const).map(([key, label]) => {
                  const active = (key === 'box') === showBox;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setBoxOpen(key === 'box')}
                      className={`flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors ${
                        active ? 'bg-card text-brand shadow-sm' : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {label}
                      {key === 'box' && boxTotal > 0 && (
                        <span className="rounded-full bg-brand px-1.5 py-0.5 text-[10px] leading-none text-white">{boxTotal}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="grid">
              <div
                className={`col-start-1 row-start-1 transition-opacity duration-200 ${showBox ? 'pointer-events-none opacity-0' : 'opacity-100'}`}
                aria-hidden={showBox}
                inert={showBox}
              >
                <textarea
                  value={cart.orderNotes}
                  onChange={(e) => cart.setOrderNotes(e.target.value.slice(0, 200))}
                  placeholder={t('orderNotesPlaceholder')}
                  rows={1}
                  maxLength={200}
                  title={`${cart.orderNotes.length}/200`}
                  className="w-full min-h-11 px-3 py-2 text-sm border border-border bg-card rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-brand/30 focus:border-brand"
                />
              </div>
              {hasBoxExtras && (
                <div
                  className={`col-start-1 row-start-1 grid grid-cols-2 content-start gap-1.5 transition-opacity duration-200 ${showBox ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
                  aria-hidden={!showBox}
                  inert={!showBox}
                >
                  {boxExtraProducts.map((product) => (
                    <div key={product.id} className="flex flex-col items-center rounded-lg bg-muted/60 px-2 py-1">
                      <span className="w-full truncate text-center text-xs font-medium">{product.name.replace(/\s*\(box\)$/i, '')}</span>
                      <div className="mt-0.5 flex items-center gap-2">
                        <button type="button" onClick={() => changeBox(product, -1)} disabled={boxCount(product) === 0} className="flex h-8 w-8 items-center justify-center rounded-full bg-card disabled:opacity-40" aria-label={t('remove')}><Minus size={14} /></button>
                        <span className="w-5 text-center text-sm font-semibold tabular-nums">{boxCount(product)}</span>
                        <button type="button" onClick={() => changeBox(product, 1)} className="flex h-8 w-8 items-center justify-center rounded-full bg-card" aria-label={t('addItems')}><Plus size={14} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
        <div className="flex justify-between text-sm">
          <span className="text-muted-foreground">{t('items')}</span>
          <span className="font-medium">{cart.itemCount()}</span>
        </div>
        <div className="flex justify-between mb-2 text-lg">
          <span className="font-semibold text-foreground">{t('subtotal')}</span>
          <span className="font-bold text-brand">
            {fmt(cart.subtotal())}
          </span>
        </div>
        {(appliedCharges.length > 0 || addableCharges.length > 0) && (
          <div className="mb-4 space-y-1" data-testid="cart-charges">
            {appliedCharges.map((charge) => {
              const definition = applicableCharges.find((c) => c.id === charge.id);
              const isOptional = definition?.is_optional ?? false;
              return (
                <div key={charge.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className={charge.waived ? 'text-muted-foreground line-through' : 'text-muted-foreground'}>
                    {charge.name}
                  </span>
                  <span className="flex items-center gap-2">
                    <span className={charge.waived ? 'text-muted-foreground line-through' : 'font-medium'}>
                      {fmt(charge.amount)}
                    </span>
                    {isOptional && (
                      <button
                        type="button"
                        onClick={() => cart.toggleWaiveCharge(charge.id)}
                        aria-pressed={charge.waived}
                        className="text-xs px-2 py-0.5 rounded border border-border text-muted-foreground hover:text-foreground"
                      >
                        {charge.waived ? t('applyCharge') : t('waiveCharge')}
                      </button>
                    )}
                    {!definition?.is_default_active && (
                      <button
                        type="button"
                        onClick={() => cart.toggleOptedInCharge(charge.id)}
                        aria-pressed={!cart.optedInChargeIds.has(charge.id)}
                        className="text-xs px-2 py-0.5 rounded border border-border text-muted-foreground hover:text-foreground"
                      >
                        {cart.optedInChargeIds.has(charge.id) ? t('removeCharge') : t('addCharge')}
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
            {addableCharges.map((charge) => (
              <div key={charge.id} className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">{charge.name}</span>
                <button
                  type="button"
                  onClick={() => cart.toggleOptedInCharge(charge.id)}
                  className="text-xs px-2 py-0.5 rounded border border-border text-muted-foreground hover:text-foreground"
                >
                  {t('addCharge')}
                </button>
              </div>
            ))}
            {appliedCharges.length > 0 && (
              <div className="flex justify-between text-sm font-medium">
                <span>{t('chargesTotal')}</span>
                <span>{fmt(chargeTotal)}</span>
              </div>
            )}
          </div>
        )}
        <div className="flex gap-2">
          {!cartTabInlineClose && cart.cartTabs().length > 1 && (
            <Button
              variant="outline"
              onClick={onCancelActiveTab}
              disabled={cartTabsBusy || submitting || holding}
              className="flex-1"
            >
              {t('cancelActiveTab')}
            </Button>
          )}
          {canHold && (
            <Button variant="outline" onClick={handleHold} className="flex-1">
              <Pause size={14} className="me-1" /> {t('holdButton')}
            </Button>
          )}
          <Button
            onClick={onPlaceOrder}
            disabled={submitting || cart.items.length === 0}
            className="flex-1"
            size="lg"
          >
            {submitting ? t('placing') : t('placeOrderButton')}
          </Button>
        </div>
      </div>
    </div>
  );
}
