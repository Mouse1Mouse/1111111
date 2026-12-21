// Match the two Ukrainian number formats accepted by normalizeUkrainianPhone.
export function checkoutPhone(input: string) {
  const raw = input.trim();
  const digits = raw.replace(/\D/g, "");
  const local = digits.startsWith("0");
  const international = digits.startsWith("380");
  const missing = (local ? 10 : 12) - digits.length;
  const hint = "Введіть номер у форматі 0XX XXX XX XX або +380 XX XXX XX XX.";
  if (!/^\+?[\d\s()–-]+$/.test(raw) || (!local && !international) ||
      (local && raw.startsWith("+")) || missing < 0) {
    return { number: "", error: hint };
  }
  if (missing > 0) {
    const unit = missing === 1 ? "цифра" : missing <= 4 ? "цифри" : "цифр";
    return { number: "", error: `Залишилось ввести: ${missing} ${unit}.` };
  }
  return { number: local ? "+38" + digits : "+" + digits, error: "" };
}
