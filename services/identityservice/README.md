# Deadlift Auth Service (`identityservice`)

Serverless authentication, onboarding, and multi-gym authorization microservice for Deadlift built on AWS Lambda (Node.js 20 ESM), Amazon Cognito User Pools, Google OAuth 2.0 federation, API Gateway HTTP API, and Amazon DynamoDB.

---

## 1. Architecture Overview

- **Identity Provider (Authentication):** Amazon Cognito User Pools handle user registration, password hashing & policy enforcement, email verification codes, password recovery, refresh tokens, and Google OAuth 2.0 federation.
- **Application Authorization & Multi-Tenancy:** Amazon DynamoDB (`GymCoreTable`) stores user profiles, gym profiles, gym settings, and user-gym memberships with gym-scoped roles (`OWNER`, `ADMIN`, `MANAGER`, `TRAINER`, `STAFF`).
- **Primary User Identifier:** Cognito's immutable `sub` claim is always used as `userId` (`PK: USER#<subId>`). Email and username are never used as primary keys because they can change.
- **Zero Secrets in DynamoDB:** Passwords, password hashes, verification codes, OAuth client secrets, and Cognito tokens are never persisted in DynamoDB or logged.

---

## 2. Folder Structure

```text
services/identityservice/
├── functions/
│   ├── register/index.mjs                 # POST /auth/register
│   ├── verifyEmail/index.mjs              # POST /auth/verify-email
│   ├── resendVerificationCode/index.mjs   # POST /auth/resend-verification
│   ├── login/index.mjs                    # POST /auth/login
│   ├── forgotPassword/index.mjs           # POST /auth/forgot-password
│   ├── resetPassword/index.mjs            # POST /auth/reset-password
│   ├── getCurrentUser/index.mjs           # GET  /auth/me (JWT protected)
│   ├── completeOnboarding/index.mjs       # POST /auth/onboarding/complete (JWT protected)
│   ├── getUserGyms/index.mjs              # GET  /auth/gyms (JWT protected)
│   └── switchGym/index.mjs                # POST /auth/gyms/switch (JWT protected)
├── .env.example
├── package.json
├── serverless.yml
└── README.md
```

Shared utilities (`database/`, `middleware/`, `validation/`, `utils/`, `constants/`) reside in `../_shared/` and are reused across services without duplication.

---

## 3. Environment Variables

See `.env.example` (placeholders only — never commit real credentials):

| Variable | Description | Example |
|---|---|---|
| `AWS_REGION` | Target AWS region | `ap-south-1` |
| `STAGE` | Deployment stage (`dev` \| `staging` \| `prod`) | `dev` |
| `GYM_CORE_TABLE` | DynamoDB core single-table name | `fitnix-dev-gym-core` |
| `SAAS_BILLING_TABLE` | DynamoDB billing table name | `fitnix-dev-saas-billing` |
| `COGNITO_USER_POOL_ID` | Cognito User Pool ID (auto-wired on deploy) | `ap-south-1_xxxxxxxxx` |
| `COGNITO_CLIENT_ID` | Cognito App Client ID (auto-wired on deploy) | `1abc2def3ghi...` |
| `COGNITO_DOMAIN_PREFIX` | Globally unique Cognito Hosted UI domain prefix | `fitnix-dev-auth` |
| `GOOGLE_CLIENT_ID` | Google Cloud OAuth 2.0 Web Client ID (deploy-time) | `...apps.googleusercontent.com` |
| `GOOGLE_CLIENT_SECRET` | Google Cloud OAuth 2.0 Web Client Secret (deploy-time) | `GOCSPX-...` |
| `CORS_ALLOWED_ORIGIN` | Allowed SPA origin for CORS | `http://localhost:5173` |
| `OAUTH_CALLBACK_URL` | Frontend OAuth callback redirect URI | `http://localhost:5173/auth/callback` |
| `OAUTH_LOGOUT_URL` | Frontend post-logout redirect URI | `http://localhost:5173` |

---

## 4. Cognito Infrastructure Setup

