import { cleanText, normalizeUkrainianPhone, parseAmount } from './order-core.js';

const API_ENDPOINT = 'https://api.novaposhta.ua/v2.0/json/';
const MARKING_ENDPOINT = 'https://my.novaposhta.ua/orders';
export const STANDARD_PARCEL = Object.freeze({
  weight: 2,
  dimensions: Object.freeze({ length: 33, width: 23, height: 10 })
});
export const LARGE_PARCEL = Object.freeze({
  weight: 5,
  dimensions: Object.freeze({ length: 39, width: 23, height: 21 })
});
let apiQueue = Promise.resolve();
// Only these directory methods are safe to repeat after an uncertain network
// failure. Never retry a potentially successful write such as creating a TTN.
const RETRYABLE_DIRECTORY_METHODS = new Set([
  'AddressGeneral:searchSettlements',
  'AddressGeneral:getSettlements',
  'AddressGeneral:getWarehouses'
]);
const DIRECTORY_BUDGET_MS = 18000;
// Supplemental directory matches do not establish that the first page contains
// every same-named settlement. They always require an explicit operator choice.
const FALLBACK_SELECTION_REQUIRED = Symbol('fallback-settlement-selection-required');

function withDirectoryDeadline(options) {
  return Number.isFinite(options.directoryDeadlineAt)
    ? options
    : { ...options, directoryDeadlineAt: Date.now() + DIRECTORY_BUDGET_MS };
}

function directoryTimeLeft(options) {
  const remaining = options.directoryDeadlineAt - Date.now();
  if (remaining <= 0) throw new Error('nova_poshta_directory_timeout');
  return remaining;
}

function apiKey(value = process.env.NOVA_POSHTA_API_KEY, allowAnonymous = false) {
  const key = cleanText(value, 120);
  if (!key && !allowAnonymous) throw new Error('nova_poshta_not_configured');
  return key;
}

