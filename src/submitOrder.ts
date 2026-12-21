// Only the form submission establishes acceptance. A notification failure
// must never prompt the customer to submit the same order a second time.
export async function submitOrder(fields: Record<string, string>, detailedSummary: string, items: unknown[] = []) {
  const saved = await fetch("/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, "form-name": "offline-order" }).toString(),
    signal: AbortSignal.timeout(20000)
  });
  if (!saved.ok) throw new Error("order_not_confirmed");

  try {
    const response = await fetch("/.netlify/functions/telegram-notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...fields, items, orderSummary: detailedSummary, paymentMethod: "Спосіб оплати ще не обрано"
      }),
      signal: AbortSignal.timeout(10000)
    });
    const result = await response.json();
    return {
      registered: result?.registered === true || (response.ok && result?.success === true),
      notified: response.ok && result?.success === true && result.sent > 0 && result.failed === 0
    };
  } catch {
    return { registered: false, notified: false };
  }
}
