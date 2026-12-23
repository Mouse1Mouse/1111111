import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ORDER_STATUSES,
  applyVerifiedMonobankCredit,
  attachTtn,
  canBindMonobankPrepayment,
  calculateNovaPaySettlement,
  cleanText,
  createOrder,
  createOrderId,
  escapeHtml,
  formatOrderHtml,
  isValidCustomerOrderNumber,
  isValidEmail,
  isValidPhone,
  isValidTtn,
  markNovaPayReceived,
  markPrepaymentReceived,
  markReceiptDone,
  normalizeCustomerOrderNumber,
  normalizeUkrainianPhone,
  parseAmount,
  parseTtnFromOrderCard,
  statusLabel,
  updateOrderDetails
} from '../lib/order-core.js';
import { INDIVIDUAL_SET } from '../lib/product-catalog.js';
import {
  applyPrepaymentChoice,
  extractOrderFromImage,
  extractOrderFromText,
  normalizeExtractedDraft
} from '../lib/order-extractor.js';
import { createPackingLabelDocument } from '../lib/packing-label.js';
import { exactKopecks } from '../lib/exact-kopecks.js';
import {
  diagnoseMonobankIbanPrepaymentCandidate, findMonobankIbanPrepaymentCandidate,
  findMonobankIbanPrepaymentCandidateForOrder, resolveMonobankFopAccountId, verifyMonobankIbanPrepayment
} from '../lib/monobank-iban-prepayment.js';
import { createMonobankPrepaymentStore, MONOBANK_CANDIDATE_TTL_MS } from '../lib/monobank-prepayment-store.js';
import { MONOBANK_PRECARD_LOOKBACK_DAYS } from '../lib/monobank-prepayment-window.js';
import { claimWaybillAction } from '../lib/nova-poshta-claim.js';
import {
  checkboxReadinessCallback,
  checkboxReadinessPreviewEnabled,
  formatCheckboxReadinessPreview
} from '../lib/checkbox-readiness-preview.js';
import { buildNewCheckboxDeliveryPreview, formatNewCheckboxDeliveryPreview } from '../lib/checkbox-delivery-preview.js';
import {
  checkboxDeliveryPilotNotice, holdsManualCheckboxReceipt, planCheckboxDeliveryPilot, registerPreparedCheckboxDelivery
} from '../lib/checkbox-delivery-pilot.js';
import { createCheckboxDeliveryAttemptStore } from '../lib/checkbox-delivery-attempt.js';
import {
  acceptLinkedCheckoutAdvance, checkLinkedCheckoutBeforeWaybill, eligibleLinkedCheckout, holdsLinkedCheckboxReceipt, linkedCheckoutNotice,
  linkedAdvancePaused, linkedCheckoutPreview, linkedOpeningMode, planLinkedCheckout, registerLinkedCheckout
} from '../lib/checkbox-delivery-linked.js';
import {
  confirmFiscalReceiptCatalog,
  formatFiscalReceiptDraftHtml,
  prepareFiscalReceiptDraft
} from '../lib/fiscal-receipt.js';
import {
  DEFAULT_CHECKBOX_CASH_ID,
  FISCAL_SHIFT_STATUSES,
  cancelShiftClose,
  cancelShiftOpen,
  confirmShiftClose,
  confirmShiftOpen,
  createFiscalShiftState,
  formatFiscalShiftHtml,
  kyivDay,
  requestShiftClose,
  requestShiftOpen,
  summarizeFiscalDay
} from '../lib/fiscal-shift.js';
import {
  STANDARD_PARCEL,
  LARGE_PARCEL,
  createNovaPoshtaWaybill,
  downloadNovaPoshtaMarking,
  isNovaPoshtaConfigured,
  parseSenderWarehouseSelection,
  parseShipmentPreviewOptions,
  prepareNovaPoshtaShipment as prepareCarrierShipment,
  shipmentOptionsForCorrectedCity
} from '../lib/nova-poshta.js';
import {
  clearSession,
  claimAction,
  claimUpdate,
  completeAction,
  connectOrderStore,
  getAction,
  getFiscalShiftState,
  getOrder as getCanonicalOrder,
  getSession,
  listBotErrors,
  listOrders,
  releaseAction,
  saveBotError,
  saveFiscalShiftState,
  saveOrder as saveCanonicalOrder,
  saveSession
} from '../lib/order-store.js';
import { deriveWebhookSecret, parseChatIds, telegramClient } from '../lib/telegram-client.js';
import { db, change, indexOrder, read, stateKey, operators, patchState } from '../lib/ops-store.js';
import { cancelUnshipped, cancellableCard } from '../lib/cancel-order.js';
import { panel, dashboard, hubButton, warnDuplicate, compactButtons, compactCard } from '../lib/ops-dashboard.js';
import { readCheckboxShift } from '../lib/delivery-audit.js';
import { checkboxDeliveryAdvanceId as advanceIdForCard } from '../lib/checkbox-delivery-linked-attempt.js';

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control':'no-store',
    ...(statusCode === 405 ? { Allow:'POST' } : {}) },
  body: JSON.stringify(body)
});