function positiveNumber(value, fallback = null) {
  const number = Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function safeApiError(data, fallback) {
  const first = [...(data?.errors || []), ...(data?.warnings || [])]
    .map((item) => cleanText(item, 180))
    .find(Boolean);
  const error = new Error(fallback);
  error.publicMessage = first || '';
  return error;
}

export function isNovaPoshtaConfigured(value = process.env.NOVA_POSHTA_API_KEY) {
  return Boolean(cleanText(value, 120));
}

export function normalizeNovaPoshtaPhone(value) {
  const normalized = normalizeUkrainianPhone(value);
  if (!normalized.valid) throw new Error('invalid_recipient_phone');
  return normalized.phone.slice(1);
}

export function formatNovaPoshtaDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.day}.${values.month}.${values.year}`;
}

function isRateLimitResponse(result, data) {
  const messages = [...(data?.errors || []), ...(data?.warnings || [])].join(' ');
  return result.status === 429 || /to{1,2}\s+many\s+requests/i.test(messages);
}

async function novaPoshtaCallWithRetry(modelName, calledMethod, methodProperties = {}, options = {}) {
  const key = apiKey(options.apiKey, options.allowAnonymousApiKey === true);
  const isDirectoryLookup = RETRYABLE_DIRECTORY_METHODS.has(`${modelName}:${calledMethod}`);
  const isWaybillWrite = modelName === 'InternetDocumentGeneral' && calledMethod === 'save';
  const retryBaseDelayMs = Number.isFinite(Number(options.retryBaseDelayMs))
    ? Math.max(0, Number(options.retryBaseDelayMs))
    : 1500;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let result;
    const timeoutMs = isDirectoryLookup ? Math.min(8000, directoryTimeLeft(options)) : 25000;
    try {
      result = await fetch(API_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ apiKey: key, modelName, calledMethod, methodProperties }),
        // Never replay a waybill write or forward its API key to a redirect.
        redirect: isWaybillWrite ? 'error' : 'follow',
        // Two directory attempts must fit the normal function time limit.
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      if (!isDirectoryLookup || !(error instanceof TypeError || error?.name === 'TimeoutError')) throw error;
      if (attempt >= 1) {
        throw new Error(error?.name === 'TimeoutError'
          ? 'nova_poshta_directory_timeout'
          : 'nova_poshta_directory_unavailable');
      }
      const delayMs = Math.min(retryBaseDelayMs, 500);
      if (delayMs >= directoryTimeLeft(options)) throw new Error('nova_poshta_directory_timeout');
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    }
    const data = await result.json().catch(() => ({}));
    if (result.ok && data?.success === true) {
      if (isDirectoryLookup && !Array.isArray(data.data)) throw new Error('nova_poshta_directory_unavailable');
      return { data: Array.isArray(data.data) ? data.data : [], warnings: data.warnings || [] };
    }
    // Neither an HTTP error nor a provider validation/rate-limit response is
    // proof that a write did not happen. Never automatically repeat a save.
    if (isWaybillWrite) throw safeApiError(data, 'nova_poshta_api_failed');
    if (!isRateLimitResponse(result, data)) throw safeApiError(data, 'nova_poshta_api_failed');
    if (attempt === 3) throw safeApiError(data, 'nova_poshta_rate_limited');
    const delayMs = retryBaseDelayMs * (2 ** attempt);
    if (isDirectoryLookup && delayMs >= directoryTimeLeft(options)) {
      throw new Error('nova_poshta_directory_timeout');
    }
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error('nova_poshta_api_failed');
}

export function novaPoshtaCall(modelName, calledMethod, methodProperties = {}, options = {}) {
  const isDirectoryLookup = RETRYABLE_DIRECTORY_METHODS.has(`${modelName}:${calledMethod}`);
  const requestOptions = isDirectoryLookup ? withDirectoryDeadline(options) : options;
  const request = apiQueue.then(() => novaPoshtaCallWithRetry(modelName, calledMethod, methodProperties, requestOptions));
  apiQueue = request.catch(() => {});
  if (!isDirectoryLookup) return request;
  // The queue may already contain a slow request. Do not let waiting for it
  // exhaust a function invocation, and skip this lookup if its deadline passes.
  const remaining = requestOptions.directoryDeadlineAt - Date.now();
  if (remaining <= 0) return Promise.reject(new Error('nova_poshta_directory_timeout'));
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('nova_poshta_directory_timeout')), remaining);
  });
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
}

function selectedByRef(items, configuredRef) {
  const ref = cleanText(configuredRef, 60);
  if (ref) return items.find((item) => item?.Ref === ref) || null;
  return items[0] || null;
}

async function resolveSender(options = {}) {
  const counterparties = await novaPoshtaCall('CounterpartyGeneral', 'getCounterparties', {
    CounterpartyProperty: 'Sender',
    Page: '1'
  }, options);
  const sender = selectedByRef(counterparties.data, options.senderRef || process.env.NOVA_POSHTA_SENDER_REF);
  if (!sender?.Ref || !sender?.City) throw new Error('nova_poshta_sender_missing');

  const senderWarehouseInput = options.senderWarehouse;
  const [addresses, contacts, senderWarehouse] = await Promise.all([
    senderWarehouseInput
      ? Promise.resolve({ data: [] })
      : novaPoshtaCall('CounterpartyGeneral', 'getCounterpartyAddresses', {
        Ref: sender.Ref,
        CounterpartyProperty: 'Sender'
      }, options),
    novaPoshtaCall('CounterpartyGeneral', 'getCounterpartyContactPersons', {
      Ref: sender.Ref,
      Page: '1'
    }, options),
    senderWarehouseInput
      ? resolveNovaPoshtaWarehouse(senderWarehouseInput.city, senderWarehouseInput.branch, {
        ...options,
        settlementRef: options.senderSettlementRef
      })
      : Promise.resolve(null)
  ]);
  const address = senderWarehouse || selectedByRef(addresses.data, options.senderAddressRef || process.env.NOVA_POSHTA_SENDER_ADDRESS_REF);
  const contact = selectedByRef(contacts.data, options.senderContactRef || process.env.NOVA_POSHTA_SENDER_CONTACT_REF);
  if (!address?.Ref || !contact?.Ref) throw new Error('nova_poshta_sender_details_missing');

  return {
    ref: sender.Ref,
    cityRef: options.senderCityRef || process.env.NOVA_POSHTA_SENDER_CITY_REF || address.CityRef || address.SettlementRef || sender.City,
    addressRef: address.Ref,
    contactRef: contact.Ref,
    phone: normalizeNovaPoshtaPhone(options.senderPhone || process.env.NOVA_POSHTA_SENDER_PHONE || contact.Phones),
    description: cleanText(sender.Description || [sender.LastName, sender.FirstName, sender.MiddleName].filter(Boolean).join(' '), 120),
    cityDescription: cleanText(address.SettlementDescription || address.CityDescription, 120),
    warehouseNumber: cleanText(address.Number, 20),
    addressDescription: cleanText(address.Description || address.ShortAddress, 160),
    contactDescription: cleanText(contact.Description, 120)
  };
}

// Nova Poshta can return zero matches for a typographic apostrophe. Keep
// the original order text and normalize only directory queries/comparisons.
function directorySpelling(value) {
  return value.replace(/[’‘ʼʻ`´＇]/gu, "'");
}

function settlementNameKey(value) {
  return directorySpelling(cleanText(value, 120)).toLocaleLowerCase('uk-UA');
}

