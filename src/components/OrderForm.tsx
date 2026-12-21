// src/components/OrderForm.tsx
import React, { useEffect, useState, useRef } from "react";
import { useCart } from "../context/CartContext";
import { submitOrder } from "../submitOrder";
import { checkoutPhone } from "../checkoutPhone";

interface OrderFormProps {
  onBack: () => void;
}

const directoryUrl = "/.netlify/functions/nova-poshta-directory";
type Location = { Ref: string; Description: string };

async function directory(body: Record<string, string>, signal: AbortSignal): Promise<Location[]> {
  const response = await fetch(directoryUrl, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal
  });
  const result = await response.json();
  if (!response.ok || !result.ok || !Array.isArray(result.data)) throw new Error(result.reason || "directory_error");
  return result.data;
}

function createOrderId() {
  const randomPart = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  return `MIVA-${Date.now()}-${randomPart}`;
}

export default function OrderForm({ onBack }: OrderFormProps) {
  const { items, clearCart } = useCart();
  const [orderSummary, setOrderSummary] = useState("");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const checkedPhone = checkoutPhone(phone);
  const [phoneTouched, setPhoneTouched] = useState(false);
  const showPhoneError = Boolean((phoneTouched || phone) && checkedPhone.error);
  const [savedForReview, setSavedForReview] = useState("");
  const [contact, setContact] = useState("");
  const [comments, setComments] = useState("");

  // Form submission states
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Nova Poshta integration with debounce
  const [cityQuery, setCityQuery] = useState("");
  const [filteredCities, setFilteredCities] = useState<Location[]>([]);
  const [selectedCityRef, setSelectedCityRef] = useState("");
  const [selectedCityName, setSelectedCityName] = useState("");
  const [isLoadingCities, setIsLoadingCities] = useState(false);

  const [branches, setBranches] = useState<Location[]>([]);
  const [selectedBranchRef, setSelectedBranchRef] = useState("");
  const [selectedBranchName, setSelectedBranchName] = useState("");
  const [isLoadingBranches, setIsLoadingBranches] = useState(false);
  const [deliveryLookupError, setDeliveryLookupError] = useState("");

  const submitting = useRef(false);
  const [submitError, setSubmitError] = useState("");
  const [branchHint, setBranchHint] = useState("");
  const [extraBranch, setExtraBranch] = useState<Location | null>(null);

  // Build order summary text
  useEffect(() => {
    const summary = items
      .map(
        (item) =>
          `${item.title} (${item.chosenSet}${
            item.chosenPillow ? `, наволочки: ${item.chosenPillow}` : ""
          }) ×${item.quantity} — ${item.price ? item.price * item.quantity : 'ціна уточнюється'} грн`
      )
      .join("\n");
    setOrderSummary(summary);
  }, [items]);

  // Calculate total sum
  const totalSum = items.reduce(
    (sum, item) => sum + (item.price || 0) * item.quantity,
    0
  );

  // A slow response for a previous city must never overwrite the new choice.
  useEffect(() => {
    const query = cityQuery.trim();
    if (selectedCityRef || query.length < 2) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      setIsLoadingCities(true);
      try {
        const cities = await directory({ action: "cities", query }, signal);
        if (signal.aborted) return;
        setFilteredCities(cities);
        if (!cities.length) setDeliveryLookupError("Нічого не знайдено. Перевірте назву міста або села.");
      } catch {
        if (!signal.aborted) setDeliveryLookupError("Не вдалося завантажити міста. Спробуйте ще раз.");
      } finally {
        if (!signal.aborted) setIsLoadingCities(false);
      }
    }, 350);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [cityQuery, selectedCityRef]);

  const handleCityInput = (value: string) => {
    const matches = filteredCities.filter(c => c.Description.toLowerCase() === value.trim().toLowerCase());
    const city = matches.length === 1 ? matches[0] : null;
    setCityQuery(city?.Description ?? value);
    setSelectedCityRef(city?.Ref ?? "");
    setSelectedCityName(city?.Description ?? "");
    setFilteredCities([]);
    setDeliveryLookupError("");
    setIsLoadingCities(false);
    setIsLoadingBranches(Boolean(city));
    setBranches([]);
    setSelectedBranchRef("");
    setSelectedBranchName("");
    setExtraBranch(null);
    setBranchHint("");
  };

  useEffect(() => {
    if (!selectedCityRef) return;
    const controller = new AbortController();
    const { signal } = controller;
    directory({ action: "warehouses", cityName: selectedCityName, cityRef: selectedCityRef }, signal)
      .then(items => {
        if (signal.aborted) return;
        setBranches(items);
        if (!items.length) setDeliveryLookupError("Список порожній. Введіть номер відділення або поштомата.");
      })
      .catch(() => {
        if (!signal.aborted) setDeliveryLookupError("Список не завантажився. Введіть номер відділення або поштомата.");
      })
      .finally(() => { if (!signal.aborted) setIsLoadingBranches(false); });
    return () => controller.abort();
  }, [selectedCityRef, selectedCityName]);

  // Large cities have more lockers than fit on the first directory page.
  useEffect(() => {
    const query = selectedBranchName.trim();
    if (!selectedCityRef || selectedBranchRef || !/^(?:(?:відділення|поштомат|нп)\s*)?[№#]?\s*\d{1,6}$/iu.test(query)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        const [item] = await directory({ action: "warehouse", cityName: selectedCityName, cityRef: selectedCityRef, query }, signal);
        if (signal.aborted) return;
        if (!item) throw new Error("nova_poshta_warehouse_not_found");
        setExtraBranch(item);
        setBranchHint("");
        setDeliveryLookupError("");
      } catch (error) {
        if (!signal.aborted) setBranchHint(error instanceof Error && error.message === "nova_poshta_warehouse_not_found"
          ? "За цим номером нічого не знайдено. Перевірте номер і місто."
          : "Не вдалося перевірити номер. Виберіть адресу зі списку або повторіть пошук.");
      }
    }, 450);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [selectedCityRef, selectedCityName, selectedBranchName, selectedBranchRef]);

  const onBranchSelect = (name: string) => {
    const match = branches.find(b => b.Description.toLowerCase() === name.trim().toLowerCase());
    setSelectedBranchName(name);
    setSelectedBranchRef(match?.Ref ?? "");
    setExtraBranch(null);
    setBranchHint("");
  };

  // Check if form is valid
  const isFormValid = () => {
    return fullName.trim() && 
           checkedPhone.number &&
           contact.trim() && 
           selectedCityRef && selectedBranchRef &&
           items.length > 0;
  };

  // Handle form submission
  const handleFormSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    
    if (submitting.current || !isFormValid()) return;
    submitting.current = true;
    setIsSubmitting(true);
    setSubmitError("");
    let accepted = false;
    try {
      const orderId = createOrderId();
      const orderItems = items.map((item) => ({
        id: item.id,
        title: item.title,
        chosenSet: item.chosenSet,
        chosenPillow: item.chosenPillow,
        quantity: item.quantity,
        price: item.price,
        customFitted: item.customFitted
      }));

      const fields = {
        orderId, fullName, phone: checkedPhone.number, contact: contact.trim(), city: selectedCityName, branch: selectedBranchName,
        orderSummary, totalSum: totalSum.toString(), comments
      };
      // Check storage without replacing a previous order on failed submission.
      const orderData = JSON.stringify({ ...fields, totalSum, items: orderItems });
      localStorage.setItem("miva-storage-check", "1");
      localStorage.removeItem("miva-storage-check");
      const detailedOrderSummary = items
        .map((item) => {
          let itemDetails = `• ${item.title}`;
          itemDetails += `\n  Розмір: ${item.chosenSet}`;
          if (item.chosenPillow) {
            itemDetails += `\n  Наволочки: ${item.chosenPillow}`;
          }
          itemDetails += `\n  Кількість: ${item.quantity}`;
          itemDetails += `\n  Ціна: ${item.price ? item.price * item.quantity : 'уточнюється'} грн`;
          return itemDetails;
        })
        .join('\n\n');

      const { registered, notified } = await submitOrder(fields, detailedOrderSummary, orderItems);
      accepted = true;
      clearCart();
      if (!registered) {
        setSavedForReview(orderId);
        return;
      }
      localStorage.setItem("orderData", orderData);
      localStorage.setItem("totalSum", totalSum.toString());
      if (!notified) console.warn("Order saved; Telegram delivery not fully confirmed");
      window.location.href = `/success.html?total=${totalSum}&orderId=${encodeURIComponent(orderId)}`;
    } catch {
      if (accepted) {
        setIsSubmitting(false);
        setSubmitError("Замовлення прийнято. Не оформлюйте повторно, зв’яжіться з менеджером щодо оплати.");
        return;
      }
      submitting.current = false;
      setIsSubmitting(false);
      setSubmitError("Не вдалося підтвердити замовлення. Кошик збережено. Перевірте зв’язок і уточніть у менеджера перед повторним надсиланням.");
    }
  };

  if (savedForReview) return (
    <div role="status" className="p-6 space-y-3 text-graphite">
      <h2 className="text-xl font-semibold text-brandBrown">Заявку збережено</h2>
      <p>Номер: <strong className="break-all">{savedForReview}</strong></p>
      <p>Не вдалося підтвердити реєстрацію для оплати. Не оформлюйте замовлення повторно й не переказуйте кошти до уточнення.</p>
      <p>Збережіть номер заявки та зв’яжіться з менеджером.</p>
      <button type="button" className="text-brandBrown underline" onClick={onBack}>Повернутися до кошика</button>
    </div>
  );

  return (
    <div className="p-6">
      <div className="flex items-center mb-6">
        <button
          onClick={onBack}
          className="text-graphite hover:text-brandBrown transition-colors mr-4"
          disabled={isSubmitting}
        >
          ← Назад до кошика
        </button>
        <h2 className="text-2xl font-semibold text-brandBrown">Оформлення замовлення</h2>
      </div>

      {/* Order Form */}
      <div className="max-w-lg mx-auto bg-white rounded-xl shadow-lg p-6 h-[80vh] overflow-y-auto">
        <form
          onSubmit={handleFormSubmit}
          className="space-y-4"
        >
          {/* ПІБ */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">ПІБ *</span>
            <input
              type="text"
              name="fullName"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              required
              disabled={isSubmitting}
              className="w-full border border-gray-300 rounded-lg p-3 focus:border-brandBrown focus:ring focus:ring-brandBrown/20 transition-colors disabled:bg-gray-100"
            />
          </label>

          {/* Телефон */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">Телефон *</span>
            <input
              type="tel"
              name="phone"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              onBlur={() => setPhoneTouched(true)}
              autoComplete="tel"
              maxLength={32}
              aria-invalid={showPhoneError}
              aria-describedby="checkout-phone-hint"
              required
              disabled={isSubmitting}
              placeholder="0XX XXX XX XX"
              className="w-full border border-gray-300 rounded-lg p-3 focus:border-brandBrown focus:ring focus:ring-brandBrown/20 transition-colors disabled:bg-gray-100"
            />
            <span id="checkout-phone-hint" aria-live="polite"
              className={`mt-1 block text-sm ${showPhoneError ? "text-red-700" : "text-gray-600"}`}>
              {showPhoneError ? checkedPhone.error : checkedPhone.number ? "" : "10 цифр від 0 або 12 цифр від +380."}
            </span>
          </label>

          {/* Email для електронного чека */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">Email для чека *</span>
            <input
              type="email"
              name="contact"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              required
              disabled={isSubmitting}
              autoComplete="email"
              placeholder="email@example.com"
              className="w-full border border-gray-300 rounded-lg p-3 focus:border-brandBrown focus:ring focus:ring-brandBrown/20 transition-colors disabled:bg-gray-100"
            />
          </label>

          {/* Місто (з debounced пошуком) */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">
              Місто * 
              {isLoadingCities && <span className="text-sm text-blue-600 ml-2">Пошук...</span>}
            </span>
            <div className="relative">
              <input
                type="text"
                list="city-list"
                name="city"
                value={cityQuery}
                onChange={(e) => handleCityInput(e.target.value)}
                autoComplete="off"
                required
                disabled={isSubmitting}
                placeholder="Почніть вводити місто (мін. 2 символи)..."
                className="w-full border border-gray-300 rounded-lg p-3 focus:border-brandBrown focus:ring focus:ring-brandBrown/20 transition-colors disabled:bg-gray-100"
              />
              {selectedCityName && (
                <div className="absolute right-3 top-3 text-green-600">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7"></path>
                  </svg>
                </div>
              )}
            </div>
            <datalist id="city-list">
              {filteredCities.map((c) => (
                <option key={c.Ref} value={c.Description} />
              ))}
            </datalist>
            {selectedCityName && (
              <p className="text-sm text-green-600 mt-1">✓ Обрано: {selectedCityName}</p>
            )}
            {deliveryLookupError && (
              <p className="text-sm text-red-600 mt-1">{deliveryLookupError}</p>
            )}
          </label>

          {/* Відділення Нової Пошти */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">
              Відділення Нової Пошти *
              {isLoadingBranches && <span className="text-sm text-blue-600 ml-2">Завантаження...</span>}
            </span>
            <div className="relative">
              <input
                type="text"
                list="branch-list"
                name="branch"
                value={selectedBranchName}
                onChange={(e) => onBranchSelect(e.target.value)}
                autoComplete="off"
                required
                disabled={!selectedCityRef || isSubmitting || isLoadingBranches}
                placeholder={
                  selectedCityRef
                    ? isLoadingBranches 
                      ? "Завантаження відділень..."
                      : "Оберіть відділення..."
                    : "Спочатку оберіть місто"
                }
                className="w-full border border-gray-300 rounded-lg p-3 focus:border-brandBrown focus:ring focus:ring-brandBrown/20 transition-colors disabled:bg-gray-100"
              />
              {selectedBranchRef && (
                <div className="absolute right-3 top-3 text-green-600">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7"></path>
                  </svg>
                </div>
              )}
            </div>
            <datalist id="branch-list">
              {branches.map((b) => (
                <option key={b.Ref} value={b.Description} />
              ))}
            </datalist>
            {selectedBranchRef && (
              <p className="text-sm text-green-600 mt-1">✓ Обрано відділення</p>
            )}
          </label>

          {extraBranch && (
            <button type="button" className="w-full rounded-lg border p-3 text-left text-sm text-brandBrown"
              onClick={() => {
                setSelectedBranchRef(extraBranch.Ref);
                setSelectedBranchName(extraBranch.Description);
                setExtraBranch(null);
              }}>Обрати: {extraBranch.Description}</button>
          )}
          {selectedBranchName && !extraBranch && !selectedBranchRef && (
            <p role="status" className="text-sm text-brandBrown">{branchHint || "Оберіть відділення зі списку або введіть його номер."}</p>
          )}

          {/* Замовлення (display only) */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">Замовлення</span>
            <textarea
              readOnly
              rows={6}
              className="w-full border border-gray-300 rounded-lg p-3 bg-gray-50 text-graphite resize-none"
              value={orderSummary}
            />
          </label>

          {/* Загальна сума (display) */}
          <div className="flex justify-between items-center bg-gray-50 p-4 rounded">
            <span className="text-lg font-medium text-graphite">Загальна сума:</span>
            <span className="text-lg font-semibold text-brandBrown">{totalSum} грн</span>
          </div>

          {/* Коментар */}
          <label className="block">
            <span className="text-graphite font-medium mb-2 block">
              Ваш коментар/побажання
            </span>
            <textarea
              name="comments"
              rows={3}
              value={comments}
              onChange={(e) => setComments(e.target.value)}
              disabled={isSubmitting}
              placeholder="Додаткові побажання щодо замовлення..."
              className="w-full border border-gray-300 rounded-lg p-3 focus:border-brandBrown focus:ring focus:ring-brandBrown/20 transition-colors resize-none disabled:bg-gray-100"
            />
          </label>

          {submitError && <p role="alert" className="text-sm text-red-700">{submitError}</p>}
          {/* Кнопка відправки */}
          <button
            type="submit"
            disabled={!isFormValid() || isSubmitting}
            className="w-full bg-gradient-to-r from-brandBrown to-brandBrown hover:to-gold px-6 py-3 rounded-lg font-semibold text-cream transition-all duration-300 shadow-lg hover:shadow-xl transform hover:-translate-y-1 disabled:bg-gray-400 disabled:cursor-not-allowed disabled:transform-none disabled:shadow-none"
          >
            {isSubmitting ? 'Відправка замовлення...' : 'Оформити замовлення'}
          </button>
        </form>

      </div>
    </div>
  );
}