function safeEqual(actual, expected) {
  const left = Buffer.from(String(actual || ''));
  const right = Buffer.from(String(expected || ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

function money(value) {
  return `${Number(value).toFixed(2)} грн`;
}

const MONO_ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
const MONO_REFERENCE = /^[A-Za-z0-9+/_-][A-Za-z0-9+/_=:.\-]{0,119}$/u;
const monobankPrepaymentEnabled = () => process.env.MIVA_MONOBANK_PREPAYMENT === 'enabled';
const MONO_PILOT_DURATION_MS = 60 * 60 * 1000;
const MONO_CANDIDATE_NONCE = /^[A-Za-z0-9_-]{22}$/u;

function monobankPilotCard(id) {
  if (process.env.MIVA_MONOBANK_PREPAYMENT !== 'check' || typeof id !== 'string' || !MONO_ORDER_ID.test(id)) return null;
  const [pilotId, openedAt, extra] = (process.env.MIVA_MONOBANK_PILOT ?? '').split('@');
  if (pilotId !== id || extra !== undefined || !openedAt) return null;
  const openedMs = Date.parse(openedAt);
  return Number.isFinite(openedMs) && openedMs > 0 && new Date(openedMs).toISOString() === openedAt ? openedMs : null;
}

function monobankPilotActive(id) {
  const opened = monobankPilotCard(id);
  const now = Date.now();
  return opened !== null && opened <= now && now - opened < MONO_PILOT_DURATION_MS;
}

function activeMonobankPilotStart(id) {
  return monobankPilotActive(id) ? new Date(monobankPilotCard(id)).toISOString() : null;
}

const monobankStatementConfigured = () => Boolean(process.env.MONOBANK_STATEMENT_TOKEN &&
  (process.env.MONOBANK_STATEMENT_FOP_IBAN || process.env.MONOBANK_STATEMENT_ACCOUNT_ID) &&
  process.env.MONOBANK_STATEMENT_TOKEN !== process.env.MONOBANK_TOKEN);
const monobankBindings = (lambdaEvent) => createMonobankPrepaymentStore({ fetchImpl: globalThis.fetch, lambdaEvent,
  uncachedEdgeURL: process.env.MIVA_MONOBANK_BLOBS_UNCACHED_URL,
  applyVerifiedCredit: applyVerifiedMonobankCredit });

async function getOrder(id, lambdaEvent, { pilot = false, bankCard = false } = {}) {
  const order = await getCanonicalOrder(id);
  // The scoped card can still display an existing binding after the pilot expires.
  if ((!bankCard && !monobankPrepaymentEnabled() && (!pilot || monobankPilotCard(id) === null)) ||
      !MONO_ORDER_ID.test(id) || order?.id !== id || !canBindMonobankPrepayment(order)) {
    return order;
  }
  try {
    const binding = await monobankBindings(lambdaEvent).readVerifiedMonobankPrepayment(id, order);
    return binding.kind === 'bound' ? binding.order : order;
  } catch {
    return order;
  }
}

async function saveOrder(order, previousDraft) {
  // The financial evidence lives in the separate protected binding. Never copy
  // it into a generic whole-card write from another workflow.
  if (!order.monobankPrepaymentEvidence) return saveCanonicalOrder(order,previousDraft);
  const canonical = { ...order };
  delete canonical.monobankPrepaymentEvidence;
  await saveCanonicalOrder(canonical,previousDraft);
  return order;
}

function allowedTelegramChats() {
  return parseChatIds(process.env.TELEGRAM_OPERATOR_CHAT_IDS || process.env.TELEGRAM_CHAT_IDS);
}

function eligiblePrivateBankChatId(update) {
  const senderId = String(update?.from?.id ?? '');
  if (update?.chat?.type !== 'private' || update.from?.is_bot !== false ||
      !/^[1-9]\d{0,19}$/u.test(senderId) || senderId !== String(update.chat.id) ||
      !allowedTelegramChats().includes(senderId)) return null;
  return senderId;
}

function isPrivateBankOperator(update) {
  const senderId = eligiblePrivateBankChatId(update);
  if (!senderId) return false;
  const dedicatedPair = process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS;
  // Only the two verified private operators; a bad pair never falls back.
  if (dedicatedPair !== undefined) {
    const pair = /^([1-9]\d{0,19}),([1-9]\d{0,19})$/u.exec(dedicatedPair);
    return Boolean(pair && pair[1] !== pair[2] && (pair[1] === senderId || pair[2] === senderId));
  }
  const dedicatedOperator = process.env.MIVA_MONOBANK_OPERATOR_CHAT_ID;
  // An explicit value only narrows Monobank permission; it never broadens the
  // webhook allowlist and an invalid value cannot fall through to older rules.
  if (dedicatedOperator !== undefined) return dedicatedOperator === senderId;
  const explicitOperators = process.env.TELEGRAM_OPERATOR_CHAT_IDS;
  if (explicitOperators !== undefined) return parseChatIds(explicitOperators).includes(senderId);
  // Preserve the single-owner deployment, not legacy group or multi-chat access.
  const legacyIds = [...new Set(parseChatIds(process.env.TELEGRAM_CHAT_IDS))];
  return legacyIds.length === 1 && legacyIds[0] === senderId;
}

function monobankCardOperator(update) {
  // Keep the new workflow opt-in and limited to the explicit, verified pair.
  return process.env.MIVA_MONOBANK_CARD_RECONCILIATION === 'enabled' &&
    /^(?:check|enabled)$/u.test(process.env.MIVA_MONOBANK_PREPAYMENT ?? '') &&
    typeof process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS === 'string' &&
    monobankStatementConfigured() && isPrivateBankOperator(update);
}

function canSearchMonobankCard(order) {
  return order?.source === 'instagram' && typeof order.id === 'string' && MONO_ORDER_ID.test(order.id) &&
    canBindMonobankPrepayment(order) && !order.monobankPrepaymentEvidence;
}

function monobankPrompt(order) {
  return [
    `🏦 Передоплата для <b>${escapeHtml(order.id)}</b>: <b>${money(order.prepaymentAmount)}</b>.`,
    'Звірте платника й призначення у виписці ФОП. Підтверджуйте лише переказ за IBAN саме за це замовлення, а не переказ із NovaPay. Збігу суми замало:',
    `<code>/mono ${escapeHtml(order.id)} НОМЕР_ОПЕРАЦІЇ</code>`,
    `Вкажіть точний номер операції або банківської квитанції з виписки. Переказ може бути до ${MONOBANK_PRECARD_LOOKBACK_DAYS} діб до створення картки.`,
    'Не надсилайте токен, IBAN, скрін виписки чи дані покупця. Ця дія не створює чек.'
  ].join('\n');
}

const MONO_CANDIDATE_ERRORS = new Map([
  ['monobank_statement_not_found', 'За цю дату не знайдено зарахування, де збігаються сума й ім’я платника.'],
  ['monobank_statement_ambiguous', 'Знайдено кілька можливих переказів. Для звірки потрібен точний номер операції.'],
  ['monobank_statement_payer_invalid', 'У картці немає імені покупця, придатного для точної звірки.'],
  ['monobank_statement_date_invalid', 'Вкажіть дату переказу у форматі РРРР-ММ-ДД.'],
  ['monobank_statement_time_invalid', 'Вкажіть час із застосунку у форматі ГГ:ХХ.'],
  ['monobank_statement_date_outside_window', 'Дата переказу поза дозволеним періодом звірки.']
]);

const MONO_BANK_ERRORS = new Map([
  ['monobank_account_not_configured', 'Не задано коректний IBAN гривневого рахунку ФОП.'],
  ['monobank_account_rate_limited', 'Monobank обмежив запити до рахунку. Зачекайте хвилину й перевірте ще раз.'],
  ['monobank_account_not_found', 'За налаштуваннями не знайдено саме гривневий рахунок ФОП.'],
  ['monobank_account_ambiguous', 'Не вдалося однозначно зіставити рахунок ФОП.'],
  ['monobank_account_unavailable', 'Monobank не підтвердив доступ до рахунку ФОП.'],
  ['monobank_statement_not_configured', 'Виписку Monobank ще не підключено.'],
  ['monobank_statement_rate_limited', 'Monobank обмежив запити до виписки. Зачекайте хвилину й перевірте ще раз.'],
  ['monobank_statement_not_found', 'Такої операції в перевіреній виписці не знайдено.'],
  ['monobank_statement_not_posted', 'Операція не є завершеним зарахуванням у гривні.'],
  ['monobank_statement_mismatch', 'Операція не збігається із сумою або часом передоплати в картці.'],
  ['monobank_statement_order_ineligible', 'Автозвірка доступна тільки для нових активних замовлень з післяплатою.'],
  ['monobank_statement_ambiguous', 'За цим номером не вдалося однозначно визначити операцію у виписці.'],
  ['monobank_statement_incomplete', 'Виписка неповна; підтвердити операцію не вдалося.']
]);

function validMonobankDay(value) {
  const date = value ? new Date(`${value}T00:00:00.000Z`) : null;
  return date !== null && Number.isFinite(date.getTime()) && date.toISOString().startsWith(`${value}T`);
}

const MONO_PROBE_FIELD_STATUS = new Map([
  ['absent', 'відсутнє'],
  ['exact', 'збігається з карткою'],
  ['decorated', 'збігається після видалення оформлення'],
  ['both_words', 'містить обидва слова з імені картки в іншому тексті'],
  ['one_word', 'містить одне слово з імені картки'],
  ['no_words', 'не містить слів з імені картки'],
  ['unreadable', 'не вдалося порівняти']
]);
const MONO_PROBE_NAME_DIFFERENCE = new Map([
  ['latin_i', 'латинська I/i замість кириличної І/і'],
  ['mixed_script', 'схожий символ іншого алфавіту'],
  ['language_i', 'різниця між кириличними І/і та И/и'],
  ['initial', 'друге слово може бути ініціалом'],
  ['single_edit', 'у другому слові є відмінність в одному символі'],
  ['adjacent_swap', 'у другому слові переставлені два сусідні символи'],
  ['unknown', 'причину не розпізнано']
]);

async function handleMonobankProbe(bot, message, rawText, lambdaEvent) {
  const chatId = String(message.chat.id);
  if (!isPrivateBankOperator(message)) {
    await bot.sendMessage(chatId, 'Тест доступний лише в приватному чаті уповноваженого оператора.');
    return;
  }
  const [, id, paymentDate, paymentTime] = rawText.match(
    /^\/mono_probe(?:@\w+)?[ \t]+([^\s]+)[ \t]+(\d{4}-\d{2}-\d{2})[ \t]+((?:[01]\d|2[0-3]):[0-5]\d)$/iu
  ) ?? [];
  if (!validMonobankDay(paymentDate)) {
    await bot.sendMessage(chatId, 'Використайте /mono_probe НОМЕР_КАРТКИ РРРР-ММ-ДД ГГ:ХХ (час із Monobank).');
    return;
  }
  const pilotStartedAt = activeMonobankPilotStart(id);
  if (!pilotStartedAt || !monobankStatementConfigured()) {
    await bot.sendMessage(chatId, 'Діагностику для цієї картки зараз не ввімкнено.');
    return;
  }
  const stillActive = () => activeMonobankPilotStart(id) === pilotStartedAt;
  try {
    const snapshot = await monobankBindings(lambdaEvent).readOrder(id);
    if (snapshot.kind !== 'found' || snapshot.order.id !== id || !canBindMonobankPrepayment(snapshot.order)) {
      await bot.sendMessage(chatId, 'Картку не вдалося перевірити для звірки. Виписку не запитували.');
      return;
    }
    if (!stillActive()) {
      await bot.sendMessage(chatId, 'Час діагностики минув. Виписку не запитували.');
      return;
    }
    const { MONOBANK_STATEMENT_TOKEN: statementToken, MONOBANK_STATEMENT_FOP_IBAN: fopIban,
      MONOBANK_STATEMENT_ACCOUNT_ID: configuredAccount } = process.env;
    const accountId = fopIban
      ? await resolveMonobankFopAccountId({ statementToken, fopIban }) : configuredAccount;
    if ((configuredAccount && configuredAccount !== accountId) || !stillActive()) {
      await bot.sendMessage(chatId, 'Налаштування звірки вже неактуальні. Виписку не запитували.');
      return;
    }
    const report = await diagnoseMonobankIbanPrepaymentCandidate({ order: snapshot.order,
      payerName: snapshot.order.customerName, paymentDate, paymentTime, statementAccountId: accountId, statementToken,
      inspectNameFields: true });
    if (!stillActive()) {
      await bot.sendMessage(chatId, 'Час діагностики минув. Платіж не прив’язували.');
      return;
    }
    await bot.sendMessage(chatId, [
      `🏦 Діагностика Monobank для <b>${escapeHtml(id)}</b>`,
      `Завершені зарахування потрібної суми за день: ${report.amountCredits}.`,
      `У вказану хвилину (Київ або Берлін): ${report.nearTimeCredits}.`,
      `З них з іменем платника в API: ${report.nearTimeWithName}; з ім’ям як у картці: ${report.nearTimeWithMatchingName}; з відповідною сумою операції: ${report.nearTimeWithMatchingOperationAmount}.`,
      ...(report.nameFields ? [
        `Поля API: counterName — ${MONO_PROBE_FIELD_STATUS.get(report.nameFields.counterName)}; description — ${MONO_PROBE_FIELD_STATUS.get(report.nameFields.description)}; comment — ${MONO_PROBE_FIELD_STATUS.get(report.nameFields.comment)}.`,
        ...(report.counterpartyOrganization ? ['Ознака організації в counterName: так.'] : []),
        ...(report.counterpartyDifference ? [
          `Точне слово в картці: ${report.counterpartyDifference.exactWord}; відмінність у counterName: ${MONO_PROBE_NAME_DIFFERENCE.get(report.counterpartyDifference.kind)}.`
        ] : [])
      ] : []),
      'Платіж не прив’язували. Чеки не створювалися.'
    ].join('\n'));
  } catch (error) {
    const explanation = MONO_CANDIDATE_ERRORS.get(error?.code) || MONO_BANK_ERRORS.get(error?.code) ||
      'Не вдалося прочитати виписку за вказаний день.';
    await bot.sendMessage(chatId, `⚠️ ${explanation} Платіж не прив’язували.`);
  }
}

async function handleMonobankCandidate(bot, message, rawText, lambdaEvent) {
  const chatId = String(message.chat.id);
  if (!isPrivateBankOperator(message)) {
    await bot.sendMessage(chatId, 'Тест доступний лише в приватному чаті уповноваженого оператора.');
    return;
  }
  const [, id, paymentDate, dryRun] = rawText.match(
    /^\/mono_find(?:@\w+)?[ \t]+([^\s]+)[ \t]+(\d{4}-\d{2}-\d{2})(?:[ \t]+(--dry-run))?$/iu
  ) ?? [];
  if (!validMonobankDay(paymentDate)) {
    await bot.sendMessage(chatId, 'Використайте /mono_find НОМЕР_КАРТКИ РРРР-ММ-ДД (дата переказу за Києвом).');
    return;
  }
  await proposeMonobankCandidate(bot, chatId, id, lambdaEvent, { paymentDate, dryRun: Boolean(dryRun) });
}

async function proposeMonobankCandidate(bot, chatId, id, lambdaEvent, { paymentDate, dryRun = false, cardOperator = null }) {
  const pilotStartedAt = cardOperator ? null : activeMonobankPilotStart(id);
  const stillActive = cardOperator
    ? () => monobankCardOperator(cardOperator) : () => activeMonobankPilotStart(id) === pilotStartedAt && pilotStartedAt !== null;
  if (!MONO_ORDER_ID.test(id) || !stillActive() || !monobankStatementConfigured()) {
    await bot.sendMessage(chatId, 'Пошук переказу для цієї картки зараз не ввімкнено.');
    return;
  }
  try {
    const bindings = monobankBindings(lambdaEvent);
    const snapshot = await bindings.readOrder(id);
    if (snapshot.kind !== 'found' || snapshot.order.id !== id || !canSearchMonobankCard(snapshot.order)) {
      await bot.sendMessage(chatId, 'Картку не вдалося перевірити для звірки. Виписку не запитували.');
      return;
    }
    const prior = await bindings.readVerifiedMonobankPrepayment(id, snapshot.order);
    if (prior.kind !== 'not_bound') {
      await bot.sendMessage(chatId, prior.kind === 'bound'
        ? 'У цієї картки вже є звірений платіж. Виписку не запитували.'
        : 'Стан прив’язки не підтверджено. Виписку не запитували.');
      return;
    }
    if (!stillActive()) {
      await bot.sendMessage(chatId, 'Час тестової звірки минув. Виписку не запитували.');
      return;
    }
    const { MONOBANK_STATEMENT_TOKEN: statementToken, MONOBANK_STATEMENT_FOP_IBAN: fopIban,
      MONOBANK_STATEMENT_ACCOUNT_ID: configuredAccount } = process.env;
    const accountId = fopIban
      ? await resolveMonobankFopAccountId({ statementToken, fopIban }) : configuredAccount;
    if (configuredAccount && configuredAccount !== accountId) {
      await bot.sendMessage(chatId, 'Налаштування рахунку ФОП не збігаються. Виписку не запитували.');
      return;
    }
    if (!stillActive()) {
      await bot.sendMessage(chatId, 'Час тестової звірки минув. Виписку не запитували.');
      return;
    }
    const createdAt = new Date().toISOString();
    const lookup = cardOperator ? findMonobankIbanPrepaymentCandidateForOrder : findMonobankIbanPrepaymentCandidate;
    const match = await lookup({ order: snapshot.order, payerName: snapshot.order.customerName,
      paymentDate, statementAccountId: accountId, statementToken, now: createdAt });
    if (!stillActive()) {
      await bot.sendMessage(chatId, 'Час тестової звірки минув. Платіж не прив’язували.');
      return;
    }
    const time = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv',
      dateStyle: 'short', timeStyle: 'medium' }).format(new Date(match.receivedAt));
    if (dryRun) {
      await bot.sendMessage(chatId, [
        `🏦 Тест: знайдено можливий переказ для <b>${escapeHtml(id)}</b>: <b>${money(match.amountKopecks / 100)}</b>.`,
        `Зараховано: ${escapeHtml(time)} (Київ). Ім’я та прізвище платника збігаються з карткою.`,
        'Платіж не прив’язували. Чеки не створювалися.'
      ].join('\n'));
      return;
    }
    const nonce = randomBytes(16).toString('base64url');
    const candidate = { ...match, orderId: id, reviewedBy: chatId, nonce, createdAt, expectedEtag: snapshot.etag, accountId };
    const saved = cardOperator
      ? await bindings.saveMonobankCardCandidate(candidate)
      : await bindings.saveMonobankCandidate({ ...candidate, pilotStartedAt });
    if (saved.kind !== 'saved' || !stillActive()) {
      await bot.sendMessage(chatId, 'Не вдалося підготувати підтвердження. Платіж не прив’язували.');
      return;
    }
    await bot.sendMessage(chatId, [
      `🏦 Можливий переказ для <b>${escapeHtml(id)}</b>: <b>${money(match.amountKopecks / 100)}</b>`,
      `Зараховано: ${escapeHtml(time)} (Київ). Ім’я та прізвище платника збігаються з карткою.`,
      'Звірте у Monobank час, платника й призначення. Підтверджуйте лише переказ за IBAN саме за це замовлення. Діє до 5 хвилин. Чек не створюється.'
    ].join('\n'), { reply_markup: { inline_keyboard: [[{
      // One prefix byte + at most 40 ID bytes + colon + 22 nonce bytes.
      text: 'Підтвердити цей переказ', callback_data: cardOperator ? `~${id}:${nonce}` : `mono_pick:${nonce}`
    }]] } });
  } catch (error) {
    const cardExplanation = cardOperator && ({
      monobank_statement_not_found: 'Не знайдено переказу, де збігаються сума та ім’я. Перевірте виписку вручну.',
      monobank_statement_ambiguous: 'Знайдено кілька можливих переказів. Бот нічого не вибрав — перевірте виписку вручну.'
    })[error?.code];
    const explanation = cardExplanation || MONO_CANDIDATE_ERRORS.get(error?.code) ||
      MONO_BANK_ERRORS.get(error?.code) || 'Підготувати звірку не вдалося.';
    await bot.sendMessage(chatId, `⚠️ ${explanation} Платіж не прив’язували.`);
  }
}

async function confirmMonobankCandidate(bot, callback, nonce, lambdaEvent, cardId = null) {
  const chat = callback.message?.chat;
  const chatId = String(chat?.id ?? '');
  const id = cardId ?? (process.env.MIVA_MONOBANK_PILOT ?? '').split('@', 1)[0];
  const actor = { chat, from: callback.from };
  const pilotStartedAt = cardId ? null : activeMonobankPilotStart(id);
  const stillActive = cardId ? () => monobankCardOperator(actor)
    : () => isPrivateBankOperator(actor) && pilotStartedAt !== null && activeMonobankPilotStart(id) === pilotStartedAt;
  if (!MONO_ORDER_ID.test(id) || !stillActive() || !MONO_CANDIDATE_NONCE.test(nonce)) {
    await bot.sendMessage(chatId, 'Підтвердження недоступне в цьому чаті або тест уже закінчився.');
    return;
  }
  const bindings = monobankBindings(lambdaEvent);
  const lookup = { orderId: id, reviewedBy: chatId, nonce, now: new Date().toISOString() };
  const preview = cardId
    ? await bindings.readMonobankCardCandidate(lookup)
    : await bindings.readMonobankCandidate({ ...lookup, pilotStartedAt });
  if (preview.kind !== 'candidate' || !stillActive() ||
      Date.now() - Date.parse(preview.candidate.createdAt) >= MONOBANK_CANDIDATE_TTL_MS) {
    await bot.sendMessage(chatId, 'Це підтвердження вже неактуальне. Платіж не прив’язували.');
    return;
  }
  const { accountId, transactionId, amountKopecks, receivedAt, createdAt, expectedEtag } = preview.candidate;
  const result = await bindings.bindVerifiedMonobankPrepayment({ orderId: id, expectedEtag, evidence: {
    orderId: id, accountId, transactionId, amountKopecks, receivedAt, verifiedAt: createdAt, reviewedBy: chatId,
    currency: 'UAH', direction: 'credit', status: 'completed', source: 'monobank_iban', confirmed: true
  } });
  if (result.kind === 'bound') {
    const status = `✅ Платіж звірено й прив’язано до картки <b>${escapeHtml(id)}</b>. Чеки не створювалися.`;
    if (cardId) {
      await bot.sendMessage(chatId, `${formatOrderHtml(result.order)}\n\n${status}`, {
        reply_markup: orderButtons(result.order, { bankCard: true })
      });
    } else await bot.sendMessage(chatId, status);
  } else {
    const explanation = result.kind === 'credit_already_claimed' || result.kind === 'order_already_claimed'
      ? 'Платіж або картка вже мають прив’язку. Повторно нічого не прив’язували.'
      : 'Прив’язку не підтверджено. Відкрийте актуальну картку; не повторюйте звірку, поки результат не з’ясовано.';
    await bot.sendMessage(chatId, `⚠️ ${explanation}`);
  }
}

async function handleMonobankStatus(bot, message, rawText, lambdaEvent) {
  const chatId = String(message.chat.id);
  const mode = process.env.MIVA_MONOBANK_PREPAYMENT;
  if (!isPrivateBankOperator(message)) {
    const privateId = mode === 'check' ? eligiblePrivateBankChatId(message) : null;
    const accessMessage = 'Звірка передоплати доступна лише в приватному чаті уповноваженого оператора.';
    await bot.sendMessage(chatId, privateId
      ? `${accessMessage}\nВаш Telegram ID: <code>${privateId}</code>. Цей чат ще не має окремого доступу до Monobank. Банк і сховище не перевіряли.`
      : accessMessage);
    return;
  }
  if (mode !== 'check' && mode !== 'enabled') {
    await bot.sendMessage(chatId, 'Перевірку налаштувань Monobank вимкнено.');
    return;
  }
  const [, id] = rawText.match(/^\/mono_status(?:@\w+)?[ \t]+([^\s]+)$/iu) ?? [];
  if (!id || !MONO_ORDER_ID.test(id)) {
    await bot.sendMessage(chatId, 'Використайте /mono_status НОМЕР_КАРТКИ. Виписку не запитуємо, чеків не створюємо.');
    return;
  }
  const lines = ['🏦 Перевірка підключення Monobank'];
  let order;
  try { order = await monobankBindings(lambdaEvent).readOrder(id); } catch { /* Report a coarse storage status. */ }
  if (order?.kind === 'found') {
    lines.push('✅ Сховище: актуальну картку прочитано.');
    const statementToken = process.env.MONOBANK_STATEMENT_TOKEN;
    const fopIban = process.env.MONOBANK_STATEMENT_FOP_IBAN;
    try {
      if (!statementToken || !fopIban || statementToken === process.env.MONOBANK_TOKEN) {
        lines.push('⚠️ Рахунок ФОП: для перевірки потрібні окремий токен виписки й IBAN.');
      } else {
        const accountId = await resolveMonobankFopAccountId({ statementToken, fopIban }, { fetchImpl: globalThis.fetch });
        const configuredAccount = process.env.MONOBANK_STATEMENT_ACCOUNT_ID;
        lines.push(configuredAccount && configuredAccount !== accountId
          ? '⚠️ Рахунок ФОП: налаштування рахунку не збігаються.'
          : '✅ Рахунок ФОП: Monobank підтвердив гривневий рахунок.');
      }
    } catch (error) {
      lines.push(`⚠️ Рахунок ФОП: ${MONO_BANK_ERRORS.get(error?.code) || 'Доступ не підтверджено.'}`);
    }
  } else {
    lines.push(order?.kind === 'order_not_found' ? '⚠️ Сховище: картку не знайдено.'
      : '⚠️ Сховище: актуальний стан картки не підтверджено.', 'ℹ️ Рахунок ФОП не перевіряли.');
  }
  lines.push('Виписку не запитували, чеків не створювали.');
  await bot.sendMessage(chatId, lines.join('\n'));
}

async function handleMonobankPrepayment(bot, message, rawText, lambdaEvent) {
  const chatId = String(message.chat.id);
  if (!isPrivateBankOperator(message)) {
    await bot.sendMessage(chatId, 'Звірка передоплати доступна лише в приватному чаті уповноваженого оператора.');
    return;
  }
  const [, id, reference] = rawText.match(/^\/mono(?:@\w+)?[ \t]+([^\s]+)[ \t]+([^\s]+)$/iu) ?? [];
  const fullyEnabled = monobankPrepaymentEnabled();
  if ((!fullyEnabled && !monobankPilotActive(id)) || !monobankStatementConfigured()) {
    await bot.sendMessage(chatId, 'Звірку виписки Monobank ще не підключено.');
    return;
  }
  if (!id || !MONO_ORDER_ID.test(id) || !reference || !MONO_REFERENCE.test(reference)) {
    await bot.sendMessage(chatId, 'Відкрийте потрібне замовлення і натисніть «Звірити передоплату Monobank».');
    return;
  }
  let result;
  try {
    const bindings = monobankBindings(lambdaEvent);
    const snapshot = await bindings.readOrder(id);
    if (snapshot.kind === 'store_unverified') {
      await bot.sendMessage(chatId, '⚠️ Не вдалося перевірити актуальний стан картки в сховищі. Виписку не запитували.');
      return;
    }
    if (snapshot.kind !== 'found' || snapshot.order.id !== id || !canBindMonobankPrepayment(snapshot.order)) {
      await bot.sendMessage(chatId, 'Картку не знайдено або вона не підходить для звірки передоплати. Нічого не змінено.');
      return;
    }
    const existing = await bindings.readVerifiedMonobankPrepayment(id, snapshot.order);
    if (existing.kind === 'bound') {
      await bot.sendMessage(chatId, 'У цієї картки вже є звірений платіж. Новий номер не перевіряли; нічого не змінено.');
      return;
    }
    if (existing.kind !== 'not_bound') {
      result = existing;
    } else {
      if (!fullyEnabled && !monobankPilotActive(id)) {
        await bot.sendMessage(chatId, 'Час тестової звірки минув. Виписку не запитували.');
        return;
      }
      const { order } = snapshot;
      const statementToken = process.env.MONOBANK_STATEMENT_TOKEN;
      const fopIban = process.env.MONOBANK_STATEMENT_FOP_IBAN;
      const configuredAccount = process.env.MONOBANK_STATEMENT_ACCOUNT_ID;
      const accountId = fopIban
        ? await resolveMonobankFopAccountId({ statementToken, fopIban }, { fetchImpl: globalThis.fetch })
        : configuredAccount;
      if (configuredAccount && accountId !== configuredAccount) {
        await bot.sendMessage(chatId, '⚠️ Налаштування рахунку ФОП не збігаються. Виписку не запитували.');
        return;
      }
      const now = new Date().toISOString();
      if (!fullyEnabled && !monobankPilotActive(id)) {
        await bot.sendMessage(chatId, 'Час тестової звірки минув. Виписку не запитували.');
        return;
      }
      const evidence = await verifyMonobankIbanPrepayment({ order, reference,
        statementAccountId: accountId, statementToken, now,
        operatorAttestation: { orderId: id, accountId, reference, amountKopecks: exactKopecks(order.prepaymentAmount),
          source: 'monobank_iban', confirmed: true, confirmedBy: String(message.from.id), confirmedAt: now }
      }, { fetchImpl: globalThis.fetch });
      if (!fullyEnabled && !monobankPilotActive(id)) {
        await bot.sendMessage(chatId, 'Час тестової звірки минув. Платіж не прив’язували.');
        return;
      }
      result = await bindings.bindVerifiedMonobankPrepayment({ orderId: id, expectedEtag: snapshot.etag, evidence });
    }
  } catch (error) {
    const explanation = MONO_BANK_ERRORS.get(error?.code) || 'Підтвердити результат звірки не вдалося.';
    await bot.sendMessage(chatId, `⚠️ ${explanation}`);
    return;
  }
  if (result.kind !== 'bound') {
    const reason = result.kind === 'credit_already_claimed' ? 'Цей платіж уже використано для звірки.'
      : 'Платіж не вдалося надійно прив’язати. Перевірте актуальну картку; не повторюйте прив’язку, поки результат не з’ясовано.';
    await bot.sendMessage(chatId, `⚠️ ${reason}`);
    return;
  }
  await bot.sendMessage(chatId, `${formatOrderHtml(result.order)}\n\n✅ Платіж звірено й прив’язано до цієї картки. Чеки не створювалися.`, {
    reply_markup: orderButtons(result.order)
  });
}

const MENU_BUTTONS = Object.freeze({
  ADD: '📥 Додати замовлення',
  ORDERS: '📋 Активні замовлення',
  CASH: '🧾 Каса і Z-звіт',
  HELP: 'ℹ️ Допомога',
  CANCEL: '❌ Скасувати'
});

const MAIN_KEYBOARD = Object.freeze({
  keyboard: [
    [{ text: MENU_BUTTONS.ADD }],
    [{ text: MENU_BUTTONS.ORDERS }, { text: MENU_BUTTONS.CASH }],
    [{ text: dashboard }, { text: MENU_BUTTONS.HELP }]
  ],
  resize_keyboard: true,
  is_persistent: true
});

const CANCEL_KEYBOARD = Object.freeze({
  keyboard: [[{ text: MENU_BUTTONS.CANCEL }]],
  resize_keyboard: true,
  is_persistent: true
});

async function sendMainMenu(bot, chatId, text = HELP_TEXT) {
  return bot.sendMessage(chatId, text, { reply_markup: MAIN_KEYBOARD });
}

const INPUT_SESSION_MODES = new Set([
  'await_np_city_correction',
  'await_order_input',
  'new_order',
  'await_np_sender_warehouse',
  'await_np_weight',
  'await_np_dimensions',
  'await_np_description',
  'await_ai_edit',
  'await_order_edit',
  'await_ttn',
  'await_receipt',
  'await_z_report'
]);

async function getSessionForModes(chatId, expectedModes) {
  const modes = new Set(expectedModes);
  let session = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    session = await getSession(chatId);
    if (session && modes.has(session.mode)) return session;
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return session;
}

async function getSessionForInput(chatId) {
  const session = await getSessionForModes(chatId, INPUT_SESSION_MODES);
  return ['saved_card','idle'].includes(session?.mode) ? null : session;
}

const cancelCardButton = id => ({ text: '❌ Скасувати картку', callback_data: 'card_cancel:' + id });
const rememberCard = (chatId, orderId, previewMessageId) => saveSession(chatId, {
  mode:'saved_card', orderId, previewMessageId, updatedAt:new Date().toISOString()
});
const cancelModes = new Set(['saved_card','await_order_edit','choose_np_settlement',
  'confirm_nova_poshta_ttn','creating_nova_poshta_ttn','await_np_city_correction',
  'await_np_sender_warehouse','await_np_weight','await_np_dimensions','await_np_description']);

async function cancelCard(bot, chatId, actor, event, id, messageId) {
  if (eligiblePrivateBankChatId(actor) !== chatId) return bot.sendMessage(chatId,'Скасування доступне автору в приватному чаті.');
  let result;
  try {
    result = await cancelUnshipped(db(event),id,chatId);
  } catch {
    return bot.sendMessage(chatId,'Не вдалося підтвердити скасування. Перевірте цю картку в /orders, не створюйте дубль.');
  }
  if (result === 'stale') return bot.sendMessage(chatId,'Картка змінилася або належить іншому оператору. Перевірте /orders.');
  if (result !== 'cancelled') {
    return bot.sendMessage(chatId,result === 'busy'
      ? '⚠️ Запит на ТТН уже був. Картку не скасовано. Перевірте Нову пошту, не створюйте замовлення повторно.'
      : '⚠️ Картку не скасовано: є ТТН, прив’язка платежу, дані каси або замовлення закрите. Не повторюйте аванс.',
    {reply_markup:{inline_keyboard:[[{text:'Переглянути картку',callback_data:'ops:'+id}]]}});
  }
  const current = await read(db(event),'sessions/' + chatId + '.json');
  if (current?.orderId === id && cancelModes.has(current.mode)) await clearSession(chatId);
  const text = 'Скасовано картку ' + escapeHtml(id) + ' без ТТН. Можна додати замовлення заново.';
  if (messageId) await replaceOrSendMessage(bot,chatId,messageId,text,{reply_markup:{inline_keyboard:[]}});
  if (messageId && current && current.orderId !== id) return;
  return sendMainMenu(bot,chatId,messageId ? 'Оберіть наступну дію:' : text);
}

function orderButtons(order, { bankCard = false } = {}) {
  const rows = [];
  if (order.cancelledAt || order.status === ORDER_STATUSES.CANCELLED) return undefined;
  if (order.ttn && holdsLinkedCheckboxReceipt(order)) return compactButtons(order).reply_markup;
  const linked = eligibleLinkedCheckout(order);
  if (!linked && bankCard && canSearchMonobankCard(order)) {
    rows.push([{ text: '🏦 Звірити з Monobank', callback_data: `mono_card:${order.id}` }]);
  } else if (!linked && monobankPrepaymentEnabled() && MONO_ORDER_ID.test(order.id) && canBindMonobankPrepayment(order) &&
      !order.monobankPrepaymentEvidence) {
    rows.push([{ text: '🏦 Звірити передоплату Monobank', callback_data: `mono_verify:${order.id}` }]);
  }
  if (order.status === ORDER_STATUSES.AWAITING_PREPAYMENT && !linked) {
    rows.push([{ text: `✅ Позначити передоплату вручну ${money(order.prepaymentAmount)}`, callback_data: `prepaid:${order.id}` }]);
  }
  if ((linked || [ORDER_STATUSES.READY_TO_SHIP, ORDER_STATUSES.AWAITING_NOVAPAY].includes(order.status)) && !order.ttn) {
    if (isNovaPoshtaConfigured()) {
      rows.push([{ text: '🚚 Створити ТТН автоматично', callback_data: `np_prepare:${order.id}` }]);
    }
    rows.push([{ text: '✍️ Ввести ТТН вручну', callback_data: `ttn:${order.id}` }]);
  }
  if (order.ttn && isNovaPoshtaConfigured()) {
    rows.push([
      { text: '🖨 A4 + опис', callback_data: `np_label:a4:${order.id}` },
      { text: '🏷 100×100 + опис', callback_data: `np_label:zebra:${order.id}` }
    ]);
  }
  if (order.status === ORDER_STATUSES.AWAITING_NOVAPAY && !holdsLinkedCheckboxReceipt(order)) {
    rows.push([{ text: `💰 Ручна звірка NovaPay ${money(order.codAmount)}`, callback_data: `novapay_check:${order.id}` }]);
  }
  const readinessCallback = checkboxReadinessCallback(order.id);
  if (checkboxReadinessPreviewEnabled() && order.ttn && !holdsLinkedCheckboxReceipt(order) &&
      order.status === ORDER_STATUSES.AWAITING_NOVAPAY && readinessCallback) {
    rows.push([{ text: '🔎 Перевірити картку для Checkbox', callback_data: readinessCallback }]);
  }
  if (order.status === ORDER_STATUSES.READY_FOR_RECEIPT && !holdsManualCheckboxReceipt(order)) {
    rows.push([{ text: '🧾 Перевірити чернетку CheckBox', callback_data: `fiscal_preview:${order.id}` }]);
  }
  if (holdsManualCheckboxReceipt(order) && !holdsLinkedCheckboxReceipt(order)) {
    rows.push([{ text: '🔎 Стан проєкту Checkbox Delivery', callback_data: `cb_ettn_status:${order.id}` }]);
  }
  if (!order.ttn && ![ORDER_STATUSES.CLOSED, ORDER_STATUSES.CANCELLED, ORDER_STATUSES.RECEIPT_DONE].includes(order.status)) {
    rows.push([{ text: '✏️ Редагувати замовлення', callback_data: `order_edit:${order.id}` }]);
    if (cancellableCard(order)) rows.push([cancelCardButton(order.id)]);
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}

async function sendOrder(bot, chatId, order, receiptInstructions = false, options = {}) {
  if (order.ttn && holdsLinkedCheckboxReceipt(order) && operators().includes(String(chatId))) {
    const state = await read(db(options.lambdaEvent),stateKey(order.id)) || {};
    return bot.sendMessage(chatId,compactCard(order,state),compactButtons(order,state));
  }
  return bot.sendMessage(chatId, formatOrderHtml(order, { receiptInstructions }), {
    reply_markup: orderButtons(order, options)
  });
}

async function replaceOrSendMessage(bot, chatId, messageId, text, options = {}) {
  if (messageId) {
    try {
      return await bot.editMessageText(chatId, messageId, text, options);
    } catch {
      // A fresh message is a safe fallback for old or non-editable Telegram messages.
    }
  }
  return bot.sendMessage(chatId, text, options);
}

function errorCategory(error, fallback = 'system') {
  const code = String(error?.message || '');
  if (code.includes('city')) return 'city';
  if (code.includes('warehouse') || code.includes('destination')) return 'branch';
  if (code.includes('phone')) return 'phone';
  if (code.startsWith('ai_') || code.startsWith('order_text') || code.startsWith('image_')) return 'recognition';
  if (code.startsWith('nova_poshta')) return 'nova_poshta';
  return fallback;
}

async function logBotError(chatId, stage, error, order = null, details = {}) {
  const entry = {
    category: errorCategory(error, stage),
    stage: cleanText(stage, 60),
    orderId: cleanText(order?.id || details.orderId, 40),
    chatId: String(chatId || ''),
    code: cleanText(error?.message || 'unknown_error', 120),
    reason: cleanText(error?.publicMessage || details.reason, 180),
    city: cleanText(order?.city || details.city, 120),
    branch: cleanText(order?.branch || details.branch, 180),
    phone: cleanText(order?.phone || details.phone, 40),
    shipmentDescription: cleanText(details.shipmentDescription, 80),
    createdAt: new Date().toISOString()
  };
  // Keep the operator's private details out of the platform logs.
  console.error('bot_operation_failed', JSON.stringify({
    category: entry.category, stage: entry.stage, orderId: entry.orderId,
    code: /^[a-z][a-z0-9_]{0,80}$/u.test(entry.code) ? entry.code : 'unknown_error',
    ...(error?.settlementRole ? { settlementRole: error.settlementRole } : {})
  }));
  try {
    await saveBotError(entry);
  } catch (storeError) {
    console.error('bot_error_log_failed', cleanText(storeError?.message, 120));
  }
}

async function showErrorJournal(bot, chatId) {
  const entries = await listBotErrors({ limit: 10 });
  if (!entries.length) {
    await bot.sendMessage(chatId, '✅ Журнал помилок порожній.');
    return;
  }
  const labels = {
    city: '🏙 Місто',
    branch: '📦 Відділення',
    phone: '📞 Телефон',
    recognition: '🤖 Розпізнавання',
    nova_poshta: '🚚 Нова пошта',
    novapay_monitor: '💰 Моніторинг NovaPay',
    system: '⚙️ Система'
  };
  const lines = entries.map((entry) => [
    `<b>${labels[entry.category] || labels.system}</b> · ${escapeHtml(entry.orderId || 'без номера')}`,
    `Причина: ${escapeHtml(entry.reason || entry.code || entry.message || 'невідома')}`,
    entry.city ? `Місто: ${escapeHtml(entry.city)}` : '',
    entry.branch ? `Відділення: ${escapeHtml(entry.branch)}` : '',
    entry.phone ? `Телефон: ${escapeHtml(entry.phone)}` : ''
  ].filter(Boolean).join('\n'));
  await bot.sendMessage(chatId, `<b>🧰 Останні помилки бота</b>\n\n${lines.join('\n\n')}`);
}

function defaultSenderWarehouse() {
  return parseSenderWarehouseSelection(
    process.env.NOVA_POSHTA_DEFAULT_SENDER_WAREHOUSE || 'Нетішин, №2'
  ) || { city: 'Нетішин', branch: 'Відділення №2', number: '2' };
}

function shipmentErrorText(error) {
  const messages = {
    nova_poshta_not_configured: 'API Нової пошти ще не підключено в Netlify.',
    nova_poshta_sender_missing: 'У бізнес-акаунті не знайдено відправника.',
    nova_poshta_sender_details_missing: 'У відправника не знайдено адресу або контактну особу.',
    nova_poshta_destination_missing: 'У замовленні немає міста або відділення.',
    nova_poshta_city_not_found: 'Не вдалося знайти це місто в довіднику Нової пошти. Виправте назву міста в замовленні.',
    nova_poshta_city_ambiguous: 'У довіднику Нової пошти є кілька населених пунктів із такою назвою.',
    nova_poshta_warehouse_not_found: 'Не вдалося знайти це відділення Нової пошти. Виправте місто або відділення в замовленні.',
    nova_poshta_warehouse_ambiguous: 'Знайдено кілька схожих відділень. Уточніть номер або адресу відділення в замовленні.',
    nova_poshta_rate_limited: 'Нова пошта тимчасово обмежила кількість API-запитів. Бот уже виконав автоматичні повтори.',
    nova_poshta_directory_timeout: 'Довідник Нової пошти не відповів вчасно. Спробуйте ще раз пізніше.',
    nova_poshta_directory_unavailable: 'Немає зв’язку з довідником Нової пошти. Спробуйте ще раз пізніше.',
    invalid_recipient_phone: 'Телефон клієнта не підходить для створення ТТН.',
    nova_poshta_api_failed: 'Нова пошта відхилила запит. Перевірте API-ключ і дані бізнес-акаунта.',
    invalid_shipment_weight: 'Оберіть правильну вагу відправлення.',
    invalid_shipment_dimensions: 'Перевірте розміри пакунка.',
    nova_poshta_waybill_missing: 'Нова пошта не повернула номер ТТН.',
    nova_poshta_marking_failed: 'Не вдалося отримати етикетку Нової пошти.'
  };
  const code = cleanText(error?.message, 180);
  const base = messages[code] || 'Не вдалося виконати операцію з Новою поштою.';
  const detail = cleanText(error?.publicMessage || (!messages[code] ? code : ''), 180);
  return detail ? `${base}\n\nДеталі: ${detail}` : base;
}

function settlementButtonText(description) {
  const text = cleanText(description, 180);
  return [...text].slice(0, 60).join('');
}

async function promptForSettlementChoice(
  bot,
  chatId,
  order,
  error,
  shipmentOptions = {},
  messageId = null
) {
  const settlements = Array.isArray(error?.settlements)
    ? error.settlements.filter((item) => item?.Ref && item?.Description).slice(0, 10)
    : [];
  if (error?.message !== 'nova_poshta_city_ambiguous' || !settlements.length) return false;

  const settlementRole = error.settlementRole === 'sender' ? 'sender' : 'recipient';
  await saveSession(chatId, {
    mode: 'choose_np_settlement',
    orderId: order.id,
    settlementRole,
    settlements,
    shipmentOptions,
    previewMessageId: messageId,
    updatedAt: new Date().toISOString()
  });
  const heading = settlementRole === 'sender'
    ? 'Перевірте та оберіть населений пункт відправника:'
    : 'Перевірте та оберіть населений пункт отримувача, район і область:';
  await replaceOrSendMessage(bot, chatId, messageId, `<b>${heading}</b>`, {
    reply_markup: {
      inline_keyboard: [
        ...settlements.map((item, index) => [{
          text: settlementButtonText(item.Description),
          callback_data: `np_city:${index}:${order.id}`
        }]),
        [{ text: '✏️ Виправити картку', callback_data: 'order_edit:' + order.id }, cancelCardButton(order.id)]
      ]
    }
  });
  return true;
}

const isIndividualSet = preview => preview?.fiscalItems?.[0]?.sku === INDIVIDUAL_SET.sku;

const LINKED_ITEM_QUESTIONS = {
  product: 'Уточніть назву товару в картці — бот не зміг визначити позицію для чека.',
  quantity: 'Уточніть кількість у картці — запишіть, скільки штук кожної позиції.',
  price: 'Уточніть ціну в картці — бот не зміг однозначно звірити ціни позицій із загальною сумою.'
};

function shipmentPreviewHtml(shipment) {
  const weight = shipment.weight ? `${Number(shipment.weight).toFixed(1)} кг` : 'потрібно обрати';
  const dimensions = shipment.dimensions || {};
  return [
    '<b>🚚 Перевірка перед створенням ТТН</b>',
    '',
    `👤 ${escapeHtml(shipment.recipientName)}`,
    `📞 ${escapeHtml(shipment.recipientPhone)}`,
    `📍 ${escapeHtml(shipment.recipientCityName)}, ${escapeHtml(shipment.warehouseDescription)}`,
    `📦 Вага: <b>${escapeHtml(weight)}</b>`,
    `📐 Розмір: <b>${Number(dimensions.length)}×${Number(dimensions.width)}×${Number(dimensions.height)} см</b>`,
    `🏷 Напис на етикетці: <b>${escapeHtml(shipment.description || 'Постільна білизна')}</b>`,
    `🔢 Внутрішній номер: <b>${escapeHtml(shipment.description || 'Постільна білизна')}</b>`,
    'Щоб додати код, до підтвердження надішліть цей колір із номером або натисніть «Змінити напис на етикетці».',
    `💰 Оголошена вартість: <b>${money(shipment.totalAmount)}</b>`,
    `💵 Післяплата NovaPay: <b>${money(shipment.codAmount)}</b>`,
    ...(shipment.linkedCheckout ? [
      shipment.linkedCheckout.email && !shipment.linkedCheckout.fiscalIssue && !linkedAdvancePaused()
        ? (shipment.linkedCheckout.sendEmail ? '📧 Надіслати обидва чеки через Checkbox: ' : '📧 Надсилання вимкнено · перевірте адресу: ') +
          escapeHtml(shipment.linkedCheckout.email) : null,
      `🧾 Уже отриманий аванс: <b>${money(shipment.linkedCheckout.prepaymentKopecks / 100)}</b>`,
      isIndividualSet(shipment.linkedCheckout)
        ? `🧵 Підтверджуєте 1 індивідуальний комплект за ${money(shipment.totalAmount)} з усіма складовими. Якщо щось продається окремо — виправте товари перед створенням ТТН.`
        : null,
      LINKED_ITEM_QUESTIONS[shipment.linkedCheckout.fiscalIssue]
        ? `⚠️ <b>Без чека й проєкту.</b> ${LINKED_ITEM_QUESTIONS[shipment.linkedCheckout.fiscalIssue]} Натисніть «Уточнити товар» і вкажіть основний товар, розмір і кількість, а потім додаткові товари.`
        : linkedAdvancePaused()
        ? '«Створити ТТН» підтверджує, що аванс отримано. Автоматичний чек і проєкт на залишок вимкнені; їх потрібно опрацювати вручну.'
        : '«Створити ТТН» підтверджує, що аванс уже отримано й чек на нього ще не пробивали. Бот оформить чек і підготує проєкт на залишок.'
    ] : []),
    `🚛 Доставку оплачує: <b>${shipment.deliveryPayer === 'Sender' ? 'MIVA' : 'клієнт'}</b>`,
    shipment.sender.cityDescription && shipment.sender.warehouseNumber
      ? `📤 Звідки: <b>${escapeHtml(shipment.sender.cityDescription)}, відділення №${escapeHtml(shipment.sender.warehouseNumber)}</b>`
      : null,
    `🏠 Відправник: ${escapeHtml(shipment.sender.description)}, ${escapeHtml(shipment.sender.addressDescription)}`,
    '',
    shipment.weight
      ? '⚠️ Після підтвердження буде створено справжню ТТН у бізнес-кабінеті Нової пошти.'
      : '❗ Спочатку оберіть фактичну вагу запакованого замовлення.'
  ].filter((line) => line !== null).join('\n');
}

const parcelPresets = [STANDARD_PARCEL, LARGE_PARCEL];
function sameParcel(shipment, pack) {
  return shipment.weight === pack.weight && ['length','width','height'].every(k =>
    shipment.dimensions?.[k] === pack.dimensions[k]);
}

function shipmentPreviewKeyboard(shipment) {
  const rows = [];
  rows.push(parcelPresets.map(pack => {
    const { weight, dimensions: { length, width, height } } = pack;
    const active = sameParcel(shipment, pack);
    return { text: `${active ? '✓ ' : ''}${weight} кг · ${length}×${width}×${height}`,
      callback_data: `np_pack:${weight}:${shipment.orderId}` };
  }));
  if (!shipment.weight) {
    rows.push([
      { text: '1 кг', callback_data: `np_weight:1:${shipment.orderId}` },
      { text: '2 кг', callback_data: `np_weight:2:${shipment.orderId}` }
    ]);
    rows.push([
      { text: '3 кг', callback_data: `np_weight:3:${shipment.orderId}` },
      { text: '4 кг', callback_data: `np_weight:4:${shipment.orderId}` }
    ]);
  }
  rows.push([
    { text: '⚖️ Інша вага', callback_data: `np_weight:other:${shipment.orderId}` },
    { text: '📐 Інші габарити', callback_data: `np_dims:${shipment.orderId}` }
  ]);
  rows.push([{ text: '🏷 Змінити напис на етикетці', callback_data: `np_description:${shipment.orderId}` }]);
  const nextPayer = shipment.deliveryPayer === 'Sender' ? 'Recipient' : 'Sender';
  rows.push([{
    text: shipment.deliveryPayer === 'Sender' ? '💳 Платитиме клієнт' : '💳 Платитиме MIVA',
    callback_data: `np_payer:${nextPayer}:${shipment.orderId}`
  }]);
  if (shipment.weight) {
    const preview = shipment.linkedCheckout;
    if (preview?.email && !preview.fiscalIssue && !linkedAdvancePaused()) {
      rows.push([{text:preview.sendEmail ? 'Не надсилати на email' : 'Підтверджую email для чеків',
        callback_data:'np_email:' + preview.nonce + ':' + shipment.orderId}]);
    }
    const confirmation = shipment.linkedCheckout?.nonce ? `${shipment.linkedCheckout.nonce}:` : '';
    if (preview?.fiscalIssue || isIndividualSet(preview)) {
      rows.push([{ text: '✏️ Уточнити товар', callback_data: `order_field:items:${shipment.orderId}` }]);
    }
    rows.push([{ text: preview?.fiscalIssue ? '⚠️ Лише ТТН — без чека й проєкту'
      : isIndividualSet(preview) ? '✅ 1 комплект за ' + money(shipment.totalAmount) + ' — створити ТТН'
      : '✅ Підтвердити й створити ТТН',
      callback_data: `${isIndividualSet(preview) ? 'np_bundle' : 'np_create'}:${confirmation}${shipment.orderId}` }]);
  }
  rows.push([{ text: '📤 Змінити відділення відправки', callback_data: `np_sender:${shipment.orderId}` }]);
  rows.push([{ text: '↩️ До картки', callback_data: 'order_back:' + shipment.orderId }, cancelCardButton(shipment.orderId)]);
  return { inline_keyboard: rows };
}

async function sendShipmentPreview(bot, chatId, session, messageId = null) {
  const { shipment: preparedShipment } = session;
  const shipment = preparedShipment.linkedCheckout ? { ...preparedShipment,
    linkedCheckout: { ...preparedShipment.linkedCheckout, nonce: randomBytes(9).toString('base64url') }
  } : preparedShipment;
  // Telegram may fall back to a new message or leave an old keyboard visible.
  // Every render has a fresh nonce, including same-message edits.
  await saveSession(chatId, { ...session, shipment });
  return replaceOrSendMessage(bot, chatId, messageId, shipmentPreviewHtml(shipment), {
    reply_markup: shipmentPreviewKeyboard(shipment)
  });
}

async function prepareNovaPoshtaShipment(order, options) {
  const shipment = await prepareCarrierShipment(order, options);
  const linkedCheckout = linkedCheckoutPreview(order, shipment);
  return linkedCheckout ? { ...shipment, linkedCheckout } : shipment;
}

const HELP_TEXT = [
  '<b>MIVA · Instagram + NovaPay</b>',
  '',
  '📋 Скопіюйте текст замовлення з Instagram і вставте сюди — це найшвидший та найдешевший варіант.',
  '📸 Якщо текст скопіювати не можна, надішліть скрін.',
  'Номер замовлення бажаний, але без нього бот також дозволить зберегти замовлення.',
  '',
  '/new — ввести замовлення вручну по полях',
  '/orders — активні замовлення',
  '/order НОМЕР — відкрити замовлення',
  '/cash — зміна CheckBox та Z-звіт',
  '/errors — останні помилки бота',
  '/cancel — скасувати поточну картку без ТТН або вийти з введення',
  '',
  'Бот веде замовлення, контролює зміну і Z-звіт та готує дані для чека. Інтеграція CheckBox готується; живі чеки ще не створюються автоматично.'
].join('\n');

const STEPS = {
  customerOrderNumber: {
    prompt: '1/8 Введіть номер замовлення або поставте - щоб пропустити. Наприклад: 1542',
    validate: (value) => value === '-' || isValidCustomerOrderNumber(value),
    error: 'Введіть номер на зразок 1542 або M-1542, чи один символ - щоб пропустити.',
    next: 'customerName'
  },
  customerName: {
    prompt: '2/8 Введіть ім’я клієнта:',
    validate: (value) => cleanText(value, 120).length >= 2,
    error: 'Введіть ім’я клієнта (щонайменше 2 символи).',
    next: 'phone'
  },
  phone: {
    prompt: '3/8 Введіть телефон клієнта:',
    validate: isValidPhone,
    error: 'Телефон не схожий на правильний. Наприклад: +380XXXXXXXXX',
    next: 'email'
  },
  email: {
    prompt: '4/8 Введіть email для чека або поставте - якщо його немає:',
    validate: (value) => value === '-' || isValidEmail(value),
    error: 'Введіть правильний email або один символ -',
    next: 'itemsSummary'
  },
  itemsSummary: {
    prompt: '5/8 Опишіть товари для чека: назва, розмір, кількість, ціна.',
    validate: (value) => cleanText(value, 1200).length >= 3,
    error: 'Додайте назву товару, розмір, кількість і ціну.',
    next: 'totalAmount'
  },
  totalAmount: {
    prompt: '6/8 Введіть повну суму замовлення у гривнях:',
    validate: (value) => (parseAmount(value) || 0) > 0,
    error: 'Введіть суму числом, наприклад 1650 або 1650,50.',
    next: 'prepaymentAmount'
  },
  prepaymentAmount: {
    prompt: '7/8 Введіть передоплату на рахунок Monobank. Зазвичай 200:',
    validate: (value, draft) => {
      const amount = parseAmount(value);
      return amount !== null && amount >= 0 && amount <= parseAmount(draft.totalAmount);
    },
    error: 'Передоплата має бути від 0 грн до повної суми замовлення включно.',
    next: 'ttn'
  },
  ttn: {
    prompt: '8/8 Введіть ТТН Нової пошти або - якщо її ще немає:',
    validate: isValidTtn,
    error: 'Введіть коректну ТТН або один символ -',
    next: null
  }
};

const AI_EDIT_FIELDS = Object.freeze({
  order: {
    key: 'customerOrderNumber',
    label: 'Номер замовлення',
    prompt: 'Введіть номер замовлення або - щоб залишити без номера. Наприклад: 1542',
    validate: (value) => value === '-' || isValidCustomerOrderNumber(value)
  },
  name: { key: 'customerName', label: 'Ім’я', prompt: 'Введіть ім’я клієнта:', validate: STEPS.customerName.validate },
  instagram: {
    key: 'instagramHandle',
    label: 'Instagram',
    prompt: 'Введіть Instagram клієнта або -:',
    validate: (value) => value === '-' || cleanText(value, 80).length >= 2
  },
  phone: { key: 'phone', label: 'Телефон', prompt: 'Введіть телефон клієнта:', validate: STEPS.phone.validate },
  email: { key: 'email', label: 'Email', prompt: 'Введіть email або -:', validate: STEPS.email.validate },
  city: {
    key: 'city',
    label: 'Місто',
    prompt: 'Введіть місто доставки або -:',
    validate: (value) => value === '-' || cleanText(value, 120).length >= 2
  },
  branch: {
    key: 'branch',
    label: 'Відділення',
    prompt: 'Введіть відділення/поштомат або -:',
    validate: (value) => value === '-' || cleanText(value, 180).length >= 1
  },
  color: {
    key: 'color',
    label: 'Колір для ТТН',
    prompt: 'Введіть колір із кодом для етикетки ТТН. Наприклад: Моховий33',
    validate: (value) => cleanText(value, 80).length >= 2
  },
  items: { key: 'itemsSummary', label: 'Товари', prompt: STEPS.itemsSummary.prompt, validate: STEPS.itemsSummary.validate },
  total: { key: 'totalAmount', label: 'Повна сума', prompt: STEPS.totalAmount.prompt, validate: STEPS.totalAmount.validate },
  prepay: {
    key: 'prepaymentAmount',
    label: 'Передоплата',
    prompt: STEPS.prepaymentAmount.prompt,
    validate: (value, draft) => {
      const amount = parseAmount(value);
      const total = parseAmount(draft?.totalAmount);
      const cod = parseAmount(draft?.codAmount);
      return amount !== null && amount >= 0 && (
        (total !== null && amount <= total) ||
        (total === null && cod !== null && cod > 0)
      );
    }
  },
  ttn: { key: 'ttn', label: 'ТТН', prompt: STEPS.ttn.prompt, validate: STEPS.ttn.validate }
});

const ORDER_EDIT_FIELDS = Object.freeze(Object.fromEntries(
  ['name', 'phone', 'city', 'branch', 'color', 'items', 'total', 'prepay']
    .map((key) => [key, AI_EDIT_FIELDS[key]])
));

const REQUIRED_FIELD_LABELS = Object.freeze({
  customerName: 'ім’я',
  phone: 'телефон',
  itemsSummary: 'товари',
  totalAmount: 'повна сума',
  prepaymentAmount: 'передоплата'
});

function selectedImage(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    const photo = [...message.photo].sort((a, b) => (a.file_size || 0) - (b.file_size || 0)).at(-1);
    return { fileId: photo.file_id, fileSize: photo.file_size || 0 };
  }
  if (message.document?.mime_type?.startsWith('image/')) {
    return { fileId: message.document.file_id, fileSize: message.document.file_size || 0 };
  }
  return null;
}

function looksLikeCopiedOrder(text) {
  if (text.length < 30) return false;
  const signals = [
    /замовлен|заказ/iu,
    /телефон|(?:\+?38)?0\d{9}/iu,
    /місто|населен/iu,
    /відділен|поштомат|\bнп\b/iu,
    /сума|грн|передоплат|налож/iu,
    /розмір|комплект|наволоч|простирад|підковдр/iu
  ];
  return signals.filter((pattern) => pattern.test(text)).length >= 2;
}

function aiDraftState(session) {
  const normalized = normalizeExtractedDraft({ ...session.draft, confidence: session.confidence });
  let warnings = [...new Set([...(session.warnings || []), ...normalized.warnings])];
  if (isValidCustomerOrderNumber(normalized.draft.customerOrderNumber)) {
    warnings = warnings.filter((warning) => !warning.startsWith('Номер замовлення не вказано'));
  }
  return {
    draft: { ...session.draft, ...normalized.draft },
    missingFields: normalized.missingFields,
    warnings,
    needsPrepaymentChoice: normalized.needsPrepaymentChoice
  };
}

function warningsAfterPrepaymentChoice(warnings = []) {
  return warnings.filter((warning) => warning !== 'Передоплату не видно — оберіть, чи вона є.');
}

function formatAiDraftHtml(session) {
  const { draft, missingFields, warnings, needsPrepaymentChoice } = aiDraftState(session);
  const amount = (value) => value === null || value === undefined ? 'не розпізнано' : `${Number(value).toFixed(2)} грн`;
  const novaPayAmount = draft.totalAmount !== null && draft.prepaymentAmount !== null
    ? Math.round((Number(draft.totalAmount) - Number(draft.prepaymentAmount)) * 100) / 100
    : null;
  const lines = [
    '<b>📋 Розпізнане замовлення</b>',
    '',
    `🧾 Замовлення №<b>${escapeHtml(draft.customerOrderNumber || 'не вказано')}</b>`,
    `👤 ${escapeHtml(draft.customerName || 'не розпізнано')}`,
    `📱 Instagram: ${escapeHtml(draft.instagramHandle || 'не розпізнано')}`,
    `📞 ${escapeHtml(draft.phone || 'не розпізнано')}`,
    `📧 ${escapeHtml(draft.email === '-' ? 'не вказано' : draft.email)}`,
    `🏙 Місто: ${escapeHtml(draft.city || 'не розпізнано')}`,
    `📦 Відділення: ${escapeHtml(draft.branch || 'не розпізнано')}`,
    `🎨 Колір для ТТН: ${escapeHtml(draft.color || 'не розпізнано')}`,
    '',
    `<b>Товари:</b> ${escapeHtml(draft.itemsSummary || 'не розпізнано')}`,
    `💰 Повна сума: <b>${amount(draft.totalAmount)}</b>`,
    `🏦 Передоплата Monobank: <b>${needsPrepaymentChoice ? 'потрібно обрати' : amount(draft.prepaymentAmount)}</b>`,
    `📮 Залишок NovaPay: <b>${novaPayAmount === null ? 'буде пораховано після вибору' : amount(novaPayAmount)}</b>`,
    `🚚 ТТН: ${escapeHtml(draft.ttn === '-' ? 'ще немає' : draft.ttn)}`
  ];

  for (const warning of warnings) lines.push(`⚠️ ${escapeHtml(warning)}`);
  if (missingFields.length) {
    lines.push('', `❗ Треба доповнити: <b>${missingFields.map((field) => REQUIRED_FIELD_LABELS[field]).join(', ')}</b>`);
  } else {
    lines.push('', '<b>Перевірте дані та збережіть замовлення.</b>');
  }
  return lines.join('\n');
}

function aiConfirmationKeyboard(session) {
  const { missingFields, needsPrepaymentChoice } = aiDraftState(session);
  const rows = [];
  if (needsPrepaymentChoice) {
    rows.push([{ text: '🚫 Передоплати немає', callback_data: `ai_prepay:none:${session.draft.id}` }]);
    rows.push([{ text: '💵 Передоплата 200 грн', callback_data: `ai_prepay:200:${session.draft.id}` }]);
    rows.push([{ text: '✅ Оплачено повністю', callback_data: `ai_prepay:full:${session.draft.id}` }]);
    rows.push([{ text: '✏️ Інша сума', callback_data: `ai_prepay:other:${session.draft.id}` }]);
  }
  if (!missingFields.length) {
    rows.push([{ text: '✅ Все правильно — зберегти', callback_data: `ai_save:${session.draft.id}` }]);
  }
  rows.push([{ text: '✏️ Виправити поле', callback_data: `ai_edit:${session.draft.id}` }]);
  rows.push([{ text: '❌ Скасувати', callback_data: 'discard:ai:' + session.draft.id }]);
  return { inline_keyboard: rows };
}

async function sendAiDraftPreview(bot, chatId, session, messageId = session.previewMessageId) {
  return replaceOrSendMessage(bot, chatId, messageId, formatAiDraftHtml(session), {
    reply_markup: aiConfirmationKeyboard(session)
  });
}

// A late recognition response must not restore a discarded screenshot or
// overwrite a newer draft. Match the exact in-progress request and revision.
async function finishRecognition(event,chatId,requestId,session) {
  const result = await change(db(event),'sessions/' + chatId + '.json',current =>
    current?.mode === 'ai_processing' && current.requestId === requestId ? session : null);
  return result.changed;
}

async function handleImageOrder(bot, chatId, message, image, lambdaEvent) {
  if (image.fileSize > 8 * 1024 * 1024) {
    await sendMainMenu(bot, chatId, 'Скрін завеликий. Надішліть зображення до 8 МБ.');
    return;
  }

  const importSession = await getSessionForModes(chatId, ['await_order_input']);
  await clearSession(chatId);
  const requestId = createOrderId();
  await saveSession(chatId, { mode: 'ai_processing', requestId, updatedAt: new Date().toISOString() });
  const statusMessage = await replaceOrSendMessage(
    bot,
    chatId,
    importSession?.previewMessageId,
    '⏳ Розпізнаю замовлення зі скріну…',
    { reply_markup: { inline_keyboard: [] } }
  );

  try {
    const downloaded = await bot.downloadImage(image.fileId);
    const extracted = await extractOrderFromImage({
      ...downloaded,
      caption: message.caption || '',
      operatorId: chatId
    });
    const session = {
      mode: 'confirm_ai_order',
      draft: { id: requestId, ...extracted.draft },
      warnings: extracted.warnings,
      confidence: extracted.confidence,
      previewMessageId: statusMessage.message_id,
      updatedAt: new Date().toISOString()
    };
    if (!await finishRecognition(lambdaEvent,chatId,requestId,session)) return;
    await sendAiDraftPreview(bot, chatId, session, statusMessage.message_id);
  } catch (error) {
    await logBotError(chatId, 'recognition', error, null, { reason: 'Не вдалося розпізнати скрін замовлення.' });
    if (!await finishRecognition(lambdaEvent,chatId,requestId,{mode:'idle'})) return;
    const messageText = error?.message === 'ai_gateway_not_configured'
      ? 'AI-розпізнавання ще не активоване в Netlify.'
      : 'Не вдалося розпізнати цей скрін. Спробуйте обрізати його до переписки та надіслати ще раз.';
    await replaceOrSendMessage(bot, chatId, statusMessage.message_id, messageText);
  }
}

async function handleTextOrder(bot, chatId, text, messageId, lambdaEvent) {
  await clearSession(chatId);
  const requestId = createOrderId();
  await saveSession(chatId, { mode: 'ai_processing', requestId, updatedAt: new Date().toISOString() });
  const statusMessage = await replaceOrSendMessage(
    bot,
    chatId,
    messageId,
    '⏳ Читаю текст замовлення…',
    { reply_markup: { inline_keyboard: [] } }
  );

  try {
    const extracted = await extractOrderFromText({ text, operatorId: chatId });
    const session = {
      mode: 'confirm_ai_order',
      source: 'text',
      draft: { id: requestId, ...extracted.draft },
      warnings: extracted.warnings,
      confidence: extracted.confidence,
      previewMessageId: statusMessage.message_id,
      updatedAt: new Date().toISOString()
    };
    if (!await finishRecognition(lambdaEvent,chatId,requestId,session)) return;
    await sendAiDraftPreview(bot, chatId, session, statusMessage.message_id);
  } catch (error) {
    await logBotError(chatId, 'recognition', error, null, { reason: 'Не вдалося розпізнати текст замовлення.' });
    if (!await finishRecognition(lambdaEvent,chatId,requestId,{mode:'idle'})) return;
    const messageText = error?.message === 'ai_gateway_not_configured'
      ? 'AI-розпізнавання ще не активоване в Netlify.'
      : 'Не вдалося прочитати цей текст. Скопіюйте повідомлення з даними замовлення повністю або скористайтеся /new.';
    await replaceOrSendMessage(bot, chatId, statusMessage.message_id, messageText);
  }
}

async function startOrderImport(bot, chatId) {
  const promptMessage = await bot.sendMessage(chatId, [
    '<b>Додайте замовлення одним повідомленням</b>',
    '',
    'Найкраще — скопіюйте текст із даними клієнта, товаром, сумою, містом і відділенням.',
    'Або надішліть один скрін. Номер замовлення можна не вказувати.'
  ].join('\n'), { reply_markup: CANCEL_KEYBOARD });
  await saveSession(chatId, {
    mode: 'await_order_input',
    previewMessageId: promptMessage.message_id,
    updatedAt: new Date().toISOString()
  });
}

async function startNewOrder(bot, chatId) {
  const session = {
    mode: 'new_order',
    step: 'customerOrderNumber',
    draft: { id: createOrderId() },
    updatedAt: new Date().toISOString()
  };
  await saveSession(chatId, session);
  await bot.sendMessage(chatId, STEPS.customerOrderNumber.prompt, { reply_markup: CANCEL_KEYBOARD });
}

async function handleNewOrderStep(bot, chatId, text, session) {
  const config = STEPS[session.step];
  if (!config) {
    await clearSession(chatId);
    await sendMainMenu(bot, chatId, 'Сценарій скинуто. Виберіть потрібну дію:');
    return;
  }

  const value = cleanText(text, session.step === 'itemsSummary' ? 1200 : 180);
  if (!config.validate(value, session.draft)) {
    const normalizedPhone = session.step === 'phone' ? normalizeUkrainianPhone(value) : null;
    const errorText = normalizedPhone?.missingDigits
      ? `Телефон неповний — не вистачає ${normalizedPhone.missingDigits} цифр.`
      : config.error;
    await bot.sendMessage(chatId, `${errorText}\n\n${config.prompt}`);
    return;
  }

  let storedValue = session.step === 'customerOrderNumber' && value === '-' ? '' : value;
  const normalizedPhone = session.step === 'phone' ? normalizeUkrainianPhone(value) : null;
  if (normalizedPhone?.valid) storedValue = normalizedPhone.phone;
  const draft = { ...session.draft, [session.step]: storedValue };
  if (config.next) {
    await saveSession(chatId, { ...session, step: config.next, draft, updatedAt: new Date().toISOString() });
    if (normalizedPhone?.corrected) {
      await bot.sendMessage(
        chatId,
        `⚠️ Телефон виправлено: <b>${escapeHtml(normalizedPhone.input)}</b> → <b>${escapeHtml(normalizedPhone.phone)}</b>`
      );
    }
    await bot.sendMessage(chatId, STEPS[config.next].prompt);
    return;
  }

  const order = createOrder(draft, { chatId });
  await saveSession(chatId, {
    mode: 'confirm_new_order',
    draft: order,
    updatedAt: new Date().toISOString()
  });
  await bot.sendMessage(chatId, `${formatOrderHtml(order)}\n\n<b>Зберегти це замовлення?</b>`, {
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Зберегти', callback_data: `save:${order.id}` },
        { text: '❌ Скасувати', callback_data: 'discard:new:' + order.id }
      ]]
    }
  });
}

