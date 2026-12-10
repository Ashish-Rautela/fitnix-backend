# Deadlift Analytics Service (`analyticsservice`)

Single-endpoint dashboard analytics API aggregating member growth, plan revenue breakdown, retention, expiring memberships, and daily attendance trends.

---

## Folder Structure

```text
services/analyticsservice/
├── functions/
│   └── getDashboardAnalytics/index.mjs   # GET /gyms/{gymId}/analytics/dashboard
├── package.json
├── serverless.yml
├── template.yaml
└── README.md
```

---

## Endpoint

- `GET /gyms/{gymId}/analytics/dashboard?days=30` (`days` between `7` and `90`, default `30`)
- Auth: Cognito JWT (`Authorization: Bearer <idToken>`), allowed roles: `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER`

### Response Sections
- **`summary`**: `totalMembers`, `activeMembers`, `inactiveMembers`, `archivedMembers`, `activeMemberships`, `expiredMemberships`, `noPlanMemberships`, `newMembersThisMonth`, `newMembersLastMonth`, `memberGrowthPercent`, `retentionRate`, `activeAttendanceRate30d`, `todayCheckIns`, `periodCheckIns`, `avgDailyCheckIns`
- **`revenue`**: `currency`, `totalAssignedRevenue`, `revenueThisMonth`, `revenueLastMonth`, `estimatedActivePlanValue`
- **`planBreakdown`**: per-plan `activeMembers` and assigned `revenue`
- **`expiringSoon`**: `expiringIn7Days` list (with `daysRemaining`) + `expiringIn30DaysCount`
- **`attendanceTrend`**: zero-filled daily `{ date, checkIns }` array for `days`
- **`memberGrowthTrend`**: 6-month `{ month, newMembers, revenue }` array
