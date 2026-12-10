# gymservice

## Layout
Strictly function-oriented layout matching all Deadlift microservices:
```text
gymservice/
├── package.json
├── serverless.yml
├── template.yaml
├── README.md
└── functions/
    ├── createGym/index.mjs           # POST /gyms (create additional branch)
    ├── getGym/index.mjs              # GET /gyms/{gymId}
    ├── updateGym/index.mjs           # PATCH /gyms/{gymId}
    └── updateGymSettings/index.mjs   # PATCH /gyms/{gymId}/settings
```

All endpoints require a Cognito JWT (`Authorization: Bearer <accessToken>`).
