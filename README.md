# MIVA website and order tools

## Telegram workflow for Instagram + NovaPay

The Telegram webhook stores operator-created Instagram orders in Netlify Blobs and moves them through these states:

1. Order created with customer, nomenclature, full value and IBAN prepayment.
2. Operator confirms that the IBAN prepayment was received.
3. Operator either creates the Nova Poshta TTN through the business API after preview/confirmation or enters it manually.
4. Operator confirms the gross COD amount by TTN. The bot separately records the
   0.5% NovaPay fee and the net settlement credited to the NovaPay account.
5. The bot prepares the data for a CheckBox fiscal receipt and protects each order from duplicate fiscalization.
6. Until the CheckBox production switch is explicitly enabled, the operator may record an already-issued CheckBox receipt number manually.

After a NovaPay payment is confirmed, the bot prepares and stores a CheckBox receipt draft with a stable idempotency key. A later transfer from the NovaPay account to the merchant's own Monobank account is an internal transfer, not a second customer payment. Direct FOP-IBAN payments are deliberately excluded from automatic fiscalization under MIVA's current payment rule.

The receipt draft uses the 23-item MIVA catalog. It maps bedding sets, fitted sheets, duvets, pillowcases and flat sheets to their exact `MIVA-*` articles, quantities and prices. Unknown products and amount mismatches are marked for review instead of being silently accepted.

The CheckBox client is prepared but live fiscalization is disabled by default. It uses the official API with the cash-register license key and the cashier PIN, obtains a short-lived access token, and never stores those secrets in orders or chat messages. Live fiscalization is enabled only with `CHECKBOX_LIVE_ENABLED=true` after one controlled production test.

New payment-controlled Nova Poshta waybills created through Telegram get a local **Checkbox Delivery** preview. It checks the amount sent to the carrier against the saved order and flags unresolved prepayment linkage, catalog mismatches, or missing contact details. Previously existing waybills, manual TTN entry, and retries do not enter this workflow. The stored `checkboxDeliveryPreview` is separate from `checkboxDelivery`: it never contacts Checkbox, suppresses the existing NovaPay reconciliation, issues a receipt, sends an SMS, or enables the live integration. An IBAN bank match is not a verified Checkbox prepayment receipt relationship.

The optional direct **Checkbox Delivery** pilot is off unless the exact new order is selected via `MIVA_CHECKBOX_DELIVERY_PILOT=ORDER_ID@YYYY-MM-DDTHH:mm:ss.sssZ` (maximum one hour). Set only after confirming the selected order, the working register ID (`MIVA_CHECKBOX_DELIVERY_CASH_REGISTER_ID`), its approved catalog tax group (`MIVA_CHECKBOX_DELIVERY_TAX_CODE`), and the existing server-only cashier PIN and license. The pilot takes only a privately authorized bot-created TTN with full COD and zero advance; a mixed IBAN advance does not trigger a project or a separate fiscal receipt. The bot saves the new TTN first, then reserves that exact TTN in a verified, non-retryable journal before one `POST /api/v1/ettn`. It does not submit a sell, open a shift, ask for SMS/email, or assert fiscalization/send success. If the project result is uncertain, leave the original TTN in place and verify it directly in Checkbox before any manual receipt; the bot suspends its duplicate receipt prompt for that pilot order. The device's own Checkbox settings and final receipt/delivery status still require a separate check.

**Linked Checkbox Delivery for new mixed payments** is a separate rollout, off by default. In Production only, set `MIVA_CHECKBOX_LINKED_START_AT` to the canonical UTC cutover in `YYYY-MM-DDTHH:mm:ss.sssZ` after verifying the working register (use the register ID above or `MIVA_CHECKBOX_LINKED_FISCAL_REGISTER` for its exact fiscal number), approved `MIVA_CHECKBOX_DELIVERY_TAX_CODE`, and existing cashier credentials. Only Instagram bot cards created at/after that timestamp, with a newly returned Nova Poshta TTN and both positive IBAN advance and COD, are eligible. Disable new processing by turning off the cutover; existing duplicate-prevention holds remain. Do not backdate the cutover to process old cards.

The same TTN confirmation shows the exact advance already received and COD. Clicking attests the displayed advance; no bank call or NovaPay settlement is required. After saving the TTN, the bot reserves the advance UUID, validates the register and open shift, submits the actual advance, then uses its fiscalized relation and confirmed outstanding amount to reserve and submit one linked Delivery project. Delivery owns final fiscalization at parcel pickup. The bot does not send its own SMS, mark the final receipt as issued, or retry either write on ambiguous results. On an ambiguous/pending receipt or project, leave the TTN in place and check its actual status in Checkbox before any manual fiscal action. Fully prepaid and previously issued TTNs do not enter this workflow.

