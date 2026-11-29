# notificationservice

Future WhatsApp, email and SMS integrations.

## Structure

```
notificationservice/
├── functions/
├── package.json
├── serverless.yml
└── README.md
```

Each subdirectory under `functions/` contains one Lambda function with its own `index.mjs` entry point and optional supporting files. Shared utilities live in `../_shared/`.
