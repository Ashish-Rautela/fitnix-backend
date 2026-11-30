# Fitnix Members Service (`memberservice`)

Multi-tenant gym member management, membership plan catalog, and plan assignment service built on AWS Lambda (Node.js 20 ESM), Amazon API Gateway HTTP API (attached to the shared `IdentityHttpApi`), and Amazon DynamoDB (`GymCoreTable`).

---

## Folder Structure

```text
services/memberservice/
├── functions/
│   ├── createMember/index.mjs          # POST   /gyms/{gymId}/members
│   ├── listMembers/index.mjs           # GET    /gyms/{gymId}/members
│   ├── getMember/index.mjs             # GET    /gyms/{gymId}/members/{memberId}
│   ├── updateMember/index.mjs          # PATCH  /gyms/{gymId}/members/{memberId}
│   ├── deleteMember/index.mjs          # DELETE /gyms/{gymId}/members/{memberId}
│   ├── assignMembershipPlan/index.mjs  # POST   /gyms/{gymId}/members/{memberId}/plan
│   ├── createPlan/index.mjs            # POST   /gyms/{gymId}/plans
│   ├── listPlans/index.mjs             # GET    /gyms/{gymId}/plans
│   ├── updatePlan/index.mjs            # PATCH  /gyms/{gymId}/plans/{planId}
│   └── deletePlan/index.mjs            # DELETE /gyms/{gymId}/plans/{planId}
├── package.json
├── serverless.yml
├── template.yaml
└── README.md
```

---

## Endpoints & RBAC Matrix

All routes require `Authorization: Bearer <idToken>` (validated by Cognito JWT Authorizer) **and** verified gym membership in `GymCoreTable`:

| Method | Path | Allowed Roles | Behavior |
|---|---|---|---|
| `POST` | `/gyms/{gymId}/members` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF` | Create member (optionally assign an active `planId` atomically) |
| `GET` | `/gyms/{gymId}/members` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | List members; filters `status`, `membershipStatus`, `search`, `limit`, `nextToken` |
| `GET` | `/gyms/{gymId}/members/{memberId}` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | Get single member details |
| `PATCH` | `/gyms/{gymId}/members/{memberId}` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF` | Update member profile/status (`409` if archived) |
| `DELETE` | `/gyms/{gymId}/members/{memberId}` | `OWNER`, `ADMIN`, `MANAGER` | Soft-archive member (`status: ARCHIVED`) |
| `POST` | `/gyms/{gymId}/members/{memberId}/plan` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF` | Assign/renew plan atomically via `TransactWriteItems` |
| `POST` | `/gyms/{gymId}/plans` | `OWNER`, `ADMIN`, `MANAGER` | Create membership plan (`durationDays`, `price`, `currency`, `features`) |
| `GET` | `/gyms/{gymId}/plans` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | List plans (active by default; `?includeInactive=true` for all) |
| `PATCH` | `/gyms/{gymId}/plans/{planId}` | `OWNER`, `ADMIN`, `MANAGER` | Update plan details or status |
| `DELETE` | `/gyms/{gymId}/plans/{planId}` | `OWNER`, `ADMIN`, `MANAGER` | Soft-deactivate plan (`status: INACTIVE`) |

---

## DynamoDB Item Patterns (`GymCoreTable`)

All records are tenant-isolated under `PK: GYM#<gymId>` (no extra GSIs required):

| Entity | `PK` | `SK` | Purpose |
|---|---|---|---|
| Member | `GYM#<gymId>` | `MEMBER#<memberId>` | Member profile + active membership snapshot |
| Plan | `GYM#<gymId>` | `PLAN#<planId>` | Gym membership plan catalog |
| Membership History | `GYM#<gymId>` | `MEMBERSHIP#<memberId>#<timestamp>#<assignmentId>` | Immutable history of plan assignments |

---

## Deployment & Testing

- **Automated CI/CD:** Pushing changes under `services/memberservice/` (or shared utilities in `services/_shared/`) triggers [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml), staging with `scripts/stage-service.mjs memberservice` and deploying `fitnix-memberservice-<stage>` onto the shared `IdentityHttpApi` (served on the same custom API domain as `/auth/*`).
- **Local tests:** Run `npm test` from `backend/`.