**Automatic working shift for linked checkout.** Set `MIVA_CHECKBOX_LINKED_AUTO_OPEN=enabled` in Production only after verifying the working cashier's Checkbox cloud signing and the native automatic close at 23:30 Kyiv. A fresh linked TTN confirmation can open a verified online working register when no shift exists; it must prove `OPENED` before creating the TTN. It uses one reserved open request per register/Kyiv day, never opens a test register, and never opens shifts on a timer or retries an uncertain opening. The bot avoids initiating linked fiscal sales from 23:25 to 00:05 Kyiv. Checkbox owns the Z-report and closing, including Delivery operations; no second closing task is introduced. If opening cannot be confirmed, no TTN or advance is submitted by that confirmation; check the real register in Checkbox. Do not mix in device-bound opening which disables Checkbox's native automatic close.

**One-off recovery:** only for an individually approved, already-saved same-day TTN and its matching journal/order. A Production-only `MIVA_CHECKBOX_LINKED_RECOVERY=TTN@ADVANCE_KOPECKS@COD_KOPECKS@UTC_EXPIRY` selector expires within 30 minutes. Use the separate admin recovery function, never the NovaPay monitor. It reuses the originally reserved receipt UUID, verifies the open shift and live receipt/project history, and performs no carrier operations. An ambiguous amount match, project, provider response, prior recovery send, incomplete history or missing authority is a stop, not permission to resend. Do not backdate or create a separate manual receipt concurrently.

**Project-only recovery:** if Checkbox confirms that an already-reserved project was rejected before creation (for example after Nova Poshta throttled their validation), an individually approved same-day attempt can use `MIVA_CHECKBOX_LINKED_RECOVERY=project@TTN@ADVANCE_KOPECKS@COD_KOPECKS@RELATION_ID@UTC_EXPIRY`. This path reads and matches the original fiscal advance and screens Checkbox for the exact TTN or relation before reserving one project-only submission. It cannot issue an advance. A provider timeout, another rejection, a lost write acknowledgement, or a duplicate/history warning still requires reconciliation and never permits another automatic submission.

### Pilot: verify a Monobank IBAN advance on a mixed-payment card

