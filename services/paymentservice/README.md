# paymentservice

Deadlift SaaS Billing (Razorpay) and Gym Member Fee Payment Ledger.

## Endpoints

### Deadlift SaaS Billing (`fitnix-{stage}-saas-billing`)
- `GET /gyms/{gymId}/billing` — Subscription status, plan catalog (Basic Rs. 499/mo + Premium Coming Soon), and SaaS payment history
- `POST /gyms/{gymId}/billing/checkout` — Idempotent (`Idempotency-Key` required) Razorpay Subscription/Order creation using authoritative server pricing
- `POST /gyms/{gymId}/billing/verify` — Constant-time HMAC-SHA256 verification + gateway payment verification + single-transaction ACID activation
- `POST /gyms/{gymId}/billing/cancel` — Cancels renewal at cycle end cleanly (`Idempotency-Key` required)
- `POST /webhooks/razorpay` — Raw-body HMAC-SHA256 verified Razorpay webhook with event deduplication & shared ACID payment claim lock

### Gym Member Fee Ledger (`Idempotency-Key` required on mutations)
- `POST /gyms/{gymId}/member-payments` — Record member fee payment cleanly into audit ledger
- `GET /gyms/{gymId}/member-payments` — List & filter member fee payments with monthly/total summaries
- `POST /gyms/{gymId}/member-payments/{paymentId}/void` — Immutable audit-safe payment voiding

## Security & ACID Guarantees
1. **Zero client pricing trust**: Rs. 499 (`49900` paise INR) is resolved server-side only; `PREMIUM` (`COMING_SOON`) rejects checkout attempts.
2. **Distributed idempotency locking**: Payload SHA-256 binding prevents key reuse across mutated payloads and safely replays committed responses.
3. **Single ACID DynamoDB transaction**: Payment claim sentinel, checkout status transition, subscription period extension, payment ledger write, and idempotency completion commit atomically.
4. **Secrets hygiene**: `RazorpayKeySecret` and `RazorpayWebhookSecret` live in AWS Secrets Manager (`NoEcho: true` parameters).