async function handleSessionInput(bot, chatId, text, session, lambdaEvent, options = {}) {
  if (session.mode === 'await_order_input') {
    return handleTextOrder(bot, chatId, text, session.previewMessageId, lambdaEvent);
  }
  if (session.mode === 'new_order') return handleNewOrderStep(bot, chatId, text, session);

  if (session.mode === 'await_np_sender_warehouse') {
    const senderWarehouse = parseSenderWarehouseSelection(text);
    if (!senderWarehouse) {
      await replaceOrSendMessage(
        bot,
        chatId,
        session.previewMessageId,
        'Введіть місто та номер відділення відправника. Наприклад: Нетішин 2'
      );
      return;
    }
    const order = await getOrder(session.orderId, lambdaEvent, options);
    if (!order || (order.status !== ORDER_STATUSES.READY_TO_SHIP && !eligibleLinkedCheckout(order)) || order.ttn) {
      await clearSession(chatId);
      await bot.sendMessage(chatId, 'Замовлення вже не готове до створення нової ТТН. Відкрийте його ще раз.');
      return;
    }
    await replaceOrSendMessage(
      bot,
      chatId,
      session.previewMessageId,
      '⏳ Перевіряю відправника, обидва відділення та контактні дані в Новій пошті…'
    );
    const previousShipment = session.shipment || {};
    const previousDimensions = previousShipment.dimensions || {};
    const shipmentOptions = {
      ...(session.shipmentOptions || {}),
      senderWarehouse,
      weight: previousShipment.weight,
      length: previousDimensions.length,
      width: previousDimensions.width,
      height: previousDimensions.height,
      deliveryPayer: previousShipment.deliveryPayer,
      description: previousShipment.description
    };
    let shipment = null;
    try {
      shipment = await prepareNovaPoshtaShipment(order, shipmentOptions);
      const updatedSession = {
        ...session,
        mode: 'confirm_nova_poshta_ttn',
        senderWarehouse,
        shipmentOptions,
        shipment,
        updatedAt: new Date().toISOString()
      };
      await sendShipmentPreview(bot, chatId, updatedSession, session.previewMessageId);
    } catch (error) {
      await logBotError(chatId, 'nova_poshta', error, order, { shipmentDescription: shipment?.description });
      if (await promptForSettlementChoice(
        bot,
        chatId,
        order,
        error,
        shipmentOptions,
        session.previewMessageId
      )) return;
      const retryText = error?.message === 'nova_poshta_rate_limited'
        ? 'Зачекайте 30 секунд і введіть те саме відділення ще раз.'
        : 'Спробуйте інше місто або номер відділення.';
      await replaceOrSendMessage(
        bot,
        chatId,
        session.previewMessageId,
        `❌ ${escapeHtml(shipmentErrorText(error))}\n\n${retryText}`,
        {reply_markup:orderButtons(order,options)}
      );
    }
    return;
  }

  if (session.mode === 'await_np_city_correction') {
    const city = cleanText(text, 120);
    const order = await getOrder(session.orderId, lambdaEvent, options);
    if (!order || (order.status !== ORDER_STATUSES.READY_TO_SHIP && !eligibleLinkedCheckout(order)) || order.ttn) {
      await clearSession(chatId);
      await bot.sendMessage(chatId, 'Замовлення вже не готове до створення нової ТТН. Відкрийте його ще раз.');
      return;
    }
    if (city.length < 2 || city === '-') {
      await bot.sendMessage(chatId, 'Введіть повну назву міста або села, наприклад: Софіївська Борщагівка.');
      return;
    }

    let updated;
    try {
      const shipmentOptions = shipmentOptionsForCorrectedCity(session.shipmentOptions, order.city, city);
      updated = updateOrderDetails(order, { city });
      await saveOrder(updated,order);
      await saveSession(chatId, { ...session, shipmentOptions, updatedAt: new Date().toISOString() });
      const shipment = await prepareNovaPoshtaShipment(updated, shipmentOptions);
      const nextSession = {
        mode: 'confirm_nova_poshta_ttn',
        orderId: updated.id,
        senderWarehouse: session.senderWarehouse || defaultSenderWarehouse(),
        shipmentOptions,
        shipment,
        previewMessageId: session.previewMessageId,
        updatedAt: new Date().toISOString()
      };
      await sendShipmentPreview(bot, chatId, nextSession, session.previewMessageId);
    } catch (error) {
      await logBotError(chatId, 'nova_poshta', error, updated || order, { city });
      if (await promptForSettlementChoice(
        bot,
        chatId,
        updated || order,
        error,
        shipmentOptionsForCorrectedCity(session.shipmentOptions, order.city, city),
        session.previewMessageId
      )) return;
      await bot.sendMessage(chatId, `❌ ${escapeHtml(shipmentErrorText(error))}\n\nВведіть назву міста ще раз або скористайтеся «Редагувати замовлення».`,
        {reply_markup:orderButtons(updated || order,options)});
    }
    return;
  }

  if (session.mode === 'await_np_weight') {
    const weight = Number(String(text).replace(',', '.'));
    if (!Number.isFinite(weight) || weight < 0.1 || weight > 30) {
      await bot.sendMessage(chatId, 'Введіть фактичну вагу від 0,1 до 30 кг. Наприклад: 2,5');
      return;
    }
    const updatedSession = {
      ...session,
      mode: 'confirm_nova_poshta_ttn',
      shipment: { ...session.shipment, weight: Math.round(weight * 100) / 100 },
      updatedAt: new Date().toISOString()
    };
    await sendShipmentPreview(bot, chatId, updatedSession, session.previewMessageId);
    return;
  }

  if (session.mode === 'await_np_dimensions') {
    const values = String(text).replaceAll(',', '.').match(/\d+(?:\.\d+)?/g)?.map(Number) || [];
    if (values.length !== 3 || values.some((value) => value < 1 || value > 300)) {
      await bot.sendMessage(chatId, 'Введіть три розміри в сантиметрах: довжина ширина висота. Наприклад: 40 30 20');
      return;
    }
    const [length, width, height] = values;
    const updatedSession = {
      ...session,
      mode: 'confirm_nova_poshta_ttn',
      shipment: { ...session.shipment, dimensions: { length, width, height } },
      updatedAt: new Date().toISOString()
    };
    await sendShipmentPreview(bot, chatId, updatedSession, session.previewMessageId);
    return;
  }

  if (session.mode === 'await_np_description') {
    const description = cleanText(text, 37);
    if (description.length < 2 || description.length > 36 || description === '-') {
      await bot.sendMessage(chatId, 'Введіть короткий напис до 36 символів. Наприклад: Рожевий 567');
      return;
    }
    const updatedSession = {
      ...session,
      mode: 'confirm_nova_poshta_ttn',
      shipment: { ...session.shipment, description },
      updatedAt: new Date().toISOString()
    };
    await sendShipmentPreview(bot, chatId, updatedSession, session.previewMessageId);
    await bot.sendMessage(chatId, '🏷 Напис і внутрішній номер у перегляді: <b>' + escapeHtml(description) +
      '</b>. Перевірте вище й підтвердіть створення ТТН.');
    return;
  }

  if (session.mode === 'await_ai_edit') {
    const config = AI_EDIT_FIELDS[session.field];
    const value = cleanText(text, config?.key === 'itemsSummary' ? 1200 : 180);
    if (!config || !config.validate(value, session.draft)) {
      const normalizedPhone = config?.key === 'phone' ? normalizeUkrainianPhone(value) : null;
      const errorText = normalizedPhone?.missingDigits
        ? `Телефон неповний — не вистачає ${normalizedPhone.missingDigits} цифр.`
        : 'Значення не підходить.';
      await bot.sendMessage(chatId, `${errorText}\n\n${config?.prompt || 'Спробуйте ще раз:'}`);
      return;
    }

    let storedValue = value;
    if (config.key === 'customerOrderNumber') {
      storedValue = value === '-' ? '' : normalizeCustomerOrderNumber(value);
    }
    const normalizedPhone = config.key === 'phone' ? normalizeUkrainianPhone(value) : null;
    if (normalizedPhone?.valid) storedValue = normalizedPhone.phone;
    if (['instagramHandle', 'city', 'branch'].includes(config.key) && value === '-') storedValue = '';
    if (['totalAmount', 'prepaymentAmount'].includes(config.key)) storedValue = parseAmount(value);
    const updatedDraft = config.key === 'prepaymentAmount'
      ? applyPrepaymentChoice(session.draft, storedValue)
      : { ...session.draft, [config.key]: storedValue };
    const updatedSession = {
      ...session,
      mode: 'confirm_ai_order',
      field: null,
      draft: updatedDraft,
      warnings: config.key === 'prepaymentAmount'
        ? warningsAfterPrepaymentChoice(session.warnings)
        : config.key === 'phone' && normalizedPhone?.corrected
          ? [...(session.warnings || []).filter((warning) => !warning.startsWith('Телефон ')),
            `Телефон виправлено: ${normalizedPhone.input} → ${normalizedPhone.phone}.`]
          : session.warnings,
      updatedAt: new Date().toISOString()
    };
    await saveSession(chatId, updatedSession);
    await sendAiDraftPreview(bot, chatId, updatedSession, session.previewMessageId);
    return;
  }

  if (session.mode === 'await_order_edit') {
    const config = ORDER_EDIT_FIELDS[session.field];
    const order = await getOrder(session.orderId, lambdaEvent, options);
    if (!config || !order) {
      await clearSession(chatId);
      await bot.sendMessage(chatId, 'Редагування вже неактуальне. Відкрийте замовлення ще раз.');
      return;
    }
    const value = cleanText(text, config.key === 'itemsSummary' ? 1200 : 180);
    if (!config.validate(value, order)) {
      const normalizedPhone = config.key === 'phone' ? normalizeUkrainianPhone(value) : null;
      const errorText = normalizedPhone?.missingDigits
        ? `Телефон неповний — не вистачає ${normalizedPhone.missingDigits} цифр.`
        : 'Значення не підходить.';
      if (config.key === 'phone') {
        await logBotError(chatId, 'phone', new Error('invalid_recipient_phone'), order, { phone: value, reason: errorText });
      }
      await bot.sendMessage(chatId, `${errorText}\n\n${config.prompt}`);
      return;
    }

    let storedValue = value;
    const normalizedPhone = config.key === 'phone' ? normalizeUkrainianPhone(value) : null;
    if (normalizedPhone?.valid) storedValue = normalizedPhone.phone;
    if (['totalAmount', 'prepaymentAmount'].includes(config.key)) storedValue = parseAmount(value);
    try {
      const updated = updateOrderDetails(order, { [config.key]: storedValue });
      await saveOrder(updated,order);
      await rememberCard(chatId,order.id,session.previewMessageId);
      const correction = normalizedPhone?.corrected
        ? `\n\n⚠️ Телефон виправлено: ${escapeHtml(normalizedPhone.input)} → ${escapeHtml(normalizedPhone.phone)}`
        : '';
      await replaceOrSendMessage(
        bot,
        chatId,
        session.previewMessageId,
        `${formatOrderHtml(updated)}\n\n✅ Поле «${escapeHtml(config.label)}» оновлено.${correction}`,
        { reply_markup: orderButtons(updated, options) }
      );
    } catch (error) {
      const message = error?.message === 'Order already has TTN'
        ? 'Замовлення вже має ТТН. Спочатку змініть дані в Новій пошті або створіть нове замовлення.'
        : 'Не вдалося зберегти зміну. Перевірте суму та передоплату.';
      await logBotError(chatId, 'edit_order', error, order);
      await bot.sendMessage(chatId, `${message}\n\n${config.prompt}`);
    }
    return;
  }

  if (session.mode === 'await_ttn') {
    if (!isValidTtn(text) || text === '-') {
      await bot.sendMessage(chatId, 'Введіть коректний номер ТТН.');
      return;
    }
    const order = await getOrder(session.orderId, lambdaEvent, options);
    if (!order) throw new Error('Order not found');
    if (holdsManualCheckboxReceipt(order)) {
      await clearSession(chatId);
      await bot.sendMessage(chatId, '⚠️ Для цієї ТТН передбачено Checkbox Delivery. Не замінюйте її до перевірки проєкту в Checkbox.');
      return;
    }
    const updated = prepareFiscalReceiptDraft(attachTtn(order, text));
    await saveOrder(updated,order);
    await clearSession(chatId);
    await sendMainMenu(bot, chatId, '✅ ТТН додано.');
    await sendOrder(bot, chatId, updated, false, options);
    return;
  }

  if (session.mode === 'await_receipt') {
    const order = await getOrder(session.orderId, lambdaEvent, options);
    if (!order) throw new Error('Order not found');
    if (holdsManualCheckboxReceipt(order)) {
      await clearSession(chatId);
      await bot.sendMessage(chatId, '⚠️ Для цієї ТТН передбачено Checkbox Delivery. Спочатку звірте результат у Checkbox.');
      return;
    }
    const updated = markReceiptDone(order, text);
    await saveOrder(updated);
    await clearSession(chatId);
    await sendMainMenu(bot, chatId, `✅ Замовлення закрито. Записано чек <b>${escapeHtml(updated.receiptNumber)}</b>.`);
    return;
  }

  if (session.mode === 'await_z_report') {
    const state = await loadFiscalShift();
    if (state.status !== FISCAL_SHIFT_STATUSES.CLOSING) {
      await clearSession(chatId);
      await showFiscalShift(bot, chatId, session.previewMessageId, 'Це закриття вже неактуальне.');
      return;
    }
    const zReportNumber = cleanText(text, 100);
    if (zReportNumber.length < 3) {
      await bot.sendMessage(chatId, 'Введіть номер Z-звіту з CheckBox (щонайменше 3 символи).');
      return;
    }
    const claimed = await claimAction('checkbox_shift_close', state.cashId);
    if (!claimed) {
      await bot.sendMessage(chatId, 'Закриття вже обробляється. Зачекайте кілька секунд і натисніть «Каса і Z-звіт».');
      return;
    }
    try {
      const summary = await loadFiscalDaySummary();
      const closed = confirmShiftClose(state, {
        zReportNumber,
        summary,
        chatId
      });
      await saveFiscalShiftState(closed);
      await clearSession(chatId);
      await showFiscalShift(
        bot,
        chatId,
        session.previewMessageId,
        `✅ Зміну закрито. Z-звіт <b>${escapeHtml(closed.lastZReport.number)}</b> записано.`
      );
    } finally {
      await releaseAction('checkbox_shift_close', state.cashId);
    }
    return;
  }

  await sendMainMenu(bot, chatId, 'Не вдалося зчитати поточний крок. Дані не видалено — повторіть останню дію кнопкою.');
}

