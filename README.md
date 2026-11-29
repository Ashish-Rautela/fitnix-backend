# Vyayam – Backend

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

## Repository Structure

```
backend/
├── .github/            GitHub Actions workflows & scripts
├── .vscode/            VS Code debug configuration
├── layers/dynamo/      Lambda layer for DynamoDB SDK
├── scripts/            Dev/deploy helper scripts
├── services/
│   ├── _infra/         Infrastructure-as-code scaffolding
│   ├── _shared/        Shared utilities, middleware, types
│   ├── identityservice/    Auth, accounts & roles
│   ├── gymservice/         Gym profiles & config
│   ├── memberservice/      Members & plans
│   ├── staffservice/       Employees & trainers
│   ├── attendanceservice/  Check-in / check-out
│   ├── paymentservice/     Payments, dues & renewals
│   ├── analyticsservice/   Growth, revenue & retention
│   ├── crmservice/         Leads, referrals & conversions
│   ├── notificationservice/ WhatsApp, email, SMS (future)
│   └── orchestrator/       Workflow orchestration (future)
├── package.json
└── .env.example
```

## Service Internal Layout

Each service follows the same convention:

| Directory | Purpose |
|-----------|---------|
| `functions/` | Lambda handler entry points |
| `domain/` | Domain models and business rules |
| `repositories/` | Data-access layer |
| `services/` | Service-layer logic |
| `schemas/` | Input/output validation schemas |
| `events/handlers/` | Async event handlers (SQS, EventBridge) |
| `tests/` | Unit and integration tests |

Config per service: `serverless.yml`, `package.json`.

## Shared (`_shared/`)

| Directory | Purpose |
|-----------|---------|
| `database/` | DynamoDB client helpers |
| `middleware/` | Common Lambda middleware |
| `validation/` | Shared validators |
| `utils/` | General utilities |
| `events/` | Event publishing helpers |
| `types/` | Shared type definitions |
| `constants/` | App-wide constants |

## Infrastructure (`_infra/`)

| Directory | Purpose |
|-----------|---------|
| `dynamodb/` | Table definitions |
| `lambda/` | Lambda configuration |
| `api-gateway/` | API Gateway config |
| `iam/` | IAM roles & policies |
| `sqs/` | Queue definitions |
| `eventbridge/` | Scheduled rules |
| `s3/` | Bucket config |
| `monitoring/` | CloudWatch alarms & dashboards |

## Getting Started

```bash
npm install        # install root deps
# individual services installed separately
```

Copy `.env.example` to `.env` and fill in the values before local development.
"# fitnix-backend" 
