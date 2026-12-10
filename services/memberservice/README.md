# Deadlift Members Service (`memberservice`)

Multi-tenant gym member management, membership plan catalog, plan assignment, and member portal authentication built on AWS Lambda (Node.js 20 ESM), Amazon API Gateway HTTP API (attached to the shared `IdentityHttpApi`), and Amazon DynamoDB (`GymCoreTable`).

---

## Folder Structure

```text
services/memberservice/
├── functions/
│   ├── createMember/index.mjs                 # POST   /gyms/{gymId}/members
│   ├── listMembers/index.mjs                  # GET    /gyms/{gymId}/members
│   ├── getMember/index.mjs                    # GET    /gyms/{gymId}/members/{memberId}
│   ├── updateMember/index.mjs                 # PATCH  /gyms/{gymId}/members/{memberId}
│   ├── deleteMember/index.mjs                 # DELETE /gyms/{gymId}/members/{memberId}
│   ├── assignMembershipPlan/index.mjs         # POST   /gyms/{gymId}/members/{memberId}/plan
│   ├── resetMemberPassword/index.mjs          # POST   /gyms/{gymId}/members/{memberId}/reset-password
│   ├── manageDefaultMemberPassword/index.mjs  # GET/PUT /gyms/{gymId}/member-settings/default-password
│   ├── memberLogin/index.mjs                  # POST   /member/auth/login
│   ├── changeMemberPassword/index.mjs         # POST   /member/auth/change-password
│   ├── getMemberSelf/index.mjs                # GET    /member/me
│   ├── createPlan/index.mjs                   # POST   /gyms/{gymId}/plans
│   ├── listPlans/index.mjs                    # GET    /gyms/{gymId}/plans
│   ├── updatePlan/index.mjs                   # PATCH  /gyms/{gymId}/plans/{planId}
│   └── deletePlan/index.mjs                   # DELETE /gyms/{gymId}/plans/{planId}
├── package.json
├── serverless.yml
├── template.yaml
└── README.md
```

---

## Member Login & Password Flow
- **Member ID:** Member's phone number (indexed on sparse `GSI1`: `GSI1PK: MEMBER_PHONE#<last10Digits>`).
- **Default Password:** Defaults to the gym's name (`gymName`), or a custom default password configured by `OWNER` / `ADMIN` / `MANAGER` via `PUT /gyms/{gymId}/member-settings/default-password` (stored hashed with `crypto.scrypt`).
- **Password Change & Reset:** Members can change their password via `POST /member/auth/change-password`; gym owners/managers can reset any member back to the gym default via `POST /gyms/{gymId}/members/{memberId}/reset-password`.
- **Multiple Daily Check-ins:** Disabled by default; owners/admins/managers can toggle `allowMultipleCheckins: true` on chosen members via `createMember` / `updateMember`.