async function showOrders(bot, chatId, { bankCard = false } = {}) {
  const orders = await listOrders({ limit: 20 });
  if (!orders.length) {
    await sendMainMenu(bot, chatId, 'Активних замовлень немає. Можна створити нове:');
    return;
  }
  const lines = orders.map((order, index) => [
    `${bankCard ? `${index + 1}. ` : ''}<b>${escapeHtml(order.id)}</b> · ${escapeHtml(order.customerName)}`,
    `${money(order.totalAmount)} · ${statusLabel(order.status)}`,
    ...(bankCard ? [] : [`/order_${order.id}`])
  ].join('\n'));
  const openButtons = bankCard ? orders.flatMap((order, index) => MONO_ORDER_ID.test(order.id)
    ? [[{ text: `${index + 1}. Відкрити ${order.id}`, callback_data: `mono_open:${order.id}` }]] : []) : [];
  await bot.sendMessage(chatId, `<b>Активні замовлення</b>\n\n${lines.join('\n\n')}`, {
    reply_markup: openButtons.length ? { inline_keyboard: openButtons } : MAIN_KEYBOARD
  });
}

function checkboxCashId() {
  return cleanText(process.env.CHECKBOX_CASH_ID, 40) || DEFAULT_CHECKBOX_CASH_ID;
}