export function recipientCityName(value) {
  return directorySpelling(cleanText(value, 120))
    .split(',')[0]
    .replace(/^(?:(?:місто|село|селище)\s+|смт(?:\.\s*|\s+)|[мс](?:\.\s*|\s+))/iu, '')
    .trim()
    .replace(/^одесса$/iu, 'Одеса')
    .replace(/^киев$/iu, 'Київ');
}

function requestedWarehouseNumber(value) {
  const text = cleanText(value, 180);
  const contextual = text.match(
    /(?:відділення|відд\.?|поштомат|нп|нова\s+пошта|номер|ном\.?|№|#)\s*(?:номер|ном\.?)?\s*[№#]?\s*(\d+)/iu
  );
  if (contextual) return String(Number(contextual[1]));
  const reversed = text.match(
    /(?:№|#)?\s*(\d+)\s*(?:[-–—]?\s*(?:е|є|те|тє|ше))?\s*(?:відділення|відд\.?|поштомат|нп|нова\s+пошта)/iu
  );
  if (reversed) return String(Number(reversed[1]));
  const onlyNumber = text.match(/^#?\s*(\d+)\s*$/);
  return onlyNumber ? String(Number(onlyNumber[1])) : '';
}

export async function searchNovaPoshtaSettlements(cityValue, options = {}) {
  options = withDirectoryDeadline(options);
  const city = recipientCityName(cityValue);
  if (!city) throw new Error('nova_poshta_destination_missing');
  const methodProperties = {
    CityName: city,
    Limit: '20',
    Page: '1'
  };
  const addresses = (response) => response.data
    .flatMap((item) => Array.isArray(item?.Addresses) ? item.Addresses : [])
    .filter((item) => item?.DeliveryCity && (item?.Present || item?.MainDescription));
  const response = await novaPoshtaCall('AddressGeneral', 'searchSettlements', methodProperties, options);
  const authenticatedResults = addresses(response);
  if (options.matchRecipientBranch && (response.warnings.length ||
      response.data.some(group => Number(group?.TotalCount) > (group?.Addresses?.length ?? 0)) ||
      response.data.some(group => group?.Addresses?.some(row => !row?.Ref || !row.DeliveryCity || !row.MainDescription)))) {
    // Excluded or truncated rows may hide another place with this name.
    for (const item of authenticatedResults) {
      Object.defineProperty(item, FALLBACK_SELECTION_REQUIRED, { value: true });
    }
  }
  const exactName = city.toLocaleLowerCase('uk-UA');
  const hasExactName = (items) => items.some((item) =>
    settlementNameKey(item.MainDescription) === exactName
  );
  if (hasExactName(authenticatedResults) || options.allowAnonymousDirectoryFallback === false) {
    return authenticatedResults;
  }

  // A nonempty response can still contain only similarly named settlements.
  // Keep those suggestions, but consult the read-only public directories when
  // the exact name is absent. Never merge by DeliveryCity: different villages
  // can share it. A settlement without a Ref is kept as a separate choice.
  const results = [...authenticatedResults];
  const refs = new Set(results.map((item) => item.Ref).filter(Boolean));
  const merge = (items) => {
    for (const item of items) {
      if (item.Ref && refs.has(item.Ref)) continue;
      if (item.Ref) refs.add(item.Ref);
      const supplemental = { ...item };
      Object.defineProperty(supplemental, FALLBACK_SELECTION_REQUIRED, { value: true });
      results.push(supplemental);
    }
  };
  const publicOptions = {
    ...options,
    // Preserve time for the subsequent warehouse lookup when primary
    // suggestions already exist; do not extend the original deadline.
    directoryDeadlineAt: authenticatedResults.length
      ? Math.min(options.directoryDeadlineAt, Date.now() + 4000)
      : options.directoryDeadlineAt,
    apiKey: '',
    allowAnonymousApiKey: true,
    allowAnonymousDirectoryFallback: false
  };
  let fallbackError = null;
  try {
    const publicResponse = await novaPoshtaCall('AddressGeneral', 'searchSettlements', methodProperties, publicOptions);
    merge(addresses(publicResponse));
  } catch (error) {
    fallbackError = error;
  }

  // The second directory can contain exact villages omitted by either search.
  // It shares the same overall deadline and cannot trigger provider writes.
  try {
    const settlementsResponse = await novaPoshtaCall('AddressGeneral', 'getSettlements', {
      FindByString: city,
      Limit: '50',
      Page: '1'
    }, publicOptions);
    merge(settlementsResponse.data
      .filter((item) => item?.Ref && item?.Description)
      .map((item) => ({
        ...item,
        MainDescription: item.MainDescription || item.Description,
        Present: item.Present || [
          item.SettlementTypeDescription,
          item.Description,
          item.RegionsDescription ? `${item.RegionsDescription} р-н` : '',
          item.AreaDescription ? `${item.AreaDescription} обл.` : ''
        ].filter(Boolean).join(', ')
      })));
  } catch (error) {
    fallbackError ||= error;
  }
  // A failed supplementary lookup must not erase already available choices.
  // With no results, propagate the failure instead of saying the village does
  // not exist. A successful empty directory still correctly returns [].
  if (!results.length && fallbackError) throw fallbackError;
  return results;
}

function settlementTypePrefix(value) {
  const match = cleanText(value, 120).match(
    /^(місто(?=\s)|м(?=\.|\s)|село(?=\s)|с(?=\.|\s)|селище(?=\s)|смт(?=\.|\s))/iu
  );
  if (!match) return '';
  const type = match[1].toLocaleLowerCase('uk-UA').replace('.', '');
  if (type === 'місто') return 'м';
  if (type === 'село') return 'с';
  if (type === 'селище') return 'смт';
  return type;
}

function normalizedSettlementText(value) {
  return directorySpelling(cleanText(value, 300))
    .toLocaleLowerCase('uk-UA')
    .replace(/[.']/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function settlementContextTokens(cityValue) {
  // Name aliases are normalized separately. Only the text after the
  // settlement is district/region context, not the original spelling.
  return normalizedSettlementText(cleanText(cityValue, 120).split(',').slice(1).join(' '))
    .split(' ')
    .filter((token) => token.length >= 3 && ![
      'місто', 'село', 'селище', 'область', 'обл', 'район', 'рн'
    ].includes(token));
}

function settlementContextScore(item, cityValue) {
  const context = settlementContextTokens(cityValue);
  if (!context.length) return 0;
  const present = normalizedSettlementText([
    item.Present,
    item.Description,
    item.Area,
    item.AreaDescription,
    item.Region,
    item.RegionsDescription,
    item.ParentRegionTypes,
    item.ParentRegionCode,
    item.SettlementTypeDescription
  ].filter(Boolean).join(' '));
  const presentTokens = present.split(' ').filter(Boolean);
  return context.reduce((score, token) => {
    const matched = presentTokens.some((candidate) => (
      candidate === token ||
      (candidate.length >= 6 && token.length >= 6 && candidate.slice(0, 6) === token.slice(0, 6))
    ));
    return score + (matched ? 1 : 0);
  }, 0);
}

function settlementChoice(item) {
  return {
    Ref: cleanText(item?.Ref || item?.DeliveryCity, 60),
    Description: cleanText(item?.Present || item?.MainDescription, 180)
  };
}

// Only the recipient preview may use a branch as a tie-breaker. Never infer
// a missing settlement from a partial list, an API failure or a shared CityRef.
async function uniqueRecipientBranch(exact, number, options) {
  if (!number || number === '0' || exact.length < 2 || exact.length > 4 ||
      exact.some(item => !item.Ref || item[FALLBACK_SELECTION_REQUIRED])) return null;
  const checks = { ...options, directoryDeadlineAt: Math.min(options.directoryDeadlineAt, Date.now() + 5500) };
  let winner;
  for (const item of exact) {
    let response;
    try {
      response = await novaPoshtaCall('AddressGeneral', 'getWarehouses', {
        SettlementRef: item.Ref, WarehouseId: number, Page: '1', Limit: '50', Language: 'UA'
      }, checks);
    } catch { return null; }
    if (response.warnings.length) return null;
    if (!response.data.length) continue;
    const [branch] = response.data;
    if (winner || response.data.length !== 1 || !branch?.Ref || branch.SettlementRef !== item.Ref ||
        String(Number(branch.Number)) !== number || branch.WarehouseStatus !== 'Working' ||
        String(branch.DenyToSelect) === '1') return null;
    winner = { settlement: item, branch };
  }
  return winner;
}

export async function resolveNovaPoshtaSettlement(cityValue, options = {}) {
  return (await resolveDestination(cityValue, options)).settlement;
}

async function resolveDestination(cityValue, options, recipientNumber) {
  options = withDirectoryDeadline(options);
  const city = recipientCityName(cityValue).toLocaleLowerCase('uk-UA');
  const settlements = await searchNovaPoshtaSettlements(cityValue, options);
  const configuredRef = cleanText(options.settlementRef, 60);
  if (configuredRef) {
    // New clients send the unique settlement Ref. Older cached clients send
    // DeliveryCity, which is not necessarily unique across settlements.
    const settlementMatches = settlements.filter((item) => item.Ref === configuredRef);
    const matches = settlementMatches.length
      ? settlementMatches
      : settlements.filter((item) => item.DeliveryCity === configuredRef);
    if (matches.length === 1) return { settlement: matches[0] };
    if (matches.length > 1) {
      const error = new Error('nova_poshta_city_ambiguous');
      error.settlements = matches.slice(0, 10).map(settlementChoice);
      throw error;
    }
    throw new Error('nova_poshta_city_not_found');
  }
  const exact = settlements.filter(
    (item) => settlementNameKey(item.MainDescription) === city
  );
  const candidates = exact.length ? exact : settlements;
  const requestedType = settlementTypePrefix(cityValue);
  if (!candidates.length) throw new Error('nova_poshta_city_not_found');
  const resultType = exact.length === 1 ? settlementTypePrefix(exact[0].Present) : '';
  const contextTokens = settlementContextTokens(cityValue);
  const contextMatches = !contextTokens.length || (
    exact.length === 1 && settlementContextScore(exact[0], cityValue) === contextTokens.length
  );
  if (exact.length === 1 && !exact[0][FALLBACK_SELECTION_REQUIRED] && contextMatches &&
      (!requestedType || !resultType || requestedType === resultType)) return { settlement: exact[0] };

  if (recipientNumber && settlements.length < 20) {
    const found = await uniqueRecipientBranch(exact, recipientNumber, options);
    if (found && (!requestedType || settlementTypePrefix(found.settlement.Present) === requestedType) &&
        settlementContextScore(found.settlement, cityValue) === contextTokens.length) return found;
  }

  // A district or settlement type alone is not proof of the destination.
  const ranked = candidates
    .map((item) => ({
      item,
      score: settlementContextScore(item, cityValue) +
        (requestedType && settlementTypePrefix(item.Present) === requestedType ? 0.1 : 0)
    }))
    .sort((left, right) => right.score - left.score);

  const error = new Error('nova_poshta_city_ambiguous');
  error.settlements = ranked.slice(0, 10).map(({ item }) => settlementChoice(item));
  throw error;
}

function warehouseLocationProperties(settlement) {
  // Use one locator. Nova Poshta can return an empty list when asked for
  // CityRef, SettlementRef and CityName together (e.g. Vasylkiv), even when
  // each exact ref works alone. A SettlementRef identifies the actual
  // operator-selected place, while multiple places can share a DeliveryCity.
  const ref = cleanText(settlement?.Ref, 60);
  if (ref) return { SettlementRef: ref };
  const legacyCity = cleanText(settlement?.DeliveryCity, 60);
  if (legacyCity) return { CityRef: legacyCity };
  throw new Error('nova_poshta_city_not_found');
}

export async function listNovaPoshtaWarehouses(cityValue, options = {}) {
  options = withDirectoryDeadline(options);
  const settlement = await resolveNovaPoshtaSettlement(cityValue, options);
  const response = await novaPoshtaCall('AddressGeneral', 'getWarehouses', {
    ...warehouseLocationProperties(settlement),
    Page: '1',
    Limit: '500',
    Language: 'UA'
  }, options);
  return response.data.filter(warehouse => warehouse?.Ref && String(warehouse.DenyToSelect) !== '1' &&
    (!warehouse.SettlementRef || !settlement.Ref || warehouse.SettlementRef === settlement.Ref));
}

export function parseSenderWarehouseSelection(value) {
  const text = cleanText(value, 180);
  const match = text.match(/(?:,?\s*(?:(?:відділення|відд\.?)\s*(?:№|#)?|№|#)\s*)?(\d+)\s*$/iu);
  if (!match) return null;
  const number = String(Number(match[1]));
  const city = text.slice(0, match.index).replace(/[\s,;:-]+$/u, '').trim();
  if (city.length < 2 || number === '0') return null;
  return { city, branch: `Відділення №${number}`, number };
}

export function shipmentOptionsForCorrectedCity(options, previousCity, newCity) {
  const updated = { ...(options || {}) };
  if (cleanText(previousCity, 120).toLocaleLowerCase('uk-UA') !==
      cleanText(newCity, 120).toLocaleLowerCase('uk-UA')) {
    delete updated.recipientSettlementRef;
  }
  return updated;
}

export function parseShipmentPreviewOptions(value) {
  const rawText = String(value ?? '').trim();
  const text = cleanText(rawText, 4000);
  const senderMatch = text.match(/Звідки:\s*(.+?),\s*відділення\s*№\s*(\d+)/iu);
  const weightMatch = text.match(/Вага:\s*(\d+(?:[.,]\d+)?)\s*кг/iu);
  const dimensionsMatch = text.match(/Розмір:\s*(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)\s*см/iu);
  const payerMatch = text.match(/Доставку\s+оплачує:\s*(MIVA|клієнт)/iu);
  const descriptionMatch = rawText.match(/(?:^|\r?\n)🏷\s*Напис\s+на\s+етикетці:\s*(.+?)(?:\r?\n|$)/iu);
  if (!senderMatch || !weightMatch || !dimensionsMatch || !payerMatch) return null;

  const number = String(Number(senderMatch[2]));
  const values = [weightMatch[1], dimensionsMatch[1], dimensionsMatch[2], dimensionsMatch[3]]
    .map((item) => Number(item.replace(',', '.')));
  if (number === '0' || values.some((item) => !Number.isFinite(item) || item <= 0)) return null;

  return {
    senderWarehouse: {
      city: cleanText(senderMatch[1], 120),
      branch: `Відділення №${number}`,
      number
    },
    weight: values[0],
    length: values[1],
    width: values[2],
    height: values[3],
    deliveryPayer: payerMatch[1].toLocaleUpperCase('uk-UA') === 'MIVA' ? 'Sender' : 'Recipient',
    ...(descriptionMatch ? { description: cleanText(descriptionMatch[1], 36) } : {})
  };
}

function warehouseScore(warehouse, query, number) {
  const haystack = cleanText(`${warehouse.Description || ''} ${warehouse.ShortAddress || ''}`, 300).toLocaleLowerCase('uk-UA');
  const needle = cleanText(query, 180).toLocaleLowerCase('uk-UA');
  let score = 0;
  if (number && String(Number(warehouse.Number)) === number) score += 100;
  if (needle && haystack.includes(needle)) score += 20;
  for (const token of needle.split(/[^\p{L}\p{N}]+/u).filter((item) => item.length >= 3)) {
    if (haystack.includes(token)) score += 1;
  }
  if (warehouse.WarehouseStatus === 'Working') score += 2;
  if (warehouse.DenyToSelect !== '1') score += 2;
  return score;
}

function rankedWarehouses(items, query, number) {
  return items
    .filter((warehouse) => warehouse?.Ref && warehouse.DenyToSelect !== '1')
    .map((warehouse) => ({ warehouse, score: warehouseScore(warehouse, query, number) }))
    .sort((left, right) => right.score - left.score);
}

function bestWarehouse(candidates) {
  const best = candidates[0];
  if (!best || (candidates.length > 1 && best.score === candidates[1].score)) return null;
  return best.warehouse;
}

export async function resolveNovaPoshtaWarehouse(cityValue, queryValue, options = {}) {
  options = withDirectoryDeadline(options);
  const requestedCity = recipientCityName(cityValue);
  const query = cleanText(queryValue, 180);
  if (!requestedCity || !query) throw new Error('nova_poshta_destination_missing');
  const number = requestedWarehouseNumber(query);
  const { settlement, branch } = await resolveDestination(cityValue, options,
    options.matchRecipientBranch ? number : undefined);
  if (branch) return branch;
  const baseProperties = {
    ...warehouseLocationProperties(settlement),
    Page: '1',
    Limit: '50',
    Language: 'UA'
  };

  if (number) {
    const exactResponse = await novaPoshtaCall('AddressGeneral', 'getWarehouses', {
      ...baseProperties,
      WarehouseId: number
    }, options);
    const numbered = (items) => {
      const matches = items.filter(w => w?.Ref && String(w.DenyToSelect) !== '1' &&
        (!w.SettlementRef || !settlement.Ref || w.SettlementRef === settlement.Ref) &&
        String(Number(w.Number)) === number);
      if (matches.length > 1) throw new Error('nova_poshta_warehouse_ambiguous');
      return matches[0];
    };
    const exact = numbered(exactResponse.data);
    if (exact) return exact;

    const numberSearchResponse = await novaPoshtaCall('AddressGeneral', 'getWarehouses', {
      ...baseProperties,
      FindByString: number
    }, options);
    const numberMatch = numbered(numberSearchResponse.data);
    if (numberMatch) return numberMatch;
    throw new Error('nova_poshta_warehouse_not_found');
  }

  const response = await novaPoshtaCall('AddressGeneral', 'getWarehouses', {
    ...baseProperties,
    FindByString: query
  }, options);
  const candidates = rankedWarehouses(response.data, query, number);
  const best = bestWarehouse(candidates);
  if (!best) {
    throw new Error(candidates.length ? 'nova_poshta_warehouse_ambiguous' : 'nova_poshta_warehouse_not_found');
  }
  return best;
}

async function resolveRecipientWarehouse(order, options = {}) {
  return resolveNovaPoshtaWarehouse(order.city, order.branch, {
    ...options,
    matchRecipientBranch: true,
    settlementRef: options.recipientSettlementRef
  });
}

function configuredDimensions(options = {}) {
  return {
    length: positiveNumber(options.length, STANDARD_PARCEL.dimensions.length),
    width: positiveNumber(options.width, STANDARD_PARCEL.dimensions.width),
    height: positiveNumber(options.height, STANDARD_PARCEL.dimensions.height)
  };
}

export function buildNovaPoshtaCargoDescription(order = {}, options = {}) {
  const explicitDescription = cleanText(options.description, 36);
  if (explicitDescription) return explicitDescription;

  const orderNumber = cleanText(order.customerOrderNumber, 12);
  const color = cleanText(order.color, 80);
  if (color) {
    const suffix = orderNumber ? ` ${orderNumber}` : '';
    const colorLength = Math.max(1, 36 - suffix.length);
    return cleanText(`${cleanText(color, colorLength)}${suffix}`, 36);
  }

  return cleanText(
    [order.customerOrderNumber ? `№${order.customerOrderNumber}` : '', order.itemsSummary]
      .filter(Boolean)
      .join(' ') || process.env.NOVA_POSHTA_CARGO_DESCRIPTION || 'Постільна білизна',
    36
  );
}

export async function prepareNovaPoshtaShipment(order, options = {}) {
  options = withDirectoryDeadline(options);
  const totalAmount = parseAmount(order?.totalAmount);
  const codAmount = parseAmount(order?.codAmount);
  if (totalAmount === null || codAmount === null || totalAmount <= 0) throw new Error('invalid_order_amounts');
  const [sender, warehouse] = await Promise.all([
    resolveSender(options).catch((error) => {
      if (error?.message === 'nova_poshta_city_ambiguous') error.settlementRole = 'sender';
      throw error;
    }),
    resolveRecipientWarehouse(order, options).catch((error) => {
      if (error?.message === 'nova_poshta_city_ambiguous') error.settlementRole = 'recipient';
      throw error;
    })
  ]);
  return {
    orderId: cleanText(order.id, 40),
    customerOrderNumber: cleanText(order.customerOrderNumber, 40),
    recipientName: cleanText(order.customerName, 120),
    recipientPhone: normalizeNovaPoshtaPhone(order.phone),
    recipientCityName: cleanText(warehouse.SettlementDescription || warehouse.CityDescription, 120),
    recipientArea: cleanText(warehouse.SettlementAreaDescription, 120),
    recipientRegion: cleanText(warehouse.SettlementRegionsDescription, 120),
    recipientSettlementType: cleanText(warehouse.SettlementTypeDescription, 60),
    warehouseNumber: cleanText(warehouse.Number, 20),
    warehouseRef: cleanText(warehouse.Ref, 60),
    warehouseDescription: cleanText(warehouse.Description || warehouse.ShortAddress, 180),
    totalAmount,
    codAmount,
    // MIVA's standard parcel. The Telegram preview still lets the operator
    // override this value and the dimensions before the TTN is created.
    weight: positiveNumber(options.weight, STANDARD_PARCEL.weight),
    dimensions: configuredDimensions(options),
    seatsAmount: 1,
    description: buildNovaPoshtaCargoDescription(order, options),
    deliveryPayer: options.deliveryPayer === 'Sender' ? 'Sender' : 'Recipient',
    sender
  };
}

export function buildInternetDocumentPayload(shipment, date = new Date()) {
  const weight = positiveNumber(shipment?.weight);
  if (!weight || weight > 1000) throw new Error('invalid_shipment_weight');
  const dimensions = shipment?.dimensions || {};
  const length = positiveNumber(dimensions.length);
  const width = positiveNumber(dimensions.width);
  const height = positiveNumber(dimensions.height);
  if (![length, width, height].every((value) => value && value <= 300)) throw new Error('invalid_shipment_dimensions');
  const payerType = shipment.deliveryPayer === 'Sender' ? 'Sender' : 'Recipient';
  // Nova Poshta treats the parcel description and the customer's internal
  // shipment reference as separate fields. Keep them identical so the short
  // color/order text is available in both places for every TTN.
  const description = cleanText(shipment.description || 'Постільна білизна', 36);
  const methodProperties = {
    PayerType: payerType,
    PaymentMethod: payerType === 'Sender' ? 'NonCash' : 'Cash',
    DateTime: formatNovaPoshtaDate(date),
    CargoType: 'Cargo',
    Weight: String(weight),
    ServiceType: 'WarehouseWarehouse',
    SeatsAmount: String(shipment.seatsAmount || 1),
    Description: description,
    InfoRegClientBarcodes: description,
    Cost: String(Math.ceil(Number(shipment.totalAmount))),
    CitySender: shipment.sender.cityRef,
    Sender: shipment.sender.ref,
    SenderAddress: shipment.sender.addressRef,
    ContactSender: shipment.sender.contactRef,
    SendersPhone: shipment.sender.phone,
    RecipientsPhone: shipment.recipientPhone,
    NewAddress: '1',
    RecipientCityName: shipment.recipientCityName,
    RecipientArea: shipment.recipientArea || '',
    RecipientAreaRegions: shipment.recipientRegion || '',
    RecipientAddressName: shipment.warehouseNumber,
    RecipientHouse: '',
    RecipientFlat: '',
    RecipientName: shipment.recipientName,
    RecipientType: 'PrivatePerson',
    SettlementType: shipment.recipientSettlementType || '',
    RecipientContactName: shipment.recipientName,
    OptionsSeat: [{
      volumetricWidth: String(width),
      volumetricLength: String(length),
      volumetricHeight: String(height),
      weight: String(weight)
    }]
  };
  if (Number(shipment.codAmount) > 0) {
    methodProperties.AfterpaymentOnGoodsCost = String(Number(shipment.codAmount).toFixed(2));
  }
  return methodProperties;
}

export async function createNovaPoshtaWaybill(shipment, options = {}) {
  const payload = buildInternetDocumentPayload(shipment);
  const response = await novaPoshtaCall('InternetDocumentGeneral', 'save', payload, options);
  const document = response.data[0];
  if (!document?.IntDocNumber || !document?.Ref) throw new Error('nova_poshta_waybill_missing');
  return {
    ttn: cleanText(document.IntDocNumber, 40),
    labelText: payload.InfoRegClientBarcodes,
    ref: cleanText(document.Ref, 60),
    deliveryCost: positiveNumber(document.CostOnSite, 0),
    estimatedDeliveryDate: cleanText(document.EstimatedDeliveryDate, 40),
    warnings: response.warnings.map((warning) => cleanText(warning, 180)).filter(Boolean)
  };
}

function markingDocument(number, zebra, response) {
  if (!response.ok) throw new Error('nova_poshta_marking_failed');
  return response.arrayBuffer().then((bytes) => {
    if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024) {
      throw new Error('nova_poshta_marking_invalid');
    }
    return {
      bytes,
      mimeType: response.headers.get('content-type')?.split(';')[0] || 'application/pdf',
      filename: `NovaPoshta-${number}-${zebra ? '100x100' : 'A4'}.pdf`
    };
  });
}

async function downloadMarkingViaApi(number, key, zebra) {
  const response = await fetch(API_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/pdf, application/json'
    },
    body: JSON.stringify({
      apiKey: key,
      modelName: 'InternetDocument',
      calledMethod: 'printMarkings',
      methodProperties: {
        DocumentRefs: [number],
        // `pdf` is the broadly supported format in the public API. The
        // legacy endpoint below still keeps the dedicated 100x100 layout.
        Type: 'pdf'
      }
    }),
    signal: AbortSignal.timeout(15000)
  });
  const contentType = response.headers.get('content-type') || '';
  if (/application\/pdf/i.test(contentType)) return markingDocument(number, zebra, response);
  throw new Error('nova_poshta_marking_failed');
}

export async function downloadNovaPoshtaMarking(ttn, format = 'a4', options = {}) {
  const key = apiKey(options.apiKey);
  const number = cleanText(ttn, 40);
  if (!/^\d{12,20}$/.test(number)) throw new Error('invalid_ttn_for_marking');
  const zebra = format === 'zebra';
  const path = zebra
    ? `printMarking100x100/orders/${encodeURIComponent(number)}/type/pdf/apiKey/${encodeURIComponent(key)}/zebra`
    : `printMarking85x85/orders/${encodeURIComponent(number)}/type/pdf8/apiKey/${encodeURIComponent(key)}`;
  try {
    const response = await fetch(`${MARKING_ENDPOINT}/${path}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(12000)
    });
    return await markingDocument(number, zebra, response);
  } catch (error) {
    // The legacy marking host occasionally drops the connection from cloud
    // functions. Its JSON API equivalent avoids that host and returns the
    // same PDF without exposing the API key to Telegram users.
    if (error?.message === 'nova_poshta_marking_failed' || error?.message === 'nova_poshta_marking_invalid') {
      throw error;
    }
    try {
      return await downloadMarkingViaApi(number, key, zebra);
    } catch (fallbackError) {
      if (fallbackError?.message === 'nova_poshta_marking_failed' || fallbackError?.message === 'nova_poshta_marking_invalid') {
        throw fallbackError;
      }
      const markingError = new Error('nova_poshta_marking_failed');
      markingError.publicMessage = 'Сервіс друку Нової пошти тимчасово недоступний. Спробуйте ще раз за кілька хвилин.';
      throw markingError;
    }
  }
}
