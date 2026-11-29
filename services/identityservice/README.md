# identityservice

Authentication, authorization, gym accounts and roles.

## Structure

```
identityservice/
├── functions/    # Lambda function directories
├── package.json
├── serverless.yml
└── README.md
```

Each subdirectory under `functions/` contains one Lambda function with its own `index.mjs` entry point and optional supporting files. Shared utilities live in `../_shared/`.