async function loadFiscalShift() {
  const cashId = checkboxCashId();
  return await getFiscalShiftState(cashId) || createFiscalShiftState(cashId);
}

async function loadFiscalDaySummary(fiscalDay = kyivDay()) {
  const orders = await listOrders({ includeClosed: true, limit: 100 });
  return summarizeFiscalDay(orders, fiscalDay);
}

function fiscalShiftButtons(state, live) {
  const rows = [[{ text: '🔄 Оновити стан', callback_data: 'cash_panel:current' }]];
  if (state.status === FISCAL_SHIFT_STATUSES.CLOSED && !live?.shiftOpen && !live?.shiftMismatch) {
    rows.push([{ text: '▶️ Підготувати відкриття зміни', callback_data: 'cash_open_prepare:current' }]);
  } else if (state.status === FISCAL_SHIFT_STATUSES.OPENING) {
    rows.push([{ text: '✅ Зміну відкрито в CheckBox', callback_data: 'cash_open_confirm:current' }]);
    rows.push([{ text: '↩️ Скасувати відкриття', callback_data: 'cash_open_cancel:current' }]);
  } else if (state.status === FISCAL_SHIFT_STATUSES.OPEN) {
    rows.push([{ text: '🛑 Підготувати закриття і Z-звіт', callback_data: 'cash_close_prepare:current' }]);
  } else if (state.status === FISCAL_SHIFT_STATUSES.CLOSING) {
    rows.push([{ text: '✅ Ввести номер готового Z-звіту', callback_data: 'cash_z_enter:current' }]);
    rows.push([{ text: '↩️ Скасувати закриття', callback_data: 'cash_close_cancel:current' }]);
  }
  return { inline_keyboard: rows };
}

async function showFiscalShift(bot, chatId, messageId = null, notice = '', actor) {
  const [state, summary, live] = await Promise.all([
    loadFiscalShift(),
    loadFiscalDaySummary().catch(() => null),
    actor && isPrivateBankOperator(actor)
      ? readCheckboxShift().catch(() => ({ shiftUnknown:true })) : null
  ]);
  const text = [notice, formatFiscalShiftHtml(state, summary, { live, opening:linkedOpeningMode() })].filter(Boolean).join('\n\n');
  await replaceOrSendMessage(bot, chatId, messageId, text, {
    reply_markup: fiscalShiftButtons(state, live)
  });
}

function extractOrderId(text) {
  const normalized = cleanText(text, 120).replace(/^\/order(?:@\w+)?[ _]+/i, '');
  return normalized.toUpperCase();
}

async function showOrder(bot, chatId, id, lambdaEvent, options) {
  const order = await getOrder(id, lambdaEvent, options);
  if (!order) {
    await bot.sendMessage(chatId, `Замовлення <b>${escapeHtml(cleanText(id, 40))}</b> не знайдено.`);
    return;
  }
  await sendOrder(bot, chatId, order,
    order.status === ORDER_STATUSES.READY_FOR_RECEIPT && !holdsManualCheckboxReceipt(order), { ...options, lambdaEvent });
}

async function openOperationsPanel(lambdaEvent, options) {
  try {
    return await panel({ ...options, store: db(lambdaEvent) });
  } catch {
    console.error('ops_panel_unavailable');
    return options.bot.sendMessage(options.chat,
      '⚠️ Не вдалося отримати відповідь розділу «Звіт і контроль». Спробуйте /report за хвилину.');
  }
}