`serverless.yml` provisions:
1. **`CognitoUserPool`**: Email-based sign-in (`UsernameAttributes: [email]`), case-insensitive login, email verification via 6-digit code, strong password policy (min 8 chars, upper, lower, digit, symbol), `verified_email` account recovery, and `preferred_username` attribute support.
2. **`CognitoUserPoolDomain`**: Managed Hosted UI / OAuth endpoints at `https://<COGNITO_DOMAIN_PREFIX>.auth.<AWS_REGION>.amazoncognito.com`.
3. **`GoogleIdentityProvider`**: External Google IdP federation (`openid email profile`), referencing `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from deployment environment variables.
4. **`CognitoUserPoolClient`**: Public SPA client (`GenerateSecret: false`), OAuth 2.0 Authorization Code Flow (`code`), `PreventUserExistenceErrors: ENABLED`, `EnableTokenRevocation: true`, Access/ID tokens valid for 60 minutes, Refresh tokens valid for 30 days.
5. **API Gateway HTTP API JWT Authorizer (`cognitoJwtAuthorizer`)**: Validates JWT signatures, issuer, expiration, and client audience (`CognitoUserPoolClient`) on all protected routes.

> **Important Note on API Gateway `audience` vs Cognito Tokens:**
> AWS API Gateway HTTP API JWT Authorizer checks the `aud` claim when `audience` is configured. Cognito **ID tokens** contain `aud: <clientId>`, whereas Cognito **Access tokens** use `client_id` instead of `aud`. When calling protected routes through API Gateway with `audience` enforced, send `Authorization: Bearer <idToken>` from the React SPA (or customize the authorizer if validating `client_id`-only access tokens).

---

## 5. Google Cloud Console & Cognito Federation Setup (Manual Steps)

Google OAuth credentials are **not** generated automatically and must be configured manually:

1. **Create a Google Cloud Project & OAuth Consent Screen:**
   - Open [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services → OAuth consent screen**.
   - Choose **External**, fill in App Name (`Deadlift`), support email, and developer contact email.
   - Add scopes: `openid`, `email`, `profile`.
   - Add your Cognito domain root (`amazoncognito.com`) under **Authorized domains** if using custom/hosted domain verification.
2. **Create OAuth 2.0 Client ID:**
   - Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
   - Application type: **Web application**.
   - **Authorized JavaScript origins:**
     - `https://<COGNITO_DOMAIN_PREFIX>.auth.<AWS_REGION>.amazoncognito.com`
     - `http://localhost:5173` (for local frontend dev)
   - **Authorized redirect URIs:**
     - `https://<COGNITO_DOMAIN_PREFIX>.auth.<AWS_REGION>.amazoncognito.com/oauth2/idpresponse`
   - Copy the generated **Client ID** and **Client Secret**.
