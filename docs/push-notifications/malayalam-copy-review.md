# Malayalam notification copy: draft for review

Status: **draft, not in the code.** Every notification goes out in English until a fluent reviewer approves this copy. To add it, put the approved text in `apps/notification-service/src/domain/templates.ts` as `ml-IN` templates. Recipients whose saved language is Malayalam then receive it, and anything without a translation still falls back to English.

For the reviewer:

- Keep `{{names}}` exactly as they are. Dates and numbers are filled in at send time.
- Keep the text free of vendor names, number plates, locations, amounts and exact times.
- "Wash" is written as വാഷ് on purpose, because customers see that word in the app. Say so if another word reads better.

## Customers

| Template | Rule | English title / body | Malayalam title / body |
|---|---|---|---|
| planActivated | C01 | Your Carish subscription is active! / Your car care subscription is ready. View your upcoming wash schedule. | നിങ്ങളുടെ Carish സബ്സ്ക്രിപ്ഷൻ സജീവമായി! / നിങ്ങളുടെ കാർ കെയർ സബ്സ്ക്രിപ്ഷൻ തയ്യാറാണ്. വരാനിരിക്കുന്ന വാഷുകൾ കാണൂ. |
| scheduleConfirmed | C02 | Your wash schedule is ready / Your washes are planned. Open the app to see the dates. | നിങ്ങളുടെ വാഷ് ഷെഡ്യൂൾ തയ്യാറാണ് / വാഷുകൾ നിശ്ചയിച്ചു. തീയതികൾ കാണാൻ ആപ്പ് തുറക്കൂ. |
| washTomorrow | C03 | Your wash is tomorrow / Your car is scheduled for a wash tomorrow. Please make sure we can reach it. | നാളെ നിങ്ങളുടെ വാഷ് ഉണ്ട് / നാളെ നിങ്ങളുടെ കാർ വാഷ് ചെയ്യും. കാറിനടുത്തേക്ക് ഞങ്ങൾക്ക് എത്താൻ കഴിയുമെന്ന് ഉറപ്പാക്കുക. |
| washTomorrowWindow | C03 | Your wash is tomorrow / Your car is scheduled for a wash during tomorrow's {{window}} window. | നാളെ നിങ്ങളുടെ വാഷ് ഉണ്ട് / നാളത്തെ {{window}} സമയത്ത് നിങ്ങളുടെ കാർ വാഷ് ചെയ്യും. |
| washesTomorrow | C03 | Your washes are tomorrow / {{count}} washes are scheduled for tomorrow. Please make sure we can reach your cars. | നാളെ നിങ്ങളുടെ വാഷുകൾ ഉണ്ട് / നാളെ {{count}} വാഷുകൾ ഉണ്ട്. കാറുകൾക്കടുത്തേക്ക് ഞങ്ങൾക്ക് എത്താൻ കഴിയുമെന്ന് ഉറപ്പാക്കുക. |
| washStarted | C04 | Your wash has started / Our Carish team has started cleaning your vehicle. | നിങ്ങളുടെ വാഷ് തുടങ്ങി / ഞങ്ങളുടെ Carish ടീം നിങ്ങളുടെ വാഹനം വൃത്തിയാക്കാൻ തുടങ്ങി. |
| washCompleted | C05 | Your car is ready! / Your wash is complete. View your wash details and rate your experience. | നിങ്ങളുടെ കാർ തയ്യാറാണ്! / വാഷ് പൂർത്തിയായി. വിവരങ്ങൾ കാണൂ, നിങ്ങളുടെ അനുഭവം വിലയിരുത്തൂ. |
| washRescheduled | C06 | Your wash has moved / Your wash is now planned for {{date}}. | നിങ്ങളുടെ വാഷ് തീയതി മാറി / നിങ്ങളുടെ വാഷ് ഇപ്പോൾ {{date}}-നാണ്. |
| washCancelled | C07 | Your wash is cancelled / One of your washes was cancelled. Open the app to see the details. | നിങ്ങളുടെ വാഷ് റദ്ദാക്കി / നിങ്ങളുടെ ഒരു വാഷ് റദ്ദാക്കി. വിവരങ്ങൾക്ക് ആപ്പ് തുറക്കൂ. |
| vehicleAccessIssue | C08 | We need your help / Our Carish team cannot reach your car. Please open the app to see what to do. | നിങ്ങളുടെ സഹായം വേണം / ഞങ്ങളുടെ Carish ടീമിന് നിങ്ങളുടെ കാറിനടുത്തേക്ക് എത്താൻ കഴിയുന്നില്ല. എന്ത് ചെയ്യണമെന്ന് അറിയാൻ ആപ്പ് തുറക്കൂ. |
| planRenewalDue | C09 | Your subscription is due for renewal / Renew now to keep your upcoming washes. | സബ്സ്ക്രിപ്ഷൻ പുതുക്കാൻ സമയമായി / വരാനിരിക്കുന്ന വാഷുകൾ നിലനിർത്താൻ ഇപ്പോൾ പുതുക്കൂ. |
| planRenewed | C10 | Your subscription is renewed / Your payment went through and your washes are confirmed. | നിങ്ങളുടെ സബ്സ്ക്രിപ്ഷൻ പുതുക്കി / പേയ്മെന്റ് ലഭിച്ചു, വാഷുകൾ ഉറപ്പായി. |
| planPaymentFailed | C11 | Your payment did not go through / Open the app to try the payment again. | പേയ്മെന്റ് നടന്നില്ല / വീണ്ടും ശ്രമിക്കാൻ ആപ്പ് തുറക്കൂ. |
| planCancelled | C12 | Your subscription is cancelled / Your cancellation is confirmed. Open the app to see the details. | നിങ്ങളുടെ സബ്സ്ക്രിപ്ഷൻ റദ്ദാക്കി / റദ്ദാക്കൽ സ്ഥിരീകരിച്ചു. വിവരങ്ങൾക്ക് ആപ്പ് തുറക്കൂ. |

