# staffservice

## Layout
Strictly function-oriented layout matching all Deadlift microservices:
```text
staffservice/
├── package.json
├── serverless.yml
├── template.yaml
├── README.md
└── functions/
    ├── createStaff/index.mjs          # POST /gyms/{gymId}/staff
    ├── listStaff/index.mjs            # GET /gyms/{gymId}/staff
    ├── getStaff/index.mjs             # GET /gyms/{gymId}/staff/{staffId}
    ├── updateStaff/index.mjs          # PATCH /gyms/{gymId}/staff/{staffId}
    ├── deleteStaff/index.mjs          # DELETE /gyms/{gymId}/staff/{staffId}
    └── manageStaffInvites/index.mjs   # GET /staff/invites & POST /staff/invites/{gymId}/accept
```

All endpoints require a Cognito JWT (`Authorization: Bearer <accessToken>`).
