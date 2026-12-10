# crmservice

## Layout
Strictly function-oriented layout matching all Deadlift microservices:
```text
crmservice/
├── package.json
├── serverless.yml
├── template.yaml
├── README.md
└── functions/
    ├── createLead/index.mjs    # POST /gyms/{gymId}/leads
    ├── listLeads/index.mjs     # GET /gyms/{gymId}/leads
    ├── getLead/index.mjs       # GET /gyms/{gymId}/leads/{leadId}
    ├── updateLead/index.mjs    # PATCH /gyms/{gymId}/leads/{leadId}
    ├── convertLead/index.mjs   # POST /gyms/{gymId}/leads/{leadId}/convert
    └── deleteLead/index.mjs    # DELETE /gyms/{gymId}/leads/{leadId}
```

All endpoints require a Cognito JWT (`Authorization: Bearer <accessToken>`).