## Crew

| Template | Rule | English title / body | Malayalam title / body |
|---|---|---|---|
| availabilityRequest | S01 | Are you available tomorrow? / Please confirm your availability for tomorrow. | നാളെ ജോലിക്ക് വരുമോ? / നാളെ വരാൻ കഴിയുമോ എന്ന് അറിയിക്കൂ. |
| availabilityReminder | S02 | Please confirm your availability / We still need your answer for tomorrow. | ദയവായി മറുപടി തരൂ / നാളെ വരുമോ എന്ന് നിങ്ങൾ ഇതുവരെ അറിയിച്ചിട്ടില്ല. |
| workTomorrow | S03 | Tomorrow's work / Washes planned for your crew: {{count}}. Open the app to see the plan. | നാളത്തെ ജോലി / നിങ്ങളുടെ ക്രൂവിന്റെ വാഷുകൾ: {{count}}. പ്ലാൻ കാണാൻ ആപ്പ് തുറക്കൂ. |
| workToday | S04 | Today's work / Washes planned for your crew: {{count}}. Open the app to start. | ഇന്നത്തെ ജോലി / നിങ്ങളുടെ ക്രൂവിന്റെ വാഷുകൾ: {{count}}. തുടങ്ങാൻ ആപ്പ് തുറക്കൂ. |
| crewWorkChanged | S05 | Your schedule has changed / Work for your crew on {{date}} was updated. | നിങ്ങളുടെ ഷെഡ്യൂൾ മാറി / {{date}}-ലെ നിങ്ങളുടെ ക്രൂവിന്റെ ജോലിയിൽ മാറ്റമുണ്ട്. |
| crewWorkRemoved | S06 | Work was taken off your schedule / Some work for your crew on {{date}} was moved or cancelled. | ഷെഡ്യൂളിൽ നിന്ന് ജോലി ഒഴിവാക്കി / {{date}}-ലെ നിങ്ങളുടെ ക്രൂവിന്റെ ചില ജോലികൾ മാറ്റുകയോ റദ്ദാക്കുകയോ ചെയ്തു. |
| windowStarting | S07 | Your work starts soon / Washes in your {{window}} window: {{count}}. | നിങ്ങളുടെ ജോലി ഉടൻ തുടങ്ങും / {{window}} സമയത്തെ വാഷുകൾ: {{count}}. |
| workStarting | S07 | Your work starts soon / Washes starting soon for your crew: {{count}}. | നിങ്ങളുടെ ജോലി ഉടൻ തുടങ്ങും / നിങ്ങളുടെ ക്രൂവിന്റെ വാഷുകൾ: {{count}}. |
| issueActionRequested | S08 | Reply needed on your issue / Open the issue you reported to see what is needed. | നിങ്ങളുടെ പരാതിയിൽ മറുപടി വേണം / എന്താണ് വേണ്ടതെന്ന് കാണാൻ നിങ്ങൾ അറിയിച്ച പ്രശ്നം തുറക്കൂ. |
| issueResolved | S08 | Your issue is resolved / Open the issue you reported to see the outcome. | നിങ്ങളുടെ പ്രശ്നം പരിഹരിച്ചു / ഫലം കാണാൻ നിങ്ങൾ അറിയിച്ച പ്രശ്നം തുറക്കൂ. |

`{{window}}` is filled with the English words Morning, Night or Weekend today. Approved Malayalam copy also needs those three words: രാവിലെ, രാത്രി, വാരാന്ത്യം. That is a small code change.

## Managers

Not drafted yet. Manager messages carry counts and operational terms, so agree the vocabulary (crew, capacity, commitment, proposal) with the reviewer first.
