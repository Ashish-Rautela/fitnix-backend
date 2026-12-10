# Deadlift Attendance Service (`attendanceservice`)

Member QR setup, QR scan check-in, staff manual attendance marking, daily attendance logs, and GitHub/LeetCode-style member progress heatmap APIs.

---

## Folder Structure

```text
services/attendanceservice/
├── functions/
│   ├── setupQrAttendance/index.mjs        # GET, POST /gyms/{gymId}/attendance/qr
│   ├── scanQrCheckIn/index.mjs            # POST /member/attendance/qr-scan
│   ├── markAttendance/index.mjs           # POST /gyms/{gymId}/attendance/check-in
│   ├── getDailyAttendance/index.mjs       # GET  /gyms/{gymId}/attendance
│   ├── getMemberAttendance/index.mjs      # GET  /gyms/{gymId}/members/{memberId}/attendance
│   ├── getMyAttendanceProgress/index.mjs  # GET  /member/me/attendance
│   ├── verifyQrCode/index.mjs             # GET  /attendance/qr/verify (public pre-check)
│   ├── checkOutAttendance/index.mjs       # POST /gyms/{gymId}/attendance/check-out
│   └── staffAttendance/index.mjs          # POST /gyms/{gymId}/attendance/staff/check-in & GET /staff
├── package.json
├── serverless.yml
├── template.yaml
└── README.md
```

---

## Endpoints

### Public QR Landing Route
| Method | Path | Description |
|---|---|---|
| `GET` | `/attendance/qr/verify?gymId=...&code=...` | Pre-validate gym QR code & return gym name and check-in mode |

### Gym Staff / Owner Routes (`Authorization: Bearer <idToken>`)
| Method | Path | Allowed Roles | Description |
|---|---|---|---|
| `GET` | `/gyms/{gymId}/attendance/qr` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | View gym QR setup and payload |
| `POST` | `/gyms/{gymId}/attendance/qr` | `OWNER`, `ADMIN`, `MANAGER` | Enable/disable QR attendance or rotate QR code (`{ enabled?, rotate? }`) |
| `POST` | `/gyms/{gymId}/attendance/check-in` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF` | Mark member attendance manually (`allowMultiple` allowed for owner/admin/manager or enabled members) |
| `POST` | `/gyms/{gymId}/attendance/check-out` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF` | Record member check-out time (`checkedOutAt`) |
| `GET` | `/gyms/{gymId}/attendance` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | Daily (`?date=YYYY-MM-DD`) or range (`?startDate=...&endDate=...`) attendance list |
| `GET` | `/gyms/{gymId}/members/{memberId}/attendance` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | Member 365-day progress heatmap, streaks, and recent check-ins |
| `POST` | `/gyms/{gymId}/attendance/staff/check-in` | `OWNER`, `ADMIN`, `MANAGER` or self | Record staff daily check-in or check-out |
| `GET` | `/gyms/{gymId}/attendance/staff` | `OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `TRAINER` | Daily staff attendance list (`?date=YYYY-MM-DD`) |

### Member Portal Routes (`Authorization: Bearer <memberToken>`)
| Method | Path | Description |
|---|---|---|
| `POST` | `/member/attendance/qr-scan` | Mark member's attendance by scanning gym QR (`{ code, gymId? }`); once per day by default unless `allowMultipleCheckins` is enabled for the member |
| `GET` | `/member/me/attendance` | Member's own GitHub/LeetCode-style 365-day heatmap (`heatmap[]` with `date`, `count`, `level`), `currentStreak`, `longestStreak`, `totalCheckIns`, `activeDays` |

---

## DynamoDB Patterns (`GymCoreTable`)

- **QR Config:** `PK: GYM#<gymId>`, `SK: ATTENDANCE_QR`
- **Attendance Record:** `PK: GYM#<gymId>`, `SK: ATTENDANCE#<YYYY-MM-DD>#<memberId>` (or `#<checkInId>` when multiple daily check-ins are allowed)
- **Member Progress GSI (`GSI1`):** `GSI1PK: MEMBER_ATTENDANCE#<gymId>#<memberId>`, `GSI1SK: <YYYY-MM-DD>#<timestamp>#<checkInId>`