3. **Supply Credentials at Deploy Time:**
   - Export `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in your CI/CD secrets (or local deployment shell) — never commit them to git.
   - Re-deploy `identityservice` so `GoogleIdentityProvider` updates with real credentials.

---

## 6. React Frontend Google OAuth 2.0 + PKCE Flow

The frontend is a public SPA and must **never** contain a Cognito or Google client secret.

### Step-by-Step Flow
1. User clicks **"Continue with Google"**.
2. React generates a cryptographically random `code_verifier`, hashes it (`S256`) into `code_challenge`, generates a random `state` token, stores `code_verifier` + `state` in `sessionStorage`, and redirects to Cognito's `/oauth2/authorize` endpoint:
   ```text
   https://<COGNITO_DOMAIN_PREFIX>.auth.<AWS_REGION>.amazoncognito.com/oauth2/authorize
     ?identity_provider=Google
     &redirect_uri=<OAUTH_CALLBACK_URL>
     &response_type=code
     &client_id=<COGNITO_CLIENT_ID>
     &scope=openid+email+profile
     &code_challenge=<BASE64URL_SHA256>
     &code_challenge_method=S256
     &state=<RANDOM_STATE>
   ```
3. Cognito redirects to Google; Google authenticates the user and returns to Cognito's `/oauth2/idpresponse`.
4. Cognito creates/links the federated user and redirects back to `<OAUTH_CALLBACK_URL>?code=<AUTH_CODE>&state=<STATE>`.
5. React verifies `state` matches `sessionStorage`, then exchanges `code` + `code_verifier` directly at Cognito's token endpoint (`POST /oauth2/token`, `Content-Type: application/x-www-form-urlencoded`):
   - `grant_type=authorization_code`
   - `client_id=<COGNITO_CLIENT_ID>`
   - `code=<AUTH_CODE>`
   - `redirect_uri=<OAUTH_CALLBACK_URL>`
   - `code_verifier=<CODE_VERIFIER>`
6. Cognito returns `{ access_token, id_token, refresh_token, expires_in, token_type }`.
7. React calls `GET /auth/me` with `Authorization: Bearer <id_token>`:
   - **Existing user (`requiresOnboarding: false`):** Loads profile and gyms immediately; does **not** create another gym.
   - **New user (`requiresOnboarding: true`):** Prompts for `gymName` and `gymLocation`, then calls `POST /auth/onboarding/complete` (identical to email/password users).
8. React calls `GET /auth/me` again (or uses onboarding response) to populate the dashboard.

### Token Storage & Refresh Best Practices (SPA)
- Keep `access_token` and `id_token` in memory (React state/context) rather than `localStorage` where possible to minimize XSS exposure.
- Rotate/refresh expired sessions via Cognito (`POST /oauth2/token` with `grant_type=refresh_token&client_id=<COGNITO_CLIENT_ID>&refresh_token=<REFRESH_TOKEN>` or AWS Amplify / `oidc-client-ts`).
- Clear tokens and redirect to Cognito `/logout?client_id=<COGNITO_CLIENT_ID>&logout_uri=<OAUTH_LOGOUT_URL>` on sign-out.

---

## 7. API Endpoints

All endpoints return consistent JSON:
- **Success:** `{ "success": true, "message": "...", "data": { ... } }`
- **Error:** `{ "success": false, "message": "...", "code": "ERROR_CODE" }`

### Public Endpoints

| Method | Path | Request Body | Notes |
|---|---|---|---|
| `POST` | `/auth/register` | `{ username, email, password }` | Registers in Cognito (`201`), sends verification code. Does not create DynamoDB gym. |
| `POST` | `/auth/verify-email` | `{ email, verificationCode }` | Confirms Cognito signup (`200`). |
| `POST` | `/auth/resend-verification` | `{ email }` | Resends code (`200`), handles throttling (`429`) & already-verified (`409`). |
| `POST` | `/auth/login` | `{ email, password }` | Cognito `USER_PASSWORD_AUTH` (`200`), returns tokens. Same `401` error for bad password or missing email. |
| `POST` | `/auth/forgot-password` | `{ email }` | Sends reset code (`200`); generic response prevents email enumeration. |
| `POST` | `/auth/reset-password` | `{ email, confirmationCode, newPassword }` | Confirms password reset in Cognito (`200`). |

### Protected Endpoints (`Authorization: Bearer <token>`)

| Method | Path | Request Body | Notes |
|---|---|---|---|
| `GET` | `/auth/me` | — | Reads verified `sub`, returns DynamoDB profile + associated gyms + `requiresOnboarding`. |
| `POST` | `/auth/onboarding/complete` | `{ gymName, gymLocation, phone?, timezone?, currency?, idempotencyKey? }` | Atomic 5-item `TransactWriteItems`, assigns `OWNER` role, prevents duplicate onboarding (`409` or `200` on matching `Idempotency-Key`). |
| `GET` | `/auth/gyms` | — | Lists all gyms the user has membership in (`PK = USER#<subId>`, `SK begins_with GYM#`). |
| `POST` | `/auth/gyms/switch` | `{ gymId }` | Verifies DynamoDB membership (`403` if unauthorized), updates `defaultGymId`, returns active gym context. |

---

## 8. DynamoDB Data Model (`GymCoreTable`)

| Entity | `PK` | `SK` | Purpose |
|---|---|---|---|
| User Profile | `USER#<userId>` | `PROFILE` | User attributes, `onboardingCompleted`, `defaultGymId` |
| User-to-Gym | `USER#<userId>` | `GYM#<gymId>` | Fast listing of user's gyms and per-gym role |
| Gym-to-User | `GYM#<gymId>` | `USER#<userId>` | Gym staff/member access control list |
| Gym Profile | `GYM#<gymId>` | `PROFILE` | Gym name, ownerId, normalized location, status |
| Gym Settings | `GYM#<gymId>` | `SETTINGS` | Timezone, currency, check-in configuration |

