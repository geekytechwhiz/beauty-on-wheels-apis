# Switching a car to another plan

Status, 1 January 2027: on DEV, not committed.

## Decision

Prasanth chose that the new plan starts at the next renewal, with no refunds and no price difference.
DEV plans have no renewal: they use the legacy capacity engine, are paid once and are never charged again.
So the new plan starts **when the time already paid for ends**. On V2 plans that is the next renewal date.

## How it works

1. The customer asks for another package: `PATCH /customer-plans/{planId}` with `{"switchTo": {"offeringId", "visitWindowId", "preferredServiceDays"?}}`. Nothing else changes that day.
2. From `payFrom` (3 days before the start; 62 on DEV so a switch can be tested at once, `PLAN_SWITCH_LEAD_DAYS`) the customer buys the new plan through the ordinary checkout: `POST /customer-plans` with `replacesPlanId`, then the usual payment. The server sets the start day.
3. The old plan keeps its remaining washes until the new one starts.

Plan reads carry `switch`: `offeringId`, `packageName`, `visitWindowId`, `totalMinor`, `currency`, `startsOn`, `payFrom`, `status` (`scheduled`, `paymentDue`, `paid`) and `newPlanId` once its checkout started.

## Rules

| Topic | Rule |
|---|---|
| Storage | `pendingSwitch` on the old plan, `replacesPlanId` on the new one. Both links are written in one transaction, so a switch has at most one new plan |
| Start day, legacy | The day after the paid month, or after the last open paid wash if that is later |
| Start day, V2 | End of the last paid billing cycle |
| Price | The new package's price on the day it is bought. A price the customer did not confirm is refused, even while the general price check is switched off |
| Old renewal (V2) | Cannot be paid and sends no reminder while a switch is waiting. Its capacity is given back when the grace period ends |
| Capacity | Held when the new plan is paid for, not when the switch is requested. If the crew is full then, checkout refuses and no money is taken |
| Not paid | The new plan never starts. A late payment starts it that day |
| Undo | `{"switchTo": null}` until the new plan is paid. Refused for the few minutes a payment is open. The unpaid new plan is cancelled |
| A car with two plans | Only the chosen plan moves. Refused while another current plan on that car already has the wanted package |
| Support only | One-time plans, and legacy plans with auto-renew on, which got six months of washes for one payment |

## One plan per car

Prasanth decided on 1 January 2027 that a car cannot get a second plan. Built, not committed, not deployed.
Making an order (`POST /customer-plans`) and starting its payment both refuse with 409 `CAR_ALREADY_HAS_PLAN` while the car has a current paid plan. Still allowed:

- paying for the plan a switch created, and finishing any unpaid order when the car has no plan
- buying again once the plan ended, was cancelled, or has no washes left
- an order that starts on the day the current plan ends
- one-time washes, which are not plans
- switching one plan of a car that already had two; those plans are left alone

## Open

- Two payments opened at the same moment for two unpaid orders of one car can still both succeed. Money already taken is never refused.
- The push that says the new plan can be paid (`CustomerPlan.SwitchPaymentDue`, rule C13) covers only switches requested after its deploy on 1 January 2027, 3 PM.
- The transaction that links both plans was checked against the DEV table with a forced rollback. No switch has been bought end to end there yet.
