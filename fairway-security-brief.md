# Fairway — Security Gap Brief (external, non-intrusive review)

**Context:** Fairway runs patient-facing health services (sleep, bladder/pelvic, nutrition) across two web properties that handle PHI and payments. A light external look — no credentials, no intrusive testing, just the public pages, their traffic, and the shipped client code — surfaced clear gaps. Opportunity: these are systemic auth/data-handling issues, not one-off bugs.

---

## Site 1 — Google Apps Script app (current production, "Find Your Fairway")
*Business is running live on this today.*

- **Authorization lives entirely in the browser.** Staff vs. patient access is decided client-side; staff calls carry only a patient ID (no real credential). If the server trusts it, anyone could read/write any patient's health record. *(Critical)*
- **The entire server API is exposed in the page**, including admin/maintenance functions — self-invite to the "invite-only" beta, data seeding, and a nightly-backup/export routine — all callable by anyone who can hit the endpoint. *(Critical)*
- **Patient email enumeration at sign-in** — the app confirms whether a given email is an enrolled patient, i.e. leaks who is a bladder/pelvic-health patient. *(High)*
- **Session token kept in browser localStorage** and passed in requests — exposed to any script on the page and to server logs. *(High)*
- **Client decides price, plan, and consent**; server appears to trust them — billing tampering and a forgeable HIPAA consent record. *(Medium–High)*
- **Server internals leak in error messages** (internal function names/stack). *(Low–Medium)*

## Site 2 — connect.fairwayhw.com (newer React app, AWS backend)
*Sleep-apnea assessments, final reports, insurance/referral docs, Stripe payments.*

- **Patient medical documents reachable by ID.** Final sleep reports, referral notes and study PDFs are fetched by enrollment/study ID with only a login token — if the backend doesn't check ownership, one patient could pull another's reports (classic PHI exposure). *(Critical — needs backend confirmation)*
- **Staff/admin portal gated only in the browser**, and the full admin API map ships in the public code. Security rests entirely on server-side role checks. *(High — needs backend confirmation)*
- **Login token + patient data stored in browser localStorage** — one script flaw = token + PHI theft. *(High)*
- **No security headers** on the site (no CSP, HSTS, anti-clickjacking, referrer control) — weak baseline for a PHI app. *(Medium)*
- **Third-party chat widget runs on PHI pages** (loaded twice) with access to page data and the stored token — data-sharing and supply-chain risk. *(Medium)*
- **Open-looking QR document-upload flow** for referrals/insurance — needs checking for abuse/overwrite. *(Medium)*

---

**Bottom line:** Both properties show the same core weakness — **access control and sensitive-data handling are enforced in the browser, not the server.** For a business handling PHI and payments, that's a real exposure and a strong basis for a focused security engagement. *Findings are from a non-intrusive external review; the Critical items marked "needs backend confirmation" would be verified in a scoped assessment.*
