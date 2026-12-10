# Deadlift – Backend

Multi-tenant Gym Management SaaS backend built on AWS serverless.

## Tech Stack

| Concern | Service |
|---------|---------|
| Runtime | Node.js 20 (ES Modules) |
| Compute | AWS Lambda |
| API | API Gateway (HTTP API) |
| Database | Amazon DynamoDB |
| Queue | Amazon SQS |
| Scheduler | Amazon EventBridge |
| Storage | Amazon S3 |
| Monitoring | Amazon CloudWatch |
| Secrets | AWS Secrets Manager |
| CI/CD | GitHub Actions |
| IaC | AWS SAM |

## Repository Structure

```
backend/
├── .github/workflows/    GitHub Actions CI/CD
├── .vscode/              VS Code debug configuration
├── layers/dynamo/        Lambda layer for DynamoDB SDK
├── scripts/              Dev/deploy helper scripts + tests
├── services/
│   ├── _infra/           Infrastructure-as-code scaffolding
│   ├── _shared/          Shared utilities, middleware, types
│   ├── identityservice/  Auth, accounts & roles
│   ├── gymservice/       Gym profiles & config
│   ├── memberservice/    Members & plans
│   ├── staffservice/     Employees & trainers
│   ├── attendanceservice/ Check-in / check-out
│   ├── paymentservice/   Payments, dues & renewals
│   ├── analyticsservice/ Growth, revenue & retention
│   ├── crmservice/       Leads, referrals & conversions
│   ├── notificationservice/ WhatsApp, email, SMS (future)
│   └── orchestrator/     Workflow orchestration (future)
├── template.yaml         AWS SAM infrastructure definition
├── package.json
└── .env.example
```

## Service Architecture

Each service follows a **function-oriented** layout. Every Lambda lives in its own directory under `functions/`:

```
<service>/
├── functions/
│   ├── <functionA>/
│   │   ├── index.mjs      # Lambda handler entry point
│   │   └── schema.mjs     # Optional input/output validation
│   └── <functionB>/
│       └── index.mjs
├── package.json
├── serverless.yml
└── README.md
```

Shared code (DynamoDB helpers, middleware, validators, constants) lives in `_shared/` — not duplicated per service.

## Getting Started

```bash
npm install
npm test
```

Copy `.env.example` to `.env` and fill in the values before local development.

## Deployment

Push to `main` triggers the GitHub Actions deploy workflow which runs `sam build` + `sam deploy`. Manual dispatch is also available with stage selection (dev / staging / prod).
