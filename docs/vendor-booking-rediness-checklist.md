## Ops Qualification Checklist (Current Implementation)

Use this checklist to decide if vendor can accept package booking.

- `Vendor status`: must be `ACTIVE`
- `Vendor operationalStatus`: must be `ONLINE`
- `Vendor onboardingStatus`: must be `COMPLETED` or `PENDING_REVIEW` (or missing legacy)
- `Package availability`: package must be active/published and available for selected community
- `Community mapping`: offering-community must be `active` and `approvalStatus=approved` (if enforcement enabled)
- `Visit window validity`: selected `visitWindowId` must exist and include `preferredDays`
- `Capacity scope match`: commitment vendor + community + offeringId must exactly match booking
- `Capacity status`: commitment status must be `ACTIVE` / `CHANGE_PENDING` / `REDUCED`
- `Time window match`: commitment daily window must overlap plan window
- `Day preference match`: commitment must cover at least one preferred day
- `Period capacity`: `remainingPeriodSupply >= periodDemand`

---

## Worked Simulation (Your Example)

Assume:
- validity = 30 days
- visits per cadence = 100
- duration = 10 min
- visit window = weekend evening `16:00–20:00`
- preferred days = `SAT`,`SUN`
- community package = 1 selected community

### Step 1: Demand calculation
- Slot unit logic: `max(1, ceil(duration/30))`
- For `10 min`: `max(1, ceil(10/30)) = 1`
- Period demand = `100 visits * 1 = 100 slot units`

### Step 2: Supply calculation
- Supply = `commitment.quantity * serviceDays`
- `serviceDays` depends on commitment date range + daysOfWeek

### If commitment serves weekends only (SAT,SUN)
- In a 30-day horizon, weekend service days are typically 8–10
- Required `commitment.quantity`:
  - 8 days -> `ceil(100/8)=13`
  - 9 days -> `ceil(100/9)=12`
  - 10 days -> `ceil(100/10)=10`

### If commitment serves all days (no day restriction)
- serviceDays = 30
- required quantity = `ceil(100/30)=4`

So the vendor qualifies only if remaining period supply is enough for 100 units **after existing claimedPeriodQuantity**.

---

## Pass/Fail Matrix for Your Case

Vendor is accepted only when all pass:

- Vendor eligible: **PASS required**
- Package/community eligibility: **PASS required**
- Commitment status valid: **PASS required**
- Same offeringId/community: **PASS required**
- Daily window overlap with `16:00–20:00`: **PASS required**
- Preferred day coverage for weekend: **PASS required**
- `periodSupply - claimedPeriodQuantity >= 100`: **PASS required**

Any single fail => `CAPACITY_UNAVAILABLE` (or vendor/package specific error).

---

If you share one real commitment row (quantity, startDate/endDate, daysOfWeek, dailyWindow, claimedPeriodQuantity), I can tell you exact PASS/FAIL for that vendor instantly.