- **User ID (`<userId>`):** Always Cognito's verified `sub` claim.
- **Gym Roles:** `OWNER`, `ADMIN`, `MANAGER`, `TRAINER`, `STAFF` (evaluated per gym in DynamoDB via `authorizeGymAccess`).
- **`SaaSBillingTable`:** Defined in `_infra/dynamodb/serverless.yml`; no fake payment or paid subscription records are written during onboarding.

---

## 9. Deployment & Local Testing

### Local Testing (No AWS or Google Credentials Required)
Run from `backend/`:
```bash
npm install
npm run lint
npm test
```
All Auth Service unit tests mock Cognito and DynamoDB clients via `createHandler({ cognitoClient, docClient })`.

### Automated CI/CD Deployment (GitHub Actions + CloudFormation)
Pushing to `main` triggers [deploy.yml](../../.github/workflows/deploy.yml), which automatically detects changed services and deploys only what changed:
1. Runs `npm install`, `npm run lint`, and `npm test`.
2. Deploys `fitnix-infra-dynamodb-<stage>` from `services/_infra/dynamodb/template.yaml` via AWS CloudFormation (only when DynamoDB template changes or the stack doesn't exist yet).
3. Runs `node scripts/stage-identity.mjs` and deploys `fitnix-identityservice-<stage>` from `services/identityservice/template.yaml` (Cognito User Pool, Cognito Domain, Google IdP, Public Client, HTTP API + JWT Authorizer, `/health`, and all 10 Auth Lambdas).
4. Smoke-tests `/health` and prints `UserPoolId`, `UserPoolClientId`, `CognitoHostedUiBaseUrl`, `AuthApiUrl`, and `HealthEndpoint` in the workflow summary.

Set GitHub Repository Variable `DEPLOY_STAGE=prod` (or run `workflow_dispatch` with `stage: prod`) when moving to production to drop `http://localhost:5173` from CORS and OAuth callbacks automatically.

### Manual Serverless Framework Deployment (Optional)
1. Deploy shared DynamoDB tables first (once per stage):
   ```bash
   cd services/_infra/dynamodb
   npx serverless deploy --stage dev
   ```
2. Export `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `COGNITO_DOMAIN_PREFIX`, `CORS_ALLOWED_ORIGIN`, `OAUTH_CALLBACK_URL`, and `OAUTH_LOGOUT_URL`, then deploy `identityservice`:
   ```bash
   cd ../../identityservice
   npx serverless deploy --stage dev
   ```

> **Note on `_shared/` Packaging:** Lambda functions import utilities from `../../../_shared/`. When deploying `identityservice` with Serverless Framework, ensure either Serverless Framework v4 built-in esbuild bundling or `serverless-esbuild` (v3) is enabled so `../_shared/` files are bundled into each function artifact.

---

## 10. Security Considerations

- **No password/token logging:** `logger` automatically redacts `password`, `newPassword`, `accessToken`, `idToken`, `refreshToken`, `verificationCode`, `confirmationCode`, and secrets.
- **Anti-enumeration:** `PreventUserExistenceErrors: ENABLED` on the Cognito client plus uniform error handling in `login`, `forgotPassword`, and `resendVerificationCode`.
- **Server-side trust boundary:** `userId` is read strictly from API Gateway's verified JWT `sub` claim; `role` is never accepted from request bodies; gym access is verified against DynamoDB on every gym-scoped operation.
- **Least-privilege IAM:** Lambda execution role only permits `GetItem`, `PutItem`, `UpdateItem`, `Query`, and `ConditionCheckItem` on `GymCoreTable` (no `Scan`, no `DeleteTable`, no wildcard resources, no Cognito admin permissions).
- **Throttling:** Cognito applies built-in burst/rate limits on auth APIs; for production, configure API Gateway HTTP API stage `DefaultRouteSettings` throttling and attach AWS WAF rate-based rules.