This opt-in operator action reads the [Monobank Personal API statement](https://api.monobank.ua/docs/index.html) for the explicitly selected UAH FOP account. It is not the acquiring webhook and uses a separate token. An eligible active order must have both an advance and COD; it can be created **after the payment arrives**. The operator can match a credit posted up to 72 hours before card creation, within a single statement request of at most 30 days. After the credit posts, tap **Звірити передоплату Monobank** in the authorized private bot chat and follow the `/mono ORDER_ID BANK_REFERENCE` prompt. Check the payer and payment purpose in Monobank first: the bank confirms the posted credit, but does not identify a MIVA order or guarantee the payment channel. The bot accepts an exact transaction ID or bank receipt number and checks the exact amount, never an amount alone. An existing bank credit cannot be reused under its alternate reference or for a different order.

Bindings are stored separately from editable order cards. Keep these records: removing them removes the duplicate protection. If a binding result is uncertain, reopen the card and investigate the stored state without releasing the claim or moving the credit to another order. Receipt creation and receipt delivery are not part of this action.

Before enabling, configure `MONOBANK_STATEMENT_TOKEN` and `MONOBANK_STATEMENT_FOP_IBAN` as protected production values for Netlify Functions. For the account setting, prefer a `sha256:` fingerprint with 64 lowercase hex digits computed from the exact UAH FOP IBAN in uppercase without whitespace or a trailing newline; legacy literal IBAN settings still work. The bot compares against checksum-valid IBANs from the bank's client-info API and requires one exact FOP account match before reading a statement. If the owner has already independently verified the opaque account ID, `MONOBANK_STATEMENT_ACCOUNT_ID` is also supported; when both are provided, they must agree. Never use account `0` or the `MONOBANK_TOKEN` used for acquiring. Use a private chat with an operator in `TELEGRAM_OPERATOR_CHAT_IDS`. If that setting is absent, the legacy `TELEGRAM_CHAT_IDS` must contain exactly one distinct owner ID; group chats and multi-chat legacy configurations cannot verify payments.

To restrict Monobank on an existing multi-chat deployment, set `MIVA_MONOBANK_OPERATOR_CHAT_IDS` to exactly two distinct verified private Telegram chat IDs separated by a comma, or use `MIVA_MONOBANK_OPERATOR_CHAT_ID` for one operator. Both settings only narrow the general webhook allowlist and do not change access to other bot commands. The two-operator setting takes precedence when present, and a malformed dedicated setting does not fall back to earlier permissions. In `check` mode, an already-allowed private operator without Monobank permission can send `/mono_status` without an order ID to see only their own ID, without reading the bank or the order store. Groups do not receive an ID.

For the first deployment, set `MIVA_MONOBANK_PREPAYMENT=check` and run `/mono_status ORDER_ID` in the operator's private chat for an existing card. This checks that the current order can be read from storage and that the configured FOP IBAN resolves. It does not read the statement, bind a credit, or create a receipt. The binding requires a [strong Netlify Blobs connection](https://docs.netlify.com/build/data-and-storage/netlify-blobs/#consistency): it uses the site ID and Blobs token of the trusted Netlify function event through the official API. An explicit `MIVA_MONOBANK_BLOBS_UNCACHED_URL` override is optional and must be a verified Netlify uncached endpoint for the same store, never the default cached edge. Enable `MIVA_MONOBANK_PREPAYMENT=enabled` only after the check passes. Keep both Checkbox live fiscalization and the linked two-receipt workflow separate from this pilot.

For a single-order live pilot, retain `MIVA_MONOBANK_PREPAYMENT=check` and set `MIVA_MONOBANK_PILOT` only in Production to `ORDER_ID@YYYY-MM-DDTHH:mm:ss.sssZ` (exact card ID and UTC start time). After deployment, `/mono ORDER_ID BANK_REFERENCE` is available only in the same authorized private chats, for that exact card, and only for one hour from the configured start. No general activation or automatic bank polling is needed. The command still requires the operator to identify the exact transfer before sending it. Leave the expired value in place to view existing evidence via `/order ORDER_ID` in those chats without reopening the statement. The pilot neither issues receipts nor changes payment-provider or receipt settings.

If the bank app shows a UETR instead of a statement transaction ID or receipt number, the same pilot accepts `/mono_find ORDER_ID YYYY-MM-DD` for a single Kyiv calendar date. The bot looks for a uniquely matching posted incoming UAH amount and payer name. It requires an exact normalized full name when the card has one. If the card has just two name words, both must match the bank's surname and given name; a recognizable trailing patronymic from the bank may be omitted on the card. The bot normalizes Latin I/i inside an otherwise Cyrillic bank name word to Cyrillic І/і; it does not transliterate or fuzzy-match. It shows the amount and bank timestamp, never a statement row or other payer details, and only the same private operator can confirm within five minutes. Confirm only after checking that the transfer paid for this order. A candidate is not a payment binding; confirmation uses the already-read evidence and the original strong card revision, does not re-read the statement, and cannot reuse a payment already attached elsewhere. No results or multiple results do not offer a confirmation button.

For diagnosing a missing candidate, `/mono_probe ORDER_ID YYYY-MM-DD HH:MM` stays inside the same private, time-limited pilot and reads only the requested Kyiv day. It reports aggregate counts for the card amount and the specified app minute (considered in Kyiv and Berlin). For a single matching credit, it also compares the name on the card with the statement's counterparty, description, and comment fields and returns match categories only, not the underlying values. It does not expose or store statement items, create a preview, reserve a payment or issue a receipt.

Add `--dry-run` to `/mono_find ORDER_ID YYYY-MM-DD` to test the actual candidate search without creating a confirmation button, storing the result, linking a credit, or issuing a receipt.

For regular operator use, add `MIVA_MONOBANK_CARD_RECONCILIATION=enabled` to the Production Functions environment while retaining `MIVA_MONOBANK_PREPAYMENT=check` and the explicit two-operator `MIVA_MONOBANK_OPERATOR_CHAT_IDS` allowlist. In those private Telegram chats, open a card from the order list and tap **Звірити з Monobank**; no date, bank reference, or command is needed. The bot reads only the configured FOP statement, with a window from up to three days before card creation to at most one day after. It requires a unique posted match for the card amount and normalized payer name. Only the requesting operator can confirm within five minutes; the card revision and one-credit/one-order checks are applied at confirmation. The manual prepayment action stays available. This workflow does not issue receipts, change payment-provider settings, or read the bank on a schedule.

### CheckBox shifts and Z reports

The Telegram bot has a controlled shift workflow for active CheckBox cash register `4001550296`:

1. `🧾 Каса і Z-звіт` shows the locally recorded shift state and the current Kyiv-day receipt summary.
2. The manager prepares an opening, opens the shift in CheckBox, and confirms the successful result in Telegram.
3. At the end of the day the manager prepares closing, compares the receipt totals, creates the Z report in CheckBox, and records its fiscal number in Telegram.
4. Opening and closing operations use a storage lock and state transitions so repeated button presses cannot create duplicate workflow operations.
5. A scheduled function checks every 15 minutes and sends one reminder after 23:30 Europe/Kyiv when a shift is still open or waiting for a Z report.

This is intentionally a controlled transition. The bot does not create a live CheckBox receipt or operate a live CheckBox shift until production access is enabled and one controlled sale has been verified. This prevents test work from accidentally creating real fiscal documents.

### Nova Poshta TTN and marking

When the Nova Poshta API is configured, a ready-to-ship order gets an automatic TTN button. The bot resolves the sender, recipient warehouse and contact data, then asks the operator to verify package weight, dimensions, delivery payer, declared value and NovaPay COD balance. A real waybill is created only after a separate confirmation click. The order receives the returned TTN and can download either an A4 marking PDF or a 100×100 Zebra PDF without exposing the API key in Telegram.

### Screenshot recognition

An operator can send one Instagram order screenshot directly to the bot. The function downloads the image from Telegram into memory, sends it through the Netlify AI Gateway for structured vision extraction, and does not save the original image. The bot displays the extracted fields for confirmation and allows individual corrections before an order is stored. If the screenshot does not show a prepayment, the operator chooses no prepayment, 200 UAH, or another amount before saving.

The default model is `gpt-5.6-luna`. It can be overridden with `ORDER_VISION_MODEL`. Netlify supplies AI Gateway credentials automatically on supported credit-based plans; an explicit OpenAI key is not required unless AI Gateway is disabled.
For this deployment, `OPENAI_API_KEY1` is also accepted as a compatibility alias for `OPENAI_API_KEY`.

### Netlify environment variables

- `TELEGRAM_BOT_TOKEN` — existing BotFather token.
- `TELEGRAM_CHAT_IDS` — existing operator chat ID list; JSON array or comma-separated values.
- `TELEGRAM_OPERATOR_CHAT_IDS` — optional dedicated operator allowlist; falls back to `TELEGRAM_CHAT_IDS`.
- `TELEGRAM_WEBHOOK_SECRET` — optional override; by default a stable secret is derived from the existing bot token without exposing it.
- `NOVA_POSHTA_API_KEY` — Nova Poshta business API key. Keep it secret and rotate any key that appeared in a screenshot or chat.
- `NOVA_POSHTA_SENDER_REF`, `NOVA_POSHTA_SENDER_CITY_REF`, `NOVA_POSHTA_SENDER_ADDRESS_REF`, `NOVA_POSHTA_SENDER_CONTACT_REF`, `NOVA_POSHTA_SENDER_PHONE` — optional sender overrides; the first sender profile, address and contact are used when omitted.
- `NOVA_POSHTA_DEFAULT_WEIGHT_KG` — optional default package weight. When omitted, the bot requires a 1–4 kg button choice or manual weight.
- `NOVA_POSHTA_DEFAULT_LENGTH_CM`, `NOVA_POSHTA_DEFAULT_WIDTH_CM`, `NOVA_POSHTA_DEFAULT_HEIGHT_CM` — optional package dimensions; defaults are 40×30×20 cm and are always shown before confirmation.
- `NOVA_POSHTA_CARGO_DESCRIPTION` — optional cargo description; defaults to `Постільна білизна`.
- `CHECKBOX_CASHIER_PIN` — cashier PIN from CheckBox; store only in Netlify environment variables.
- `CHECKBOX_LICENSE_KEY` — active CheckBox cash-register license key; store only in Netlify environment variables.
- `CHECKBOX_CASH_ID` — optional CheckBox fiscal number override; defaults to `4001550296`.
- `CHECKBOX_LIVE_ENABLED` — keep unset or `false` while testing; set to `true` only after the controlled live-check authorization.
- `CHECKBOX_CLIENT_NAME`, `CHECKBOX_CLIENT_VERSION` — optional API client identifiers.

After deployment, send a `POST` request to `/.netlify/functions/telegram-register`. The endpoint can only register the fixed webhook URL belonging to the current Netlify site. It never accepts another URL and never returns the Telegram token or derived secret.

Run local checks with `npm test`, `npm run lint`, and `npm run build`.
For new linked Checkbox checkouts, an explicit project rate-limit response (HTTP 429, or HTTP 400 with a carrier-specific rate-limit message) queues one project-only retry. The scheduled job waits at least three minutes, honors a supported Retry-After, rechecks the exact advance and project absence, and reserves the retry before sending. Generic HTTP 400, timeouts, old attempts, and unverified outcomes do not trigger automatic resubmission. The retry never sends an advance receipt or requests SMS.