// A short colour code can amend only a matching, recent preview. Never infer
// an order from chat history, or send an extra carrier request from plain text.
function labelShortcut(text, session, replyId) {
  if (text.length > 36 || !/^[\p{L}][\p{L} &/'’.-]+[№#]?\s*\d{1,5}$/u.test(text)) return null;
  const recent = Date.now() - Date.parse(session?.updatedAt);
  if (!(recent >= 0 && recent < 15 * 60_000) || (replyId && replyId !== session.previewMessageId)) return 'guide';
  const base = s => String(s || '').toLowerCase().replace(/[\s№#]*\d+$/u,'').trim();
  if (session.mode === 'confirm_ai_order' && (!session.draft.ttn || session.draft.ttn === '-') &&
      base(session.draft.color) === base(text)) return 'draft';
  if (session.mode === 'confirm_nova_poshta_ttn' && session.shipment?.orderId === session.orderId &&
      base(session.shipment?.description) === base(text)) return 'preview';
  return 'guide';
}

async function handleMessage(bot, message, lambdaEvent) {
  const chatId = String(message.chat.id);
  const image = selectedImage(message);
  if (image) {
    await handleImageOrder(bot, chatId, message, image, lambdaEvent);
    return;
  }
  const rawText = String(message.text ?? '').trim().slice(0, 8000);
  const text = cleanText(rawText, 1500);
  if (!text) return;
  if (/^\/hub(?:@\w+)?$/iu.test(text)) {
    if (!process.env.MIVA_MONOBANK_OPERATOR_CHAT_IDS || !isPrivateBankOperator(message) || !operators().includes(chatId)) {
      return bot.sendMessage(chatId, 'Кабінет доступний лише операторам у приватному чаті.');
    }
    return bot.sendMessage(chatId, 'MIVA Hub · Замовлення, клієнти та звіти', {
      reply_markup: { inline_keyboard: [[hubButton]] }
    });
  }
  if (text === dashboard || /^\/(?:report|issues|all|client|costs?|expenses)(?:\s|$)/u.test(text)) {
    return openOperationsPanel(lambdaEvent, { bot, chat: chatId, input: text, actor: message });
  }

  if (/^\/mono_status(?:@\w+)?(?:\s|$)/iu.test(rawText)) {
    await handleMonobankStatus(bot, message, rawText, lambdaEvent);
    return;
  }
  if (/^\/mono_find(?:@\w+)?(?:\s|$)/iu.test(rawText)) {
    await handleMonobankCandidate(bot, message, rawText, lambdaEvent);
    return;
  }
  if (/^\/mono_probe(?:@\w+)?(?:\s|$)/iu.test(rawText)) {
    await handleMonobankProbe(bot, message, rawText, lambdaEvent);
    return;
  }
  if (/^\/mono(?:@\w+)?(?:\s|$)/iu.test(rawText)) {
    await handleMonobankPrepayment(bot, message, rawText, lambdaEvent);
    return;
  }

  const hubOrder = /^\/start(?:@\w+)? draft_(MIVA-IG-\d{6}-[A-Z0-9]{6})$/.exec(text);
  if (hubOrder) {
    if (!isPrivateBankOperator(message) || !operators().includes(chatId)) return;
    return showOrder(bot, chatId, hubOrder[1], lambdaEvent, {
      pilot: true, bankCard: monobankCardOperator(message)
    });
  }
  if (/^\/start(?:@\w+)?$/i.test(text) || /^\/help(?:@\w+)?$/i.test(text) || text === MENU_BUTTONS.HELP) {
    await sendMainMenu(bot, chatId);
    return;
  }
  if (text === MENU_BUTTONS.ADD || text === '📸 Замовлення зі скріну') {
    await startOrderImport(bot, chatId);
    return;
  }
  if (/^\/new(?:@\w+)?$/i.test(text) || text === '➕ Нове замовлення') {
    await startNewOrder(bot, chatId);
    return;
  }
  if (/^\/orders(?:@\w+)?$/i.test(text) || text === MENU_BUTTONS.ORDERS) {
    await showOrders(bot, chatId, { bankCard: monobankCardOperator(message) });
    return;
  }
  if (/^\/cash(?:@\w+)?$/i.test(text) || text === MENU_BUTTONS.CASH) {
    await showFiscalShift(bot, chatId, null, '', message);
    return;
  }
  if (/^\/errors(?:@\w+)?$/i.test(text)) {
    await showErrorJournal(bot, chatId);
    return;
  }
  if (/^\/cancel(?:@\w+)?$/i.test(text) || text === MENU_BUTTONS.CANCEL) {
    const active = await read(db(lambdaEvent),'sessions/' + chatId + '.json');
    if (active?.orderId && cancelModes.has(active.mode)) {
      const age = Date.now() - Date.parse(active.updatedAt);
      if (!(age >= 0 && age < 30 * 60_000) ||
          (message.reply_to_message && message.reply_to_message.message_id !== active.previewMessageId)) {
        return bot.sendMessage(chatId,'Відкрийте потрібну картку через /orders і натисніть «Скасувати картку».');
      }
      return cancelCard(bot,chatId,message,lambdaEvent,active.orderId,active.previewMessageId);
    }
    await clearSession(chatId);
    await sendMainMenu(bot, chatId, active ? 'Введення скасовано. ТТН та чеки не змінено.'
      : 'Немає відкритої чернетки. Для скасування збереженої картки відкрийте /orders. Якщо ТТН уже є, не дублюйте замовлення.');
    return;
  }
  if (/^\/order(?:@\w+)?[ _]+/i.test(text)) {
    await showOrder(bot, chatId, extractOrderId(text), lambdaEvent, {
      pilot: isPrivateBankOperator(message), bankCard: monobankCardOperator(message)
    });
    return;
  }

  const session = await getSessionForInput(chatId);
  if (!INPUT_SESSION_MODES.has(session?.mode)) {
    const shortcut = labelShortcut(text, session, message.reply_to_message?.message_id);
    if (shortcut === 'preview' || shortcut === 'draft') {
      const edit = shortcut === 'preview' ? {mode:'await_np_description'} : {mode:'await_ai_edit',field:'color'};
      await handleSessionInput(bot,chatId,text,{...session,...edit},lambdaEvent);
      if (shortcut === 'preview') return;
      return bot.sendMessage(chatId, '🏷 У попередньому перегляді: <b>' + escapeHtml(text) +
        '</b>. Перевірте напис вище. ТТН ще не створено.');
    }
    if (shortcut === 'guide') {
      return bot.sendMessage(chatId, 'Напис не змінено. До створення ТТН натисніть «🏷 Змінити напис на етикетці» та введіть колір із номером. Якщо ТТН уже є, перевірте її етикетку. Не створюйте дубль.');
    }
  }
  if (session) {
    await handleSessionInput(bot, chatId, session.mode === 'await_order_input' ? rawText : text, session, lambdaEvent,
      { bankCard: monobankCardOperator(message) });
    return;
  }
  if (looksLikeCopiedOrder(rawText)) {
    await handleTextOrder(bot, chatId, rawText, null, lambdaEvent);
    return;
  }
  await sendMainMenu(bot, chatId, 'Не розумію повідомлення. Виберіть дію кнопкою:');
}

async function handleCallback(bot, callback, lambdaEvent) {
  const chatId = String(callback.message?.chat?.id || '');
  const callbackParts = String(callback.data || '').split(':');
  let action = callbackParts[0];
  const id = callbackParts.at(-1);
  const cardOperator = { chat: callback.message?.chat, from: callback.from };
  const bankCard = monobankCardOperator(cardOperator);
  const cardOptions = { bankCard };
  const buttons = order => orderButtons(order, cardOptions);
  try {
    await bot.answerCallbackQuery(callback.id);
  } catch (error) {
    console.warn('telegram_callback_ack_failed', cleanText(error?.message, 120));
  }

  if (['ops','detail','history','all','lookup','issues','costs','report'].includes(action)) {
    return openOperationsPanel(lambdaEvent, { bot, chat: chatId, input: callback.data, actor: cardOperator,
      showInstagram: order => sendOrder(bot,chatId,order,false,cardOptions) });
  }
  if (action === 'distinct' || action === 'opcancel') {
    const current = await getSessionForModes(chatId,['confirm_ai_order','confirm_new_order']);
    if (!current || current.draft?.id !== id) return bot.sendMessage(chatId,'Ця картка вже неактуальна.');
    if (action === 'opcancel') {
      await clearSession(chatId);
      return sendMainMenu(bot,chatId,'Нову картку не створювали.');
    }
    action = current.mode === 'confirm_ai_order' ? 'ai_save' : 'save';
  }
  if (action === 'mono_pick') {
    if (callbackParts.length === 2) await confirmMonobankCandidate(bot, callback, id, lambdaEvent);
    return;
  }

  if (action.startsWith('~')) {
    const cardId = action.slice(1);
    if (callbackParts.length === 2 && MONO_ORDER_ID.test(cardId)) {
      await confirmMonobankCandidate(bot, callback, id, lambdaEvent, cardId);
    }
    return;
  }

  if (action === 'mono_card') {
    if (callbackParts.length === 2) await proposeMonobankCandidate(bot, chatId, id, lambdaEvent, { cardOperator });
    return;
  }

  if (action === 'mono_open') {
    if (callbackParts.length === 2 && bankCard && MONO_ORDER_ID.test(id)) {
      await showOrder(bot, chatId, id, lambdaEvent, cardOptions);
    }
    return;
  }

  if (action === 'discard') {
    const current = await read(db(lambdaEvent),'sessions/' + chatId + '.json');
    const mode = callbackParts[1] === 'ai' ? 'confirm_ai_order' : 'confirm_new_order';
    if (current?.mode !== mode || current.draft?.id !== id || callbackParts.length !== 3) {
      return bot.sendMessage(chatId,'Це стара чернетка. Поточне замовлення не змінено.');
    }
    await clearSession(chatId);
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      'Замовлення не збережено.',
      { reply_markup: { inline_keyboard: [] } }
    );
    return;
  }

  if (action === 'np_pack' || action === 'np_weight') {
    const choice = callbackParts[1];
    const session = await getSessionForModes(chatId, ['confirm_nova_poshta_ttn']);
    if (session?.mode !== 'confirm_nova_poshta_ttn' || session.orderId !== id) {
      await bot.sendMessage(chatId, 'Ця підготовка ТТН уже неактуальна. Відкрийте замовлення ще раз.');
      return;
    }
    if (action === 'np_pack') {
      const pack = parcelPresets.find(p => String(p.weight) === choice);
      if (!pack || callbackParts.length !== 3 || session.shipment?.orderId !== id) {
        return bot.sendMessage(chatId, 'Оберіть пакунок у поточному перегляді ТТН.');
      }
      if (sameParcel(session.shipment, pack)) return;
      const previewMessageId = callback.message?.message_id;
      return sendShipmentPreview(bot, chatId, {
        ...session, previewMessageId,
        shipment: { ...session.shipment, ...pack },
        shipmentOptions: { ...session.shipmentOptions, weight: pack.weight, ...pack.dimensions },
        updatedAt: new Date().toISOString()
      }, previewMessageId);
    }
    if (choice === 'other') {
      await saveSession(chatId, {
        ...session,
        mode: 'await_np_weight',
        previewMessageId: callback.message?.message_id,
        updatedAt: new Date().toISOString()
      });
      await replaceOrSendMessage(
        bot,
        chatId,
        callback.message?.message_id,
        'Введіть фактичну вагу пакунка у кілограмах. Наприклад: 2,5',
        { reply_markup: { inline_keyboard: [] } }
      );
      return;
    }
    const weight = Number(choice);
    if (![1, 2, 3, 4].includes(weight)) {
      await bot.sendMessage(chatId, 'Не вдалося прочитати вагу. Оберіть її ще раз.');
      return;
    }
    const updatedSession = {
      ...session,
      mode: 'confirm_nova_poshta_ttn',
      previewMessageId: callback.message?.message_id,
      shipment: { ...session.shipment, weight },
      updatedAt: new Date().toISOString()
    };
    await sendShipmentPreview(bot, chatId, updatedSession, callback.message?.message_id);
    return;
  }

  if (action === 'np_dims') {
    const session = await getSessionForModes(chatId, ['confirm_nova_poshta_ttn']);
    if (session?.mode !== 'confirm_nova_poshta_ttn' || session.orderId !== id) {
      await bot.sendMessage(chatId, 'Ця підготовка ТТН уже неактуальна.');
      return;
    }
    await saveSession(chatId, {
      ...session,
      mode: 'await_np_dimensions',
      previewMessageId: callback.message?.message_id,
      updatedAt: new Date().toISOString()
    });
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      'Введіть розміри запакованого замовлення у сантиметрах: довжина ширина висота. Наприклад: 40 30 20',
      { reply_markup: { inline_keyboard: [] } }
    );
    return;
  }

  if (action === 'np_description') {
    const session = await getSessionForModes(chatId, ['confirm_nova_poshta_ttn']);
    if (session?.mode !== 'confirm_nova_poshta_ttn' || session.orderId !== id) {
      await bot.sendMessage(chatId, 'Ця підготовка ТТН уже неактуальна. Відкрийте замовлення ще раз.');
      return;
    }
    await saveSession(chatId, {
      ...session,
      mode: 'await_np_description',
      previewMessageId: callback.message?.message_id,
      updatedAt: new Date().toISOString()
    });
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      'Введіть напис, який має бути на етикетці ТТН (до 36 символів). Наприклад: <code>Рожевий 567</code>',
      { reply_markup: { inline_keyboard: [] } }
    );
    return;
  }

  if (action === 'np_payer') {
    const payer = callbackParts[1];
    const session = await getSessionForModes(chatId, ['confirm_nova_poshta_ttn']);
    if (!['Sender', 'Recipient'].includes(payer) || session?.mode !== 'confirm_nova_poshta_ttn' || session.orderId !== id) {
      await bot.sendMessage(chatId, 'Ця підготовка ТТН уже неактуальна.');
      return;
    }
    const updatedSession = {
      ...session,
      previewMessageId: callback.message?.message_id,
      shipment: { ...session.shipment, deliveryPayer: payer },
      updatedAt: new Date().toISOString()
    };
    await sendShipmentPreview(bot, chatId, updatedSession, callback.message?.message_id);
    return;
  }

  if (action === 'card_cancel' || action === 'np_cancel') {
    if (callbackParts.length !== 2) return;
    if (action === 'np_cancel') {
      const current = await getSession(chatId);
      if (current?.orderId !== id || current.previewMessageId !== callback.message?.message_id)
        return bot.sendMessage(chatId,'Старий перегляд. Відкрийте актуальну картку в /orders.');
    }
    return cancelCard(bot,chatId,cardOperator,lambdaEvent,id,callback.message?.message_id);
  }

  if (action === 'ai_prepay') {
    const choice = callbackParts[1];
    const session = await getSessionForModes(chatId, ['confirm_ai_order']);
    if (session?.mode !== 'confirm_ai_order' || session.draft?.id !== id) {
      await bot.sendMessage(chatId, 'Це розпізнане замовлення вже неактуальне. Надішліть текст або скрін ще раз.');
      return;
    }
    if (choice === 'other') {
      await saveSession(chatId, {
        ...session,
        mode: 'await_ai_edit',
        field: 'prepay',
        previewMessageId: callback.message?.message_id,
        updatedAt: new Date().toISOString()
      });
      await replaceOrSendMessage(
        bot,
        chatId,
        callback.message?.message_id,
        AI_EDIT_FIELDS.prepay.prompt,
        { reply_markup: { inline_keyboard: [] } }
      );
      return;
    }
    const selectedAmount = choice === 'none'
      ? 0
      : choice === '200'
        ? 200
        : choice === 'full'
          ? parseAmount(session.draft.totalAmount)
          : null;
    if (selectedAmount === null) {
      await bot.sendMessage(chatId, 'Не вдалося прочитати вибір. Натисніть одну з кнопок ще раз.');
      return;
    }
    try {
      const updatedSession = {
        ...session,
        mode: 'confirm_ai_order',
        field: null,
        previewMessageId: callback.message?.message_id,
        draft: applyPrepaymentChoice(session.draft, selectedAmount),
        warnings: warningsAfterPrepaymentChoice(session.warnings),
        updatedAt: new Date().toISOString()
      };
      await saveSession(chatId, updatedSession);
      await sendAiDraftPreview(bot, chatId, updatedSession, callback.message?.message_id);
    } catch {
      await bot.sendMessage(chatId, 'Передоплата має бути від 0 грн до повної суми замовлення включно. Оберіть потрібний варіант ще раз.');
    }
    return;
  }

  if (action === 'ai_edit') {
    const session = await getSessionForModes(chatId, ['confirm_ai_order']);
    if (session?.mode !== 'confirm_ai_order' || session.draft?.id !== id) {
      await bot.sendMessage(chatId, 'Це розпізнане замовлення вже неактуальне. Надішліть текст або скрін ще раз.');
      return;
    }
    const entries = Object.entries(AI_EDIT_FIELDS);
    const rows = [];
    for (let index = 0; index < entries.length; index += 2) {
      rows.push(entries.slice(index, index + 2).map(([code, field]) => ({
        text: `✏️ ${field.label}`,
        callback_data: `ai_field:${code}:${id}`
      })));
    }
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      'Що потрібно виправити?',
      { reply_markup: { inline_keyboard: rows } }
    );
    return;
  }

  if (action === 'ai_field') {
    const fieldCode = callbackParts[1];
    const field = AI_EDIT_FIELDS[fieldCode];
    const session = await getSessionForModes(chatId, ['confirm_ai_order']);
    if (!field || session?.mode !== 'confirm_ai_order' || session.draft?.id !== id) {
      await bot.sendMessage(chatId, 'Ця дія вже неактуальна.');
      return;
    }
    await saveSession(chatId, {
      ...session,
      mode: 'await_ai_edit',
      field: fieldCode,
      previewMessageId: callback.message?.message_id,
      updatedAt: new Date().toISOString()
    });
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      field.prompt,
      { reply_markup: { inline_keyboard: [] } }
    );
    return;
  }

  if (action === 'ai_save') {
    const session = await getSessionForModes(chatId, ['confirm_ai_order']);
    if (session?.mode !== 'confirm_ai_order' || session.draft?.id !== id) {
      await bot.sendMessage(chatId, 'Це підтвердження вже неактуальне. Перевірте активні замовлення.');
      return;
    }
    const state = aiDraftState(session);
    if (state.missingFields.length) {
      await sendAiDraftPreview(bot, chatId, session);
      return;
    }
    const order = createOrder(state.draft, { chatId });
    if (await warnDuplicate(db(lambdaEvent), bot, chatId, order, callbackParts[0] === 'distinct' && callbackParts[1])) return;
    const newCard = await db(lambdaEvent).setJSON('orders/' + order.id + '.json',order,{onlyIfNew:true});
    if (!newCard.modified) return bot.sendMessage(chatId,'Картку вже збережено. Відкрийте /orders.');
    await indexOrder(db(lambdaEvent),order).catch(() => console.warn('ops_index_pending'));
    if (order.ttn) await clearSession(chatId);
    else await rememberCard(chatId,order.id,callback.message?.message_id);
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      formatOrderHtml(order),
      { reply_markup: buttons(order) }
    );
    return;
  }

  if (action === 'save') {
    const session = await getSessionForModes(chatId, ['confirm_new_order']);
    if (session?.mode !== 'confirm_new_order' || session.draft?.id !== id) {
      await bot.sendMessage(chatId, 'Це підтвердження вже неактуальне. Перевірте /orders.');
      return;
    }
    const existing = await getOrder(id, lambdaEvent, cardOptions);
    if (!existing && await warnDuplicate(db(lambdaEvent),bot,chatId,session.draft,callbackParts[0] === 'distinct' && callbackParts[1])) return;
    const order = existing || session.draft;
    if (!existing) {
      const saved = await db(lambdaEvent).setJSON('orders/'+id+'.json',order,{onlyIfNew:true});
      if (!saved.modified) return bot.sendMessage(chatId,'Картку вже збережено. Відкрийте /orders.');
    }
    await indexOrder(db(lambdaEvent),order).catch(() => console.warn('ops_index_pending'));
    if (order.ttn) await clearSession(chatId);
    else await rememberCard(chatId,order.id,callback.message?.message_id);
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      formatOrderHtml(order),
      { reply_markup: buttons(order) }
    );
    return;
  }

  if (action === 'cash_panel') {
    await showFiscalShift(bot, chatId, callback.message?.message_id, '', cardOperator);
    return;
  }

  if (action === 'cash_open_prepare') {
    const state = await loadFiscalShift();
    const claimed = await claimAction('checkbox_shift_open', state.cashId);
    if (!claimed) {
      await bot.sendMessage(chatId, 'Відкриття зміни вже обробляється. Зачекайте кілька секунд.');
      return;
    }
    try {
      const updated = requestShiftOpen(state, { chatId });
      await saveFiscalShiftState(updated);
      await showFiscalShift(
        bot,
        chatId,
        callback.message?.message_id,
        '1️⃣ Відкрийте зміну в CheckBox.\n2️⃣ Лише після успішного відкриття натисніть кнопку підтвердження нижче.'
      );
    } finally {
      await releaseAction('checkbox_shift_open', state.cashId);
    }
    return;
  }

  if (action === 'cash_open_confirm') {
    const state = await loadFiscalShift();
    const claimed = await claimAction('checkbox_shift_open', state.cashId);
    if (!claimed) {
      await bot.sendMessage(chatId, 'Підтвердження вже обробляється. Зачекайте кілька секунд.');
      return;
    }
    try {
      const updated = confirmShiftOpen(state, { chatId });
      await saveFiscalShiftState(updated);
      await showFiscalShift(bot, chatId, callback.message?.message_id, '✅ Відкриту зміну зафіксовано в боті.');
    } finally {
      await releaseAction('checkbox_shift_open', state.cashId);
    }
    return;
  }

  if (action === 'cash_open_cancel') {
    const state = await loadFiscalShift();
    await saveFiscalShiftState(cancelShiftOpen(state));
    await showFiscalShift(bot, chatId, callback.message?.message_id, 'Відкриття зміни скасовано.');
    return;
  }

  if (action === 'cash_close_prepare') {
    const state = await loadFiscalShift();
    const claimed = await claimAction('checkbox_shift_close', state.cashId);
    if (!claimed) {
      await bot.sendMessage(chatId, 'Закриття зміни вже обробляється. Зачекайте кілька секунд.');
      return;
    }
    try {
      const summary = await loadFiscalDaySummary();
      const updated = requestShiftClose(state, summary);
      await saveFiscalShiftState(updated);
      await showFiscalShift(
        bot,
        chatId,
        callback.message?.message_id,
        '1️⃣ Перевірте підсумок нижче.\n2️⃣ У CheckBox сформуйте Z-звіт і закрийте зміну.\n3️⃣ Після успіху введіть номер готового Z-звіту кнопкою нижче.'
      );
    } finally {
      await releaseAction('checkbox_shift_close', state.cashId);
    }
    return;
  }

  if (action === 'cash_z_enter') {
    const state = await loadFiscalShift();
    if (state.status !== FISCAL_SHIFT_STATUSES.CLOSING) {
      await showFiscalShift(bot, chatId, callback.message?.message_id, 'Закриття зміни ще не підготовлено.');
      return;
    }
    await saveSession(chatId, {
      mode: 'await_z_report',
      cashId: state.cashId,
      previewMessageId: callback.message?.message_id,
      updatedAt: new Date().toISOString()
    });
    await bot.sendMessage(chatId, 'Введіть фіскальний номер сформованого Z-звіту із CheckBox:', {
      reply_markup: CANCEL_KEYBOARD
    });
    return;
  }

  if (action === 'cash_close_cancel') {
    const state = await loadFiscalShift();
    await saveFiscalShiftState(cancelShiftClose(state));
    await clearSession(chatId);
    await showFiscalShift(bot, chatId, callback.message?.message_id, 'Підготовку Z-звіту скасовано. Зміна в боті залишається відкритою.');
    return;
  }

  if (action === 'cb_rd' && (!checkboxReadinessPreviewEnabled() ||
      callbackParts.length !== 2 || !checkboxReadinessCallback(id) ||
      !Number.isSafeInteger(callback.message?.message_id) || callback.message.message_id <= 0)) {
    await bot.sendMessage(chatId, 'Локальну перевірку Checkbox вимкнено або дія некоректна. Ця дія не створює чек; наявність і статус чека не перевірено.');
    return;
  }

  const order = await getOrder(id, lambdaEvent, cardOptions);
  if (!order) {
    await bot.sendMessage(chatId, 'Замовлення не знайдено.');
    return;
  }
  if (order.cancelledAt || order.status === ORDER_STATUSES.CANCELLED) {
    return bot.sendMessage(chatId,'Цю картку скасовано. Дію не виконано.');
  }

  if (action === 'cb_ettn_status') {
    if (callbackParts.length !== 2 || !isPrivateBankOperator(cardOperator) ||
        !holdsManualCheckboxReceipt(order) || holdsLinkedCheckboxReceipt(order)) return;
    const attempt = await createCheckboxDeliveryAttemptStore({ lambdaEvent }).read(order.ttn);
    const state = attempt.kind === 'record' && attempt.record.orderId === order.id && attempt.record.state === 'created'
      ? 'created' : attempt.kind === 'absent' ? 'claim_unverified' : 'outcome_unknown';
    await bot.sendMessage(chatId, checkboxDeliveryPilotNotice({ kind: state }));
    return;
  }
  if ((holdsManualCheckboxReceipt(order) && ['fiscal_preview', 'fiscal_confirm', 'receipt', 'ttn'].includes(action)) ||
      (holdsLinkedCheckboxReceipt(order) && ['novapay_check', 'novapay_confirm'].includes(action))) {
    await bot.sendMessage(chatId, '⚠️ Для цієї ТТН передбачено Checkbox Delivery. Спочатку звірте її в «Доставка», щоб не оформити другий чек.');
    return;
  }

  if (action === 'cb_rd') {
    if (order.id !== id) {
      await bot.sendMessage(chatId, '⚠️ Дані картки не вдалося надійно зіставити із замовленням. Ця перевірка не створює чек.', {
        reply_to_message_id: callback.message.message_id
      });
      return;
    }
    await bot.sendMessage(chatId, formatCheckboxReadinessPreview(order), {
      reply_to_message_id: callback.message.message_id
    });
    return;
  }

  if (action === 'mono_verify') {
    const privateOperator = isPrivateBankOperator({ chat: callback.message?.chat, from: callback.from });
    if (!monobankPrepaymentEnabled() || !privateOperator || callbackParts.length !== 2 ||
        !MONO_ORDER_ID.test(id) || order.id !== id || !canBindMonobankPrepayment(order)) {
      await bot.sendMessage(chatId, 'Ця звірка недоступна. Відкрийте актуальну картку в приватному чаті бота.');
      return;
    }
    if (!monobankStatementConfigured()) {
      await bot.sendMessage(chatId, 'Виписку Monobank ще не підключено.');
      return;
    }
    await bot.sendMessage(chatId, order.monobankPrepaymentEvidence
      ? '✅ Передоплату вже звірено з випискою.' : monobankPrompt(order));
    return;
  }

  if (action === 'order_edit') {
    if (order.ttn) {
      await bot.sendMessage(chatId, 'Замовлення вже має ТТН. Щоб дані не відрізнялися від накладної, редагування заблоковано.');
      return;
    }
    const entries = Object.entries(ORDER_EDIT_FIELDS);
    const rows = [];
    for (let index = 0; index < entries.length; index += 2) {
      rows.push(entries.slice(index, index + 2).map(([code, field]) => ({
        text: `✏️ ${field.label}`,
        callback_data: `order_field:${code}:${id}`
      })));
    }
    rows.push([{ text: '↩️ Назад', callback_data: `order_back:${id}` }]);
    await replaceOrSendMessage(bot, chatId, callback.message?.message_id, 'Що змінити в замовленні?', {
      reply_markup: { inline_keyboard: rows }
    });
    return;
  }

  if (action === 'order_field') {
    const fieldCode = callbackParts[1];
    const field = ORDER_EDIT_FIELDS[fieldCode];
    if (!field || order.ttn) {
      await bot.sendMessage(chatId, 'Це поле зараз не можна редагувати.');
      return;
    }
    await saveSession(chatId, {
      mode: 'await_order_edit',
      orderId: id,
      field: fieldCode,
      previewMessageId: callback.message?.message_id,
      updatedAt: new Date().toISOString()
    });
    await replaceOrSendMessage(bot, chatId, callback.message?.message_id, field.prompt, {
      reply_markup: { inline_keyboard: [] }
    });
    return;
  }

  if (action === 'order_back') {
    if (!order.ttn && order.createdByChatId === chatId) await rememberCard(chatId,id,callback.message?.message_id);
    else await clearSession(chatId);
    await replaceOrSendMessage(bot, chatId, callback.message?.message_id, formatOrderHtml(order), {
      reply_markup: buttons(order)
    });
    return;
  }

  if (action === 'np_city') {
    const choice = Number(callbackParts[1]);
    const session = await getSessionForModes(chatId, ['choose_np_settlement']);
    const settlement = session?.settlements?.[choice];
    if (
      session?.mode !== 'choose_np_settlement' ||
      session.orderId !== id ||
      !settlement?.Ref
    ) {
      await bot.sendMessage(chatId, 'Цей вибір населеного пункту вже неактуальний.');
      return;
    }
    const shipmentOptions = {
      ...(session.shipmentOptions || {}),
      [session.settlementRole === 'sender' ? 'senderSettlementRef' : 'recipientSettlementRef']: settlement.Ref
    };
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      '⏳ Перевіряю обраний населений пункт і відділення Нової пошти…',
      { reply_markup: { inline_keyboard: [] } }
    );
    let shipment = null;
    try {
      shipment = await prepareNovaPoshtaShipment(order, shipmentOptions);
      const updatedSession = {
        mode: 'confirm_nova_poshta_ttn',
        orderId: id,
        senderWarehouse: shipmentOptions.senderWarehouse || defaultSenderWarehouse(),
        shipmentOptions,
        shipment,
        previewMessageId: callback.message?.message_id,
        updatedAt: new Date().toISOString()
      };
      await sendShipmentPreview(bot, chatId, updatedSession, callback.message?.message_id);
    } catch (error) {
      await logBotError(chatId, 'nova_poshta', error, order, { shipmentDescription: shipment?.description });
      if (await promptForSettlementChoice(
        bot,
        chatId,
        order,
        error,
        shipmentOptions,
        callback.message?.message_id
      )) return;
      if (error?.message === 'nova_poshta_city_not_found') {
        await saveSession(chatId, {
          mode: 'await_np_city_correction',
          orderId: id,
          senderWarehouse: shipmentOptions.senderWarehouse || defaultSenderWarehouse(),
          shipmentOptions,
          previewMessageId: callback.message?.message_id,
          updatedAt: new Date().toISOString()
        });
        await replaceOrSendMessage(
          bot,
          chatId,
          callback.message?.message_id,
          `${formatOrderHtml(order)}\n\n❌ Місто не знайдено в довіднику Нової пошти. Надішліть правильну повну назву міста або села одним повідомленням — я одразу оновлю замовлення і повторю перевірку.`,
          { reply_markup: buttons(order) }
        );
        return;
      }
      await rememberCard(chatId,id,callback.message?.message_id);
      await replaceOrSendMessage(
        bot,
        chatId,
        callback.message?.message_id,
        `${formatOrderHtml(order)}\n\n❌ ${escapeHtml(shipmentErrorText(error))}`,
        { reply_markup: buttons(order) }
      );
    }
    return;
  }

  if (action === 'np_prepare') {
    if (!isNovaPoshtaConfigured()) {
      await bot.sendMessage(chatId, 'API Нової пошти ще не підключено. Спочатку додайте новий ключ у Netlify.');
      return;
    }
    if ((order.status !== ORDER_STATUSES.READY_TO_SHIP &&
        !(isPrivateBankOperator(cardOperator) && eligibleLinkedCheckout(order))) || order.ttn) {
      await bot.sendMessage(chatId, 'Для цього замовлення зараз не можна створити нову ТТН. Перевірте передоплату та наявну ТТН.');
      return;
    }
    const senderWarehouse = defaultSenderWarehouse();
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      '⏳ Перевіряю отримувача та відділення Нової пошти…',
      { reply_markup: { inline_keyboard: [] } }
    );
    const shipmentOptions = { senderWarehouse };
    let shipment = null;
    try {
      shipment = await prepareNovaPoshtaShipment(order, shipmentOptions);
      const session = {
        mode: 'confirm_nova_poshta_ttn',
        orderId: id,
        senderWarehouse,
        shipmentOptions,
        shipment,
        previewMessageId: callback.message?.message_id,
        updatedAt: new Date().toISOString()
      };
      await sendShipmentPreview(bot, chatId, session, callback.message?.message_id);
    } catch (error) {
      await logBotError(chatId, 'nova_poshta', error, order);
      if (await promptForSettlementChoice(
        bot,
        chatId,
        order,
        error,
        shipmentOptions,
        callback.message?.message_id
      )) return;
      await rememberCard(chatId,id,callback.message?.message_id);
      await replaceOrSendMessage(
        bot,
        chatId,
        callback.message?.message_id,
        `${formatOrderHtml(order)}\n\n❌ ${escapeHtml(shipmentErrorText(error))}`,
        { reply_markup: buttons(order) }
      );
    }
    return;
  }

  if (action === 'np_sender') {
    const session = await getSessionForModes(chatId, ['confirm_nova_poshta_ttn']);
    if (session?.mode !== 'confirm_nova_poshta_ttn' || session.orderId !== id) {
      await bot.sendMessage(chatId, 'Ця підготовка ТТН уже неактуальна. Відкрийте замовлення ще раз.');
      return;
    }
    await saveSession(chatId, {
      ...session,
      mode: 'await_np_sender_warehouse',
      previewMessageId: callback.message?.message_id,
      updatedAt: new Date().toISOString()
    });
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      [
        '<b>Звідки відправляємо?</b>',
        '',
        'Введіть місто та номер відділення одним рядком.',
        'Наприклад: <code>Нетішин 1</code>'
      ].join('\n'),
      { reply_markup: { inline_keyboard: [] } }
    );
    return;
  }

  if (action === 'np_email') {
    const session = await getSessionForModes(chatId,['confirm_nova_poshta_ttn']);
    const shipment = session?.shipment;
    const shown = shipment?.linkedCheckout;
    if (!isPrivateBankOperator(cardOperator) || !shown?.email || shown.email !== order.email || order.ttn ||
        session.orderId !== id || !shown.nonce || shown.nonce !== callbackParts[1] ||
        !acceptLinkedCheckoutAdvance(order,shipment,{operatorAuthorized:true})) {
      return bot.sendMessage(chatId,'Попередній перегляд застарів. Відкрийте створення ТТН ще раз.');
    }
    const next = { ...shipment,linkedCheckout:{...shown,sendEmail:!shown.sendEmail} };
    next.linkedCheckout = linkedCheckoutPreview(order,next);
    return sendShipmentPreview(bot,chatId,{...session,shipment:next},callback.message.message_id);
  }

  if (action === 'np_create' || action === 'np_bundle') {
    const session = await getSessionForModes(chatId, ['confirm_nova_poshta_ttn']);
    const messageId = callback.message?.message_id;
    if (order.ttn) {
      await clearSession(chatId);
      await replaceOrSendMessage(
        bot,
        chatId,
        messageId,
        `${formatOrderHtml(order)}\n\nУ замовленні вже є ТТН <b>${escapeHtml(order.ttn)}</b>. Нову ТТН не створено.`,
        { reply_markup: buttons(order) }
      );
      return;
    }
    let shipment = session?.mode === 'confirm_nova_poshta_ttn' && session.orderId === id
      ? session.shipment
      : null;
    const shownLabel = callback.message?.text?.match(/(?:^|\n)🏷\s*Напис на етикетці:\s*(.+)/u)?.[1]?.trim();
    if ((session?.orderId === id && session.mode === 'await_np_description') ||
        (shipment && shownLabel && shownLabel !== shipment.description)) {
      return bot.sendMessage(chatId,'Напис змінюється або вже змінився. Підтвердіть останній перегляд. ТТН не створено.');
    }
    if (action === 'np_bundle' || eligibleLinkedCheckout(order) || shipment?.linkedCheckout || callbackParts.length !== 2) {
      const currentStamp = shipment?.linkedCheckout;
      if (!currentStamp || isIndividualSet(currentStamp) !== (action === 'np_bundle') ||
          !shipment.weight || callbackParts.length !== 3 ||
          !/^[A-Za-z0-9_-]{12}$/u.test(currentStamp.nonce ?? '') || !safeEqual(currentStamp.nonce, callbackParts[1]) ||
          !acceptLinkedCheckoutAdvance(order, shipment, {
        operatorAuthorized: isPrivateBankOperator(cardOperator)
      })) {
        await replaceOrSendMessage(bot, chatId, messageId,
          'Картка або суми змінилися. Відкрийте створення ТТН ще раз: покажу актуальний аванс і післяплату.',
          { reply_markup: buttons(order) });
        return;
      }
    }
    if (!shipment?.weight) {
      const recoveredOptions = parseShipmentPreviewOptions(callback.message?.text);
      if (!recoveredOptions) {
        await replaceOrSendMessage(
          bot,
          chatId,
          messageId,
          `${formatOrderHtml(order)}\n\nПідготовка ТТН уже неактуальна. Натисніть «Створити ТТН автоматично» ще раз.`,
          { reply_markup: buttons(order) }
        );
        return;
      }
      await replaceOrSendMessage(
        bot,
        chatId,
        messageId,
        '⏳ Відновлюю параметри з картки та ще раз перевіряю їх у Новій пошті…',
        { reply_markup: { inline_keyboard: [] } }
      );
      try {
        shipment = await prepareNovaPoshtaShipment(order, recoveredOptions);
      } catch (error) {
        await logBotError(chatId, 'nova_poshta', error, order);
        await replaceOrSendMessage(
          bot,
          chatId,
          messageId,
          `${formatOrderHtml(order)}\n\n❌ ${escapeHtml(shipmentErrorText(error))}`,
          { reply_markup: buttons(order) }
        );
        return;
      }
    }
    const activeSession = {
      ...(session || {}),
      orderId: id,
      shipment,
      mode: 'creating_nova_poshta_ttn',
      updatedAt: new Date().toISOString()
    };
    await saveSession(chatId, activeSession);
    await replaceOrSendMessage(
      bot,
      chatId,
      messageId,
      '⏳ Створюю ТТН у бізнес-кабінеті Нової пошти…',
      { reply_markup: { inline_keyboard: [] } }
    );
    const claim = await claimWaybillAction(id);
    if (claim.kind === 'claim_unverified') {
      await clearSession(chatId);
      await replaceOrSendMessage(bot, chatId, messageId,
        '⚠️ Не вдалося підтвердити блокування для створення ТТН. Цей запит до Нової пошти не надіслано. Перш ніж повторювати, перевірте накладні в її кабінеті.',
        { reply_markup: { inline_keyboard: [[{ text: '✍️ Ввести ТТН вручну', callback_data: `ttn:${id}` }]] } });
      return;
    }
    if (claim.kind !== 'claimed') {
      const existingAction = await getAction('create-ttn', id);
      const currentOrder = await getOrder(id, lambdaEvent, cardOptions);
      if (existingAction?.state === 'cancelled_draft' || currentOrder?.cancelledAt) {
        return bot.sendMessage(chatId,'Картку скасовано. Нову ТТН не створено.');
      }
      const actionTtn = existingAction?.ttn || currentOrder?.ttn;
      await replaceOrSendMessage(
        bot,
        chatId,
        messageId,
        actionTtn
          ? `${formatOrderHtml(currentOrder || order)}\n\n✅ ТТН уже створено: <b>${escapeHtml(actionTtn)}</b>`
          : '⚠️ Попереднє створення ТТН виконується або його результат невідомий. Не запускайте повторно: перевірте накладні в кабінеті Нової пошти.',
        { reply_markup: actionTtn ? buttons(currentOrder || order) : { inline_keyboard: [] } }
      );
      return;
    }
    let createdWaybill = null;
    let checkboxPilot = null;
    let linkedPrepared = null;
    let linkedSelected = false;
    let linkedFiscalPaused = false;
    let savedOrder;
    try {
      let checkout = null;
      let checkoutStorage = null;
      let checkoutEtag = null;
      let shippingOrder = order;
      if (shipment.linkedCheckout) {
        // Signed uncached canonical read at the action boundary. The session
        // never substitutes its old monetary fields for the current card.
        checkoutStorage = createMonobankPrepaymentStore({ lambdaEvent });
        const fresh = await checkoutStorage.readOrder(order.id);
        checkout = fresh.kind === 'found' && acceptLinkedCheckoutAdvance(fresh.order, shipment, {
          operatorAuthorized: isPrivateBankOperator(cardOperator)
        });
        if (!checkout) {
          // Neither carrier nor Checkbox were called. Keep the claim if its
          // release cannot be proven; do not describe an unknown label.
          try { await releaseAction('create-ttn', id); } catch {}
          await replaceOrSendMessage(bot, chatId, messageId,
            'Не вдалося підтвердити актуальну картку. Запити в Нову пошту та Checkbox не надсилали.',
            { reply_markup: buttons(order) });
          return;
        }
        checkoutEtag = fresh.etag;
        shippingOrder = checkout.order;
        const readiness = checkout.preview.fiscalIssue ? { kind: 'register_ready' }
          : await checkLinkedCheckoutBeforeWaybill(checkout);
        linkedFiscalPaused = readiness.kind === 'advance_paused';
        if (readiness.kind !== 'register_ready' && !linkedFiscalPaused) {
          try { await releaseAction('create-ttn', id); } catch {}
          await replaceOrSendMessage(bot, chatId, messageId,
            `ТТН не створено. ${linkedCheckoutNotice(readiness)}${readiness.kind === 'shift_unverified'
              ? '\nВідкрийте звичайну зміну в робочій касі Checkbox, тоді відкрийте створення ТТН ще раз.' : ''}`,
            { reply_markup: buttons(order) });
          return;
        }
      }
      const waybill = await createNovaPoshtaWaybill(shipment);
      createdWaybill = waybill;
      const attached = prepareFiscalReceiptDraft(attachTtn(shippingOrder, waybill.ttn));
      const updated = {
        ...attached,
        novaPoshtaRef: waybill.ref,
        novaPoshtaLabel: { ttn: waybill.ttn, text: waybill.labelText },
        novaPoshtaDeliveryCost: waybill.deliveryCost,
        novaPoshtaEstimatedDeliveryDate: waybill.estimatedDeliveryDate,
        novaPoshtaCreatedAt: new Date().toISOString()
      };
      // Only a freshly returned payment-controlled TTN can enter this stage.
      // Keep local preparation separate from a real Checkbox Delivery link.
      let deliveryPreview = null;
      try {
        if (!checkout) deliveryPreview = buildNewCheckboxDeliveryPreview({ previousOrder: order, order: updated, shipment, waybill });
      } catch {
        // A preview can never block saving a waybill that has already been created.
      }
      if (deliveryPreview) updated.checkboxDeliveryPreview = deliveryPreview;
      let pilot = { kind: 'not_selected' };
      let linked = { kind: 'not_selected' };
      try {
        if (checkout) {
          linked = planLinkedCheckout({ accepted: checkout, order: updated, shipment, waybill });
        } else {
          pilot = planCheckboxDeliveryPilot({ previousOrder: order, order: updated, shipment, waybill,
            operatorAuthorized: isPrivateBankOperator(cardOperator) });
        }
      } catch {
        // A Checkbox preflight failure must not block preserving the carrier TTN.
      }
      if (pilot.kind === 'prepared') updated.checkboxDeliveryIntent = pilot.intent;
      if (linked.kind === 'prepared') updated.checkboxDeliveryIntent = linked.intent;
      if (checkoutStorage) {
        const saved = await checkoutStorage.saveNewCheckboxWaybill({ order: updated, expectedEtag: checkoutEtag });
        if (saved.kind !== 'saved') throw new Error('checkbox_order_revision_unverified');
      } else {
        await saveOrder(updated);
      }
      await completeAction('create-ttn', id, { ttn: waybill.ttn, ref: waybill.ref });
      savedOrder = updated;
      linkedSelected = Boolean(checkout);
      if (linked.kind === 'prepared') linkedPrepared = linked;
      await clearSession(chatId);
      await replaceOrSendMessage(bot, chatId, messageId, [
        `✅ ТТН створено: <b>${escapeHtml(waybill.ttn)}</b>`,
        `Вартість доставки за розрахунком Нової пошти: <b>${money(waybill.deliveryCost)}</b>`,
        waybill.estimatedDeliveryDate ? `Орієнтовна доставка: <b>${escapeHtml(waybill.estimatedDeliveryDate)}</b>` : '',
        'Натисніть кнопку етикетки нижче, щоб отримати PDF зі штрихкодом.',
        '',
        linkedSelected ? (linkedFiscalPaused ? linkedCheckoutNotice({ kind: 'advance_paused' })
          : linkedPrepared ? '⏳ Оформлюю чек авансу й проєкт на залишок у Checkbox.'
          : linkedCheckoutNotice(linked.kind === 'not_selected' ? { kind: 'not_eligible' } : linked))
          : pilot.kind === 'prepared' ? '⏳ Окремо створюю проєкт Checkbox Delivery для цієї ТТН.'
          : deliveryPreview ? formatNewCheckboxDeliveryPreview(deliveryPreview) : Number(updated.codAmount) > 0
            ? '⚠️ Checkbox Delivery: картку та післяплату не вдалося надійно звірити. У Checkbox нічого не надсилали.'
            : '',
        pilot.kind === 'prepared' ? '' : checkboxDeliveryPilotNotice(pilot),
        '',
        formatOrderHtml(updated)
      ].filter(Boolean).join('\n'), { reply_markup: buttons(updated) });
      if (pilot.kind === 'prepared') checkboxPilot = pilot;
    } catch (error) {
      try {
        await logBotError(chatId, 'nova_poshta', error, order, { shipmentDescription: shipment?.description });
      } catch {
        // A logging failure must never release the claim or suppress the warning.
      }
      if (createdWaybill?.ttn) {
        try {
          await completeAction('create-ttn', id, { ttn: createdWaybill.ttn, ref: createdWaybill.ref });
        } catch {
          // The original lock remains and prevents a duplicate TTN.
        }
      }
      // The carrier may have received the request even if its response was
      // lost. Keep the claim and require operator verification; a failed
      // session cleanup must not prevent the warning from being shown.
      try { await clearSession(chatId); } catch {}
      await replaceOrSendMessage(
        bot,
        chatId,
        messageId,
        createdWaybill?.ttn
          ? `⚠️ Нова пошта повернула ТТН <b>${escapeHtml(createdWaybill.ttn)}</b>, але подальша обробка завершилася помилкою. Перевірте, чи є цей номер у картці; якщо немає — звірте дані в кабінеті Нової пошти та введіть його вручну. Не створюйте другу ТТН.`
          : '⚠️ Результат створення ТТН невідомий. Не повторюйте створення: перевірте накладні в кабінеті Нової пошти. Якщо ТТН уже є, звірте отримувача, замовлення, суму і час створення та введіть її вручну; якщо немає — уточніть результат у підтримки Нової пошти.',
        { reply_markup: { inline_keyboard: [[{ text: '✍️ Ввести ТТН вручну', callback_data: `ttn:${id}` }]] } }
      );
    }
    if (linkedPrepared && !linkedFiscalPaused) {
      let result;
      try {
        result = await registerLinkedCheckout({ prepared: linkedPrepared, lambdaEvent, readOrder: async orderId => {
          const snapshot = await createMonobankPrepaymentStore({ lambdaEvent }).readOrder(orderId);
          return snapshot.kind === 'found' ? snapshot.order : null;
        } });
      } catch { result = { kind: 'advance_unknown' }; }
      await bot.sendMessage(chatId, linkedCheckoutNotice(result));
      if (savedOrder && result.kind === 'created' && operators().includes(chatId)) {
        const facts = { advance: advanceIdForCard(savedOrder.ttn), project:'waiting', checkedAt:new Date().toISOString() };
        try {
          await patchState(db(lambdaEvent),id,facts);
          await bot.editMessageText(chatId,messageId,compactCard(savedOrder,facts),compactButtons(savedOrder,facts));
        } catch { console.warn('ops_card_refresh_pending'); }
      }
    } else if (checkboxPilot) {
      // Payment project status is independent of waybill creation. Never run
      // this from an old callback, after a failed save, or in the TTN catch.
      let result;
      try {
        result = await registerPreparedCheckboxDelivery({ plan: checkboxPilot, lambdaEvent,
          readOrder: async orderId => {
            // Explicit Netlify event identity uses the signed, uncached
            // read path; the default Lambda blob edge can be stale.
            const snapshot = await createMonobankPrepaymentStore({ lambdaEvent }).readOrder(orderId);
            return snapshot.kind === 'found' ? snapshot.order : null;
          } });
      } catch {
        result = { kind: 'outcome_unknown' };
      }
      await bot.sendMessage(chatId, checkboxDeliveryPilotNotice(result));
    }
    if (savedOrder) await indexOrder(db(lambdaEvent), savedOrder).catch(() => console.warn('ops_index_pending'));
    return;
  }

  if (action === 'np_label') {
    const format = callbackParts[1] === 'zebra' ? 'zebra' : 'a4';
    const ttn = order.ttn || parseTtnFromOrderCard(callback.message?.text);
    if (!ttn || !isNovaPoshtaConfigured()) {
      await bot.sendMessage(chatId, 'Для етикетки потрібна ТТН та підключений API Нової пошти.');
      return;
    }
    const orderNumber = cleanText(order.customerOrderNumber || order.id, 40);
    const safeFileNumber = orderNumber.replace(/[^\p{L}\p{N}._-]+/gu, '-');
    await bot.sendMessage(chatId, `⏳ Готую пару етикеток для замовлення №${escapeHtml(orderNumber)}…`);
    let officialSent = false;
    try {
      const document = await downloadNovaPoshtaMarking(ttn, format);
      document.filename = `NovaPoshta-order-${safeFileNumber}-TTN-${ttn}-${format === 'zebra' ? '100x100' : 'A4'}.pdf`;
      await bot.sendDocument(chatId, document, {
        caption: `Оригінальна етикетка Нової пошти · Замовлення №${escapeHtml(orderNumber)} · ТТН ${ttn}`,
        parse_mode: 'HTML'
      });
      officialSent = true;
      const packingLabel = createPackingLabelDocument(order, ttn);
      await bot.sendDocument(chatId, packingLabel, {
        caption: `Етикетка MIVA · Замовлення №${escapeHtml(orderNumber)} · ТТН ${ttn} · друкуйте разом з оригінальною.`,
        parse_mode: 'HTML'
      });
    } catch (error) {
      const message = officialSent
        ? 'Оригінальну етикетку надіслано, але службову етикетку MIVA не вдалося надіслати. Спробуйте кнопку ще раз.'
        : shipmentErrorText(error);
      await bot.sendMessage(chatId, `❌ ${escapeHtml(message)}`);
    }
    return;
  }

  if (action === 'packing_label') {
    const ttn = order.ttn || parseTtnFromOrderCard(callback.message?.text);
    if (!ttn) {
      await bot.sendMessage(chatId, 'Для службової етикетки потрібна ТТН. Відкрийте актуальну картку замовлення ще раз.');
      return;
    }
    await bot.sendMessage(chatId, '⏳ Готую опис комплекту 100×100…');
    const document = createPackingLabelDocument(order, ttn);
    await bot.sendDocument(chatId, document, {
      caption: `Опис комплекту · ${escapeHtml(order.id)} · приклейте поруч із транспортною етикеткою Нової пошти.`,
      parse_mode: 'HTML'
    });
    return;
  }

  if (action === 'prepaid') {
    const updated = prepareFiscalReceiptDraft(markPrepaymentReceived(order, order.prepaymentAmount));
    await saveOrder(updated,order);
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      [
        formatOrderHtml(updated),
        '',
        updated.monobankPrepaymentEvidence
          ? '✅ Передоплату вже звірено з випискою Monobank. Ця дія не створює чек Checkbox.'
          : `✅ Передоплату ${money(updated.prepaymentAmount)} вручну позначено в картці. Ця дія не перевіряє банк і не створює чек Checkbox.`,
        '<b>🚚 Створити ТТН зараз?</b>'
      ].join('\n'),
      {
        reply_markup: {
          inline_keyboard: [
            ...(bankCard && canSearchMonobankCard(updated)
              ? [[{ text: '🏦 Звірити з Monobank', callback_data: `mono_card:${id}` }]] : []),
            [
              { text: '✅ Так, створити ТТН', callback_data: `np_prepare:${id}` },
              { text: '⏳ Не зараз', callback_data: `order_back:${id}` }
            ]
          ]
        }
      }
    );
    return;
  }
  if (action === 'ttn') {
    await saveSession(chatId, { mode: 'await_ttn', orderId: id, updatedAt: new Date().toISOString() });
    await bot.sendMessage(chatId, `Введіть ТТН для <b>${id}</b>:`, { reply_markup: CANCEL_KEYBOARD });
    return;
  }
  if (action === 'novapay' || action === 'novapay_check') {
    if (order.status !== ORDER_STATUSES.AWAITING_NOVAPAY || !order.ttn) {
      await bot.sendMessage(chatId, 'Це замовлення зараз не очікує оплату NovaPay.');
      return;
    }
    const settlement = calculateNovaPaySettlement(order.codAmount);
    await replaceOrSendMessage(bot, chatId, callback.message?.message_id, [
      '<b>💰 Ручна звірка NovaPay</b>',
      '',
      '⚠️ Бот не перевіряє зарахування в NovaPay. Нижче — розрахункові суми, а не підтвердження оплати.',
      '',
      `Повна сума: <b>${money(order.totalAmount)}</b>`,
      `Передоплата на Monobank: <b>${money(order.prepaymentAmount)}</b>`,
      `Очікувана післяплата NovaPay: <b>${money(settlement.grossAmount)}</b>`,
      `Розрахункова комісія 0,5%: <b>${money(settlement.feeAmount)}</b>`,
      `Очікуване зарахування: <b>${money(settlement.netAmount)}</b>`,
      `ТТН: <b>${escapeHtml(order.ttn)}</b>`,
      '',
      'Перевірте зарахування в кабінеті NovaPay та звірте його з цим замовленням. Підтверджуйте кнопкою лише після ручної перевірки.',
      'Переказ із NovaPay на власний Monobank повторною оплатою не вважається.'
    ].join('\n'), {
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Звірено вручну', callback_data: `novapay_confirm:${id}` },
          { text: '↩️ Назад', callback_data: `novapay_cancel:${id}` }
        ]]
      }
    });
    return;
  }
  if (action === 'novapay_cancel') {
    await replaceOrSendMessage(bot, chatId, callback.message?.message_id, formatOrderHtml(order), {
      reply_markup: buttons(order)
    });
    return;
  }
  if (action === 'novapay_confirm') {
    if (order.novaPayReceivedAt) {
      await bot.sendMessage(chatId, 'ℹ️ Цю оплату вже позначено в боті вручну. Це не є перевіркою зарахування в NovaPay.');
      return;
    }
    const settlement = calculateNovaPaySettlement(order.codAmount);
    const recorded = markNovaPayReceived(order, {
      ...settlement,
      ttn: order.ttn,
      settledAt: new Date().toISOString()
    });
    const heldForDelivery = holdsManualCheckboxReceipt(recorded);
    const updated = heldForDelivery ? recorded : prepareFiscalReceiptDraft(recorded);
    await saveOrder(updated);
    await bot.sendMessage(chatId, [
      '✅ Зарахування позначено в боті вручну. Бот не перевіряв його в NovaPay.',
      `Розрахункова післяплата: ${money(settlement.grossAmount)}, комісія: ${money(settlement.feeAmount)}, очікуване зарахування: ${money(settlement.netAmount)}.`,
      heldForDelivery
        ? 'Чернетку не створювали: спочатку звірте результат для цієї ТТН у Checkbox Delivery.'
        : 'Сформовано локальну чернетку на повну суму продажу. Це не фіскальний чек і не підтвердження його створення в Checkbox.'
    ].join('\n'));
    await sendOrder(bot, chatId, updated, !heldForDelivery, cardOptions);
    return;
  }
  if (action === 'fiscal_preview') {
    const updated = prepareFiscalReceiptDraft(order);
    if (!updated.fiscalReceipt) {
      await bot.sendMessage(chatId, 'Оплата цього замовлення ще не готова для фіскального чека.');
      return;
    }
    if (!order.fiscalReceipt) await saveOrder(updated);
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      formatFiscalReceiptDraftHtml(updated),
      {
        reply_markup: {
          inline_keyboard: [
            ...(!updated.fiscalReceipt.catalogConfirmedAt ? [[
              { text: '✅ Товари й суми правильні', callback_data: `fiscal_confirm:${id}` }
            ]] : [[
              { text: '🧾 Записати номер чека CheckBox вручну', callback_data: `receipt:${id}` }
            ]]),
            [{ text: '↩️ Назад до замовлення', callback_data: `fiscal_back:${id}` }]
          ]
        }
      }
    );
    return;
  }
  if (action === 'fiscal_confirm') {
    const updated = confirmFiscalReceiptCatalog(order);
    await saveOrder(updated);
    await replaceOrSendMessage(
      bot,
      chatId,
      callback.message?.message_id,
      formatFiscalReceiptDraftHtml(updated),
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🧾 Записати номер чека CheckBox вручну', callback_data: `receipt:${id}` }],
            [{ text: '↩️ Назад до замовлення', callback_data: `fiscal_back:${id}` }]
          ]
        }
      }
    );
    return;
  }
  if (action === 'fiscal_back') {
    await replaceOrSendMessage(bot, chatId, callback.message?.message_id, formatOrderHtml(order, {
      receiptInstructions: !holdsManualCheckboxReceipt(order)
    }), {
      reply_markup: buttons(order)
    });
    return;
  }
  if (action === 'receipt') {
    await saveSession(chatId, { mode: 'await_receipt', orderId: id, updatedAt: new Date().toISOString() });
    await bot.sendMessage(chatId, `Введіть фіскальний номер чека CheckBox для <b>${id}</b>:`, {
      reply_markup: CANCEL_KEYBOARD
    });
  }
}

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return jsonResponse(405, { ok: false });

  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || deriveWebhookSecret(process.env.TELEGRAM_BOT_TOKEN);
  const receivedSecret = event.headers?.['x-telegram-bot-api-secret-token'] || event.headers?.['X-Telegram-Bot-Api-Secret-Token'];
  if (!secret || !safeEqual(receivedSecret, secret)) return jsonResponse(401, { ok: false });

  let update;
  try {
    update = JSON.parse(event.body || '{}');
  } catch {
    return jsonResponse(400, { ok: false });
  }

  const chatId = String(update.message?.chat?.id || update.callback_query?.message?.chat?.id || '');
  const allowedChatIds = allowedTelegramChats();
  if (!chatId || !allowedChatIds.includes(chatId)) return jsonResponse(200, { ok: true });

  connectOrderStore(event);
  const updateId = String(update.update_id ?? '');
  if (updateId && !await claimUpdate(updateId)) return jsonResponse(200, { ok: true });

  try {
    const bot = telegramClient(process.env.TELEGRAM_BOT_TOKEN);
    if (update.message) await handleMessage(bot, update.message, event);
    if (update.callback_query) await handleCallback(bot, update.callback_query, event);
    return jsonResponse(200, { ok: true });
  } catch (error) {
    await logBotError(chatId, 'system', error);
    return jsonResponse(500, { ok: false });
  }
};
